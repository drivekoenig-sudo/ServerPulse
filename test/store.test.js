'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeServerInput, normalizeCheckInput, normalizeHost, normalizeUrl, MAX_CHECKS_PER_SERVER } = require('../src/core/validation');
const { ConfigStore, DEFAULT_SETTINGS, MAX_TOTAL_CHECKS } = require('../src/core/store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'serverpulse-store-'));
}

const validTcp = {
  name: '  Роутер   MikroTik ',
  protocol: 'tcp',
  host: '10.10.100.1',
  port: '80',
  intervalSec: '10',
  timeoutMs: '3000',
  failureThreshold: '2',
  enabled: true
};

const multiServer = {
  name: '  Офисный   сервер ',
  enabled: true,
  checks: [
    { protocol: 'tcp', host: '10.10.100.1', port: '80', intervalSec: '10', timeoutMs: '3000', failureThreshold: '2', enabled: true },
    { protocol: 'http', url: 'example.org/health', expectedStatus: '200-299, 403', intervalSec: 30, timeoutMs: 5000, failureThreshold: 3, enabled: true },
    { protocol: 'icmp', host: '1.1.1.1', intervalSec: '20', timeoutMs: '2000', failureThreshold: '1', enabled: false }
  ]
};

test('normalizeHost: IP, IPv6, имена и ошибки', () => {
  assert.deepEqual(normalizeHost('10.10.100.1'), { ok: true, value: '10.10.100.1' });
  assert.deepEqual(normalizeHost(' [::1] '), { ok: true, value: '::1' });
  assert.deepEqual(normalizeHost('Example.COM'), { ok: true, value: 'Example.COM' });
  assert.equal(normalizeHost('').ok, false);
  assert.equal(normalizeHost('http://example.com').ok, false);
  assert.equal(normalizeHost('host:80').ok, false);
  assert.equal(normalizeHost('bad host').ok, false);
});

test('normalizeUrl: схема по умолчанию, нормализация и запреты', () => {
  assert.deepEqual(normalizeUrl('example.com/health'), { ok: true, value: 'https://example.com/health' });
  assert.deepEqual(normalizeUrl('http://127.0.0.1:8080/a?b=1#frag'), { ok: true, value: 'http://127.0.0.1:8080/a?b=1' });
  assert.equal(normalizeUrl('').ok, false);
  assert.equal(normalizeUrl('ftp://example.com').ok, false);
  assert.equal(normalizeUrl('https://user:pass@example.com').ok, false);
  assert.equal(normalizeUrl('https://example.com/a b').ok, false);
});

test('normalizeServerInput: старый формат (одна проверка на верхнем уровне)', () => {
  const tcp = normalizeServerInput(validTcp);
  assert.equal(tcp.ok, true);
  assert.equal(tcp.value.name, 'Роутер MikroTik');
  assert.equal(tcp.value.enabled, true);
  assert.equal(tcp.value.checks.length, 1);
  const check = tcp.value.checks[0];
  assert.equal(check.protocol, 'tcp');
  assert.equal(check.host, '10.10.100.1');
  assert.equal(check.port, 80);
  assert.equal(check.intervalSec, 10);
  assert.equal(check.timeoutMs, 3000);
  assert.equal(check.failureThreshold, 2);
  assert.equal(check.enabled, true);

  const httpRes = normalizeServerInput({
    name: 'Сайт', protocol: 'http', url: 'example.org/health', expectedStatus: '200-299, 403',
    intervalSec: 30, timeoutMs: 5000, failureThreshold: 3
  });
  assert.equal(httpRes.ok, true);
  assert.equal(httpRes.value.checks.length, 1);
  assert.equal(httpRes.value.checks[0].url, 'https://example.org/health');
  assert.equal(httpRes.value.checks[0].expectedStatus, '200-299, 403');
  assert.equal(httpRes.value.checks[0].host, undefined);

  const icmp = normalizeServerInput({
    name: 'DNS', protocol: 'icmp', host: '1.1.1.1', intervalSec: 20, timeoutMs: 3000, failureThreshold: 3
  });
  assert.equal(icmp.ok, true);
  assert.equal(icmp.value.checks[0].protocol, 'icmp');
  assert.equal(icmp.value.checks[0].host, '1.1.1.1');
});

test('normalizeServerInput: несколько проверок и ошибки по индексам', () => {
  const res = normalizeServerInput(multiServer);
  assert.equal(res.ok, true);
  assert.equal(res.value.name, 'Офисный сервер');
  assert.equal(res.value.checks.length, 3);
  assert.equal(res.value.checks[0].port, 80);
  assert.equal(res.value.checks[1].url, 'https://example.org/health');
  assert.equal(res.value.checks[1].expectedStatus, '200-299, 403');
  assert.equal(res.value.checks[2].protocol, 'icmp');
  assert.equal(res.value.checks[2].enabled, false);

  const bad = normalizeServerInput({
    name: '',
    enabled: false,
    checks: [
      { protocol: 'tcp', host: '', port: 70000, intervalSec: 1, timeoutMs: 100, failureThreshold: 20 },
      { protocol: 'bogus', host: 'x', intervalSec: 10, timeoutMs: 1000, failureThreshold: 1 }
    ]
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.name);
  assert.ok(bad.errors['checks.0.host']);
  assert.ok(bad.errors['checks.0.port']);
  assert.ok(bad.errors['checks.0.intervalSec']);
  assert.ok(bad.errors['checks.0.timeoutMs']);
  assert.ok(bad.errors['checks.0.failureThreshold']);
  assert.ok(bad.errors['checks.1.protocol']);

  const badHttp = normalizeServerInput({
    name: 'X', checks: [{ protocol: 'http', url: 'ftp://x', expectedStatus: 'abc', intervalSec: 10, timeoutMs: 1000, failureThreshold: 1 }]
  });
  assert.equal(badHttp.ok, false);
  assert.ok(badHttp.errors['checks.0.url']);
  assert.ok(badHttp.errors['checks.0.expectedStatus']);

  const fractional = normalizeServerInput({ ...validTcp, port: '80.5', intervalSec: '10.2' });
  assert.equal(fractional.ok, false);
  assert.ok(fractional.errors['checks.0.port']);
  assert.ok(fractional.errors['checks.0.intervalSec']);

  const empty = normalizeServerInput({ name: 'Пусто', checks: [] });
  assert.equal(empty.ok, false);
  assert.ok(empty.errors.checks);

  const tooMany = normalizeServerInput({
    name: 'Много',
    checks: Array.from({ length: MAX_CHECKS_PER_SERVER + 1 }, () => ({ protocol: 'icmp', host: '1.1.1.1', intervalSec: 10, timeoutMs: 1000, failureThreshold: 1 }))
  });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.errors.checks, /Не более/);

  // id проверки сохраняется, если корректен.
  const withId = normalizeCheckInput({ id: 'chk_abc123', protocol: 'icmp', host: '1.1.1.1', intervalSec: 10, timeoutMs: 1000, failureThreshold: 1 });
  assert.equal(withId.ok, true);
  assert.equal(withId.value.id, 'chk_abc123');
  const badId = normalizeCheckInput({ id: 'плохой id!', protocol: 'icmp', host: '1.1.1.1', intervalSec: 10, timeoutMs: 1000, failureThreshold: 1 });
  assert.equal(badId.ok, true);
  assert.equal(badId.value.id, undefined);
});

test('ConfigStore: первый запуск, миграция старого формата и CRUD проверок', () => {
  const dir = tempDir();
  // Старый config.json (v1–v3.1): проверка лежит на верхнем уровне сервера.
  const legacyServerId = 'srv_legacy0001';
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    version: 1,
    settings: { compactMode: true },
    servers: [{
      id: legacyServerId, name: 'Старый сервер', protocol: 'tcp', host: '10.10.100.1', port: 80,
      intervalSec: 10, timeoutMs: 3000, failureThreshold: 2, enabled: true, createdAt: '2026-01-01T00:00:00.000Z'
    }]
  }));
  const store = new ConfigStore(dir);
  assert.equal(store.servers.length, 1);
  const migrated = store.servers[0];
  assert.equal(migrated.id, legacyServerId);
  assert.equal(migrated.checks.length, 1);
  // id единственной проверки совпадает с id сервера — история сервера остаётся привязанной к ней.
  assert.equal(migrated.checks[0].id, legacyServerId);
  assert.equal(migrated.checks[0].port, 80);
  assert.equal(migrated.enabled, true);
  assert.equal(store.findCheck(legacyServerId).server.id, legacyServerId);
  assert.deepEqual(store.allCheckIds(), [legacyServerId]);

  // Добавление сервера с несколькими проверками (старый формат входа тоже работает).
  const addedLegacy = store.addServer(validTcp);
  assert.equal(addedLegacy.ok, true);
  assert.equal(addedLegacy.server.name, 'Роутер MikroTik');
  assert.equal(addedLegacy.server.checks.length, 1);
  assert.ok(addedLegacy.server.checks[0].id);
  assert.notEqual(addedLegacy.server.checks[0].id, addedLegacy.server.id);

  const added = store.addServer(multiServer);
  assert.equal(added.ok, true);
  assert.equal(store.servers.length, 3);
  assert.equal(added.server.checks.length, 3);
  const checkIds = added.server.checks.map((c) => c.id);
  assert.equal(new Set(checkIds).size, 3);
  assert.equal(added.server.checks[2].enabled, false);

  const invalid = store.addServer({ ...validTcp, checks: [{ protocol: 'tcp', host: '', port: 80, intervalSec: 10, timeoutMs: 1000, failureThreshold: 1 }] });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors['checks.0.host']);

  // Обновление: id существующих проверок сохраняются, удалённые попадают в removedCheckIds.
  const edited = store.updateServer(added.server.id, {
    name: 'Офисный сервер 2',
    enabled: true,
    checks: [
      { id: checkIds[0], protocol: 'tcp', host: '10.10.100.1', port: 8080, intervalSec: 15, timeoutMs: 3000, failureThreshold: 2, enabled: true },
      { protocol: 'icmp', host: '10.10.100.2', intervalSec: 20, timeoutMs: 2000, failureThreshold: 1, enabled: true }
    ]
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.server.name, 'Офисный сервер 2');
  assert.equal(edited.server.checks.length, 2);
  assert.equal(edited.server.checks[0].id, checkIds[0]);
  assert.equal(edited.server.checks[0].port, 8080);
  assert.equal(edited.server.checks[0].intervalSec, 15);
  assert.notEqual(edited.server.checks[1].id, checkIds[1]);
  assert.deepEqual(edited.removedCheckIds.sort(), [checkIds[1], checkIds[2]].sort());
  assert.equal(edited.server.createdAt, added.server.createdAt);

  assert.equal(store.setServerEnabled(added.server.id, false).enabled, false);
  assert.equal(store.setServerEnabled('missing', false), null);

  store.updateSettings({ selectedServerId: added.server.id, notifications: false, chartRange: '7d' });
  assert.equal(store.settings.selectedServerId, added.server.id);
  assert.equal(store.settings.notifications, false);

  // Перезагрузка: id проверок и серверов сохраняются.
  const reloaded = new ConfigStore(dir);
  assert.equal(reloaded.servers.length, 3);
  const reloadedMulti = reloaded.getServer(added.server.id);
  assert.equal(reloadedMulti.name, 'Офисный сервер 2');
  assert.equal(reloadedMulti.enabled, false);
  assert.equal(reloadedMulti.checks.length, 2);
  assert.equal(reloadedMulti.checks[0].id, checkIds[0]);
  assert.equal(reloadedMulti.checks[0].port, 8080);
  assert.equal(reloaded.settings.notifications, false);
  assert.equal(reloaded.settings.chartRange, '7d');

  assert.equal(reloaded.deleteServer(added.server.id), true);
  assert.equal(reloaded.deleteServer(added.server.id), false);
  assert.equal(reloaded.settings.selectedServerId, null);
  assert.equal(reloaded.servers.length, 2);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('ConfigStore: лимит проверок на все серверы', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  for (const s of [...store.servers]) store.deleteServer(s.id);
  const one = { protocol: 'icmp', host: '1.1.1.1', intervalSec: 30, timeoutMs: 1000, failureThreshold: 1 };
  for (let i = 0; i < 12; i++) {
    const res = store.addServer({ name: 'S' + i, checks: Array.from({ length: 8 }, () => ({ ...one })) });
    assert.equal(res.ok, true);
  }
  assert.equal(store.allCheckIds().length, 96);
  const okAdd = store.addServer({ name: 'Last', checks: [one, one, one, one] });
  assert.equal(okAdd.ok, true);
  assert.equal(store.allCheckIds().length, MAX_TOTAL_CHECKS);
  const over = store.addServer({ name: 'Over', checks: [one] });
  assert.equal(over.ok, false);
  assert.match(over.errors.checks, /лимит/);
  // При редактировании лимит тоже соблюдается.
  const server = store.servers[0];
  const upd = store.updateServer(server.id, { name: server.name, checks: Array.from({ length: 8 }, () => ({ ...one })) });
  assert.equal(upd.ok, true);
  assert.equal(store.allCheckIds().length, MAX_TOTAL_CHECKS);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ConfigStore: порядок серверов — moveServer, границы и сохранение', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  const initial = store.servers.map((s) => s.id);
  assert.equal(initial.length, 3);

  // Вверх: второй сервер становится первым.
  const up = store.moveServer(initial[1], 0);
  assert.equal(up.ok, true);
  assert.equal(up.moved, true);
  assert.equal(up.index, 0);
  assert.deepEqual(store.servers.map((s) => s.id), [initial[1], initial[0], initial[2]]);

  // Вниз: первый сервер (сейчас в середине) становится последним.
  const down = store.moveServer(initial[0], 2);
  assert.equal(down.ok, true);
  assert.equal(down.moved, true);
  assert.deepEqual(store.servers.map((s) => s.id), [initial[1], initial[2], initial[0]]);

  // Шаг на соседнюю позицию: последний сервер — на одну вверх.
  const step = store.moveServer(initial[0], 1);
  assert.equal(step.ok, true);
  assert.equal(step.moved, true);
  assert.equal(step.index, 1);
  assert.deepEqual(store.servers.map((s) => s.id), [initial[1], initial[0], initial[2]]);

  // Перенос на ту же позицию — без изменений.
  const same = store.moveServer(initial[0], 1);
  assert.equal(same.ok, true);
  assert.equal(same.moved, false);

  // Позиция вне диапазона ограничивается; порядок проверок/серверов не ломается.
  const clamp = store.moveServer(initial[1], 999);
  assert.equal(clamp.ok, true);
  assert.equal(clamp.moved, true);
  assert.equal(clamp.index, 2);
  assert.deepEqual(store.servers.map((s) => s.id), [initial[0], initial[2], initial[1]]);
  const clampLow = store.moveServer(initial[1], -50);
  assert.equal(clampLow.ok, true);
  assert.equal(clampLow.index, 0);
  assert.deepEqual(store.servers.map((s) => s.id), [initial[1], initial[0], initial[2]]);

  // Неизвестный сервер и некорректная позиция.
  assert.equal(store.moveServer('missing', 0).ok, false);
  assert.equal(store.moveServer(initial[0], 'abc').ok, false);
  assert.deepEqual(store.servers.map((s) => s.id), [initial[1], initial[0], initial[2]]);

  // Перестановка не меняет id проверок и их историю.
  const multi = store.servers[1];
  const checkIdsBefore = multi.checks.map((c) => c.id);
  store.moveServer(multi.id, 2);
  assert.deepEqual(store.getServer(multi.id).checks.map((c) => c.id), checkIdsBefore);
  assert.deepEqual(store.servers.map((s) => s.id), [initial[1], initial[2], initial[0]]);

  // Порядок сохраняется в config.json и переживает перезагрузку.
  const order = store.servers.map((s) => s.id);
  assert.notDeepEqual(order, initial);
  const reloaded = new ConfigStore(dir);
  assert.deepEqual(reloaded.servers.map((s) => s.id), order);

  // Экспорт сохраняет порядок, импорт — тоже.
  const exported = reloaded.exportConfig('4.1.0');
  assert.deepEqual(exported.servers.map((s) => s.id), order);
  const otherDir = tempDir();
  const other = new ConfigStore(otherDir);
  other.importConfig(exported);
  assert.deepEqual(other.servers.map((s) => s.name), reloaded.servers.map((s) => s.name));

  // Добавление сервера — в конец списка, удаление не меняет порядок остальных.
  const added = reloaded.addServer({ ...validTcp, name: 'В конец' });
  assert.equal(reloaded.servers[reloaded.servers.length - 1].id, added.server.id);
  reloaded.deleteServer(order[0]);
  assert.deepEqual(reloaded.servers.map((s) => s.id), order.slice(1).concat(added.server.id));

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(otherDir, { recursive: true, force: true });
});

test('ConfigStore: экспорт, импорт и защита от мусора', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  store.updateSettings({
    notifications: false, compactMode: true, compactScale: 0.85, chartRange: '6h',
    alwaysOnTop: true, pausedAll: true,
    compactPos: { x: 120, y: 80 }, compactSize: { width: 720, height: 420 }
  });
  store.updateServer(store.servers[0].id, {
    name: 'Изменённый',
    enabled: true,
    checks: [
      { ...store.servers[0].checks[0], intervalSec: 15 },
      { protocol: 'icmp', host: '10.10.100.1', intervalSec: 30, timeoutMs: 2000, failureThreshold: 1, enabled: true }
    ]
  });
  const exported = store.exportConfig('4.0.0');
  assert.equal(exported.format, 'serverpulse-config');
  assert.equal(exported.version, 2);
  assert.equal(exported.servers.length, 3);
  assert.equal(exported.servers[0].checks.length, 2);
  // Для совместимости со старыми версиями первая проверка продублирована на верхнем уровне.
  assert.equal(exported.servers[0].protocol, 'tcp');
  assert.equal(exported.servers[0].host, '10.10.100.1');
  assert.equal(exported.servers[0].intervalSec, 15);
  assert.equal(exported.settings.notifications, false);
  assert.equal(exported.settings.compactScale, 0.85);
  assert.equal('pausedAll' in exported.settings, false);
  assert.equal('windowBounds' in exported.settings, false);
  assert.equal('compactPos' in exported.settings, false);
  assert.equal('compactSize' in exported.settings, false);

  const parsed = JSON.parse(JSON.stringify(exported));
  const otherDir = tempDir();
  const other = new ConfigStore(otherDir);
  other.addServer(validTcp);
  const result = other.importConfig(parsed);
  assert.equal(result.serversCount, 3);
  assert.equal(other.servers.length, 3);
  assert.equal(other.servers[0].name, 'Изменённый');
  assert.equal(other.servers[0].checks.length, 2);
  assert.equal(other.servers[0].checks[0].intervalSec, 15);
  assert.equal(other.servers[0].checks[1].protocol, 'icmp');
  // Идентификаторы перегенерированы (и серверов, и проверок).
  assert.notEqual(other.servers[0].id, exported.servers[0].id);
  assert.notEqual(other.servers[0].checks[0].id, exported.servers[0].checks[0].id);
  assert.equal(new Set(other.allCheckIds()).size, 4);
  assert.equal(other.settings.notifications, false);
  assert.equal(other.settings.compactMode, true);
  assert.equal(other.settings.compactScale, 0.85);
  assert.equal(other.settings.compactPos, null);
  assert.equal(other.settings.compactSize, null);
  assert.equal(other.settings.alwaysOnTop, true);
  assert.equal(other.settings.chartRange, '6h');
  assert.equal(other.settings.pausedAll, false);

  // Импорт файла старого формата (одна проверка на верхнем уровне).
  const legacyDir = tempDir();
  const legacy = new ConfigStore(legacyDir);
  const legacyResult = legacy.importConfig({
    format: 'serverpulse-config', version: 1, settings: {},
    servers: [{ name: 'Old', protocol: 'http', url: 'https://example.com/', expectedStatus: '200-399', intervalSec: 30, timeoutMs: 5000, failureThreshold: 2, enabled: true }]
  });
  assert.equal(legacyResult.serversCount, 1);
  assert.equal(legacy.servers[0].checks.length, 1);
  assert.equal(legacy.servers[0].checks[0].url, 'https://example.com/');

  assert.throws(() => other.importConfig({}), /списка серверов/);
  assert.throws(() => other.importConfig({ servers: [{ name: 'X', checks: [{ protocol: 'tcp', host: '', port: 80, intervalSec: 10, timeoutMs: 1000, failureThreshold: 1 }] }] }), /Сервер №1/);
  const many = { format: 'serverpulse-config', version: 2, settings: {}, servers: Array.from({ length: 13 }, (_, i) => ({ name: 'M' + i, checks: Array.from({ length: 8 }, () => ({ protocol: 'icmp', host: '1.1.1.1', intervalSec: 30, timeoutMs: 1000, failureThreshold: 1 })) })) };
  assert.throws(() => other.importConfig(many), /проверок/);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(otherDir, { recursive: true, force: true });
  fs.rmSync(legacyDir, { recursive: true, force: true });
});

test('ConfigStore: геометрия и масштаб компактного вида', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  assert.equal(store.settings.compactScale, 1);
  assert.equal(store.settings.compactPos, null);
  assert.equal(store.settings.compactSize, null);

  store.updateSettings({ compactScale: 0.5 });
  assert.equal(store.settings.compactScale, 0.7);
  store.updateSettings({ compactScale: 9 });
  assert.equal(store.settings.compactScale, 1.5);
  store.updateSettings({ compactScale: 'abc' });
  assert.equal(store.settings.compactScale, 1.5);
  store.updateSettings({ compactScale: 0.826 });
  assert.equal(store.settings.compactScale, 0.83);

  store.updateSettings({
    compactPos: { x: '150.4', y: -20.6 },
    compactSize: { width: 42, height: 99999 }
  });
  assert.deepEqual(store.settings.compactPos, { x: 150, y: -21 });
  assert.deepEqual(store.settings.compactSize, { width: 200, height: 10000 });

  store.updateSettings({ compactPos: { x: 'bad' }, compactSize: { width: null, height: 400 } });
  assert.deepEqual(store.settings.compactPos, { x: 150, y: -21 });
  assert.deepEqual(store.settings.compactSize, { width: 200, height: 10000 });

  const reloaded = new ConfigStore(dir);
  assert.equal(reloaded.settings.compactScale, 0.83);
  assert.deepEqual(reloaded.settings.compactPos, { x: 150, y: -21 });
  assert.deepEqual(reloaded.settings.compactSize, { width: 200, height: 10000 });

  reloaded.updateSettings({ compactPos: null, compactSize: null, compactScale: 1 });
  assert.equal(reloaded.settings.compactPos, null);
  assert.equal(reloaded.settings.compactSize, null);
  assert.equal(reloaded.settings.compactScale, 1);

  // Старый конфиг без новых полей получает значения по умолчанию.
  const legacyDir = tempDir();
  fs.writeFileSync(path.join(legacyDir, 'config.json'), JSON.stringify({
    version: 1,
    settings: { compactMode: true, notifications: true },
    servers: []
  }));
  const legacy = new ConfigStore(legacyDir);
  assert.equal(legacy.settings.compactMode, true);
  assert.equal(legacy.settings.compactScale, 1);
  assert.equal(legacy.settings.compactPos, null);
  assert.equal(legacy.settings.compactSize, null);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(legacyDir, { recursive: true, force: true });
});

test('ConfigStore: повреждённый конфиг сохраняется рядом, настройки по умолчанию', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'config.json'), '{not json');
  const store = new ConfigStore(dir);
  assert.equal(store.servers.length, 3);
  assert.deepEqual(store.settings, { ...DEFAULT_SETTINGS });
  assert.equal(store.servers.every((s) => s.checks.length === 1), true);
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('config.json.corrupt-'));
  assert.equal(backups.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ConfigStore: пустой список серверов не заменяется демо-серверами', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  for (const s of [...store.servers]) store.deleteServer(s.id);
  assert.equal(store.servers.length, 0);
  const reloaded = new ConfigStore(dir);
  assert.equal(reloaded.servers.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
