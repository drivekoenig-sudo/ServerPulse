'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ServerHistory, HistoryStore, BUCKET_MS, RAW_RETENTION_MS, MAX_INCIDENTS
} = require('../src/core/history');

const BASE = Math.floor(1_700_000_000_000 / BUCKET_MS) * BUCKET_MS;

test('сворачивание сырых проверок в 5-минутные корзины', () => {
  const h = new ServerHistory();
  h.addSample(BASE + 1000, true, 10);
  h.addSample(BASE + 2000, false, null);
  h.addSample(BASE + 3000, true, 20);
  assert.equal(h.raw.length, 3);
  assert.equal(h.buckets.length, 0);

  // Сдвигаем время так, чтобы корзина полностью вышла за 6-часовое окно.
  const now = BASE + BUCKET_MS + RAW_RETENTION_MS + 1000;
  h.fold(now);
  assert.equal(h.raw.length, 0);
  assert.equal(h.buckets.length, 1);
  const b = h.buckets[0];
  assert.equal(b.t, BASE);
  assert.equal(b.total, 3);
  assert.equal(b.up, 2);
  assert.equal(b.msSum, 30);
  assert.equal(b.msCount, 2);
  assert.equal(b.minMs, 10);
  assert.equal(b.maxMs, 20);

  // Повторный fold не дублирует данные.
  h.fold(now + 1000);
  assert.equal(h.buckets.length, 1);
});

test('query, stats и rangeInfo объединяют корзины и свежие проверки', () => {
  const h = new ServerHistory();
  h.addSample(BASE + 1000, true, 10);
  h.addSample(BASE + 2000, true, 20);
  h.addSample(BASE + 3000, false, null);

  const foldTime = BASE + BUCKET_MS + RAW_RETENTION_MS + 1000;
  h.fold(foldTime);

  // Свежая проверка в пределах 24 часов от foldTime.
  const fresh = foldTime - 60_000;
  h.addSample(fresh, true, 40);

  const now = foldTime + 5 * 60_000;
  const q = h.query('24h', now);
  assert.equal(q.points.length, 2);
  const old = q.points.find((p) => p.total === 3);
  assert.ok(old);
  assert.equal(old.uptime, 2 / 3);
  assert.equal(old.ms, 15);
  assert.equal(old.minMs, 10);
  assert.equal(old.maxMs, 20);
  const recent = q.points.find((p) => p.total === 1);
  assert.equal(recent.uptime, 1);
  assert.equal(recent.ms, 40);

  const stats = h.stats(24 * 60 * 60 * 1000, now);
  assert.equal(stats.total, 4);
  assert.equal(stats.up, 3);
  assert.equal(stats.uptime, 0.75);
  assert.equal(stats.avgMs, 23.3); // (10 + 20 + 40) / 3
  assert.equal(stats.minMs, 10);
  assert.equal(stats.maxMs, 40);

  const info = h.rangeInfo('24h', now);
  assert.equal(info.stats.total, 4);
  assert.equal(info.range, '24h');
  assert.equal(info.to, now);

  // За пределами 7 дней корзина удаляется.
  h.fold(now + 8 * 24 * 60 * 60 * 1000);
  assert.equal(h.buckets.length, 0);
});

test('downsample ограничивает число точек и сохраняет суммарные показатели', () => {
  const h = new ServerHistory();
  const now = BASE + 60 * 60 * 1000;
  for (let i = 0; i < 600; i++) {
    h.addSample(now - 600_000 + i * 1000, i % 10 !== 0, 10 + (i % 20));
  }
  const q = h.query('1h', now, { maxPoints: 40 });
  assert.ok(q.points.length <= 40);
  assert.ok(q.points.length >= 39);
  const total = q.points.reduce((sum, p) => sum + p.total, 0);
  assert.equal(total, 600);
  const up = q.points.reduce((sum, p) => sum + p.up, 0);
  assert.equal(up, 540);
});

test('sparkline: не больше заданного числа точек', () => {
  const h = new ServerHistory();
  const now = BASE + 2 * 60 * 60 * 1000;
  for (let i = 0; i < 100; i++) h.addSample(now - 100_000 + i * 1000, true, 20);
  const spark = h.spark(now, 24);
  assert.ok(spark.length > 0 && spark.length <= 24);
  assert.equal(spark.every((p) => p.uptime === 1 && p.ms === 20), true);
  assert.equal(new ServerHistory().spark(now, 24).length, 0);
});

test('инциденты: открытие, закрытие, подсчёт и лимит', () => {
  const h = new ServerHistory();
  const t = BASE;
  assert.equal(h.hasOpenIncident(), false);
  const inc = h.openIncident(t, 'Таймаут 3000 мс');
  assert.ok(inc);
  assert.equal(h.hasOpenIncident(), true);
  assert.equal(h.openIncident(t + 1000, 'Повтор'), null);
  assert.equal(h.incidentsSince(t - 10_000, t + 5000), 1);

  const closed = h.closeIncident(t + 60_000);
  assert.equal(closed.end, t + 60_000);
  assert.equal(h.hasOpenIncident(), false);
  assert.equal(h.closeIncident(t + 90_000), null);
  assert.equal(h.incidentsSince(t + 61_000, t + 120_000), 0);
  assert.equal(h.incidentsSince(t + 30_000, t + 120_000), 1);

  for (let i = 0; i < MAX_INCIDENTS + 10; i++) {
    const start = t + 100_000 + i * 10_000;
    h.openIncident(start, `Сбой ${i}`);
    h.closeIncident(start + 5000);
  }
  assert.equal(h.incidents.length, MAX_INCIDENTS);
  assert.equal(h.recentIncidents(3).length, 3);
  assert.equal(h.recentIncidents(1)[0].reason, `Сбой ${MAX_INCIDENTS + 9}`);
});

test('сериализация и HistoryStore: сохранение и загрузка', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serverpulse-hist-'));
  const file = path.join(dir, 'history.json');
  const store = new HistoryStore(file);
  store.load();
  store.addSample('s1', BASE + 1000, true, 15);
  store.addSample('s2', BASE + 2000, false, null);
  store.get('s2').openIncident(BASE + 2000, 'Таймаут');
  assert.equal(store.saveSync(), true);
  assert.equal(store.dirty, false);
  assert.equal(store.saveSync(), false);
  assert.ok(fs.existsSync(file));

  const loaded = new HistoryStore(file);
  loaded.load();
  assert.equal(loaded.get('s1').raw.length, 1);
  assert.equal(loaded.get('s1').raw[0].ms, 15);
  assert.equal(loaded.get('s2').raw[0].ok, false);
  assert.equal(loaded.get('s2').hasOpenIncident(), true);
  assert.equal(loaded.get('unknown').raw.length, 0);

  loaded.remove('s1');
  assert.equal(loaded.saveSync(), true);
  const loaded2 = new HistoryStore(file);
  loaded2.load();
  assert.equal(loaded2.map.has('s1'), false);
  assert.equal(loaded2.map.has('s2'), true);

  // Битый JSON не должен ронять загрузку.
  fs.writeFileSync(file, '{broken');
  const broken = new HistoryStore(file);
  assert.doesNotThrow(() => broken.load());
  assert.equal(broken.map.size, 0);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('HistoryStore: reset сбрасывает историю только выбранного сервера', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serverpulse-hist-'));
  const file = path.join(dir, 'history.json');
  const store = new HistoryStore(file);
  store.addSample('s1', BASE + 1000, true, 15);
  store.addSample('s1', BASE + 2000, false, null);
  store.get('s1').openIncident(BASE + 2000, 'Таймаут');
  store.addSample('s2', BASE + 3000, true, 20);
  assert.equal(store.saveSync(), true);
  assert.equal(store.dirty, false);

  store.reset('s1');
  assert.equal(store.dirty, true);
  const h1 = store.get('s1');
  assert.equal(h1.raw.length, 0);
  assert.equal(h1.buckets.length, 0);
  assert.equal(h1.incidents.length, 0);
  assert.equal(h1.hasOpenIncident(), false);
  // Второй сервер не затронут.
  assert.equal(store.get('s2').raw.length, 1);
  assert.equal(store.get('s2').raw[0].ms, 20);

  assert.equal(store.saveSync(), true);
  const loaded = new HistoryStore(file);
  loaded.load();
  assert.equal(loaded.get('s1').raw.length, 0);
  assert.equal(loaded.get('s1').incidents.length, 0);
  assert.equal(loaded.get('s2').raw.length, 1);
  assert.equal(loaded.get('s2').raw[0].ms, 20);

  // Сброс всех серверов очищает оба.
  loaded.addSample('s1', BASE + 4000, true, 5);
  loaded.resetAll(['s1', 's2']);
  assert.equal(loaded.get('s1').raw.length, 0);
  assert.equal(loaded.get('s2').raw.length, 0);

  // Пустой идентификатор игнорируется.
  loaded.addSample('s2', BASE + 5000, true, 7);
  loaded.reset('');
  assert.equal(loaded.get('s2').raw.length, 1);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('fromJSON отбрасывает мусор и сливает дубли корзин', () => {
  const h = ServerHistory.fromJSON({
    raw: [{ t: 10, ok: true, ms: 5 }, null, { t: 'x' }, { t: 5, ok: false, ms: 99 }],
    buckets: [
      { t: BASE + 1, total: 2, up: 1, msSum: 10, msCount: 1, minMs: 10, maxMs: 10 },
      { t: BASE + 2, total: 3, up: 3, msSum: 30, msCount: 3, minMs: 5, maxMs: 15 },
      { t: 'bad', total: 1 }
    ],
    incidents: [{ start: 100, end: 50, reason: 'x' }, { start: 200, end: null, reason: 'y' }, null]
  });
  assert.equal(h.raw.length, 2);
  assert.equal(h.raw[0].t, 5);
  assert.equal(h.raw[1].ok, true);
  assert.equal(h.buckets.length, 1);
  assert.equal(h.buckets[0].t, BASE);
  assert.equal(h.buckets[0].total, 5);
  assert.equal(h.buckets[0].up, 4);
  assert.equal(h.buckets[0].msSum, 40);
  assert.equal(h.buckets[0].minMs, 5);
  assert.equal(h.buckets[0].maxMs, 15);
  assert.equal(h.incidents[0].end, 100);
  assert.equal(h.incidents[1].end, null);
});
