'use strict';

/**
 * Отделённая карточка сервера: компактная интерактивная плитка на рабочем столе.
 * Получает те же данные, что и карточка-подсказка (hover:data -> tile:data).
 */
(function () {
  const api = window.serverPulse;
  const $ = (id) => document.getElementById(id);
  const STATUS_TEXT = { pending: 'Проверка', online: 'В сети', degraded: 'Нестабильно', offline: 'Недоступен', paused: 'На паузе' };
  // id сервера известен сразу из URL окна — кнопки работают даже до прихода первых данных.
  let currentId = new URLSearchParams(window.location.search).get('id') || null;

  function fmtMs(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : v.toFixed(1);
  }

  function fmtPct(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return `${(v * 100).toFixed(v >= 0.9995 ? 2 : 1)}%`;
  }

  function targetOf(check) {
    if (!check) return '';
    if (check.protocol === 'tcp') return `${check.host}:${check.port}`;
    if (check.protocol === 'http') return check.url || '';
    return check.host || '';
  }

  function render(data) {
    if (!data || !data.server) return;
    const server = data.server;
    currentId = server.id;
    const st = data.status || {};
    const settings = data.settings || {};
    if (typeof settings.theme === 'string' && /^[a-z]+$/.test(settings.theme)) {
      document.documentElement.dataset.theme = settings.theme;
    }
    const status = st.status || (settings.pausedAll || server.enabled === false ? 'paused' : 'pending');
    const tile = $('sp-tile');
    tile.className = 'sp-tile status-' + status;
    tile.dataset.status = status;

    $('tile-mark').textContent = (server.name || 'S').trim().charAt(0).toUpperCase();
    $('tile-name').textContent = server.name;
    $('tile-name').title = server.name;
    const checks = Array.isArray(server.checks) ? server.checks : [];
    const target = checks.length > 1
      ? `${targetOf(checks[0])} +${checks.length - 1}`
      : targetOf(checks[0]);
    $('tile-target').textContent = target;
    $('tile-target').title = checks.map((c) => c.protocol.toUpperCase() + ' ' + targetOf(c)).join('\n');

    $('tile-status').className = 'tile-status status-' + status;
    $('tile-status-text').textContent = STATUS_TEXT[status] || status;
    $('tile-lat').textContent = st.latency != null ? `${fmtMs(st.latency)} мс` : '—';
    const up24 = st.uptime24;
    $('tile-up').textContent = up24 != null ? `24ч ${fmtPct(up24)}` : '';
    $('tile-up').title = up24 != null ? `Доступность за 24 часа: ${fmtPct(up24)}` : '';
    $('tile-track-fill').style.width = up24 != null ? `${Math.max(0, Math.min(100, up24 * 100))}%` : '0%';
  }

  if (api && typeof api.onTileData === 'function') api.onTileData(render);
  $('tile-open').addEventListener('click', () => { if (currentId) api.tileOpenServer(currentId).catch(() => {}); });
  $('tile-back').addEventListener('click', () => { if (currentId) api.reattachTile(currentId).catch(() => {}); });
  $('sp-tile').addEventListener('dblclick', (event) => {
    if (event.target.closest && event.target.closest('.tile-actions')) return;
    if (currentId) api.tileOpenServer(currentId);
  });
})();
