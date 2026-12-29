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
  { id: 'sand', name: 'Тёплый свет', dark: false, swatch: ['#f8f4ed', '#c25c2b', '#b45309'] }
]);

const THEME_IDS = THEMES.map((t) => t.id);
const DEFAULT_THEME = THEME_IDS[0];

function sanitizeThemeId(raw) {
  return typeof raw === 'string' && THEME_IDS.includes(raw) ? raw : DEFAULT_THEME;
}

module.exports = { THEMES, THEME_IDS, DEFAULT_THEME, sanitizeThemeId };
