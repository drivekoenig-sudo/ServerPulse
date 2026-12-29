'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigStore, DEFAULT_SETTINGS, DETACHED_TILE_MAX, sanitizeDetachedTiles } = require('../src/core/store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'serverpulse-detached-'));
}

test('sanitizeDetachedTiles: корректные позиции, лимит и защита от мусора', () => {
  assert.deepEqual(sanitizeDetachedTiles(null), {});
  assert.deepEqual(sanitizeDetachedTiles([]), {});
  assert.deepEqual(sanitizeDetachedTiles({ srv_1: { x: 120, y: '80.4' } }), { srv_1: { x: 120, y: 80 } });
  assert.deepEqual(sanitizeDetachedTiles({ '../bad': { x: 1, y: 2 }, srv_2: { x: 'abc', y: 1 } }), {});
  assert.deepEqual(sanitizeDetachedTiles({ srv_1: { x: 1e9, y: -1e9 } }), { srv_1: { x: 100000, y: -100000 } });

  const many = {};
  for (let i = 0; i < DETACHED_TILE_MAX + 5; i++) many[`srv_${i}`] = { x: i, y: i };
  assert.equal(Object.keys(sanitizeDetachedTiles(many)).length, DETACHED_TILE_MAX);
});

test('ConfigStore: отделённые карточки сохраняются и очищаются при удалении/импорте', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  assert.deepEqual(store.settings.detachedTiles, {});
  const [first, second] = store.servers;

  store.updateSettings({ detachedTiles: { [first.id]: { x: 321, y: 145 }, [second.id]: { x: 20, y: 30 } } });
  const reloaded = new ConfigStore(dir);
  assert.deepEqual(reloaded.settings.detachedTiles[first.id], { x: 321, y: 145 });
  assert.equal(Object.keys(reloaded.settings.detachedTiles).length, 2);

  // Некорректное значение не сбрасывает уже отделённые карточки.
  reloaded.updateSettings({ detachedTiles: 'oops' });
  assert.equal(Object.keys(reloaded.settings.detachedTiles).length, 2);

  // Удаление сервера убирает его карточку.
  reloaded.deleteServer(first.id);
  assert.equal(reloaded.settings.detachedTiles[first.id], undefined);
  assert.ok(reloaded.settings.detachedTiles[second.id]);

  // Позиции не переносятся при экспорте/импорте (они привязаны к конкретному экрану).
  const exported = reloaded.exportConfig('4.4.0');
  assert.equal('detachedTiles' in exported.settings, false);

  // При загрузке конфига с карточками несуществующих серверов они отсекаются.
  const raw = JSON.parse(fs.readFileSync(reloaded.filePath, 'utf8'));
  raw.settings.detachedTiles = { [second.id]: { x: 10, y: 20 }, ghost_server: { x: 1, y: 2 } };
  fs.writeFileSync(reloaded.filePath, JSON.stringify(raw), 'utf8');
  const final = new ConfigStore(dir);
  assert.deepEqual(Object.keys(final.settings.detachedTiles), [second.id]);
  assert.deepEqual(final.settings.detachedTiles, { ...DEFAULT_SETTINGS.detachedTiles, [second.id]: { x: 10, y: 20 } });

  fs.rmSync(dir, { recursive: true, force: true });
});
