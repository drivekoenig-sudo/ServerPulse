'use strict';

/** Доступные цветовые темы. Первая — исходная тема приложения (по умолчанию). */
const THEMES = Object.freeze([
  { id: 'midnight', name: 'Полночь', dark: true, swatch: ['#060b14', '#38bdf8', '#34d399'] },
  { id: 'aurora', name: 'Сияние', dark: true, swatch: ['#041412', '#2dd4bf', '#34d399'] },
  { id: 'ember', name: 'Угли', dark: true, swatch: ['#16100c', '#fb923c', '#fbbf24'] },
  { id: 'amethyst', name: 'Аметист', dark: true, swatch: ['#110b1c', '#c084fc', '#818cf8'] },
  { id: 'crimson', name: 'Багрянец', dark: true, swatch: ['#170b11', '#fb7185', '#f472b6'] },
  { id: 'graphite', name: 'Графит', dark: true, swatch: ['#0f1216', '#94a3b8', '#60a5fa'] },
  { id: 'daylight', name: 'Светлый день', dark: false, swatch: ['#f3f6fb', '#0284c7', '#059669'] },
  { id: 'sand', name: 'Тёплый свет', dark: false, swatch: ['#f8f4ed', '#c25c2b', '#b45309'] },
  { id: 'starwars', name: 'Звёздные войны', dark: true, swatch: ['#050810', '#4cc9ff', '#f5c451'] },
  { id: 'sith', name: 'Сидит', dark: true, swatch: ['#120509', '#ff3b3b', '#ff9f1c'] },
  { id: 'marvel', name: 'Marvel', dark: true, swatch: ['#14080a', '#e62429', '#ffd166'] },
  { id: 'ferrari', name: 'Ferrari', dark: true, swatch: ['#120b0b', '#ff2800', '#ffd400'] },
  { id: 'mercedes', name: 'Mercedes', dark: true, swatch: ['#0b1219', '#c8d6e5', '#00b8a9'] },
  { id: 'cyberpunk', name: 'Киберпанк', dark: true, swatch: ['#0a0616', '#ff2bd6', '#00f0ff'] },
  { id: 'gaming', name: 'Неон-гейминг', dark: true, swatch: ['#080d14', '#a3ff12', '#9d4edd'] },
  { id: 'vaporwave', name: 'Вейпорвейв', dark: true, swatch: ['#170d2b', '#ff71ce', '#01cdfe'] },
  { id: 'matcha', name: 'Матча', dark: false, swatch: ['#f3f7ee', '#4d7c0f', '#15803d'] },
  { id: 'pop', name: 'Поп-арт', dark: true, swatch: ['#100d29', '#ffe600', '#ff2e93'] }
]);

const THEME_IDS = THEMES.map((t) => t.id);
const DEFAULT_THEME = THEME_IDS[0];

function sanitizeThemeId(raw) {
  return typeof raw === 'string' && THEME_IDS.includes(raw) ? raw : DEFAULT_THEME;
}

module.exports = { THEMES, THEME_IDS, DEFAULT_THEME, sanitizeThemeId };
