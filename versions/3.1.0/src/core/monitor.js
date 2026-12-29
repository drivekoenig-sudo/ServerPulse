'use strict';

const { checkServer } = require('./checks');

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const RECENT_LIMIT = 8;

/**
 * Мониторинг серверов: планирует проверки с индивидуальным интервалом,
 * ведёт историю, инциденты и уведомляет о переходах состояния.
 */
class MonitorService {
  constructor({ store, historyStore, onSnapshot, onStatus, onTransition, checker }) {
    this.store = store;
    this.historyStore = historyStore;
    this.onSnapshot = typeof onSnapshot === 'function' ? onSnapshot : () => {};
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.onTransition = typeof onTransition === 'function' ? onTransition : () => {};
    this.checker = typeof checker === 'function' ? checker : checkServer;
    this.runtimes = new Map();
    this.started = false;
  }

  _isPaused(server) {
    return !!(this.store.settings.pausedAll || !server.enabled);
  }

  _createRuntime(server) {
    return {
      status: this._isPaused(server) ? 'paused' : 'pending',
      latency: null,
      lastCheck: null,
      lastOk: null,
      lastError: null,
      consecutiveFailures: 0,
      running: false,
      timer: null,
      generation: 0,
      checkedOnce: false,
      recent: []
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    for (const rt of this.runtimes.values()) {
      if (rt.timer) clearTimeout(rt.timer);
      rt.timer = null;
      rt.generation++;
    }
    this.runtimes.clear();

    let spawnIndex = 0;
    for (const server of this.store.servers) {
      this.historyStore.get(server.id);
      const rt = this._createRuntime(server);
      this.runtimes.set(server.id, rt);
      if (rt.status !== 'paused') {
        this._schedule(server.id, 180 + spawnIndex * 160);
        spawnIndex++;
      }
    }
    this.onSnapshot();
  }

  stop() {
    this.started = false;
    for (const rt of this.runtimes.values()) {
      if (rt.timer) clearTimeout(rt.timer);
      rt.timer = null;
      rt.generation++;
      rt.running = false;
    }
  }

  _schedule(id, delay) {
    const rt = this.runtimes.get(id);
    if (!rt) return;
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = setTimeout(() => {
      rt.timer = null;
      this._runCheck(id).catch(() => {});
    }, Math.max(0, delay));
    if (rt.timer && typeof rt.timer.unref === 'function') rt.timer.unref();
  }

  async _runCheck(id) {
    const server = this.store.getServer(id);
    const rt = this.runtimes.get(id);
    if (!server || !rt || this._isPaused(server) || rt.running || !this.started) return;
    const generation = rt.generation;
    rt.running = true;
    this._emitStatus(id);

    let result;
    try {
      result = await this.checker(server, { timeoutMs: server.timeoutMs });
    } catch {
      result = { ok: false, latencyMs: null, error: 'Внутренняя ошибка проверки', detail: '' };
    }

    const currentRt = this.runtimes.get(id);
    const currentServer = this.store.getServer(id);
    if (!currentRt || currentRt.generation !== generation) return; // результат устарел
    currentRt.running = false;

    if (!currentServer || this._isPaused(currentServer) || !this.started) {
      if (currentRt.status !== 'paused') {
        currentRt.status = 'paused';
        currentRt.consecutiveFailures = 0;
        this._emitStatus(id);
      }
      return;
    }

    this._applyResult(currentServer, currentRt, result);
    this._schedule(id, currentServer.intervalSec * 1000);
  }

  _applyResult(server, rt, result) {
    const t = Date.now();
    const ok = !!result.ok;
    const latency = ok ? Math.max(1, Math.round(result.latencyMs || 0)) : null;
    const prevStatus = rt.status;

    if (ok) {
      rt.consecutiveFailures = 0;
      rt.lastError = null;
      rt.latency = latency;
      rt.lastOk = t;
      rt.status = 'online';
    } else {
      rt.consecutiveFailures += 1;
      rt.lastError = result.error || 'Ошибка проверки';
      rt.latency = null;
      rt.status = rt.consecutiveFailures >= server.failureThreshold ? 'offline' : 'degraded';
    }
    rt.lastCheck = t;
    rt.checkedOnce = true;

    rt.recent.push({
      t,
      ok,
      ms: ok ? latency : null,
      error: ok ? null : (result.error || 'Ошибка'),
      detail: ok ? (result.detail || '') : ''
    });
    if (rt.recent.length > RECENT_LIMIT) rt.recent.splice(0, rt.recent.length - RECENT_LIMIT);

    const history = this.historyStore.get(server.id);
    history.addSample(t, ok, latency);
    if (ok) {
      history.closeIncident(t);
    } else if (rt.status === 'offline' && prevStatus !== 'offline') {
      history.openIncident(t, rt.lastError);
    }
    this.historyStore.markDirty();

    this._emitStatus(server.id);

    const isDown = rt.status === 'offline' && prevStatus !== 'offline';
    const isUp = rt.status === 'online' && prevStatus === 'offline';
    if (isDown || isUp) {
      this.onTransition({
        server: { ...server },
        prevStatus,
        nextStatus: rt.status,
        status: this._statusPayload(server.id, t)
      });
    }
  }

  /**
   * Приводит рантайм в соответствие с конфигом после добавления/изменения/удаления
   * серверов или переключения паузы.
   * restart — id серверов, которые нужно перепроверить немедленно с чистой серией сбоев.
   */
  sync({ restart = [] } = {}) {
    if (!this.started) return;
    const pausedAll = !!this.store.settings.pausedAll;
    const restartSet = new Set(restart);
    let spawnIndex = 0;

    for (const [id, rt] of [...this.runtimes]) {
      if (!this.store.getServer(id)) {
        if (rt.timer) clearTimeout(rt.timer);
        rt.timer = null;
        rt.generation++;
        rt.running = false;
        this.runtimes.delete(id);
      }
    }

    for (const server of this.store.servers) {
      const id = server.id;
      const shouldPause = pausedAll || !server.enabled;
      let rt = this.runtimes.get(id);

      if (!rt) {
        this.historyStore.get(id);
        rt = this._createRuntime(server);
        this.runtimes.set(id, rt);
        if (shouldPause) {
          rt.status = 'paused';
        } else {
          rt.status = 'pending';
          this._schedule(id, 50 + spawnIndex * 130);
          spawnIndex++;
        }
        continue;
      }

      if (restartSet.has(id)) {
        if (rt.timer) clearTimeout(rt.timer);
        rt.timer = null;
        rt.generation++;
        rt.running = false;
        rt.consecutiveFailures = 0;
        rt.latency = null;
        rt.lastError = null;
        rt.lastCheck = null;
        rt.lastOk = null;
        rt.checkedOnce = false;
        rt.recent = [];
        if (shouldPause) {
          rt.status = 'paused';
        } else {
          rt.status = 'pending';
          this._schedule(id, 50 + spawnIndex * 130);
          spawnIndex++;
        }
        continue;
      }

      if (shouldPause) {
        if (rt.status !== 'paused' || rt.timer || rt.running) {
          if (rt.timer) clearTimeout(rt.timer);
          rt.timer = null;
          rt.generation++;
          rt.running = false;
          rt.status = 'paused';
          rt.consecutiveFailures = 0;
          rt.latency = null;
          rt.lastError = null;
        }
        continue;
      }

      if (rt.status === 'paused') {
        if (rt.timer) clearTimeout(rt.timer);
        rt.timer = null;
        rt.generation++;
        rt.running = false;
        rt.consecutiveFailures = 0;
        rt.latency = null;
        rt.lastError = null;
        rt.lastCheck = null;
        rt.checkedOnce = false;
        rt.status = 'pending';
        this._schedule(id, 50 + spawnIndex * 130);
        spawnIndex++;
        continue;
      }

      if (!rt.timer && !rt.running) {
        this._schedule(id, 50 + spawnIndex * 130);
        spawnIndex++;
      }
    }
  }

  refresh(id) {
    const server = this.store.getServer(id);
    const rt = this.runtimes.get(id);
    if (!server || !rt || this._isPaused(server) || !this.started || rt.running) return false;
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = null;
    this._schedule(id, 0);
    return true;
  }

  refreshAll() {
    let count = 0;
    let order = 0;
    for (const server of this.store.servers) {
      const rt = this.runtimes.get(server.id);
      if (!rt || this._isPaused(server) || rt.running || !this.started) continue;
      if (rt.timer) clearTimeout(rt.timer);
      rt.timer = null;
      this._schedule(server.id, order * 120);
      order++;
      count++;
    }
    return count;
  }

  getSummary() {
    const summary = { total: 0, online: 0, offline: 0, degraded: 0, pending: 0, paused: 0 };
    for (const server of this.store.servers) {
      const rt = this.runtimes.get(server.id);
      if (!rt) continue;
      summary.total++;
      if (Object.prototype.hasOwnProperty.call(summary, rt.status)) summary[rt.status]++;
    }
    return summary;
  }

  /**
   * Сбрасывает локальный список последних проверок после очистки истории.
   * Если указан serverId — только у этого сервера, иначе у всех.
   */
  clearRecentActivity(serverId = null) {
    if (serverId) {
      const rt = this.runtimes.get(serverId);
      if (rt) rt.recent = [];
      return;
    }
    for (const rt of this.runtimes.values()) {
      rt.recent = [];
    }
  }

  _statusPayload(id, now = Date.now()) {
    const server = this.store.getServer(id);
    const rt = this.runtimes.get(id);
    if (!server || !rt) return null;
    const history = this.historyStore.get(id);
    const h24 = history.stats(DAY_MS, now);
    const d7 = history.stats(WEEK_MS, now);
    return {
      id,
      status: rt.status,
      checking: rt.running,
      latency: rt.latency,
      lastCheck: rt.lastCheck,
      lastOk: rt.lastOk,
      lastError: rt.lastError,
      consecutiveFailures: rt.consecutiveFailures,
      uptime24: h24.uptime,
      uptime7d: d7.uptime,
      avgMs24: h24.avgMs,
      minMs24: h24.minMs,
      maxMs24: h24.maxMs,
      checks24: h24.total,
      incidents24: history.incidentsSince(now - DAY_MS, now),
      spark: history.spark(now, 24),
      recent: rt.recent.slice().reverse(),
      incidents: history.recentIncidents(6)
    };
  }

  getStatus(id) {
    return this._statusPayload(id);
  }

  getSnapshot() {
    const now = Date.now();
    const statuses = {};
    for (const server of this.store.servers) {
      statuses[server.id] = this._statusPayload(server.id, now);
    }
    return {
      servers: this.store.servers,
      settings: this.store.settings,
      statuses,
      summary: this.getSummary(),
      generatedAt: now
    };
  }

  _emitStatus(id) {
    const payload = this._statusPayload(id);
    if (payload) this.onStatus(payload, this.getSummary());
  }
}

module.exports = { MonitorService, DAY_MS, WEEK_MS };
