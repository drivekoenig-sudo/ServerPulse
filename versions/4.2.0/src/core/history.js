'use strict';

const fs = require('node:fs');
const { atomicWriteFileSync } = require('./fsutil');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const RANGE_MS = {
  '1h': HOUR,
  '6h': 6 * HOUR,
  '24h': DAY,
  '7d': 7 * DAY
};

const RANGE_POINTS = {
  '1h': 180,
  '6h': 240,
  '24h': 288,
  '7d': 336
};

const RAW_RETENTION_MS = 6 * HOUR;
const BUCKET_MS = 5 * MINUTE;
const BUCKET_RETENTION_MS = 7 * DAY + BUCKET_MS;
const MAX_RAW = 12000;
const MAX_INCIDENTS = 100;

function round1(v) {
  return Math.round(v * 10) / 10;
}

function finiteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function bucketStart(t) {
  return Math.floor(t / BUCKET_MS) * BUCKET_MS;
}

function makeBucket(t) {
  return { t, total: 0, up: 0, msSum: 0, msCount: 0, minMs: null, maxMs: null };
}

function addToBucket(target, source) {
  target.total += source.total;
  target.up += source.up;
  target.msSum += source.msSum;
  target.msCount += source.msCount;
  if (source.minMs !== null && source.minMs !== undefined) {
    target.minMs = target.minMs === null ? source.minMs : Math.min(target.minMs, source.minMs);
  }
  if (source.maxMs !== null && source.maxMs !== undefined) {
    target.maxMs = target.maxMs === null ? source.maxMs : Math.max(target.maxMs, source.maxMs);
  }
}

function aggregatePoints(group) {
  const out = makeBucket(group[0].t);
  let weightedT = 0;
  for (const p of group) {
    addToBucket(out, p);
    weightedT += p.t * p.total;
  }
  out.t = out.total > 0 ? Math.round(weightedT / out.total) : group[0].t;
  return out;
}

function downsample(points, maxPoints) {
  if (points.length <= maxPoints) return points.map((p) => ({ ...p }));
  const chunk = Math.ceil(points.length / maxPoints);
  const out = [];
  for (let i = 0; i < points.length; i += chunk) {
    out.push(aggregatePoints(points.slice(i, i + chunk)));
  }
  return out;
}

function rawToPoint(sample) {
  const ok = !!sample.ok;
  return {
    t: sample.t,
    total: 1,
    up: ok ? 1 : 0,
    msSum: ok ? sample.ms : 0,
    msCount: ok ? 1 : 0,
    minMs: ok ? sample.ms : null,
    maxMs: ok ? sample.ms : null
  };
}

function formatStats(acc) {
  return {
    total: acc.total,
    up: acc.up,
    uptime: acc.total > 0 ? acc.up / acc.total : null,
    avgMs: acc.msCount > 0 ? round1(acc.msSum / acc.msCount) : null,
    minMs: acc.minMs,
    maxMs: acc.maxMs
  };
}

/**
 * История одного сервера.
 * Свежие проверки хранятся как есть (raw, 6 часов), более старые сворачиваются
 * в 5-минутные корзины (buckets) и хранятся 7 дней. Инциденты — до 100 записей.
 */
class ServerHistory {
  constructor() {
    this.raw = [];
    this.buckets = [];
    this.incidents = [];
  }

  addSample(t, ok, ms) {
    const okBool = !!ok;
    const value = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : null;
    this.raw.push({ t, ok: okBool, ms: okBool ? (value === null ? 0 : value) : null });
    if (this.raw.length > MAX_RAW) this.raw.splice(0, this.raw.length - MAX_RAW);
    this.fold(t);
  }

  fold(now) {
    if (!finiteNumber(now)) return;
    const cutoff = now - RAW_RETENTION_MS;
    while (this.raw.length) {
      const bStart = bucketStart(this.raw[0].t);
      if (bStart + BUCKET_MS > cutoff) break;
      let end = 0;
      while (end < this.raw.length && bucketStart(this.raw[end].t) === bStart) end++;
      const chunk = this.raw.splice(0, end);
      const bucket = makeBucket(bStart);
      for (const s of chunk) {
        bucket.total += 1;
        if (s.ok) {
          bucket.up += 1;
          bucket.msSum += s.ms;
          bucket.msCount += 1;
          bucket.minMs = bucket.minMs === null ? s.ms : Math.min(bucket.minMs, s.ms);
          bucket.maxMs = bucket.maxMs === null ? s.ms : Math.max(bucket.maxMs, s.ms);
        }
      }
      this._mergeBucket(bucket);
    }
    const minBucketT = now - BUCKET_RETENTION_MS;
    while (this.buckets.length && this.buckets[0].t < minBucketT) this.buckets.shift();
  }

  _mergeBucket(bucket) {
    let i = this.buckets.length - 1;
    while (i >= 0 && this.buckets[i].t > bucket.t) i--;
    if (i >= 0 && this.buckets[i].t === bucket.t) {
      addToBucket(this.buckets[i], bucket);
    } else {
      this.buckets.splice(i + 1, 0, bucket);
    }
  }

  _pointsForWindow(from, now) {
    const points = [];
    for (const b of this.buckets) {
      if (b.t + BUCKET_MS > from && b.t <= now) points.push({ ...b });
    }
    for (const s of this.raw) {
      if (s.t >= from && s.t <= now) points.push(rawToPoint(s));
    }
    points.sort((a, b) => a.t - b.t);
    return points;
  }

  _accumulate(from, now) {
    const acc = makeBucket(0);
    for (const b of this.buckets) {
      if (b.t + BUCKET_MS > from && b.t <= now) {
        acc.total += b.total;
        acc.up += b.up;
        acc.msSum += b.msSum;
        acc.msCount += b.msCount;
        if (b.minMs !== null && b.minMs !== undefined) acc.minMs = acc.minMs === null ? b.minMs : Math.min(acc.minMs, b.minMs);
        if (b.maxMs !== null && b.maxMs !== undefined) acc.maxMs = acc.maxMs === null ? b.maxMs : Math.max(acc.maxMs, b.maxMs);
      }
    }
    for (const s of this.raw) {
      if (s.t < from || s.t > now) continue;
      acc.total += 1;
      if (s.ok) {
        acc.up += 1;
        acc.msSum += s.ms;
        acc.msCount += 1;
        acc.minMs = acc.minMs === null ? s.ms : Math.min(acc.minMs, s.ms);
        acc.maxMs = acc.maxMs === null ? s.ms : Math.max(acc.maxMs, s.ms);
      }
    }
    return acc;
  }

  stats(windowMs, now) {
    this.fold(now);
    return formatStats(this._accumulate(now - windowMs, now));
  }

  query(rangeKey, now, options = {}) {
    const rangeMs = RANGE_MS[rangeKey];
    if (!rangeMs) throw new Error(`Неизвестный диапазон: ${rangeKey}`);
    this.fold(now);
    const from = now - rangeMs;
    const rawPoints = this._pointsForWindow(from, now);
    const limit = Math.max(1, options.maxPoints || RANGE_POINTS[rangeKey] || 240);
    const points = downsample(rawPoints, limit).map((p) => ({
      t: p.t,
      total: p.total,
      up: p.up,
      uptime: p.total > 0 ? p.up / p.total : 0,
      ms: p.msCount > 0 ? round1(p.msSum / p.msCount) : null,
      minMs: p.minMs,
      maxMs: p.maxMs
    }));
    return { range: rangeKey, from, to: now, points };
  }

  spark(now, count = 24) {
    const points = this.query('1h', now, { maxPoints: count }).points;
    return points.map((p) => ({ t: p.t, ms: p.ms, uptime: p.uptime, total: p.total }));
  }

  rangeInfo(rangeKey, now) {
    const rangeMs = RANGE_MS[rangeKey];
    if (!rangeMs) throw new Error(`Неизвестный диапазон: ${rangeKey}`);
    this.fold(now);
    const from = now - rangeMs;
    return {
      range: rangeKey,
      from,
      to: now,
      stats: formatStats(this._accumulate(from, now)),
      incidents: this.incidentsSince(from, now)
    };
  }

  hasOpenIncident() {
    return this.incidents.some((i) => i.end === null);
  }

  openIncident(t, reason) {
    if (this.hasOpenIncident()) return null;
    const inc = { start: t, end: null, reason: String(reason || 'Нет ответа').slice(0, 140) };
    this.incidents.push(inc);
    this._trimIncidents();
    return inc;
  }

  closeIncident(t) {
    let closed = null;
    for (const inc of this.incidents) {
      if (inc.end === null) {
        inc.end = Math.max(t, inc.start);
        if (!closed) closed = inc;
      }
    }
    return closed;
  }

  incidentsSince(from, now) {
    return this.incidents.filter((inc) => (inc.end === null || inc.end >= from) && inc.start <= now).length;
  }

  recentIncidents(limit = 6) {
    return this.incidents.slice(-limit).reverse().map((i) => ({ ...i }));
  }

  _trimIncidents() {
    let excess = this.incidents.length - MAX_INCIDENTS;
    let i = 0;
    while (excess > 0 && i < this.incidents.length) {
      if (this.incidents[i].end !== null) {
        this.incidents.splice(i, 1);
        excess--;
      } else {
        i++;
      }
    }
    // Если даже активных оказалось больше лимита (битые данные) — режем с начала.
    if (this.incidents.length > MAX_INCIDENTS) {
      this.incidents.splice(0, this.incidents.length - MAX_INCIDENTS);
    }
  }

  toJSON() {
    return { raw: this.raw, buckets: this.buckets, incidents: this.incidents };
  }

  static fromJSON(data) {
    const h = new ServerHistory();
    if (!data || typeof data !== 'object') return h;

    if (Array.isArray(data.raw)) {
      h.raw = data.raw
        .filter((s) => s && finiteNumber(s.t))
        .map((s) => {
          const ok = !!s.ok;
          const ms = ok && finiteNumber(s.ms) ? Math.max(0, Math.round(s.ms)) : (ok ? 0 : null);
          return { t: s.t, ok, ms };
        })
        .sort((a, b) => a.t - b.t)
        .slice(-MAX_RAW);
    }

    if (Array.isArray(data.buckets)) {
      const map = new Map();
      for (const b of data.buckets) {
        if (!b || !finiteNumber(b.t) || !finiteNumber(b.total) || b.total <= 0) continue;
        const normalized = {
          t: bucketStart(b.t),
          total: Math.round(b.total),
          up: Math.min(Math.round(b.total), Math.max(0, Math.round(b.up || 0))),
          msSum: finiteNumber(b.msSum) ? Math.max(0, b.msSum) : 0,
          msCount: Math.max(0, Math.round(b.msCount || 0)),
          minMs: finiteNumber(b.minMs) ? b.minMs : null,
          maxMs: finiteNumber(b.maxMs) ? b.maxMs : null
        };
        if (map.has(normalized.t)) addToBucket(map.get(normalized.t), normalized);
        else map.set(normalized.t, normalized);
      }
      h.buckets = [...map.values()].sort((a, b) => a.t - b.t);
    }

    if (Array.isArray(data.incidents)) {
      h.incidents = data.incidents
        .filter((i) => i && finiteNumber(i.start))
        .map((i) => ({
          start: i.start,
          end: finiteNumber(i.end) ? Math.max(i.end, i.start) : null,
          reason: String(i.reason || 'Нет ответа').slice(0, 140)
        }))
        .sort((a, b) => a.start - b.start)
        .slice(-MAX_INCIDENTS);
    }
    return h;
  }
}

/**
 * Хранилище историй всех серверов с отложенной записью на диск.
 */
class HistoryStore {
  constructor(filePath) {
    this.filePath = filePath || null;
    this.map = new Map();
    this.dirty = false;
  }

  load() {
    if (!this.filePath) return;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const data = JSON.parse(raw);
      if (data && data.servers && typeof data.servers === 'object') {
        for (const [id, value] of Object.entries(data.servers)) {
          this.map.set(id, ServerHistory.fromJSON(value));
        }
      }
    } catch {
      // Нет файла или он повреждён — начинаем с чистой истории.
    }
    this.dirty = false;
  }

  get(id) {
    let h = this.map.get(id);
    if (!h) {
      h = new ServerHistory();
      this.map.set(id, h);
    }
    return h;
  }

  remove(id) {
    if (this.map.delete(id)) this.dirty = true;
  }

  retain(ids) {
    const keep = ids instanceof Set ? ids : new Set(ids);
    let changed = false;
    for (const key of [...this.map.keys()]) {
      if (!keep.has(key)) {
        this.map.delete(key);
        changed = true;
      }
    }
    if (changed) this.dirty = true;
  }

  resetAll(ids) {
    for (const id of ids) this.map.set(id, new ServerHistory());
    this.dirty = true;
  }

  /** Сбрасывает историю одного сервера (проверки, корзины и инциденты). */
  reset(id) {
    if (!id) return;
    this.map.set(id, new ServerHistory());
    this.dirty = true;
  }

  addSample(id, t, ok, ms) {
    this.get(id).addSample(t, ok, ms);
    this.dirty = true;
  }

  markDirty() {
    this.dirty = true;
  }

  saveSync(force = false) {
    if (!this.filePath || (!this.dirty && !force)) return false;
    const servers = {};
    for (const [id, history] of this.map) servers[id] = history.toJSON();
    atomicWriteFileSync(
      this.filePath,
      JSON.stringify({ version: 1, savedAt: Date.now(), servers })
    );
    this.dirty = false;
    return true;
  }
}

module.exports = {
  ServerHistory,
  HistoryStore,
  RANGE_MS,
  RANGE_POINTS,
  RAW_RETENTION_MS,
  BUCKET_MS,
  BUCKET_RETENTION_MS,
  MAX_INCIDENTS
};
