'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { atomicWriteFileSync } = require('./fsutil');
const { normalizeServerInput } = require('./validation');
const { RANGE_MS } = require('./history');

const CONFIG_VERSION = 1;
const MAX_SERVERS = 50;
const COMPACT_SCALE_MIN = 0.7;
const COMPACT_SCALE_MAX = 1.5;
const COMPACT_MIN_WIDTH = 200;
const COMPACT_MIN_HEIGHT = 120;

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
  pausedAll: false,
  selectedServerId: null,
  chartRange: '24h',
  windowBounds: null
});

const BOOL_SETTING_KEYS = [
  'alwaysOnTop', 'compactMode', 'closeToTray', 'startMinimized',
  'launchAtLogin', 'notifications', 'soundAlerts', 'pausedAll'
];

const IMPORT_SETTING_KEYS = [
  'alwaysOnTop', 'compactMode', 'compactScale', 'closeToTray', 'startMinimized',
  'notifications', 'soundAlerts', 'chartRange'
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

function sanitizeSettings(raw, base = DEFAULT_SETTINGS) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...base };
  for (const key of BOOL_SETTING_KEYS) {
    if (typeof src[key] === 'boolean') out[key] = src[key];
  }
  if (typeof src.chartRange === 'string' && Object.prototype.hasOwnProperty.call(RANGE_MS, src.chartRange)) {
    out.chartRange = src.chartRange;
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
  return out;
}

function newId() {
  return `srv_${crypto.randomBytes(5).toString('hex')}`;
}

function defaultServers(now = Date.now()) {
  const createdAt = new Date(now).toISOString();
  return [
    {
      id: newId(),
      name: 'MikroTik · роутер',
      protocol: 'tcp',
      host: '10.10.100.1',
      port: 80,
      intervalSec: 10,
      timeoutMs: 3000,
      failureThreshold: 2,
      enabled: true,
      createdAt
    },
    {
      id: newId(),
      name: 'Яндекс · ya.ru',
      protocol: 'http',
      url: 'https://ya.ru/',
      expectedStatus: '200-399',
      intervalSec: 30,
      timeoutMs: 5000,
      failureThreshold: 2,
      enabled: true,
      createdAt
    },
    {
      id: newId(),
      name: 'Cloudflare · 1.1.1.1',
      protocol: 'http',
      url: 'https://1.1.1.1/',
      expectedStatus: '200-399',
      intervalSec: 30,
      timeoutMs: 5000,
      failureThreshold: 2,
      enabled: true,
      createdAt
    }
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
  }

  _sanitizeServers(list) {
    const out = [];
    const usedIds = new Set();
    for (const raw of list) {
      if (out.length >= MAX_SERVERS) break;
      if (!raw || typeof raw !== 'object') continue;
      const res = normalizeServerInput(raw);
      if (!res.ok) continue;
      let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : newId();
      while (usedIds.has(id)) id = newId();
      usedIds.add(id);
      const createdAt = typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
        ? raw.createdAt
        : new Date().toISOString();
      out.push({ id, ...res.value, createdAt });
    }
    return out;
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
    let id = newId();
    while (this.getServer(id)) id = newId();
    const server = { id, ...res.value, createdAt: new Date().toISOString() };
    this.servers.push(server);
    this.save();
    return { ok: true, server };
  }

  updateServer(id, input) {
    const index = this.servers.findIndex((s) => s.id === id);
    if (index === -1) return { ok: false, errors: { _form: 'Сервер не найден' } };
    const res = normalizeServerInput(input);
    if (!res.ok) return { ok: false, errors: res.errors };
    const existing = this.servers[index];
    const server = { id: existing.id, ...res.value, createdAt: existing.createdAt };
    this.servers[index] = server;
    this.save();
    return { ok: true, server };
  }

  deleteServer(id) {
    const before = this.servers.length;
    this.servers = this.servers.filter((s) => s.id !== id);
    if (this.servers.length === before) return false;
    if (this.settings.selectedServerId === id) this.settings.selectedServerId = null;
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
    return {
      format: 'serverpulse-config',
      version: 1,
      appVersion,
      exportedAt: new Date().toISOString(),
      settings,
      servers: this.servers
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
    data.servers.forEach((raw, index) => {
      const res = normalizeServerInput(raw);
      if (!res.ok) {
        const first = Object.values(res.errors)[0] || 'некорректные данные';
        errors.push(`Сервер №${index + 1}${raw && raw.name ? ` («${String(raw.name).slice(0, 30)}»)` : ''}: ${first}`);
      } else {
        const createdAt = raw && typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
          ? raw.createdAt
          : new Date().toISOString();
        normalized.push({ id: newId(), ...res.value, createdAt });
      }
    });
    if (errors.length) {
      const shown = errors.slice(0, 3).join('; ');
      throw new Error(errors.length > 3 ? `${shown} и ещё ${errors.length - 3}` : shown);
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
    this.save();
    return { serversCount: normalized.length, settings: this.settings };
  }
}

module.exports = {
  ConfigStore,
  DEFAULT_SETTINGS,
  CONFIG_VERSION,
  MAX_SERVERS,
  COMPACT_SCALE_MIN,
  COMPACT_SCALE_MAX,
  COMPACT_MIN_WIDTH,
  COMPACT_MIN_HEIGHT,
  IMPORT_SETTING_KEYS,
  sanitizeSettings,
  sanitizeBounds,
  sanitizeCompactPos,
  sanitizeCompactSize,
  defaultServers
};
