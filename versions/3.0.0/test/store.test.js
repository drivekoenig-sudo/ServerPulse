'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeServerInput, normalizeHost, normalizeUrl } = require('../src/core/validation');
const { ConfigStore, DEFAULT_SETTINGS } = require('../src/core/store');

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

test('normalizeServerInput: TCP, HTTP, ICMP', () => {
  const tcp = normalizeServerInput(validTcp);
  assert.equal(tcp.ok, true);
  assert.equal(tcp.value.name, 'Роутер MikroTik');
  assert.equal(tcp.value.port, 80);
  assert.equal(tcp.value.intervalSec, 10);
  assert.equal(tcp.value.timeoutMs, 3000);
  assert.equal(tcp.value.failureThreshold, 2);

  const httpRes = normalizeServerInput({
    name: 'Сайт', protocol: 'http', url: 'example.org/health', expectedStatus: '200-299, 403',
    intervalSec: 30, timeoutMs: 5000, failureThreshold: 3
  });
  assert.equal(httpRes.ok, true);
  assert.equal(httpRes.value.url, 'https://example.org/health');
  assert.equal(httpRes.value.expectedStatus, '200-299, 403');
  assert.equal(httpRes.value.host, undefined);

  const icmp = normalizeServerInput({
    name: 'DNS', protocol: 'icmp', host: '1.1.1.1', intervalSec: 20, timeoutMs: 3000, failureThreshold: 3
  });
  assert.equal(icmp.ok, true);
  assert.equal(icmp.value.host, '1.1.1.1');

  const bad = normalizeServerInput({
    name: '', protocol: 'tcp', host: '', port: 70000, intervalSec: 1, timeoutMs: 100, failureThreshold: 20
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.name);
  assert.ok(bad.errors.host);
  assert.ok(bad.errors.port);
  assert.ok(bad.errors.intervalSec);
  assert.ok(bad.errors.timeoutMs);
  assert.ok(bad.errors.failureThreshold);

  const badHttp = normalizeServerInput({
    name: 'X', protocol: 'http', url: 'ftp://x', expectedStatus: 'abc', intervalSec: 10, timeoutMs: 1000, failureThreshold: 1
  });
  assert.equal(badHttp.ok, false);
  assert.ok(badHttp.errors.url);
  assert.ok(badHttp.errors.expectedStatus);

  const fractional = normalizeServerInput({ ...validTcp, port: '80.5', intervalSec: '10.2' });
  assert.equal(fractional.ok, false);
  assert.ok(fractional.errors.port);
  assert.ok(fractional.errors.intervalSec);
});

test('ConfigStore: первый запуск, CRUD и сохранение', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  assert.equal(store.servers.length, 3);
  assert.equal(store.settings.notifications, true);
  assert.equal(fs.existsSync(path.join(dir, 'config.json')), true);

  const added = store.addServer(validTcp);
  assert.equal(added.ok, true);
  assert.ok(added.server.id);
  assert.ok(added.server.createdAt);
  assert.equal(store.servers.length, 4);

  const invalid = store.addServer({ ...validTcp, host: '' });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.host);

  const updated = store.updateServer(added.server.id, { ...validTcp, name: 'Новое имя', port: 8080, protocol: 'tcp' });
  assert.equal(updated.ok, true);
  assert.equal(updated.server.name, 'Новое имя');
  assert.equal(updated.server.port, 8080);
  assert.equal(updated.server.createdAt, added.server.createdAt);

  assert.equal(store.setServerEnabled(added.server.id, false).enabled, false);
  assert.equal(store.setServerEnabled('missing', false), null);

  store.updateSettings({ selectedServerId: added.server.id, notifications: false, chartRange: '7d' });
  assert.equal(store.settings.selectedServerId, added.server.id);
  assert.equal(store.settings.notifications, false);

  const reloaded = new ConfigStore(dir);
  assert.equal(reloaded.servers.length, 4);
  assert.equal(reloaded.getServer(added.server.id).name, 'Новое имя');
  assert.equal(reloaded.getServer(added.server.id).enabled, false);
  assert.equal(reloaded.settings.notifications, false);
  assert.equal(reloaded.settings.chartRange, '7d');

  assert.equal(reloaded.deleteServer(added.server.id), true);
  assert.equal(reloaded.deleteServer(added.server.id), false);
  assert.equal(reloaded.settings.selectedServerId, null);
  assert.equal(reloaded.servers.length, 3);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('ConfigStore: экспорт, импорт и защита от мусора', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  store.updateSettings({
    notifications: false, compactMode: true, compactScale: 0.85, chartRange: '6h',
    alwaysOnTop: true, pausedAll: true,
    compactPos: { x: 120, y: 80 }, compactSize: { width: 720, height: 420 }
  });
  store.updateServer(store.servers[0].id, { ...store.servers[0], name: 'Изменённый', intervalSec: 15 });
  const exported = store.exportConfig('1.0.0');
  assert.equal(exported.format, 'serverpulse-config');
  assert.equal(exported.servers.length, 3);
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
  assert.equal(other.servers[0].intervalSec, 15);
  assert.equal(other.settings.notifications, false);
  assert.equal(other.settings.compactMode, true);
  assert.equal(other.settings.compactScale, 0.85);
  assert.equal(other.settings.compactPos, null);
  assert.equal(other.settings.compactSize, null);
  assert.equal(other.settings.alwaysOnTop, true);
  assert.equal(other.settings.chartRange, '6h');
  assert.equal(other.settings.pausedAll, false);
  // Идентификаторы перегенерированы.
  assert.notEqual(other.servers[0].id, exported.servers[0].id);

  assert.throws(() => other.importConfig({}), /списка серверов/);
  assert.throws(() => other.importConfig({ servers: [{ ...validTcp, host: '' }] }), /Сервер №1/);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(otherDir, { recursive: true, force: true });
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
