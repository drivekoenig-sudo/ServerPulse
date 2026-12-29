'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore } = require('../src/core/store');
const { HistoryStore } = require('../src/core/history');
const { MonitorService } = require('../src/core/monitor');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2500, label = 'условие') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error(`Не дождались: ${label}`);
}

function makeStoreWithServer(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serverpulse-mon-'));
  const store = new ConfigStore(dir);
  for (const s of [...store.servers]) store.deleteServer(s.id);
  const added = store.addServer({
    name: 'Тест',
    protocol: 'tcp',
    host: '127.0.0.1',
    port: 80,
    intervalSec: 2,
    timeoutMs: 500,
    failureThreshold: 2,
    enabled: true,
    ...overrides
  });
  assert.equal(added.ok, true);
  // Для теста ускоряем интервал (валидация формы требует минимум 2 с).
  store.servers[0].intervalSec = 0.02;
  return { dir, store, server: store.servers[0] };
}

test('Monitor: переходы online → degraded → offline → online, инциденты и уведомления', async () => {
  const { dir, store, server } = makeStoreWithServer();
  const historyStore = new HistoryStore(null);
  const results = [
    { ok: true, latencyMs: 12, error: null, detail: 'TCP подключён' },
    { ok: false, latencyMs: null, error: 'Таймаут 500 мс', detail: '' },
    { ok: false, latencyMs: null, error: 'Таймаут 500 мс', detail: '' },
    { ok: true, latencyMs: 8, error: null, detail: 'TCP подключён' }
  ];
  let calls = 0;
  const checker = async () => {
    calls++;
    return results.shift() || { ok: true, latencyMs: 5, error: null, detail: 'ok' };
  };
  const transitions = [];
  let snapshots = 0;
  const monitor = new MonitorService({
    store, historyStore, checker,
    onSnapshot: () => { snapshots++; },
    onTransition: (e) => transitions.push({ id: e.server.id, prev: e.prevStatus, next: e.nextStatus, error: e.status.lastError })
  });
  monitor.start();
  assert.equal(snapshots, 1);
  assert.equal(monitor.getSnapshot().statuses[server.id].status, 'pending');

  await waitFor(() => monitor.getStatus(server.id).status === 'online', 2000, 'online');
  const online = monitor.getStatus(server.id);
  assert.equal(online.latency, 12);
  assert.equal(online.recent[0].detail, 'TCP подключён');
  assert.equal(online.uptime24, 1);

  await waitFor(() => monitor.getStatus(server.id).status === 'degraded', 2000, 'degraded');
  const degraded = monitor.getStatus(server.id);
  assert.equal(degraded.latency, null);
  assert.equal(degraded.lastError, 'Таймаут 500 мс');
  assert.equal(degraded.consecutiveFailures, 1);
  assert.equal(degraded.incidents.length, 0);

  await waitFor(() => monitor.getStatus(server.id).status === 'offline', 2000, 'offline');
  const offline = monitor.getStatus(server.id);
  assert.equal(offline.consecutiveFailures, 2);
  assert.equal(offline.incidents.length, 1);
  assert.equal(offline.incidents[0].end, null);
  assert.equal(offline.incidents24, 1);
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].next, 'offline');
  assert.equal(transitions[0].error, 'Таймаут 500 мс');

  await waitFor(() => monitor.getStatus(server.id).status === 'online' && !historyStore.get(server.id).hasOpenIncident(), 2000, 'recovery');
  const recovered = monitor.getStatus(server.id);
  assert.equal(recovered.latency, 8);
  assert.equal(recovered.incidents[0].end !== null, true);
  assert.equal(transitions.length, 2);
  assert.equal(transitions[1].prev, 'offline');
  assert.equal(transitions[1].next, 'online');
  assert.ok(recovered.uptime24 > 0 && recovered.uptime24 < 1);
  assert.ok(recovered.avgMs24 > 0);
  assert.ok(recovered.checks24 >= 4);
  assert.ok(recovered.spark.length > 0);
  assert.ok(calls >= 4);

  monitor.stop();
  const callsAtStop = calls;
  await sleep(80);
  assert.equal(calls, callsAtStop, 'после stop() проверки не выполняются');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Monitor: пауза всех, пауза сервера, sync и удаление', async () => {
  const { dir, store, server } = makeStoreWithServer();
  const historyStore = new HistoryStore(null);
  const checker = async () => ({ ok: true, latencyMs: 7, error: null, detail: 'ok' });
  const monitor = new MonitorService({ store, historyStore, checker });
  monitor.start();
  await waitFor(() => monitor.getStatus(server.id).status === 'online', 2000, 'первая проверка');
  assert.equal(monitor.getSummary().online, 1);

  // Пауза всех.
  store.updateSettings({ pausedAll: true });
  monitor.sync();
  assert.equal(monitor.getStatus(server.id).status, 'paused');
  assert.equal(monitor.getSummary().paused, 1);
  const checkTime = monitor.getStatus(server.id).lastCheck;
  await sleep(80);
  assert.equal(monitor.getStatus(server.id).lastCheck, checkTime, 'на паузе проверки не идут');
  // Ручная проверка на паузе игнорируется.
  assert.equal(monitor.refresh(server.id), false);

  // Снятие паузы — сервер возвращается к работе.
  store.updateSettings({ pausedAll: false });
  monitor.sync();
  await waitFor(() => monitor.getStatus(server.id).status === 'online' && monitor.getStatus(server.id).lastCheck !== checkTime, 2000, 'возобновление');

  // Пауза одного сервера.
  store.setServerEnabled(server.id, false);
  monitor.sync();
  assert.equal(monitor.getStatus(server.id).status, 'paused');
  store.setServerEnabled(server.id, true);
  monitor.sync();
  await waitFor(() => monitor.getStatus(server.id).status === 'online', 2000, 'включение сервера');

  // Добавление второго сервера и sync.
  const second = store.addServer({
    name: 'Второй', protocol: 'http', url: 'http://127.0.0.1:9/', expectedStatus: '200-399',
    intervalSec: 2, timeoutMs: 500, failureThreshold: 1, enabled: true
  });
  assert.equal(second.ok, true);
  store.servers[1].intervalSec = 0.02;
  monitor.sync();
  await waitFor(() => monitor.getSnapshot().statuses[second.server.id]?.status === 'online', 2000, 'второй сервер');
  assert.equal(monitor.getSummary().total, 2);
  assert.equal(monitor.getSummary().online, 2);

  // Перезапуск конфигурации сервера сбрасывает статус в pending и сразу проверяет.
  monitor.sync({ restart: [server.id] });
  assert.equal(monitor.getStatus(server.id).status, 'pending');
  await waitFor(() => monitor.getStatus(server.id).status === 'online', 2000, 'после restart');

  // Удаление.
  store.deleteServer(server.id);
  historyStore.remove(server.id);
  monitor.sync();
  assert.equal(monitor.getStatus(server.id), null);
  assert.equal(monitor.getSummary().total, 1);
  monitor.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Monitor: синхронная ошибка проверки не роняет сервис', async () => {
  const { dir, store, server } = makeStoreWithServer();
  const historyStore = new HistoryStore(null);
  let first = true;
  const checker = async () => {
    if (first) { first = false; throw new Error('boom'); }
    return { ok: true, latencyMs: 3, error: null, detail: 'ok' };
  };
  const monitor = new MonitorService({ store, historyStore, checker });
  monitor.start();
  await waitFor(() => monitor.getStatus(server.id).status === 'degraded', 2000, 'ошибка учтена');
  assert.match(monitor.getStatus(server.id).lastError, /Внутренняя ошибка/);
  await waitFor(() => monitor.getStatus(server.id).status === 'online', 2000, 'восстановление');
  monitor.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Monitor: refreshAll запускает проверку вручную', async () => {
  const { dir, store, server } = makeStoreWithServer();
  const historyStore = new HistoryStore(null);
  let calls = 0;
  const checker = async () => { calls++; return { ok: true, latencyMs: 4, error: null, detail: 'ok' }; };
  const monitor = new MonitorService({ store, historyStore, checker });
  monitor.start();
  await waitFor(() => monitor.getStatus(server.id).status === 'online', 2000, 'первая проверка');
  const before = calls;
  assert.equal(monitor.refreshAll(), 1);
  await waitFor(() => calls > before, 1000, 'ручная проверка');
  monitor.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Monitor: clearRecentActivity очищает последние проверки, не трогая статистику', async () => {
  const { dir, store, server } = makeStoreWithServer();
  const historyStore = new HistoryStore(null);
  const checker = async () => ({ ok: true, latencyMs: 6, error: null, detail: 'ok' });
  const monitor = new MonitorService({ store, historyStore, checker });
  monitor.start();
  await waitFor(() => monitor.getStatus(server.id).status === 'online', 2000, 'первая проверка');
  assert.ok(monitor.getStatus(server.id).recent.length >= 1);

  monitor.clearRecentActivity();
  const after = monitor.getStatus(server.id);
  assert.deepEqual(after.recent, []);
  assert.equal(after.status, 'online');
  assert.ok(after.checks24 >= 1, 'история проверок сохраняется');
  assert.ok(historyStore.get(server.id).stats(86400000).total >= 1);

  monitor.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
