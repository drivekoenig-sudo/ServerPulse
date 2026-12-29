'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { THEMES, THEME_IDS, DEFAULT_THEME, sanitizeThemeId } = require('../src/core/themes');
const { SOUNDS, SOUND_IDS, DEFAULT_SOUND, sanitizeSoundId } = require('../src/core/sounds');
const { ConfigStore, DEFAULT_SETTINGS } = require('../src/core/store');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'serverpulse-appearance-'));
}

test('Каталог тем: текущая плюс семь новых', () => {
  assert.equal(THEMES.length, 8);
  assert.equal(new Set(THEME_IDS).size, 8);
  assert.equal(DEFAULT_THEME, 'midnight');
  assert.equal(THEME_IDS[0], 'midnight');
  assert.equal(THEMES.filter((t) => t.dark).length, 6);
  assert.equal(THEMES.filter((t) => !t.dark).length, 2);
  for (const theme of THEMES) {
    assert.equal(typeof theme.name, 'string');
    assert.equal(theme.swatch.length, 3);
  }
  assert.equal(sanitizeThemeId('aurora'), 'aurora');
  assert.equal(sanitizeThemeId('unknown'), DEFAULT_THEME);
  assert.equal(sanitizeThemeId(null), DEFAULT_THEME);
});

test('Каталог мелодий: 20 разных синтезируемых звуков', () => {
  assert.equal(SOUNDS.length, 20);
  assert.equal(new Set(SOUND_IDS).size, 20);
  for (const sound of SOUNDS) {
    assert.equal(typeof sound.name, 'string');
    assert.ok(Array.isArray(sound.notes) && sound.notes.length > 0, `${sound.id}: нет нот`);
    for (const note of sound.notes) {
      assert.ok(note.length >= 4, `${sound.id}: некорректная нота`);
      assert.ok(Number(note[1]) >= 0, `${sound.id}: отрицательная задержка`);
      assert.ok(Number(note[2]) > 0, `${sound.id}: некорректная длительность`);
    }
  }
  assert.equal(sanitizeSoundId('sonar'), 'sonar');
  assert.equal(sanitizeSoundId('unknown'), DEFAULT_SOUND);
  assert.equal(sanitizeSoundId(42), DEFAULT_SOUND);
});

test('ConfigStore: тема и мелодия сохраняются, экспортируются и импортируются', () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  assert.equal(store.settings.theme, DEFAULT_THEME);
  assert.equal(store.settings.soundId, DEFAULT_SOUND);

  store.updateSettings({ theme: 'sand', soundId: 'marimba', soundAlerts: true });
  const reloaded = new ConfigStore(dir);
  assert.equal(reloaded.settings.theme, 'sand');
  assert.equal(reloaded.settings.soundId, 'marimba');
  assert.equal(reloaded.settings.soundAlerts, true);

  // Некорректные значения не ломают настройки.
  reloaded.updateSettings({ theme: 'no-such-theme', soundId: '../evil' });
  assert.equal(reloaded.settings.theme, 'sand');
  assert.equal(reloaded.settings.soundId, 'marimba');
  assert.equal(sanitizeThemeId('no-such-theme'), DEFAULT_THEME);
  assert.equal(sanitizeSoundId('../evil'), DEFAULT_SOUND);

  const exported = reloaded.exportConfig('4.2.0');
  assert.equal(exported.settings.theme, 'sand');
  assert.equal(exported.settings.soundId, 'marimba');

  const otherDir = tempDir();
  const other = new ConfigStore(otherDir);
  other.importConfig(exported);
  assert.equal(other.settings.theme, 'sand');
  assert.equal(other.settings.soundId, 'marimba');

  // Файл старого формата без theme/soundId получает значения по умолчанию.
  const legacyDir = tempDir();
  const legacy = new ConfigStore(legacyDir);
  legacy.importConfig({ format: 'serverpulse-config', version: 2, settings: { notifications: false }, servers: [] });
  assert.equal(legacy.settings.theme, DEFAULT_THEME);
  assert.equal(legacy.settings.soundId, DEFAULT_SOUND);
  assert.deepEqual({ ...DEFAULT_SETTINGS }, { ...new ConfigStore(tempDir()).settings });

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(otherDir, { recursive: true, force: true });
  fs.rmSync(legacyDir, { recursive: true, force: true });
});
