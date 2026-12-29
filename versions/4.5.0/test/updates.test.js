'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  UPDATE_CHECK_INTERVAL_MS,
  compareVersions,
  parseLatestRelease,
  checkForUpdate
} = require('../src/core/updates');
const { ConfigStore } = require('../src/core/store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'serverpulse-updates-'));
}

test('Интервал проверок обновлений — не чаще двух раз в сутки', () => {
  assert.equal(UPDATE_CHECK_INTERVAL_MS, 12 * 60 * 60 * 1000);
});

test('compareVersions: числовое сравнение версий', () => {
  assert.equal(compareVersions('4.10.0', '4.9.0'), 1);
  assert.equal(compareVersions('v4.5.0', '4.4.0'), 1);
  assert.equal(compareVersions('4.4.0', '4.4.0'), 0);
  assert.equal(compareVersions('4.3.9', '4.4.0'), -1);
  assert.equal(compareVersions('bad', '4.4.0'), 0);
});

test('parseLatestRelease: новая версия, актуальная и защита ссылок', () => {
  const payload = {
    tag_name: 'v4.5.0',
    html_url: 'https://github.com/drivekoenig-sudo/ServerPulse/releases/tag/v4.5.0',
    assets: [
      { name: 'ServerPulse-4.5.0-portable.exe', browser_download_url: 'https://github.com/drivekoenig-sudo/ServerPulse/releases/download/v4.5.0/ServerPulse-4.5.0-portable.exe' }
    ]
  };
  const newer = parseLatestRelease(payload, '4.4.0');
  assert.equal(newer.ok, true);
  assert.equal(newer.available, true);
  assert.equal(newer.version, '4.5.0');
  assert.ok(newer.downloadUrl.endsWith('ServerPulse-4.5.0-portable.exe'));

  const same = parseLatestRelease(payload, '4.5.0');
  assert.equal(same.available, false);
  const older = parseLatestRelease(payload, '4.6.0');
  assert.equal(older.available, false);

  const noAsset = parseLatestRelease({ ...payload, assets: [] }, '4.4.0');
  assert.equal(noAsset.available, true);
  assert.equal(noAsset.downloadUrl, null);
  assert.equal(noAsset.url, payload.html_url);

  const unsafe = parseLatestRelease({ ...payload, html_url: 'https://evil.example/release' }, '4.4.0');
  assert.equal(unsafe.url, 'https://github.com/drivekoenig-sudo/ServerPulse/releases');
  assert.equal(parseLatestRelease({ tag_name: 'nightly' }, '4.4.0').ok, false);
});

test('checkForUpdate: успех, актуальная версия и ошибки сети', async () => {
  const release = {
    tag_name: 'v4.5.0',
    html_url: 'https://github.com/drivekoenig-sudo/ServerPulse/releases/tag/v4.5.0',
    assets: [{ name: 'ServerPulse-4.5.0-portable.exe', browser_download_url: 'https://github.com/drivekoenig-sudo/ServerPulse/releases/download/v4.5.0/ServerPulse-4.5.0-portable.exe' }]
  };
  let seenHeaders = null;
  const okFetch = async (_url, opts) => {
    seenHeaders = opts.headers;
    return { ok: true, status: 200, json: async () => release };
  };
  const res = await checkForUpdate('4.4.0', { fetch: okFetch });
  assert.equal(res.available, true);
  assert.equal(seenHeaders['User-Agent'], 'ServerPulse/4.4.0 (portable; win32)');

  const upToDate = await checkForUpdate('4.5.0', { fetch: okFetch });
  assert.equal(upToDate.available, false);

  const badStatus = await checkForUpdate('4.4.0', { fetch: async () => ({ ok: false, status: 403 }) });
  assert.equal(badStatus.ok, false);
  assert.match(badStatus.error, /403/);

  const networkError = await checkForUpdate('4.4.0', { fetch: async () => { throw new Error('offline'); } });
  assert.equal(networkError.ok, false);
  assert.match(networkError.error, /offline/);
});

test('ConfigStore: настройки проверки обновлений и отложенного напоминания', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  assert.equal(store.settings.updateChecks, true);
  assert.equal(store.settings.dismissedUpdateVersion, null);
  assert.equal(store.settings.lastUpdateCheckAt, null);

  store.updateSettings({ updateChecks: false, dismissedUpdateVersion: '4.5.0', lastUpdateCheckAt: 1700000000000 });
  const reloaded = new ConfigStore(dir);
  assert.equal(reloaded.settings.updateChecks, false);
  assert.equal(reloaded.settings.dismissedUpdateVersion, '4.5.0');
  assert.equal(reloaded.settings.lastUpdateCheckAt, 1700000000000);

  reloaded.updateSettings({ dismissedUpdateVersion: 'hack', lastUpdateCheckAt: 'bad' });
  assert.equal(reloaded.settings.dismissedUpdateVersion, '4.5.0');
  assert.equal(reloaded.settings.lastUpdateCheckAt, 1700000000000);

  const exported = reloaded.exportConfig('4.5.0');
  assert.equal(exported.settings.updateChecks, false);
  assert.equal('dismissedUpdateVersion' in exported.settings, false);
  assert.equal('lastUpdateCheckAt' in exported.settings, false);

  fs.rmSync(dir, { recursive: true, force: true });
});
