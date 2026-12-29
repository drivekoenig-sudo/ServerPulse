'use strict';

const { checkServer } = require('./checks');

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const RECENT_LIMIT = 8;
const INCIDENT_LIMIT = 6;
const SPARK_SLOTS = 24;
const SPAWN_STEP_MS = 90;

const STATUS_RANK = { offline: 4, degraded: 3, pending: 2, online: 1, paused: 0 };

function round1(value) {
  return Math.round(value * 10) / 10;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Мониторинг серверов: у каждого сервера одна или несколько проверок (checks[]).
 * Каждая проверка планируется со своим интервалом и ведёт собственную историю
 * (ключ истории — id проверки). Статус сервера — агрегат по его проверкам:
 * худший из активных статусов, а если приостановлены все проверки — «На паузе».
 */
class MonitorService {
  constructor({ store, historyStore, onSnapshot, onStatus, onTransition, checker }) {
    this.store = store;
    this.historyStore = historyStore;
    this.onSnapshot = typeof onSnapshot === 'function' ? onSnapshot : () => {};
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.onTransition = typeof onTransition === 'function' ? onTransition : () => {};
    this.checker = typeof checker === 'function' ? checker : checkServer;
    this.runtimes = new Map(); // checkId -> runtime
    this.started = false;
  }

  _isCheckPaused(server, check) {
    return !!(this.store.settings.pausedAll || !server.enabled || !check.enabled);
  }

  _createRuntime(server, check) {
    return {
      checkId: check.id,
      serverId: server.id,
      status: this._isCheckPaused(server, check) ? 'paused' : 'pending',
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
      for (const check of server.checks) {
        this.historyStore.get(check.id);
        const rt = this._createRuntime(server, check);
        this.runtimes.set(check.id, rt);
        if (rt.status !== 'paused') {
          this._schedule(check.id, 180 + spawnIndex * SPAWN_STEP_MS);
          spawnIndex++;
        }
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

  _schedule(checkId, delay) {
    const rt = this.runtimes.get(checkId);
    if (!rt) return;
    if (rt.timer) clearTimeout(rt.timer);
    rt.timer = setTimeout(() => {
      rt.timer = null;
      this._runCheck(checkId).catch(() => {});
    }, Math.max(0, delay));
    if (rt.timer && typeof rt.timer.unref === 'function') rt.timer.unref();
  }

  async _runCheck(checkId) {
    const found = this.store.findCheck(checkId);
    const rt = this.runtimes.get(checkId);
    if (!found || !rt || rt.running || !this.started) return;
    if (this._isCheckPaused(found.server, found.check)) return;

    const generation = rt.generation;
    rt.running = true;
    this._emitStatus(checkId);

    let result;
    try {
      result = await this.checker(found.check, { timeoutMs: found.check.timeoutMs });
    } catch {
      result = { ok: false, latencyMs: null, error: 'Внутренняя ошибка проверки', detail: '' };
    }

    const currentRt = this.runtimes.get(checkId);
    const currentFound = this.store.findCheck(checkId);
    if (!currentRt || currentRt.generation !== generation) return; // результат устарел
    currentRt.running = false;

    if (!currentFound || this._isCheckPaused(currentFound.server, currentFound.check) || !this.started) {
      if (currentRt.status !== 'paused') {
        currentRt.status = 'paused';
        currentRt.consecutiveFailures = 0;
        this._emitStatus(checkId);
      }
      return;
    }

    this._applyResult(currentFound.server, currentFound.check, currentRt, result);
    this._schedule(checkId, currentFound.check.intervalSec * 1000);
  }

  _applyResult(server, check, rt, result) {
    const t = Date.now();
    const ok = !!result.ok;
    const latency = ok ? Math.max(1, Math.round(result.latencyMs || 0)) : null;
    const prevCheckStatus = rt.status;
    const prevAggregate = this._aggregateStatus(server);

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
      rt.status = rt.consecutiveFailures >= check.failureThreshold ? 'offline' : 'degraded';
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

    const history = this.historyStore.get(check.id);
    history.addSample(t, ok, latency);
    if (ok) {
      history.closeIncident(t);
    } else if (rt.status === 'offline' && prevCheckStatus !== 'offline') {
      history.openIncident(t, rt.lastError);
    }
    this.historyStore.markDirty();

    this._emitStatus(check.id);

    // Уведомления — по переходу статуса сервера целиком (одно на сервер, а не на каждую проверку).
    const nextAggregate = this._aggregateStatus(server);
    const isDown = nextAggregate === 'offline' && prevAggregate !== 'offline';
    const isUp = nextAggregate === 'online' && prevAggregate === 'offline';
    if (isDown || isUp) {
      this.onTransition({
        server: { ...server },
        check: { ...check },
        prevStatus: prevAggregate,
        nextStatus: nextAggregate,
        status: this._serverPayload(server, t)
      });
    }
  }

  /**
   * Приводит рантайм в соответствие с конфигом после добавления/изменения/удаления
   * серверов и проверок или переключения паузы.
   * restart — id серверов или проверок, которые нужно перепроверить немедленно с чистой серией сбоев.
   */
  sync({ restart = [] } = {}) {
    if (!this.started) return;
    const pausedAll = !!this.store.settings.pausedAll;
    const restartSet = new Set(restart);
    let spawnIndex = 0;

    const valid = new Set();
    for (const server of this.store.servers) for (const check of server.checks) valid.add(check.id);

    for (const [checkId, rt] of [...this.runtimes]) {
      if (!valid.has(checkId)) {
        if (rt.timer) clearTimeout(rt.timer);
        rt.timer = null;
        rt.generation++;
        rt.running = false;
        this.runtimes.delete(checkId);
      }
    }

    for (const server of this.store.servers) {
      for (const check of server.checks) {
        const id = check.id;
        const shouldPause = pausedAll || !server.enabled || !check.enabled;
        let rt = this.runtimes.get(id);

        if (!rt) {
          this.historyStore.get(id);
          rt = this._createRuntime(server, check);
          this.runtimes.set(id, rt);
          if (shouldPause) {
            rt.status = 'paused';
          } else {
            rt.status = 'pending';
            this._schedule(id, 50 + spawnIndex * SPAWN_STEP_MS);
            spawnIndex++;
          }
          continue;
        }

        rt.serverId = server.id;

        if (restartSet.has(server.id) || restartSet.has(id)) {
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
            this._schedule(id, 50 + spawnIndex * SPAWN_STEP_MS);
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
          this._schedule(id, 50 + spawnIndex * SPAWN_STEP_MS);
          spawnIndex++;
          continue;
        }

        if (!rt.timer && !rt.running) {
          this._schedule(id, 50 + spawnIndex * SPAWN_STEP_MS);
          spawnIndex++;
        }
      }
    }
  }

  /** Внеочередная проверка всех проверок сервера. */
  refresh(serverId) {
    const server = this.store.getServer(serverId);
    if (!server || !this.started) return false;
    let scheduled = false;
    for (const check of server.checks) {
      const rt = this.runtimes.get(check.id);
      if (!rt || this._isCheckPaused(server, check) || rt.running) continue;
      if (rt.timer) clearTimeout(rt.timer);
      rt.timer = null;
      this._schedule(check.id, 0);
      scheduled = true;
    }
    return scheduled;
  }

  refreshAll() {
    let count = 0;
    let order = 0;
    if (!this.started) return 0;
    for (const server of this.store.servers) {
      for (const check of server.checks) {
        const rt = this.runtimes.get(check.id);
        if (!rt || this._isCheckPaused(server, check) || rt.running) continue;
        if (rt.timer) clearTimeout(rt.timer);
        rt.timer = null;
        this._schedule(check.id, order * 90);
        order++;
        count++;
      }
    }
    return count;
  }

  /** Агрегированный статус сервера: худший среди активных проверок; 'paused', если активных нет. */
  _aggregateStatus(server) {
    let active = false;
    let worst = null;
    for (const check of server.checks) {
      const rt = this.runtimes.get(check.id);
      if (!rt || rt.status === 'paused') continue;
      active = true;
      if (worst === null) worst = rt.status;
      else if ((STATUS_RANK[rt.status] || 0) > (STATUS_RANK[worst] || 0)) worst = rt.status;
    }
    if (!active) return 'paused';
    return worst || 'paused';
  }

  getSummary() {
    const summary = { total: 0, online: 0, offline: 0, degraded: 0, pending: 0, paused: 0 };
    for (const server of this.store.servers) {
      let hasRuntime = false;
      for (const check of server.checks) {
        if (this.runtimes.has(check.id)) { hasRuntime = true; break; }
      }
      if (!hasRuntime) continue;
      summary.total++;
      const st = this._aggregateStatus(server);
      if (hasOwn(summary, st)) summary[st]++;
    }
    return summary;
  }

  /**
   * Сбрасывает локальный список последних проверок после очистки истории.
   * Если передан массив id проверок — только у них, иначе у всех проверок.
   */
  clearRecentActivity(checkIds = null) {
    if (Array.isArray(checkIds)) {
      for (const id of checkIds) {
        const rt = this.runtimes.get(id);
        if (rt) rt.recent = [];
      }
      return;
    }
    for (const rt of this.runtimes.values()) {
      rt.recent = [];
    }
  }

  _checkPayload(server, check, rt, now) {
    const history = this.historyStore.get(check.id);
    const h24 = history.stats(DAY_MS, now);
    const d7 = history.stats(WEEK_MS, now);
    return {
      id: check.id,
      serverId: server.id,
      protocol: check.protocol,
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
      checks24Up: h24.up,
      incidents24: history.incidentsSince(now - DAY_MS, now),
      spark: history.spark(now, SPARK_SLOTS),
      recent: rt.recent.slice().reverse(),
      incidents: history.recentIncidents(INCIDENT_LIMIT)
    };
  }

  /** Статус сервера целиком: агрегированные показатели + подробности по каждой проверке. */
  _serverPayload(server, now = Date.now()) {
    const parts = [];
    for (const check of server.checks) {
      const rt = this.runtimes.get(check.id);
      if (!rt) continue;
      parts.push({ check, rt, st: this._checkPayload(server, check, rt, now) });
    }
    if (!parts.length) return null;

    const status = this._aggregateStatus(server);
    let checking = false;
    let lastCheck = null;
    let lastOk = null;
    let consecutiveFailures = 0;
    let latency = null;
    let failing = null;
    let checks24 = 0;
    let checks24Up = 0;
    let incidents24 = 0;
    let avgWeighted = 0;
    let avgWeight = 0;
    let minMs24 = null;
    let maxMs24 = null;
    let uptime7Sum = 0;
    let uptime7Count = 0;

    for (const part of parts) {
      const c = part.st;
      if (c.checking) checking = true;
      if (c.lastCheck != null && (lastCheck == null || c.lastCheck > lastCheck)) lastCheck = c.lastCheck;
      if (c.lastOk != null && (lastOk == null || c.lastOk > lastOk)) lastOk = c.lastOk;
      if (c.consecutiveFailures > consecutiveFailures) consecutiveFailures = c.consecutiveFailures;
      if (c.latency != null && (latency == null || c.latency > latency)) latency = c.latency;
      checks24 += c.checks24 || 0;
      checks24Up += c.checks24Up || 0;
      incidents24 += c.incidents24 || 0;
      if (c.avgMs24 != null && c.checks24 > 0) {
        avgWeighted += c.avgMs24 * c.checks24;
        avgWeight += c.checks24;
      }
      if (c.minMs24 != null && (minMs24 == null || c.minMs24 < minMs24)) minMs24 = c.minMs24;
      if (c.maxMs24 != null && (maxMs24 == null || c.maxMs24 > maxMs24)) maxMs24 = c.maxMs24;
      if (c.uptime7d != null) {
        uptime7Sum += c.uptime7d;
        uptime7Count++;
      }
      // «Виновник» деградации: сначала ищем offline, затем degraded, затем любую не online-проверку.
      let rank = 0;
      if (c.status === 'offline') rank = 3;
      else if (c.status === 'degraded') rank = 2;
      else if (c.status !== 'online' && c.status !== 'paused') rank = 1;
      if (rank > 0 && (!failing || rank > failing.rank)) failing = { rank, check: part.check, st: c };
    }

    const uptime24 = checks24 > 0 ? checks24Up / checks24 : null;
    const avgMs24 = avgWeight > 0 ? round1(avgWeighted / avgWeight) : null;
    const uptime7d = uptime7Count > 0 ? uptime7Sum / uptime7Count : null;

    // Спарклайн: объединяем проверки по слотам, выравнивая массивы по последнему (самому свежему) слоту.
    const merged = new Array(SPARK_SLOTS).fill(null);
    for (const part of parts) {
      const arr = (part.st.spark || []).slice(-SPARK_SLOTS);
      const offset = SPARK_SLOTS - arr.length;
      for (let j = 0; j < arr.length; j++) {
        const s = arr[j];
        if (!s || !s.total) continue;
        const pos = offset + j;
        if (!merged[pos]) merged[pos] = { t: s.t, total: 0, upWeighted: 0, msWeighted: 0, msWeight: 0 };
        const slot = merged[pos];
        slot.total += s.total;
        // В точках spark от истории хранится доля доступности (uptime), а не число успешных проверок.
        slot.upWeighted += (Number.isFinite(s.uptime) ? s.uptime : 0) * s.total;
        if (s.ms !== null && s.ms !== undefined && Number.isFinite(s.ms)) {
          slot.msWeighted += s.ms * s.total;
          slot.msWeight += s.total;
        }
      }
    }
    const spark = [];
    for (const slot of merged) {
      if (!slot || !slot.total) continue;
      spark.push({
        t: slot.t,
        ms: slot.msWeight > 0 ? round1(slot.msWeighted / slot.msWeight) : null,
        uptime: slot.upWeighted / slot.total,
        total: slot.total
      });
    }

    const recentAll = [];
    for (const part of parts) {
      for (const r of part.rt.recent) {
        recentAll.push({ ...r, checkId: part.check.id });
      }
    }
    recentAll.sort((a, b) => b.t - a.t);
    const recent = recentAll.slice(0, RECENT_LIMIT);

    const incidentsAll = [];
    for (const part of parts) {
      for (const inc of part.st.incidents) {
        incidentsAll.push({ ...inc, checkId: part.check.id });
      }
    }
    incidentsAll.sort((a, b) => b.start - a.start);
    const incidents = incidentsAll.slice(0, INCIDENT_LIMIT);

    return {
      id: server.id,
      status,
      checking,
      latency,
      lastCheck,
      lastOk,
      lastError: failing ? failing.st.lastError : null,
      failingCheckId: failing ? failing.check.id : null,
      consecutiveFailures,
      uptime24,
      uptime7d,
      avgMs24,
      minMs24,
      maxMs24,
      checks24,
      incidents24,
      spark,
      recent,
      incidents,
      checks: parts.map((part) => ({
        ...part.st,
        protocol: part.check.protocol
      }))
    };
  }

  getStatus(serverId) {
    const server = this.store.getServer(serverId);
    if (!server) return null;
    return this._serverPayload(server);
  }

  getCheckStatus(checkId) {
    const found = this.store.findCheck(checkId);
    if (!found) return null;
    const rt = this.runtimes.get(checkId);
    if (!rt) return null;
    return this._checkPayload(found.server, found.check, rt, Date.now());
  }

  getSnapshot() {
    const now = Date.now();
    const statuses = {};
    for (const server of this.store.servers) {
      const payload = this._serverPayload(server, now);
      if (payload) statuses[server.id] = payload;
    }
    return {
      servers: this.store.servers,
      settings: this.store.settings,
      statuses,
      summary: this.getSummary(),
      generatedAt: now
    };
  }

  _emitStatus(checkId) {
    const found = this.store.findCheck(checkId);
    if (!found) return;
    const payload = this._serverPayload(found.server);
    if (payload) this.onStatus(payload, this.getSummary());
  }
}

module.exports = { MonitorService, DAY_MS, WEEK_MS, STATUS_RANK };
