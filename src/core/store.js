'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('./fsutil');
const { normalizeServerInput, MAX_CHECKS_PER_SERVER } = require('./validation');
const { RANGE_MS } = require('./history');
const { DEFAULT_THEME, sanitizeThemeId } = require('./themes');
const { DEFAULT_SOUND, sanitizeSoundId } = require('./sounds');

const CONFIG_VERSION = 1;
const MAX_SERVERS = 50;
const MAX_TOTAL_CHECKS = 100;
const COMPACT_SCALE_MIN = 0.7;
const COMPACT_SCALE_MAX = 1.5;
const COMPACT_MIN_WIDTH = 200;
const COMPACT_MIN_HEIGHT = 120;
const DETACHED_TILE_MAX = 8;
const DETACHED_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const DEFAULT_SETTINGS = Object.freeze({
  alwaysOnTop: false,
  compactMode: false,
  compactScale: 1,
  compactPos: null,
  compactSize: null,
  closeToTray: true,
  startMinimized: false,
  launchAtLogin: false,
  notifications: true,
  soundAlerts: false,
  updateChecks: true,
  dismissedUpdateVersion: null,
  lastUpdateCheckAt: null,
  soundId: DEFAULT_SOUND,
  theme: DEFAULT_THEME,
  pausedAll: false,
  selectedServerId: null,
  detachedTiles: {},
  chartRange: '24h',
  windowBounds: null
});

const BOOL_SETTING_KEYS = [
  'alwaysOnTop', 'compactMode', 'closeToTray', 'startMinimized',
  'launchAtLogin', 'notifications', 'soundAlerts', 'pausedAll', 'updateChecks'
];

const IMPORT_SETTING_KEYS = [
  'alwaysOnTop', 'compactMode', 'compactScale', 'closeToTray', 'startMinimized',
  'notifications', 'soundAlerts', 'soundId', 'theme', 'updateChecks', 'chartRange'
];

function sanitizeBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const width = Number(raw.width);
  const height = Number(raw.height);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  const out = {
    width: Math.round(Math.min(10000, Math.max(480, width))),
    height: Math.round(Math.min(10000, Math.max(480, height)))
  };
  if (Number.isFinite(Number(raw.x)) && Number.isFinite(Number(raw.y))) {
    out.x = Math.round(Number(raw.x));
    out.y = Math.round(Number(raw.y));
  }
  return out;
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function clampCompactScale(value) {
  const num = toFiniteNumber(value);
  if (num === null) return null;
  const clamped = Math.min(COMPACT_SCALE_MAX, Math.max(COMPACT_SCALE_MIN, num));
  return Math.round(clamped * 100) / 100;
}

function sanitizeCompactPos(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = toFiniteNumber(raw.x);
  const y = toFiniteNumber(raw.y);
  if (x === null || y === null) return null;
  return {
    x: Math.round(Math.min(100000, Math.max(-100000, x))),
    y: Math.round(Math.min(100000, Math.max(-100000, y)))
  };
}

function sanitizeCompactSize(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const width = toFiniteNumber(raw.width);
  const height = toFiniteNumber(raw.height);
  if (width === null || height === null) return null;
  return {
    width: Math.round(Math.min(10000, Math.max(COMPACT_MIN_WIDTH, width))),
    height: Math.round(Math.min(10000, Math.max(COMPACT_MIN_HEIGHT, height)))
  };
}

/** Позиции отделённых карточек: { serverId: { x, y } }, не более DETACHED_TILE_MAX. */
function sanitizeDetachedTiles(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, value] of Object.entries(raw)) {
    if (Object.keys(out).length >= DETACHED_TILE_MAX) break;
    if (!DETACHED_ID_RE.test(id) || !value || typeof value !== 'object') continue;
    const x = toFiniteNumber(value.x);
    const y = toFiniteNumber(value.y);
    if (x === null || y === null) continue;
    out[id] = {
      x: Math.round(Math.min(100000, Math.max(-100000, x))),
      y: Math.round(Math.min(100000, Math.max(-100000, y)))
    };
  }
  return out;
}

function sanitizeSettings(raw, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...base };
  for (const key of BOOL_SETTING_KEYS) {
    if (typeof src[key] === 'boolean') out[key] = src[key];
  }
  if (typeof src.chartRange === 'string' && Object.prototype.hasOwnProperty.call(RANGE_MS, src.chartRange)) {
    out.chartRange = src.chartRange;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'theme') && src.theme === sanitizeThemeId(src.theme)) {
    out.theme = src.theme;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'soundId') && src.soundId === sanitizeSoundId(src.soundId)) {
    out.soundId = src.soundId;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'dismissedUpdateVersion')) {
    const raw = src.dismissedUpdateVersion;
    if (raw === null || (typeof raw === 'string' && /^\d+\.\d+\.\d+$/.test(raw))) {
      out.dismissedUpdateVersion = raw;
    }
  }
  if (Object.prototype.hasOwnProperty.call(src, 'lastUpdateCheckAt')) {
    const raw = toFiniteNumber(src.lastUpdateCheckAt);
    if (raw !== null && raw >= 0) out.lastUpdateCheckAt = Math.round(Math.min(raw, 4102444800000));
    else if (src.lastUpdateCheckAt === null) out.lastUpdateCheckAt = null;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'selectedServerId')) {
    if (src.selectedServerId === null || typeof src.selectedServerId === 'string') {
      out.selectedServerId = src.selectedServerId;
    }
  }
  if (Object.prototype.hasOwnProperty.call(src, 'windowBounds')) {
    out.windowBounds = src.windowBounds === null ? null : (sanitizeBounds(src.windowBounds) || base.windowBounds);
  }
  if (Object.prototype.hasOwnProperty.call(src, 'compactScale')) {
    const scale = clampCompactScale(src.compactScale);
    if (scale !== null) out.compactScale = scale;
  }
  if (Object.prototype.hasOwnProperty.call(src, 'compactPos')) {
    out.compactPos = src.compactPos === null ? null : (sanitizeCompactPos(src.compactPos) || base.compactPos || null);
  }
  if (Object.prototype.hasOwnProperty.call(src, 'compactSize')) {
    out.compactSize = src.compactSize === null ? null : (sanitizeCompactSize(src.compactSize) || base.compactSize || null);
  }
  if (src.detachedTiles && typeof src.detachedTiles === 'object' && !Array.isArray(src.detachedTiles)) {
    out.detachedTiles = sanitizeDetachedTiles(src.detachedTiles);
  }
  return out;
}

function newId(prefix = 'srv') {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function defaultServers(now = Date.now()) {
  const createdAt = new Date(now).toISOString();
  // У серверов по умолчанию одна проверка; её id совпадает с id сервера.
  const make = (name, check) => {
    const id = newId('srv');
    return { id, name, enabled: true, checks: [{ id, ...check }], createdAt };
  };
  return [
    make('MikroTik · роутер', {
      protocol: 'tcp', host: '10.10.100.1', port: 80, intervalSec: 10, timeoutMs: 3000, failureThreshold: 2, enabled: true
    }),
    make('Яндекс · ya.ru', {
      protocol: 'http', url: 'https://ya.ru/', expectedStatus: '200-399', intervalSec: 30, timeoutMs: 5000, failureThreshold: 2, enabled: true
    }),
    make('Cloudflare · 1.1.1.1', {
      protocol: 'http', url: 'https://1.1.1.1/', expectedStatus: '200-399', intervalSec: 30, timeoutMs: 5000, failureThreshold: 2, enabled: true
    })
  ];
}

class ConfigStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, 'config.json');
    this.servers = [];
    this.settings = { ...DEFAULT_SETTINGS };
    this.load();
  }

  load() {
    if (!fs.existsSync(this.filePath)) {
      this.servers = defaultServers();
      this.settings = { ...DEFAULT_SETTINGS };
      this.save();
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      // Повреждённый конфиг сохраняем рядом и стартуем с настроек по умолчанию.
      try {
        fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
      } catch { /* ignore */ }
      this.servers = defaultServers();
      this.settings = { ...DEFAULT_SETTINGS };
      this.save();
      return;
    }

    this.servers = this._sanitizeServers(Array.isArray(parsed && parsed.servers) ? parsed.servers : []);
    this.settings = sanitizeSettings(parsed && parsed.settings);
    if (this.settings.selectedServerId && !this.getServer(this.settings.selectedServerId)) {
      this.settings.selectedServerId = null;
    }
    this._pruneDetachedTiles();
  }

  /** Удаляет позиции карточек серверов, которых больше нет в конфиге. */
  _pruneDetachedTiles() {
    const ids = new Set(this.servers.map((s) => s.id));
    const next = {};
    for (const [id, pos] of Object.entries(this.settings.detachedTiles || {})) {
      if (ids.has(id)) next[id] = pos;
    }
    this.settings.detachedTiles = next;
  }

  _sanitizeServers(list) {
    const out = [];
    const usedServerIds = new Set();
    const usedCheckIds = new Set();
    let totalChecks = 0;
    for (const raw of list) {
      if (out.length >= MAX_SERVERS) break;
      if (!raw || typeof raw !== 'object') continue;
      const remaining = MAX_TOTAL_CHECKS - totalChecks;
      if (remaining <= 0) break;
      // Старый формат (без checks[]) — одна проверка на верхнем уровне сервера.
      const legacy = !Array.isArray(raw.checks);
      let input = raw;
      if (!legacy) {
        const limit = Math.min(MAX_CHECKS_PER_SERVER, remaining);
        if (raw.checks.length > limit) input = { ...raw, checks: raw.checks.slice(0, limit) };
      }
      const res = normalizeServerInput(input);
      if (!res.ok) continue;
      let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newId('srv');
      while (usedServerIds.has(id)) id = newId('srv');
      usedServerIds.add(id);

      const checks = [];
      res.value.checks.forEach((chk, index) => {
        let checkId = null;
        if (legacy && index === 0 && !usedCheckIds.has(id)) {
          // Миграция: id проверки = id сервера, чтобы сохранённая история осталась привязанной к ней.
          checkId = id;
        } else if (chk.id && !usedCheckIds.has(chk.id)) {
          checkId = chk.id;
        }
        while (!checkId) {
          const candidate = newId('chk');
          if (!usedCheckIds.has(candidate)) checkId = candidate;
        }
        usedCheckIds.add(checkId);
        const { id: _ignored, ...rest } = chk;
        checks.push({ id: checkId, ...rest });
      });
      totalChecks += checks.length;

      const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
        ? raw.createdAt
        : new Date().toISOString();
      out.push({ id, name: res.value.name, enabled: res.value.enabled, checks, createdAt });
    }
    return out;
  }

  /** Все id проверок всех серверов (ключи в истории мониторинга). */
  allCheckIds() {
    const ids = [];
    for (const server of this.servers) for (const check of server.checks) ids.push(check.id);
    return ids;
  }

  /** Ищет проверку по её id: возвращает { server, check } либо null. */
  findCheck(checkId) {
    if (!checkId) return null;
    for (const server of this.servers) {
      const check = server.checks.find((c) => c.id === checkId);
      if (check) return { server, check };
    }
    return null;
  }

  _totalChecks() {
    let total = 0;
    for (const server of this.servers) total += server.checks.length;
    return total;
  }

  save() {
    atomicWriteFileSync(
      this.filePath,
      JSON.stringify({ version: CONFIG_VERSION, settings: this.settings, servers: this.servers }, null, 2)
    );
  }

  getServer(id) {
    return this.servers.find((s) => s.id === id) || null;
  }

  addServer(input) {
    if (this.servers.length >= MAX_SERVERS) {
      return { ok: false, errors: { _form: `Достигнут лимит — ${MAX_SERVERS} серверов` } };
    }
    const res = normalizeServerInput(input);
    if (!res.ok) return { ok: false, errors: res.errors };
    if (this._totalChecks() + res.value.checks.length > MAX_TOTAL_CHECKS) {
      return { ok: false, errors: { checks: `Достигнут лимит — ${MAX_TOTAL_CHECKS} проверок на все серверы` } };
    }
    let id = newId('srv');
    while (this.getServer(id) || this.findCheck(id)) id = newId('srv');
    const used = new Set(this.allCheckIds());
    const checks = res.value.checks.map((chk) => {
      const { id: _ignored, ...rest } = chk;
      let checkId;
      do { checkId = newId('chk'); } while (checkId === id || used.has(checkId));
      used.add(checkId);
      return { id: checkId, ...rest };
    });
    const server = {
      id,
      name: res.value.name,
      enabled: res.value.enabled,
      checks,
      createdAt: new Date().toISOString()
    };
    this.servers.push(server);
    this.save();
    return { ok: true, server };
  }

  updateServer(id, input) {
    const index = this.servers.findIndex((s) => s.id === id);
    if (index === -1) return { ok: false, errors: { _form: 'Сервер не найден' } };
    const existing = this.servers[index];
    const res = normalizeServerInput(input);
    if (!res.ok) return { ok: false, errors: res.errors };
    if (this._totalChecks() - existing.checks.length + res.value.checks.length > MAX_TOTAL_CHECKS) {
      return { ok: false, errors: { checks: `Достигнут лимит — ${MAX_TOTAL_CHECKS} проверок на все серверы` } };
    }
    // Сохраняем id проверок, которые уже были у сервера (история остаётся привязанной к ним).
    const existingIds = new Set(existing.checks.map((c) => c.id));
    const used = new Set(this.allCheckIds());
    const kept = new Set();
    const checks = res.value.checks.map((chk) => {
      const { id: _ignored, ...rest } = chk;
      let checkId = chk.id && existingIds.has(chk.id) && !kept.has(chk.id) ? chk.id : null;
      if (!checkId) {
        do { checkId = newId('chk'); } while (checkId === existing.id || used.has(checkId) || kept.has(checkId));
      }
      kept.add(checkId);
      used.add(checkId);
      return { id: checkId, ...rest };
    });
    const server = {
      id: existing.id,
      name: res.value.name,
      enabled: res.value.enabled,
      checks,
      createdAt: existing.createdAt
    };
    this.servers[index] = server;
    this.save();
    const removedCheckIds = existing.checks.filter((c) => !kept.has(c.id)).map((c) => c.id);
    return { ok: true, server, removedCheckIds };
  }

  deleteServer(id) {
    const before = this.servers.length;
    this.servers = this.servers.filter((s) => s.id !== id);
    if (this.servers.length === before) return false;
    if (this.settings.selectedServerId === id) this.settings.selectedServerId = null;
    if (this.settings.detachedTiles && this.settings.detachedTiles[id]) {
      const next = { ...this.settings.detachedTiles };
      delete next[id];
      this.settings.detachedTiles = next;
    }
    this.save();
    return true;
  }

  setServerEnabled(id, enabled) {
    const index = this.servers.findIndex((s) => s.id === id);
    if (index === -1) return null;
    const server = { ...this.servers[index], enabled: !!enabled };
    this.servers[index] = server;
    this.save();
    return server;
  }

  /**
   * Перемещает сервер на позицию toIndex (0 — начало списка, length-1 — конец).
   * Порядок серверов в массиве и есть порядок отображения в списке; он сохраняется в config.json.
   */
  moveServer(id, toIndex) {
    const from = this.servers.findIndex((s) => s.id === id);
    if (from === -1) return { ok: false, error: 'Сервер не найден' };
    const raw = Number(toIndex);
    if (!Number.isFinite(raw)) return { ok: false, error: 'Некорректная позиция' };
    const target = Math.min(Math.max(Math.trunc(raw), 0), this.servers.length - 1);
    if (target === from) return { ok: true, moved: false, index: from, from };
    const [server] = this.servers.splice(from, 1);
    this.servers.splice(target, 0, server);
    this.save();
    return { ok: true, moved: true, index: target, from };
  }

  updateSettings(patch, options = {}) {
    this.settings = sanitizeSettings(patch, this.settings);
    if (this.settings.selectedServerId && !this.getServer(this.settings.selectedServerId)) {
      this.settings.selectedServerId = null;
    }
    if (options.save !== false) this.save();
    return this.settings;
  }

  exportConfig(appVersion = '') {
    const settings = {};
    for (const key of IMPORT_SETTING_KEYS) settings[key] = this.settings[key];
    // В экспорте первая проверка дублируется на верхнем уровне — такие файлы смогут
    // прочитать и старые версии ServerPulse (они увидят один сервер с одной проверкой).
    const legacyKeys = ['protocol', 'host', 'port', 'url', 'expectedStatus', 'intervalSec', 'timeoutMs', 'failureThreshold'];
    const servers = this.servers.map((server) => {
      const primary = server.checks[0] || {};
      const out = { id: server.id, name: server.name, enabled: server.enabled, createdAt: server.createdAt };
      for (const key of legacyKeys) {
        if (primary[key] !== undefined) out[key] = primary[key];
      }
      out.checks = server.checks.map((check) => ({ ...check }));
      return out;
    });
    return {
      format: 'serverpulse-config',
      version: 2,
      appVersion,
      exportedAt: new Date().toISOString(),
      settings,
      servers
    };
  }

  importConfig(data) {
    if (!data || typeof data !== 'object' || !Array.isArray(data.servers)) {
      throw new Error('Файл не похож на конфигурацию ServerPulse: нет списка серверов');
    }
    if (data.servers.length > MAX_SERVERS) {
      throw new Error(`В файле больше ${MAX_SERVERS} серверов — это превышает допустимый лимит`);
    }
    const normalized = [];
    const errors = [];
    let totalChecks = 0;
    data.servers.forEach((raw, index) => {
      const res = normalizeServerInput(raw);
      if (!res.ok) {
        const first = Object.values(res.errors)[0] || 'некорректные данные';
        errors.push(`Сервер №${index + 1}${raw && raw.name ? ` («${String(raw.name).slice(0, 30)}»)` : ''}: ${first}`);
      } else {
        totalChecks += res.value.checks.length;
        const createdAt = raw && typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
          ? raw.createdAt
          : new Date().toISOString();
        const serverId = newId('srv');
        const checks = res.value.checks.map((chk) => {
          const { id: _ignored, ...rest } = chk;
          let checkId;
          do { checkId = newId('chk'); } while (checkId === serverId);
          return { id: checkId, ...rest };
        });
        normalized.push({ id: serverId, name: res.value.name, enabled: res.value.enabled, checks, createdAt });
      }
    });
    if (errors.length) {
      const shown = errors.slice(0, 3).join('; ');
      throw new Error(errors.length > 3 ? `${shown} и ещё ${errors.length - 3}` : shown);
    }
    if (totalChecks > MAX_TOTAL_CHECKS) {
      throw new Error(`В файле больше ${MAX_TOTAL_CHECKS} проверок — это превышает допустимый лимит`);
    }

    const imported = {};
    if (data.settings && typeof data.settings === 'object') {
      for (const key of IMPORT_SETTING_KEYS) {
        if (Object.prototype.hasOwnProperty.call(data.settings, key)) imported[key] = data.settings[key];
      }
    }
    const nextSettings = sanitizeSettings(imported, {
      ...this.settings,
      pausedAll: false,
      selectedServerId: null
    });
    nextSettings.pausedAll = false;
    nextSettings.selectedServerId = null;

    this.servers = normalized;
    this.settings = nextSettings;
    this._pruneDetachedTiles();
    this.save();
    return { serversCount: normalized.length, settings: this.settings };
  }
}

module.exports = {
  ConfigStore,
  DEFAULT_SETTINGS,
  CONFIG_VERSION,
  MAX_SERVERS,
  MAX_TOTAL_CHECKS,
  MAX_CHECKS_PER_SERVER,
  COMPACT_SCALE_MIN,
  COMPACT_SCALE_MAX,
  COMPACT_MIN_WIDTH,
  COMPACT_MIN_HEIGHT,
  DETACHED_TILE_MAX,
  sanitizeDetachedTiles,
  IMPORT_SETTING_KEYS,
  sanitizeSettings,
  sanitizeBounds,
  sanitizeCompactPos,
  sanitizeCompactSize,
  defaultServers
};