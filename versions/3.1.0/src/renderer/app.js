'use strict';

(function () {
  const api = window.serverPulse;
  const $ = (id) => document.getElementById(id);

  const RANGES = ['1h', '6h', '24h', '7d'];
  const RANGE_LABEL = { '1h': '1 час', '6h': '6 часов', '24h': '24 часа', '7d': '7 дней' };
  const STATUS_TEXT = { pending: 'Проверка', online: 'В сети', degraded: 'Нестабильно', offline: 'Недоступен', paused: 'На паузе' };
  const COMPACT_SCALE_MIN = 0.7;
  const COMPACT_SCALE_MAX = 1.5;
  const COMPACT_COL_MIN = 232;   // минимальная ширина карточки сервера в сетке, CSS px
  const COMPACT_COL_GAP = 8;
  const TOAST_ICON = { success: '#i-check', info: '#i-info', warn: '#i-alert', error: '#i-x', up: '#i-check', down: '#i-alert' };

  const state = {
    snapshot: null,
    servers: [],
    settings: null,
    statuses: {},
    summary: { total: 0, online: 0, offline: 0, degraded: 0, pending: 0, paused: 0 },
    selectedId: null,
    range: '24h',
    history: null,
    historyKey: null,
    historyLoading: false,
    historySeq: 0,
    historyTimer: null,
    editingId: null,
    sidebarRefs: new Map(),
    listSigs: { recent: null, incidents: null },
    confirmResolver: null,
    lastFocus: null
  };

  let chart = null;
  let pillEl = null;
  let pillText = null;
  let formSubmitting = false;
  let selectionSyncing = false;
  let fitLastHeight = 0;
  let hoverRow = null;
  let hoverOpenTimer = null;
  let hoverHideTimer = null;
  let hoverShown = false;
  let ctxMenuServer = null;
  let ctxMenuReturnFocus = null;
  const modalStack = [];

  /* ------------------------------------------------------------------ */
  /*  Вспомогательные функции                                            */
  /* ------------------------------------------------------------------ */

  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  }

  function plural(n, one, few, many) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return many;
    if (b > 1 && b < 5) return few;
    if (b === 1) return one;
    return many;
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function fmtClock(ts, seconds = true) {
    const d = new Date(ts);
    const hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return seconds ? hm + ':' + pad2(d.getSeconds()) : hm;
  }

  function fmtDay(ts) {
    const d = new Date(ts);
    return pad2(d.getDate()) + '.' + pad2(d.getMonth() + 1);
  }

  function fmtWhen(ts) {
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameDay ? fmtClock(ts) : fmtDay(ts) + ' ' + fmtClock(ts, false);
  }

  function fmtMsValue(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : v.toFixed(1);
  }

  function fmtUptime(u, digits = 2) {
    if (u === null || u === undefined || !Number.isFinite(u)) return '—';
    const p = Math.max(0, Math.min(1, u)) * 100;
    const half = 0.5 * Math.pow(10, -digits);
    if (p >= 100 - half) return '100%';
    return p.toFixed(digits) + '%';
  }

  function fmtInt(n) {
    return Number(n || 0).toLocaleString('ru-RU');
  }

  function fmtDuration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    if (total < 1) return '<1 с';
    if (total < 60) return total + ' с';
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m < 60) return s ? `${m} мин ${s} с` : `${m} мин`;
    const h = Math.floor(m / 60);
    const mm = m % 60;
    if (h < 24) return mm ? `${h} ч ${mm} мин` : `${h} ч`;
    const d = Math.floor(h / 24);
    const hh = h % 24;
    return hh ? `${d} д ${hh} ч` : `${d} д`;
  }

  function markIndex(id) {
    let sum = 0;
    for (let i = 0; i < id.length; i++) sum = (sum + id.charCodeAt(i)) % 997;
    return sum % 6;
  }

  function markLetter(name) {
    const m = String(name || '').match(/[\p{L}\p{N}]/u);
    return m ? m[0].toUpperCase() : '•';
  }

  function protoChip(server) {
    if (server.protocol === 'tcp') return 'TCP';
    if (server.protocol === 'icmp') return 'ICMP';
    return /^https:/i.test(server.url || '') ? 'HTTPS' : 'HTTP';
  }

  function protoLabelShort(server) {
    if (server.protocol === 'tcp') return 'TCP';
    if (server.protocol === 'icmp') return 'ICMP';
    return 'HTTP';
  }

  function targetOf(server) {
    if (server.protocol === 'tcp') return `${server.host}:${server.port}`;
    if (server.protocol === 'http') return server.url || '';
    return server.host || '';
  }

  function selectedServer() {
    return state.servers.find((s) => s.id === state.selectedId) || null;
  }

  function isCompactMode() {
    return !!(state.settings && state.settings.compactMode);
  }

  function compactScale() {
    const raw = state.settings ? Number(state.settings.compactScale) : 1;
    if (!Number.isFinite(raw)) return 1;
    return Math.round(Math.min(COMPACT_SCALE_MAX, Math.max(COMPACT_SCALE_MIN, raw)) * 100) / 100;
  }

  /** Высота окна подстраивается автоматически, пока пользователь не задал размер вручную. */
  function isCompactAutoFit() {
    return isCompactMode() && !!state.settings && !state.settings.compactSize;
  }

  /* ------------------------------------------------------------------ */
  /*  Тосты                                                              */
  /* ------------------------------------------------------------------ */

  function toast(message, type = 'info', timeout = 4200) {
    const container = $('toasts');
    const node = document.createElement('div');
    node.className = `toast toast-${type}`;
    node.setAttribute('role', type === 'error' || type === 'down' ? 'alert' : 'status');
    node.innerHTML = `<svg class="ico"><use href="${TOAST_ICON[type] || '#i-info'}"></use></svg><span></span>`;
    node.querySelector('span').textContent = String(message);
    container.appendChild(node);
    while (container.children.length > 4) container.removeChild(container.firstElementChild);

    let timer = null;
    const remove = () => {
      if (!node.isConnected) return;
      if (timer) { clearTimeout(timer); timer = null; }
      node.classList.add('is-leaving');
      setTimeout(() => node.remove(), 210);
    };
    node.addEventListener('click', remove);
    timer = setTimeout(remove, timeout);
  }

  /* ------------------------------------------------------------------ */
  /*  Модальные окна                                                     */
  /* ------------------------------------------------------------------ */

  function openModal(id) {
    const node = $(id);
    if (!node || modalStack.includes(id)) return;
    if (!modalStack.length) state.lastFocus = document.activeElement;
    node.hidden = false;
    modalStack.push(id);
  }

  function closeModal(id) {
    const node = $(id);
    if (!node) return;
    node.hidden = true;
    const index = modalStack.indexOf(id);
    if (index >= 0) modalStack.splice(index, 1);
    if (id === 'modal-confirm' && state.confirmResolver) {
      const resolve = state.confirmResolver;
      state.confirmResolver = null;
      resolve(false);
    }
    const focusTarget = state.lastFocus;
    state.lastFocus = null;
    if (!modalStack.length && focusTarget && typeof focusTarget.focus === 'function' && document.contains(focusTarget) && focusTarget.offsetParent !== null) {
      try { focusTarget.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  function askConfirm(options) {
    return new Promise((resolve) => {
      if (state.confirmResolver) {
        const prev = state.confirmResolver;
        state.confirmResolver = null;
        prev(false);
      }
      state.confirmResolver = resolve;
      const danger = options.danger !== false;
      $('confirm-title').textContent = options.title || 'Подтвердите действие';
      $('confirm-text').textContent = options.text || '';
      $('confirm-ok').textContent = options.okLabel || 'Подтвердить';
      $('confirm-cancel').textContent = options.cancelLabel || 'Отмена';
      $('confirm-ok').className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
      const icon = $('confirm-icon');
      icon.classList.toggle('is-info', !danger);
      icon.querySelector('use').setAttribute('href', danger ? '#i-alert' : '#i-info');
      openModal('modal-confirm');
      setTimeout(() => {
        const focusEl = danger ? $('confirm-cancel') : $('confirm-ok');
        if (focusEl) focusEl.focus();
      }, 0);
    });
  }

  function finishConfirm(result) {
    const resolve = state.confirmResolver;
    state.confirmResolver = null;
    closeModal('modal-confirm');
    if (resolve) resolve(result);
  }

  /* ------------------------------------------------------------------ */
  /*  Заголовок и сводка                                                 */
  /* ------------------------------------------------------------------ */

  function globalStateInfo() {
    const s = state.summary || { total: 0, online: 0, offline: 0, degraded: 0, pending: 0, paused: 0 };
    const settings = state.settings || {};
    if (!s.total) return { state: 'idle', text: 'Нет серверов' };
    if (settings.pausedAll) {
      return { state: 'paused', text: `Пауза · ${s.total} ${plural(s.total, 'сервер', 'сервера', 'серверов')}` };
    }
    if (s.offline > 0) {
      return { state: 'down', text: `Недоступно ${s.offline} из ${s.total}${s.degraded ? ` · нестабильно ${s.degraded}` : ''}` };
    }
    if (s.degraded > 0) return { state: 'warn', text: `Нестабильно ${s.degraded} из ${s.total}` };
    if (s.pending > 0) {
      if (s.online === 0 && s.paused === 0) return { state: 'pending', text: 'Проверка серверов…' };
      return { state: s.online > 0 ? 'up' : 'pending', text: `В сети ${s.online} из ${s.total} · проверяем ${s.pending}` };
    }
    if (s.online === s.total) {
      if (s.total === 1) return { state: 'up', text: 'Сервер в сети' };
      return { state: 'up', text: `Все ${s.total} ${plural(s.total, 'сервер', 'сервера', 'серверов')} в сети` };
    }
    if (s.online > 0) return { state: 'up', text: `В сети ${s.online} из ${s.total}` };
    if (s.paused === s.total) return { state: 'idle', text: 'Все серверы на паузе' };
    return { state: 'idle', text: `В сети 0 из ${s.total}` };
  }

  function renderTitlebar() {
    const settings = state.settings || {};
    const info = globalStateInfo();
    const compact = !!settings.compactMode;
    const s = state.summary || {};
    if (pillEl) {
      pillEl.dataset.state = info.state;
      let shortText = info.text;
      if (compact) {
        if (!s.total) shortText = '0';
        else if (settings.pausedAll) shortText = 'Пауза';
        else shortText = `${s.online}/${s.total}`;
      }
      pillText.textContent = shortText;
      pillEl.title = info.text;
    }

    const pausedAll = !!settings.pausedAll;
    const btnPause = $('btn-pause-all');
    btnPause.classList.toggle('is-active', pausedAll);
    btnPause.querySelector('use').setAttribute('href', pausedAll ? '#i-play' : '#i-pause');
    const pauseTitle = pausedAll ? 'Возобновить мониторинг' : 'Приостановить мониторинг';
    btnPause.title = pauseTitle;
    btnPause.setAttribute('aria-label', pauseTitle);
    btnPause.setAttribute('aria-pressed', String(pausedAll));

    const btnRefreshAll = $('btn-refresh-all');
    const refreshAllDisabled = pausedAll || !s.total;
    btnRefreshAll.disabled = refreshAllDisabled;
    btnRefreshAll.title = pausedAll ? 'Мониторинг на паузе' : 'Проверить все серверы сейчас';
    btnRefreshAll.setAttribute('aria-label', btnRefreshAll.title);

    const sideRefresh = $('btn-side-refresh');
    sideRefresh.disabled = refreshAllDisabled;
    sideRefresh.title = pausedAll ? 'Мониторинг на паузе' : 'Проверить все серверы сейчас';

    const btnPin = $('btn-pin');
    btnPin.classList.toggle('is-active', !!settings.alwaysOnTop);
    btnPin.setAttribute('aria-pressed', String(!!settings.alwaysOnTop));
    const pinTitle = settings.alwaysOnTop ? 'Снять режим «поверх всех окон»' : 'Поверх всех окон';
    btnPin.title = pinTitle;
    btnPin.setAttribute('aria-label', pinTitle);

    const btnCompact = $('btn-compact');
    btnCompact.classList.toggle('is-active', compact);
    btnCompact.setAttribute('aria-pressed', String(compact));
    const compactTitle = compact ? 'Обычный вид' : 'Компактный вид — список серверов';
    btnCompact.title = compactTitle;
    btnCompact.setAttribute('aria-label', compactTitle);
    btnCompact.querySelector('use').setAttribute('href', compact ? '#i-expand' : '#i-compact');
  }

  function renderFleet() {
    const s = state.summary || {};
    let weighted = 0;
    let checks = 0;
    for (const server of state.servers) {
      const st = state.statuses[server.id];
      if (!st) continue;
      const c = Number(st.checks24) || 0;
      if (c > 0 && st.uptime24 !== null && st.uptime24 !== undefined && Number.isFinite(st.uptime24)) {
        checks += c;
        weighted += st.uptime24 * c;
      }
    }
    const valEl = $('fleet-uptime');
    const fillEl = $('fleet-meter-fill');
    const markEl = $('fleet-mark');
    const subEl = $('fleet-sub');

    if (!s.total) {
      valEl.textContent = '—';
      fillEl.style.width = '0%';
      fillEl.dataset.tone = '';
      markEl.dataset.tone = '';
      markEl.style.visibility = 'hidden';
      subEl.textContent = 'Добавьте серверы для мониторинга';
      return;
    }
    if (!checks) {
      valEl.textContent = '—';
      fillEl.style.width = '0%';
      fillEl.dataset.tone = '';
      markEl.dataset.tone = '';
      markEl.style.visibility = 'hidden';
      subEl.textContent = state.settings && state.settings.pausedAll ? 'Мониторинг на паузе' : 'Ожидание первых проверок';
      return;
    }
    const u = weighted / checks;
    const tone = u >= 0.99 ? 'ok' : (u >= 0.95 ? 'warn' : 'bad');
    valEl.textContent = fmtUptime(u, 2);
    fillEl.style.width = (Math.round(u * 1000) / 10) + '%';
    fillEl.dataset.tone = tone;
    markEl.dataset.tone = tone;
    markEl.style.visibility = 'visible';
    const pausedText = state.settings && state.settings.pausedAll;
    subEl.textContent = pausedText
      ? `Мониторинг на паузе · проверок ${fmtInt(checks)}`
      : s.offline > 0
        ? `Недоступно ${s.offline} из ${s.total} · проверок ${fmtInt(checks)}`
        : `В сети ${s.online} из ${s.total} · проверок ${fmtInt(checks)}`;
  }

  /* ------------------------------------------------------------------ */
  /*  Боковая панель                                                     */
  /* ------------------------------------------------------------------ */

  function sparkSvg(spark) {
    const SLOTS = 24;
    const W = 160;
    const H = 20;
    if (!spark || !spark.length) return '';
    const vals = [];
    for (const p of spark) {
      if (p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) vals.push(p.ms);
    }
    const maxMs = vals.length ? Math.max.apply(null, vals) : 0;
    const count = Math.min(SLOTS, spark.length);
    const offset = SLOTS - count;
    const slot = W / SLOTS;
    const bw = Math.max(2.4, slot - 2.2);
    let out = '';
    for (let i = 0; i < count; i++) {
      const p = spark[i];
      if (!p.total) continue;
      const x = (offset + i) * slot + (slot - bw) / 2;
      let height;
      let fill;
      let opacity;
      if (p.uptime >= 0.9995 && p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) {
        const ratio = maxMs > 0 ? Math.max(0, Math.min(1, p.ms / maxMs)) : 0;
        height = Math.round(14 - 7 * ratio);
        fill = '#38bdf8';
        opacity = 0.95 - 0.45 * ratio;
      } else if (p.uptime > 0) {
        height = 5 + Math.round(8 * p.uptime);
        fill = '#fbbf24';
        opacity = 0.9;
      } else {
        height = 5;
        fill = '#fb7185';
        opacity = 0.95;
      }
      const y = H - height - 0.5;
      out += `<rect x="${x.toFixed(2)}" y="${y}" width="${bw.toFixed(2)}" height="${height}" rx="1.2" fill="${fill}" opacity="${opacity.toFixed(2)}"/>`;
    }
    if (!out) return '';
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${out}</svg>`;
  }

  function sidebarLatency(statusName, st) {
    if (statusName === 'paused') return 'пауза';
    if (statusName === 'pending') return '…';
    if (statusName === 'offline') return 'нет ответа';
    if (statusName === 'degraded') return st && st.latency != null ? `${st.latency} мс` : 'сбой';
    return st && st.latency != null ? `${st.latency} мс` : '—';
  }

  function patchSidebarItem(id, refsArg, serverArg) {
    const refs = refsArg || state.sidebarRefs.get(id);
    const server = serverArg || state.servers.find((s) => s.id === id);
    if (!refs || !server) return;
    const st = state.statuses[id] || null;
    let stName = st && st.status ? st.status : (state.settings && state.settings.pausedAll ? 'paused' : (server.enabled ? 'pending' : 'paused'));
    if (stName === 'paused' && !state.settings.pausedAll && server.enabled) stName = 'paused';
    refs.root.className = 'server-item status-' + stName;
    refs.root.dataset.status = stName;
    refs.root.setAttribute('aria-selected', String(id === state.selectedId));
    refs.orb.className = 'si-orb status-' + stName;
    refs.latency.textContent = sidebarLatency(stName, st);
    refs.uptime.textContent = st && st.uptime24 !== null && st.uptime24 !== undefined ? fmtUptime(st.uptime24, 1) : '—';
    const svg = sparkSvg(st && st.spark ? st.spark : []);
    if (refs.lastSpark !== svg) {
      refs.spark.innerHTML = svg;
      refs.lastSpark = svg;
    }
  }

  function renderSidebar() {
    hideCompactHover();
    closeContextMenu();
    const list = $('server-list');
    list.innerHTML = '';
    state.sidebarRefs.clear();
    $('server-count').textContent = String(state.servers.length);
    const compact = isCompactMode();

    if (!state.servers.length) {
      const empty = document.createElement('div');
      empty.className = 'server-list-empty';
      empty.textContent = 'Список пуст. Нажмите «Добавить», чтобы начать мониторинг.';
      list.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const server of state.servers) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'server-item';
      btn.dataset.id = server.id;
      btn.setAttribute('role', 'option');
      btn.innerHTML = '<span class="si-orb"></span><span class="si-body"><span class="si-row"><span class="si-name"></span><span class="si-latency"></span></span><span class="si-row si-row-mid"><span class="si-proto"></span><span class="si-target"></span><span class="si-uptime"></span></span><span class="si-spark"></span></span>';

      const nameEl = btn.querySelector('.si-name');
      nameEl.textContent = server.name;
      nameEl.title = compact ? '' : server.name;
      btn.querySelector('.si-proto').textContent = protoLabelShort(server);
      const target = targetOf(server);
      const targetEl = btn.querySelector('.si-target');
      targetEl.textContent = target;
      targetEl.title = compact ? '' : target;

      const refs = {
        root: btn,
        orb: btn.querySelector('.si-orb'),
        latency: btn.querySelector('.si-latency'),
        uptime: btn.querySelector('.si-uptime'),
        spark: btn.querySelector('.si-spark'),
        target: targetEl,
        name: nameEl,
        lastSpark: null
      };
      state.sidebarRefs.set(server.id, refs);
      patchSidebarItem(server.id, refs, server);
      btn.addEventListener('click', () => openServerDetails(server));

      // В компактном виде у строки есть кнопка «⋮» с меню действий (доступна также по правому клику).
      const wrap = document.createElement('div');
      wrap.className = 'si-wrap';
      wrap.setAttribute('role', 'presentation');
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'si-more';
      more.title = 'Действия с сервером';
      more.setAttribute('aria-label', `Действия с сервером «${server.name}»`);
      more.setAttribute('aria-haspopup', 'menu');
      more.innerHTML = '<svg class="ico"><use href="#i-more"></use></svg>';
      more.addEventListener('click', (event) => {
        event.stopPropagation();
        const r = more.getBoundingClientRect();
        openServerContextMenu(server, r.left, r.bottom + 4, more);
      });
      more.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        openServerContextMenu(server, event.clientX, event.clientY, more);
      });
      wrap.append(btn, more);
      frag.appendChild(wrap);
    }
    list.appendChild(frag);
  }

  /** Открывает подробную карточку сервера: в компактном виде — с разворотом окна. */
  function openServerDetails(server) {
    if (!server) return;
    closeContextMenu();
    if (isCompactMode()) {
      hideCompactHover();
      selectServer(server.id);
      api.updateSettings({ compactMode: false }).catch(() => {});
      return;
    }
    selectServer(server.id);
  }

  function patchAllSidebar() {
    for (const server of state.servers) patchSidebarItem(server.id);
  }

  /* ------------------------------------------------------------------ */
  /*  Компактный вид: раскладка, масштаб, высота окна                    */
  /* ------------------------------------------------------------------ */

  /** Ширина содержимого списка серверов (без полей и полосы прокрутки), CSS px. */
  function listInnerWidth() {
    const list = $('server-list');
    const cs = getComputedStyle(list);
    const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    return Math.max(0, list.clientWidth - pad);
  }

  /**
   * Раскладка компактного списка: одна колонка (вертикальный список) или сетка,
   * если окно растянуто по горизонтали. Возвращает число колонок.
   */
  function updateCompactLayout() {
    const app = $('app');
    const compact = isCompactMode();
    app.classList.toggle('compact', compact);
    if (!compact) {
      app.classList.remove('compact-grid');
      app.style.removeProperty('--compact-cols');
      return 1;
    }
    const inner = listInnerWidth();
    const cols = inner > 0 ? Math.max(1, Math.floor((inner + COMPACT_COL_GAP) / (COMPACT_COL_MIN + COMPACT_COL_GAP))) : 1;
    app.classList.toggle('compact-grid', cols >= 2);
    app.style.setProperty('--compact-cols', String(cols));
    return cols;
  }

  /** Правый отступ заголовка под нативные кнопки окна (свернуть/развернуть/закрыть). */
  function updateCaptionSafe() {
    if (!isCompactMode()) {
      document.documentElement.style.removeProperty('--cap-safe');
      return;
    }
    let capCss = 0;
    const overlay = navigator.windowControlsOverlay;
    if (overlay && typeof overlay.getTitlebarAreaRect === 'function') {
      try {
        const rect = overlay.getTitlebarAreaRect();
        if (rect && rect.width > 0) capCss = Math.max(0, window.innerWidth - rect.width);
      } catch { /* ignore */ }
    }
    if (!(capCss > 0)) capCss = 96 / compactScale();
    document.documentElement.style.setProperty('--cap-safe', Math.ceil(capCss + 8) + 'px');
  }

  function renderCompactZoom() {
    if (!state.settings) return;
    const compact = isCompactMode();
    const scale = compactScale();
    const pct = Math.round(scale * 100) + '%';
    const zoomBox = $('compact-zoom');
    if (zoomBox) zoomBox.hidden = !compact;
    const row = $('row-compact-scale');
    if (row) row.hidden = !compact;
    const rowFit = $('row-compact-autofit');
    if (rowFit) rowFit.hidden = !compact;
    const chkFit = $('chk-compact-autofit');
    if (chkFit) chkFit.checked = !(state.settings && state.settings.compactSize);
    document.querySelectorAll('[data-compact-scale-value]').forEach((el) => { el.textContent = pct; });
    const atMin = scale <= COMPACT_SCALE_MIN + 0.001;
    const atMax = scale >= COMPACT_SCALE_MAX - 0.001;
    document.querySelectorAll('[data-scale-action="out"]').forEach((btn) => { btn.disabled = atMin; });
    document.querySelectorAll('[data-scale-action="in"]').forEach((btn) => { btn.disabled = atMax; });
  }

  let scalePending = false;
  async function changeCompactScale(action) {
    if (!isCompactMode() || !api || typeof api.compactScale !== 'function') return;
    if (scalePending) return;
    scalePending = true;
    try {
      const res = await api.compactScale(action);
      if (!res || !res.ok) toast('Не удалось изменить масштаб', 'error');
    } catch {
      toast('Не удалось изменить масштаб', 'error');
    } finally {
      scalePending = false;
    }
  }

  function measureCompactHeight() {
    const title = $('titlebar');
    const sidebar = $('sidebar');
    const head = sidebar.querySelector('.sidebar-head');
    const list = $('server-list');
    const foot = sidebar.querySelector('.sidebar-foot');
    const cs = getComputedStyle(list);
    const padTop = parseFloat(cs.paddingTop) || 0;
    const padBottom = parseFloat(cs.paddingBottom) || 0;
    const gap = parseFloat(cs.rowGap) || parseFloat(cs.gap) || 0;
    const grid = $('app').classList.contains('compact-grid');
    let content = 0;
    const children = list.children;

    if (grid && children.length) {
      // В сетке высота строки — максимум по карточкам этой строки.
      const cols = Math.max(1, parseInt($('app').style.getPropertyValue('--compact-cols'), 10) || 2);
      let rows = 0;
      for (let i = 0; i < children.length; i += cols) {
        let rowH = 0;
        for (let j = i; j < Math.min(i + cols, children.length); j++) {
          rowH = Math.max(rowH, children[j].getBoundingClientRect().height);
        }
        rows += rowH;
      }
      content = rows + Math.max(0, Math.ceil(children.length / cols) - 1) * gap;
    } else {
      for (let i = 0; i < children.length; i++) {
        content += children[i].getBoundingClientRect().height;
        if (i > 0) content += gap;
      }
    }
    const listNatural = padTop + padBottom + content;
    return Math.ceil(
      title.getBoundingClientRect().height +
      head.getBoundingClientRect().height +
      listNatural +
      foot.getBoundingClientRect().height
    ) + 1;
  }

  function fitCompactHeight(force = false) {
    if (!state.snapshot || !isCompactAutoFit()) {
      fitLastHeight = 0;
      return;
    }
    const height = measureCompactHeight();
    if (!Number.isFinite(height) || height <= 0) return;
    if (!force && Math.abs(height - fitLastHeight) < 1) return;
    fitLastHeight = height;
    api.fitCompactHeight(height);
  }

  function clearHoverTimers() {
    if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
    if (hoverHideTimer) { clearTimeout(hoverHideTimer); hoverHideTimer = null; }
  }

  function hideCompactHover() {
    clearHoverTimers();
    hoverRow = null;
    if (hoverShown) {
      hoverShown = false;
      api.hoverHide();
    }
  }

  function resetCompactHover() {
    clearHoverTimers();
    hoverRow = null;
    hoverShown = false;
  }

  function showCompactHover(row) {
    if (!isCompactMode() || !state.snapshot) return;
    if (!row || !row.isConnected) return;
    const serverId = row.dataset.id;
    if (!serverId) return;
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) return;
    hoverShown = true;
    api.hoverShow({
      serverId,
      rect: { top: Math.round(rect.top), height: Math.round(rect.height) }
    });
  }

  function handleListHoverOver(event) {
    if (!isCompactMode() || isContextMenuOpen()) return;
    const row = event.target && event.target.closest ? event.target.closest('.server-item') : null;
    if (!row) return;
    if (row === hoverRow) {
      if (hoverHideTimer) { clearTimeout(hoverHideTimer); hoverHideTimer = null; }
      return;
    }
    clearHoverTimers();
    hoverRow = row;
    if (hoverShown) {
      showCompactHover(row);
      return;
    }
    hoverOpenTimer = setTimeout(() => {
      hoverOpenTimer = null;
      if (hoverRow === row && row.isConnected) showCompactHover(row);
    }, 90);
  }

  function handleListHoverOut(event) {
    if (!isCompactMode()) return;
    const row = event.target && event.target.closest ? event.target.closest('.server-item') : null;
    if (!row) return;
    const to = event.relatedTarget;
    if (to && row.contains(to)) return;
    const nextRow = to && to.closest ? to.closest('.server-item') : null;
    if (nextRow) return; // Переход на другую строку обработает mouseover.
    // Курсор ушёл со строк: отменяем отложенное открытие и прячем карточку с небольшой задержкой.
    hoverRow = null;
    if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
    if (!hoverShown) return;
    if (hoverHideTimer) clearTimeout(hoverHideTimer);
    hoverHideTimer = setTimeout(() => {
      hoverHideTimer = null;
      hideCompactHover();
    }, 70);
  }

  /* ------------------------------------------------------------------ */
  /*  Меню действий с сервером (правый клик по строке или кнопка «⋮»)    */
  /* ------------------------------------------------------------------ */

  function isContextMenuOpen() {
    const menu = $('ctx-menu');
    return !!(menu && !menu.hidden);
  }

  function closeContextMenu(options = {}) {
    const menu = $('ctx-menu');
    ctxMenuServer = null;
    const target = ctxMenuReturnFocus;
    ctxMenuReturnFocus = null;
    if (menu && !menu.hidden) {
      menu.hidden = true;
      menu.innerHTML = '';
    }
    if (options.restoreFocus && target && target.isConnected) {
      try { target.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  function openServerContextMenu(server, clientX, clientY, returnFocusEl) {
    const menu = $('ctx-menu');
    if (!menu || !server) return;
    hideCompactHover();
    const pausedAll = !!(state.settings && state.settings.pausedAll);
    const canCheck = !pausedAll && server.enabled;
    const item = (action, icon, label, opts = {}) =>
      `<button type="button" class="ctx-item${opts.danger ? ' ctx-danger' : ''}" role="menuitem" data-ctx-action="${action}"${opts.disabled ? ' disabled' : ''}><svg class="ico"><use href="#${icon}"></use></svg><span>${esc(label)}</span></button>`;
    const parts = [];
    parts.push(`<div class="ctx-head" title="${esc(server.name)}">${esc(server.name)}</div>`);
    parts.push(item('open', 'i-activity', isCompactMode() ? 'Открыть подробный график' : 'Открыть карточку сервера'));
    parts.push(item('refresh', 'i-refresh', 'Проверить сейчас', { disabled: !canCheck }));
    parts.push('<div class="ctx-sep" role="separator"></div>');
    parts.push(item('reset', 'i-rotate', 'Сбросить статистику сервера…', { danger: true }));
    parts.push(item('reset-all', 'i-rotate', 'Сбросить статистику всех серверов…', { danger: true }));

    menu.innerHTML = parts.join('');
    ctxMenuServer = server;
    ctxMenuReturnFocus = returnFocusEl || null;
    menu.hidden = false;

    // Позиционируем меню рядом с курсором/кнопкой, не давая выйти за пределы окна.
    const rect = menu.getBoundingClientRect();
    const w = rect.width || 240;
    const h = rect.height || 200;
    const pad = 8;
    let x = clientX;
    let y = clientY;
    if (x + w > window.innerWidth - pad) x = window.innerWidth - w - pad;
    if (y + h > window.innerHeight - pad) y = Math.max(pad, clientY - h);
    x = Math.max(pad, Math.min(x, window.innerWidth - w - pad));
    y = Math.max(pad, Math.min(y, window.innerHeight - h - pad));
    menu.style.left = Math.round(x) + 'px';
    menu.style.top = Math.round(y) + 'px';

    const first = menu.querySelector('.ctx-item:not(:disabled)');
    if (first) {
      try { first.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  async function handleServerMenuAction(action, server) {
    if (!server) return;
    if (action === 'open') {
      openServerDetails(server);
      return;
    }
    if (action === 'refresh') {
      if (state.settings && state.settings.pausedAll) return;
      const res = await api.refresh(server.id);
      if (!res || !res.ok) toast('Не удалось запустить проверку', 'warn');
      return;
    }
    if (action === 'reset') {
      resetServerHistory(server);
      return;
    }
    if (action === 'reset-all') {
      resetAllHistory();
    }
  }

  async function resetServerHistory(server) {
    if (!server) return;
    const confirmed = await askConfirm({
      title: 'Сбросить статистику сервера?',
      text: `Графики, история проверок и инциденты сервера «${server.name}» будут удалены. Сервер и его настройки сохранятся.`,
      okLabel: 'Сбросить'
    });
    if (!confirmed) return;
    const res = await api.clearHistory(server.id);
    if (res && res.ok) toast(`Статистика «${server.name}» сброшена`, 'success');
    else toast((res && res.error) || 'Не удалось сбросить статистику', 'error');
  }

  async function resetAllHistory() {
    const confirmed = await askConfirm({
      title: 'Сбросить статистику всех серверов?',
      text: 'Будут удалены графики, история проверок и инциденты всех серверов. Список серверов и настройки сохранятся.',
      okLabel: 'Сбросить'
    });
    if (!confirmed) return;
    const res = await api.clearHistory(null);
    if (res && res.ok) toast('Статистика всех серверов сброшена', 'success');
    else toast((res && res.error) || 'Не удалось сбросить статистику', 'error');
  }

  /* ------------------------------------------------------------------ */
  /*  Основная область: карточка сервера                                 */
  /* ------------------------------------------------------------------ */

  function renderHero(server) {
    const st = state.statuses[server.id] || {};
    const stName = st.status || 'pending';
    const settings = state.settings || {};
    const globalPause = !!settings.pausedAll;

    $('hero').dataset.status = stName;

    const mark = $('hero-mark');
    mark.className = 'hero-mark mark-' + markIndex(server.id);
    mark.textContent = markLetter(server.name);

    $('hero-name').textContent = server.name;
    $('hero-status').className = 'status-pill status-' + stName;
    $('hero-status-text').textContent = STATUS_TEXT[stName] || stName;
    $('hero-proto').textContent = protoChip(server);

    const target = targetOf(server);
    const targetEl = $('hero-target');
    targetEl.textContent = target;
    targetEl.title = target;

    const paused = globalPause || !server.enabled;
    const btnToggle = $('btn-toggle-server');
    btnToggle.querySelector('use').setAttribute('href', paused ? '#i-play' : '#i-pause');
    $('label-toggle').textContent = paused ? 'Запустить' : 'Пауза';
    const toggleTitle = globalPause ? 'Возобновить мониторинг' : (server.enabled ? 'Приостановить проверки' : 'Возобновить проверки');
    btnToggle.title = toggleTitle;
    btnToggle.setAttribute('aria-label', toggleTitle);

    const btnRefresh = $('btn-refresh-server');
    btnRefresh.disabled = paused || !!st.checking;
    btnRefresh.classList.toggle('is-spinning', !!st.checking && !paused);
    const refreshTitle = paused ? 'Сервер на паузе' : (st.checking ? 'Проверка выполняется…' : 'Проверить сейчас');
    btnRefresh.title = refreshTitle;
    btnRefresh.setAttribute('aria-label', refreshTitle);

    const latEl = $('hero-latency');
    const unitEl = $('hero-latency-unit');
    const subEl = $('hero-latency-sub');
    const metric = $('metric-primary');
    let latText = '—';
    let unitText = '';
    let subText = '';
    let tone = '';

    if (stName === 'paused') {
      subText = globalPause ? 'Общая пауза мониторинга' : 'Проверки приостановлены';
    } else if (stName === 'pending') {
      subText = st.checking ? 'Идёт проверка…' : 'Ожидание проверки';
    } else if (stName === 'online') {
      if (st.latency != null) {
        latText = fmtMsValue(st.latency);
        unitText = 'мс';
      }
      subText = st.checking ? 'Идёт проверка…' : (st.lastCheck ? `Проверено в ${fmtClock(st.lastCheck)}` : 'В сети');
    } else if (stName === 'degraded') {
      tone = 'warn';
      subText = st.checking
        ? 'Идёт проверка…'
        : `${st.lastError || 'Нет ответа'} · сбой ${st.consecutiveFailures || 1} из ${server.failureThreshold}`;
    } else if (stName === 'offline') {
      tone = 'bad';
      subText = st.checking ? 'Идёт проверка…' : (st.lastError || 'Сервер не отвечает');
    }
    latEl.textContent = latText;
    unitEl.textContent = unitText;
    subEl.textContent = subText;
    subEl.title = subText;
    metric.dataset.tone = tone;

    $('hero-uptime24').textContent = fmtUptime(st.uptime24, 2);
    const checks = Number(st.checks24) || 0;
    $('hero-checks24').textContent = `${fmtInt(checks)} ${plural(checks, 'проверка', 'проверки', 'проверок')}`;
    $('hero-uptime7d').textContent = fmtUptime(st.uptime7d, 2);
    const inc24 = Number(st.incidents24) || 0;
    $('hero-incidents24').textContent = `${fmtInt(inc24)} ${plural(inc24, 'инцидент', 'инцидента', 'инцидентов')} за сутки`;
    const avg = st.avgMs24;
    $('hero-avg24').textContent = avg != null ? fmtMsValue(avg) : '—';
    $('hero-avg24-unit').textContent = avg != null ? 'мс' : '';
    $('hero-minmax24').textContent = st.minMs24 != null
      ? `мин ${fmtMsValue(st.minMs24)} · макс ${fmtMsValue(st.maxMs24)} мс`
      : 'мин — · макс —';
  }

  function renderRecent(server) {
    const st = state.statuses[server.id];
    const recent = st && Array.isArray(st.recent) ? st.recent : [];
    $('recent-meta').textContent = recent.length ? `Последние ${recent.length}` : '';
    const sig = recent.map((r) => `${r.t}|${r.ok ? 1 : 0}|${r.ms}|${r.error || ''}|${r.detail || ''}`).join('~');
    if (sig === state.listSigs.recent) return;
    state.listSigs.recent = sig;

    const list = $('recent-list');
    if (!recent.length) {
      list.innerHTML = '<div class="list-empty"><svg class="ico"><use href="#i-clock"></use></svg><span>Проверок ещё не было.<br>Результаты появятся после первого опроса.</span></div>';
      return;
    }
    list.innerHTML = recent.map((r) => {
      const ok = !!r.ok;
      const main = ok ? `Успешно${r.ms != null ? ` · ${r.ms} мс` : ''}` : (r.error || 'Ошибка проверки');
      const detail = ok
        ? (r.detail || 'Соединение установлено')
        : (r.detail && r.detail !== r.error ? r.detail : 'Неудачная проверка');
      return `<div class="check-row ${ok ? 'ok' : 'fail'}"><span class="check-icon"><svg class="ico"><use href="#${ok ? 'i-check' : 'i-x'}"></use></svg></span><span class="check-body"><span class="check-main">${esc(main)}</span><span class="check-detail">${esc(detail)}</span></span><span class="check-time">${fmtClock(r.t)}</span></div>`;
    }).join('');
  }

  function renderIncidents(server) {
    const st = state.statuses[server.id];
    const incidents = st && Array.isArray(st.incidents) ? st.incidents : [];
    $('incident-count').textContent = String(incidents.length);
    const sig = incidents.map((i) => `${i.start}|${i.end === null || i.end === undefined ? 'x' : i.end}|${i.reason}`).join('~');
    if (sig === state.listSigs.incidents) return;
    state.listSigs.incidents = sig;

    const list = $('incident-list');
    if (!incidents.length) {
      list.innerHTML = '<div class="list-empty"><svg class="ico"><use href="#i-shield"></use></svg><span>Инцидентов не зафиксировано.<br>Сервер отвечал стабильно.</span></div>';
      return;
    }
    const now = Date.now();
    list.innerHTML = incidents.map((inc) => {
      const active = inc.end === null || inc.end === undefined;
      const duration = active
        ? `<span class="incident-duration" data-incident-start="${inc.start}">${fmtDuration(now - inc.start)}</span>`
        : `<span class="incident-duration">${fmtDuration(inc.end - inc.start)}</span>`;
      const sub = active
        ? `${fmtWhen(inc.start)} — идёт сейчас`
        : `${fmtWhen(inc.start)} — ${fmtWhen(inc.end)}`;
      return `<div class="incident-row ${active ? 'is-active' : ''}"><span class="incident-dot"></span><div class="incident-body"><div class="incident-top"><span class="incident-reason">${esc(inc.reason || 'Нет ответа')}</span>${duration}</div><div class="incident-sub">${esc(sub)}</div></div></div>`;
    }).join('');
  }

  function tickDurations() {
    const now = Date.now();
    document.querySelectorAll('#incident-list [data-incident-start]').forEach((node) => {
      const start = Number(node.dataset.incidentStart);
      if (Number.isFinite(start)) node.textContent = fmtDuration(now - start);
    });
  }

  /* ------------------------------------------------------------------ */
  /*  График и история                                                   */
  /* ------------------------------------------------------------------ */

  function currentHistoryForSelection() {
    const key = `${state.selectedId}|${state.range}`;
    return state.history && state.history._key === key ? state.history : null;
  }

  function updateChartEmpty() {
    const box = $('chart-empty');
    const h = currentHistoryForSelection();
    if (h && h.points && h.points.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const titleEl = $('chart-empty-title');
    const textEl = $('chart-empty-text');
    const server = selectedServer();
    const paused = !!(server && (state.settings.pausedAll || !server.enabled));
    if (state.historyLoading) {
      titleEl.textContent = 'Загрузка истории…';
      textEl.textContent = 'Получаем данные наблюдений';
    } else if (paused) {
      titleEl.textContent = 'Сервер на паузе';
      textEl.textContent = 'Проверки приостановлены — новые точки не появляются';
    } else {
      titleEl.textContent = 'Собираем данные';
      textEl.textContent = 'График появится после первых проверок';
    }
  }

  function renderChartInfo() {
    $('chart-sub').textContent = `Задержка ответа и доступность за ${RANGE_LABEL[state.range] || '24 часа'}`;
    const ps = $('period-summary');
    const h = currentHistoryForSelection();
    if (!h || !h.stats || !h.stats.total) {
      ps.innerHTML = `<span class="ps-item">${state.historyLoading ? 'Загрузка истории…' : 'Данных за период пока нет'}</span>`;
    } else {
      const st = h.stats;
      const parts = [];
      parts.push(`<span class="ps-item">Доступность <b>${fmtUptime(st.uptime, 2)}</b></span>`);
      if (st.avgMs != null) parts.push(`<span class="ps-item">Средняя <b>${fmtMsValue(st.avgMs)} мс</b></span>`);
      parts.push(`<span class="ps-item">Проверок <b>${fmtInt(st.total)}</b></span>`);
      parts.push(`<span class="ps-item">Инцидентов <b>${fmtInt(h.incidents || 0)}</b></span>`);
      ps.innerHTML = parts.join('');
    }
    updateChartEmpty();
  }

  function renderRangeTabs() {
    $('range-tabs').querySelectorAll('button[data-range]').forEach((btn) => {
      const active = btn.dataset.range === state.range;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', String(active));
    });
  }

  async function loadHistory(force = false) {
    const id = state.selectedId;
    const range = state.range;
    if (!id) {
      state.historySeq++;
      state.history = null;
      state.historyKey = null;
      state.historyLoading = false;
      if (chart) chart.setData(null);
      renderChartInfo();
      return;
    }
    const key = `${id}|${range}`;
    if (!force && state.historyKey === key) return;
    const same = !!(state.history && state.history._key === key);
    if (!same) {
      state.history = null;
      if (chart) chart.setData(null);
    }
    const seq = ++state.historySeq;
    state.historyKey = key;
    state.historyLoading = true;
    renderChartInfo();
    try {
      const res = await api.queryHistory(id, range);
      if (seq !== state.historySeq) return;
      if (!res || !res.ok) throw new Error((res && res.error) || 'Не удалось загрузить историю');
      if (state.selectedId !== id || state.range !== range) return;
      res._key = key;
      state.history = res;
      state.historyLoading = false;
      if (chart) chart.setData({ points: res.points, from: res.from, to: res.to, range: res.range });
      renderChartInfo();
    } catch (err) {
      if (seq !== state.historySeq) return;
      state.historyLoading = false;
      state.history = null;
      state.historyKey = null;
      if (chart) chart.setData(null);
      renderChartInfo();
    }
  }

  function scheduleHistoryRefresh() {
    if (state.historyTimer) return;
    state.historyTimer = setTimeout(() => {
      state.historyTimer = null;
      if (state.selectedId) loadHistory(true);
    }, 450);
  }

  function setRange(range) {
    if (!RANGES.includes(range) || range === state.range) return;
    state.range = range;
    if (state.settings) state.settings.chartRange = range;
    renderRangeTabs();
    api.updateSettings({ chartRange: range }).catch(() => {});
    loadHistory(true);
  }

  /* ------------------------------------------------------------------ */
  /*  Компоновка основной области                                        */
  /* ------------------------------------------------------------------ */

  function renderMain() {
    const server = selectedServer();
    if (!server) {
      $('detail').hidden = true;
      $('empty-state').hidden = false;
      state.listSigs.recent = null;
      state.listSigs.incidents = null;
      loadHistory();
      return;
    }
    $('empty-state').hidden = true;
    $('detail').hidden = false;
    renderHero(server);
    renderRangeTabs();
    renderChartInfo();
    renderRecent(server);
    renderIncidents(server);
    loadHistory();
  }

  function selectServer(id, options = {}) {
    if (!id) return;
    const exists = state.servers.some((s) => s.id === id);
    if (!options.force && (id === state.selectedId || !exists)) return;
    state.selectedId = id;
    state.listSigs.recent = null;
    state.listSigs.incidents = null;
    api.updateSettings({ selectedServerId: id }).catch(() => {});
    if (state.servers.some((s) => s.id === id)) {
      renderSidebar();
      renderMain();
    }
  }

  function syncSelectedSetting() {
    if (selectionSyncing || !state.settings || !state.selectedId) return;
    if (state.settings.selectedServerId === state.selectedId) return;
    selectionSyncing = true;
    api.updateSettings({ selectedServerId: state.selectedId })
      .catch(() => {})
      .finally(() => { selectionSyncing = false; });
  }

  function applySnapshot(snap) {
    if (!snap || !Array.isArray(snap.servers) || !snap.settings) return;
    const prevSelected = state.selectedId;

    state.snapshot = snap;
    state.servers = snap.servers;
    state.settings = snap.settings;
    state.statuses = snap.statuses || {};
    state.summary = snap.summary || { total: 0, online: 0, offline: 0, degraded: 0, pending: 0, paused: 0 };

    const ids = new Set(state.servers.map((s) => s.id));
    let selected = state.selectedId && ids.has(state.selectedId) ? state.selectedId : null;
    if (!selected) {
      if (state.settings.selectedServerId && ids.has(state.settings.selectedServerId)) selected = state.settings.selectedServerId;
      else if (state.servers.length) selected = state.servers[0].id;
    }
    state.selectedId = selected;

    if (RANGES.includes(state.settings.chartRange)) {
      if (state.settings.chartRange !== state.range) state.range = state.settings.chartRange;
    } else if (!RANGES.includes(state.range)) {
      state.range = '24h';
    }

    if (prevSelected !== state.selectedId) {
      state.listSigs.recent = null;
      state.listSigs.incidents = null;
    }

    renderAll();
    syncSelectedSetting();
  }

  function renderAll() {
    if (!state.settings) return;
    const compact = !!state.settings.compactMode;
    $('app').classList.toggle('compact', compact);
    updateCompactLayout();
    renderTitlebar();
    renderSidebar();
    renderFleet();
    renderMain();
    renderCompactZoom();
    updateCaptionSafe();
    if (modalStack.includes('modal-settings')) syncSettingsModal();
    if (compact) fitCompactHeight(true);
    else fitLastHeight = 0;
    if (compact) {
      requestAnimationFrame(() => {
        if (!isCompactMode()) return;
        updateCompactLayout();
        updateCaptionSafe();
      });
    }
  }

  function handleStatus(payload) {
    if (!state.snapshot || !payload || !payload.status || !payload.status.id) return;
    const status = payload.status;
    const id = status.id;
    state.statuses[id] = status;
    state.snapshot.statuses = state.statuses;
    if (payload.summary) {
      state.summary = payload.summary;
      state.snapshot.summary = payload.summary;
    }
    patchSidebarItem(id);
    renderTitlebar();
    renderFleet();
    if (id === state.selectedId) {
      const server = selectedServer();
      if (server) {
        renderHero(server);
        renderRecent(server);
        renderIncidents(server);
      }
      scheduleHistoryRefresh();
    }
  }

  function handleAlert(alert) {
    if (!alert) return;
    if (alert.type === 'down') {
      toast(`${alert.serverName}: недоступен${alert.error ? ` — ${alert.error}` : ''}`, 'down', 6500);
    } else if (alert.type === 'up') {
      toast(`${alert.serverName}: снова в сети${alert.latency != null ? ` · ${alert.latency} мс` : ''}`, 'up', 4500);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Действия с серверами                                               */
  /* ------------------------------------------------------------------ */

  async function onToggleSelected() {
    const server = selectedServer();
    if (!server) return;
    if (state.settings.pausedAll) {
      const res = await api.updateSettings({ pausedAll: false });
      if (res && res.ok) toast('Мониторинг возобновлён', 'success');
      else toast((res && res.error) || 'Не удалось возобновить мониторинг', 'error');
      return;
    }
    const res = await api.setServerEnabled(server.id, !server.enabled);
    if (res && res.ok) {
      toast(res.server.enabled ? `Сервер «${server.name}» возобновлён` : `Сервер «${server.name}» поставлен на паузу`, 'info');
    } else {
      toast((res && res.error) || 'Не удалось изменить состояние', 'error');
    }
  }

  async function onRefreshSelected() {
    const server = selectedServer();
    if (!server) return;
    const res = await api.refresh(server.id);
    if (!res || !res.ok) toast('Не удалось запустить проверку', 'warn');
  }

  async function onRefreshAll() {
    if (state.settings.pausedAll) return;
    const res = await api.refresh(null);
    if (res && res.ok && res.count > 0) {
      const btn = $('btn-refresh-all');
      btn.classList.add('is-spinning');
      setTimeout(() => btn.classList.remove('is-spinning'), 1000);
    } else if (res && res.ok) {
      toast('Нет активных серверов для проверки', 'info');
    }
  }

  async function onTogglePauseAll() {
    const next = !state.settings.pausedAll;
    const res = await api.updateSettings({ pausedAll: next });
    if (res && res.ok) toast(next ? 'Мониторинг приостановлен' : 'Мониторинг возобновлён', next ? 'warn' : 'success');
    else toast((res && res.error) || 'Не удалось изменить режим мониторинга', 'error');
  }

  async function toggleSetting(key) {
    const next = !state.settings[key];
    const res = await api.updateSettings({ [key]: next });
    if (!res || !res.ok) toast((res && res.error) || 'Не удалось применить настройку', 'error');
  }

  async function copyTarget() {
    const server = selectedServer();
    if (!server) return;
    const ok = await api.copyText(targetOf(server));
    toast(ok ? 'Адрес скопирован в буфер обмена' : 'Не удалось скопировать адрес', ok ? 'success' : 'error');
  }

  async function deleteSelected() {
    const server = selectedServer();
    if (!server) return;
    const ok = await askConfirm({
      title: 'Удалить сервер?',
      text: `Сервер «${server.name}» и вся его история мониторинга будут удалены. Это действие нельзя отменить.`,
      okLabel: 'Удалить'
    });
    if (!ok) return;
    const res = await api.deleteServer(server.id);
    if (res && res.ok) toast(`Сервер «${server.name}» удалён`, 'success');
    else toast((res && res.error) || 'Не удалось удалить сервер', 'error');
  }

  /* ------------------------------------------------------------------ */
  /*  Форма сервера                                                      */
  /* ------------------------------------------------------------------ */

  function getSelectedProtocol() {
    const checked = $('server-form').querySelector('input[name="protocol"]:checked');
    return checked ? checked.value : 'tcp';
  }

  function updateProtocolFields() {
    const protocol = getSelectedProtocol();
    $('server-form').querySelectorAll('[data-show-for]').forEach((node) => {
      const tokens = node.dataset.showFor.split(/\s+/);
      node.hidden = !tokens.includes(protocol);
    });
  }

  function updateIntervalChips() {
    const value = String($('f-interval').value).trim();
    $('interval-chips').querySelectorAll('.chip').forEach((chip) => {
      chip.classList.toggle('is-active', chip.dataset.interval === value);
    });
  }

  function clearFormErrors() {
    $('server-form').querySelectorAll('[data-error-for]').forEach((node) => { node.textContent = ''; });
    $('server-form').querySelectorAll('.has-error').forEach((node) => node.classList.remove('has-error'));
  }

  function clearFieldError(name) {
    if (!name || name === '_form') return;
    const err = $('server-form').querySelector(`[data-error-for="${name}"]`);
    if (err) err.textContent = '';
    $('server-form').querySelectorAll(`[name="${name}"]`).forEach((node) => node.classList.remove('has-error'));
  }

  function showFormErrors(errors) {
    clearFormErrors();
    let first = null;
    for (const [key, message] of Object.entries(errors || {})) {
      const errEl = $('server-form').querySelector(`[data-error-for="${key}"]`);
      if (errEl) errEl.textContent = String(message || '');
      if (key === '_form') continue;
      const fields = $('server-form').querySelectorAll(`[name="${key}"]`);
      fields.forEach((field) => field.classList.add('has-error'));
      if (!first && fields.length) first = fields[0];
    }
    if (first) {
      try { first.focus({ preventScroll: true }); } catch { first.focus(); }
      if (typeof first.scrollIntoView === 'function') first.scrollIntoView({ block: 'nearest' });
    }
  }

  function openServerModal(server) {
    state.editingId = server ? server.id : null;
    const form = $('server-form');
    form.reset();
    clearFormErrors();

    $('server-modal-title').textContent = server ? 'Изменить сервер' : 'Новый сервер';
    $('server-modal-sub').textContent = server
      ? 'Изменения применятся сразу, накопленная история сохранится'
      : 'У каждого сервера собственный интервал и порог сбоев';
    $('btn-save-server-label').textContent = server ? 'Сохранить' : 'Добавить сервер';

    const src = server || {
      name: '', protocol: 'tcp', host: '', port: 80, url: '',
      expectedStatus: '200-399', intervalSec: 30, timeoutMs: 5000, failureThreshold: 2, enabled: true
    };
    const proto = src.protocol || 'tcp';
    const radio = form.querySelector(`input[name="protocol"][value="${proto}"]`);
    if (radio) radio.checked = true;

    $('f-name').value = src.name || '';
    $('f-host').value = src.host || '';
    $('f-port').value = src.port != null ? String(src.port) : '';
    $('f-url').value = src.url || '';
    $('f-expected').value = src.expectedStatus || '200-399';
    $('f-interval').value = src.intervalSec != null ? String(src.intervalSec) : '30';
    $('f-timeout').value = src.timeoutMs != null ? String(src.timeoutMs) : '5000';
    $('f-threshold').value = String(src.failureThreshold != null ? src.failureThreshold : 2);
    $('f-enabled').checked = src.enabled !== false;

    updateProtocolFields();
    updateIntervalChips();
    openModal('modal-server');
    setTimeout(() => {
      const nameEl = $('f-name');
      if (nameEl) { nameEl.focus(); nameEl.select(); }
    }, 0);
  }

  function collectServerForm() {
    return {
      name: $('f-name').value,
      protocol: getSelectedProtocol(),
      host: $('f-host').value,
      port: $('f-port').value.trim(),
      url: $('f-url').value,
      expectedStatus: $('f-expected').value,
      intervalSec: $('f-interval').value.trim(),
      timeoutMs: $('f-timeout').value.trim(),
      failureThreshold: $('f-threshold').value,
      enabled: $('f-enabled').checked
    };
  }

  async function submitServerForm(event) {
    event.preventDefault();
    if (formSubmitting) return;
    const editingId = state.editingId;
    const payload = collectServerForm();
    formSubmitting = true;
    const btn = $('btn-save-server');
    btn.disabled = true;
    try {
      const res = editingId ? await api.updateServer(editingId, payload) : await api.addServer(payload);
      if (!res || !res.ok) {
        showFormErrors((res && res.errors) || { _form: (res && res.error) || 'Не удалось сохранить сервер' });
        return;
      }
      closeModal('modal-server');
      state.editingId = null;
      if (editingId) {
        toast('Изменения сохранены', 'success');
      } else {
        toast(`Сервер «${res.server.name}» добавлен`, 'success');
        selectServer(res.server.id, { force: true });
      }
    } catch (err) {
      showFormErrors({ _form: 'Не удалось сохранить сервер. Попробуйте ещё раз.' });
    } finally {
      formSubmitting = false;
      btn.disabled = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Настройки                                                          */
  /* ------------------------------------------------------------------ */

  function syncSettingsModal() {
    if (!state.settings) return;
    renderCompactZoom();
    $('modal-settings').querySelectorAll('[data-setting]').forEach((input) => {
      input.checked = !!state.settings[input.dataset.setting];
    });
    const meta = (state.snapshot && state.snapshot.meta) || {};
    const dirEl = $('settings-data-dir');
    const dir = meta.dataDir || '—';
    dirEl.textContent = dir;
    dirEl.title = dir;
    $('settings-version').textContent = meta.version ? `v${meta.version}` : '';
  }

  function openSettingsModal() {
    syncSettingsModal();
    openModal('modal-settings');
    setTimeout(() => {
      const first = $('modal-settings').querySelector('input[data-setting]');
      if (first) first.focus({ preventScroll: true });
    }, 0);
  }

  async function onSettingToggle(input) {
    const key = input.dataset.setting;
    if (!key) return;
    const value = input.checked;
    input.disabled = true;
    try {
      const res = await api.updateSettings({ [key]: value });
      if (!res || !res.ok) {
        input.checked = !value;
        toast((res && res.error) || 'Не удалось применить настройку', 'error');
      } else if (key === 'launchAtLogin') {
        toast(value ? 'Автозапуск включён' : 'Автозапуск выключен', 'success');
      }
    } catch (err) {
      input.checked = !value;
      toast('Не удалось применить настройку', 'error');
    } finally {
      input.disabled = false;
    }
  }

  async function onOpenDataDir() {
    const res = await api.openDataDir();
    if (res && !res.ok) toast(res.error || 'Не удалось открыть папку', 'error');
  }

  async function onExportConfig() {
    const res = await api.exportConfig();
    if (!res || res.canceled) return;
    if (res.ok) {
      const name = String(res.path || '').split(/[\\/]/).pop();
      toast(name ? `Настройки сохранены в файл ${name}` : 'Настройки экспортированы', 'success');
    } else {
      toast(res.error || 'Не удалось экспортировать настройки', 'error');
    }
  }

  async function onImportConfig() {
    const confirmed = await askConfirm({
      title: 'Импортировать настройки?',
      text: 'Текущие серверы и настройки будут заменены данными из файла. История мониторинга будет очищена.',
      okLabel: 'Выбрать файл…'
    });
    if (!confirmed) return;
    const res = await api.importConfig();
    if (!res || res.canceled) return;
    if (!res.ok) {
      toast(res.error || 'Не удалось импортировать настройки', 'error', 6000);
      return;
    }
    syncSettingsModal();
    toast(`Импортировано серверов: ${res.serversCount}. История мониторинга очищена.`, 'success', 5200);
  }

  /* ------------------------------------------------------------------ */
  /*  Подписка на события                                                */
  /* ------------------------------------------------------------------ */

  function wireEvents() {
    $('btn-add').addEventListener('click', () => openServerModal(null));
    $('btn-empty-add').addEventListener('click', () => openServerModal(null));
    $('btn-edit').addEventListener('click', () => {
      const server = selectedServer();
      if (server) openServerModal(server);
    });
    $('btn-delete').addEventListener('click', deleteSelected);
    $('btn-reset-server').addEventListener('click', () => {
      const server = selectedServer();
      if (server) resetServerHistory(server);
    });
    $('btn-toggle-server').addEventListener('click', onToggleSelected);
    $('btn-refresh-server').addEventListener('click', onRefreshSelected);
    $('btn-refresh-all').addEventListener('click', onRefreshAll);
    $('btn-pause-all').addEventListener('click', onTogglePauseAll);
    $('btn-compact').addEventListener('click', () => toggleSetting('compactMode'));
    $('btn-pin').addEventListener('click', () => toggleSetting('alwaysOnTop'));
    $('btn-settings').addEventListener('click', openSettingsModal);
    $('btn-side-settings').addEventListener('click', openSettingsModal);
    $('btn-side-refresh').addEventListener('click', onRefreshAll);
    $('btn-copy-target').addEventListener('click', copyTarget);

    const serverList = $('server-list');
    serverList.addEventListener('mouseover', handleListHoverOver);
    serverList.addEventListener('mouseout', handleListHoverOut);
    serverList.addEventListener('mouseleave', () => { if (isCompactMode()) hideCompactHover(); });
    serverList.addEventListener('scroll', () => {
      closeContextMenu();
      if (isCompactMode()) hideCompactHover();
    }, { passive: true });
    document.addEventListener('mouseleave', () => { if (isCompactMode()) hideCompactHover(); });
    window.addEventListener('blur', () => {
      closeContextMenu();
      hideCompactHover();
    });

    // Правый клик по строке сервера (в компактном виде — основной способ вызвать меню, кроме кнопки «⋮»).
    serverList.addEventListener('contextmenu', (event) => {
      const row = event.target && event.target.closest ? event.target.closest('.server-item') : null;
      if (!row) return;
      event.preventDefault();
      const server = state.servers.find((s) => s.id === row.dataset.id);
      if (server) openServerContextMenu(server, event.clientX, event.clientY, row);
    });

    // Меню действий с сервером: выбор пункта и навигация с клавиатуры.
    const ctxMenu = $('ctx-menu');
    if (ctxMenu) {
      ctxMenu.addEventListener('click', (event) => {
        const btn = event.target && event.target.closest ? event.target.closest('[data-ctx-action]') : null;
        if (!btn || btn.disabled) return;
        const action = btn.dataset.ctxAction;
        const server = ctxMenuServer;
        closeContextMenu();
        handleServerMenuAction(action, server);
      });
      ctxMenu.addEventListener('keydown', (event) => {
        if (event.key === 'Tab') { closeContextMenu(); return; }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        const items = [...ctxMenu.querySelectorAll('.ctx-item:not(:disabled)')];
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        let next = 0;
        if (event.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
        else if (event.key === 'ArrowUp') next = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
        else if (event.key === 'End') next = items.length - 1;
        items[next].focus({ preventScroll: true });
      });
    }
    document.addEventListener('mousedown', (event) => {
      if (!isContextMenuOpen()) return;
      if (event.target && ctxMenu && ctxMenu.contains(event.target)) return;
      closeContextMenu();
    }, true);

    // Масштаб компактного вида: кнопки в подвале списка и в настройках, Ctrl + колесо/клавиши.
    const onScaleClick = (event) => {
      const btn = event.target.closest ? event.target.closest('[data-scale-action]') : null;
      if (!btn || btn.disabled) return;
      changeCompactScale(btn.dataset.scaleAction);
    };
    const compactZoom = $('compact-zoom');
    if (compactZoom) compactZoom.addEventListener('click', onScaleClick);
    const compactScaleRow = $('row-compact-scale');
    if (compactScaleRow) compactScaleRow.addEventListener('click', onScaleClick);

    window.addEventListener('resize', () => {
      closeContextMenu();
      if (!isCompactMode()) return;
      updateCompactLayout();
      updateCaptionSafe();
    });

    let wheelScaleAt = 0;
    document.addEventListener('wheel', (event) => {
      if (!isCompactMode() || !event.ctrlKey) return;
      event.preventDefault();
      const now = Date.now();
      if (now - wheelScaleAt < 140 || Math.abs(event.deltaY) < 1) return;
      wheelScaleAt = now;
      changeCompactScale(event.deltaY < 0 ? 'in' : 'out');
    }, { passive: false });

    $('range-tabs').addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-range]');
      if (btn) setRange(btn.dataset.range);
    });

    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('mousedown', (event) => {
        if (event.target !== backdrop) return;
        if (backdrop.id === 'modal-confirm') finishConfirm(false);
        else closeModal(backdrop.id);
      });
    });

    const form = $('server-form');
    form.addEventListener('submit', submitServerForm);
    form.addEventListener('input', (event) => {
      const name = event.target && event.target.name;
      if (name) clearFieldError(name);
      if (name === 'intervalSec') updateIntervalChips();
    });
    form.addEventListener('change', (event) => {
      const name = event.target && event.target.name;
      if (name === 'protocol') {
        clearFieldError('protocol');
        updateProtocolFields();
      } else if (name === 'intervalSec') {
        clearFieldError('intervalSec');
        updateIntervalChips();
      }
    });
    $('interval-chips').addEventListener('click', (event) => {
      const chip = event.target.closest('.chip[data-interval]');
      if (!chip) return;
      $('f-interval').value = chip.dataset.interval;
      clearFieldError('intervalSec');
      updateIntervalChips();
    });

    $('modal-settings').addEventListener('change', (event) => {
      const input = event.target.closest('input[data-setting]');
      if (input) onSettingToggle(input);
    });
    const chkAutofit = $('chk-compact-autofit');
    if (chkAutofit) {
      chkAutofit.addEventListener('change', async () => {
        const value = chkAutofit.checked;
        chkAutofit.disabled = true;
        try {
          const res = await api.updateSettings({ compactAutoFit: value });
          if (!res || !res.ok) {
            chkAutofit.checked = !value;
            toast((res && res.error) || 'Не удалось применить настройку', 'error');
          } else if (value) {
            toast('Размер окна снова подстраивается под список', 'info');
          }
        } catch (err) {
          chkAutofit.checked = !value;
          toast('Не удалось применить настройку', 'error');
        } finally {
          chkAutofit.disabled = false;
        }
      });
    }
    $('btn-open-data').addEventListener('click', onOpenDataDir);
    $('btn-export-config').addEventListener('click', onExportConfig);
    $('btn-import-config').addEventListener('click', onImportConfig);
    $('btn-reset-history').addEventListener('click', resetAllHistory);

    $('confirm-ok').addEventListener('click', () => finishConfirm(true));
    $('confirm-cancel').addEventListener('click', () => finishConfirm(false));

    document.addEventListener('keydown', (event) => {
      if (isCompactMode() && (event.ctrlKey || event.metaKey) && !event.altKey) {
        const key = String(event.key);
        if (key === '+' || key === '=') { event.preventDefault(); changeCompactScale('in'); return; }
        if (key === '-' || key === '_') { event.preventDefault(); changeCompactScale('out'); return; }
        if (key === '0') { event.preventDefault(); changeCompactScale('reset'); return; }
      }
      if (event.key === 'Escape' && isContextMenuOpen()) {
        event.preventDefault();
        closeContextMenu({ restoreFocus: true });
        return;
      }
      if (event.key === 'Escape' && modalStack.length) {
        event.preventDefault();
        const top = modalStack[modalStack.length - 1];
        if (top === 'modal-confirm') finishConfirm(false);
        else closeModal(top);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && String(event.key).toLowerCase() === 'n' && !modalStack.length) {
        event.preventDefault();
        openServerModal(null);
      }
    });
  }

  function onHistoryReset() {
    state.history = null;
    state.historyKey = null;
    state.listSigs.recent = null;
    state.listSigs.incidents = null;
    const server = selectedServer();
    if (server) {
      renderHero(server);
      renderRecent(server);
      renderIncidents(server);
    }
    loadHistory(true);
  }

  async function init() {
    pillEl = document.createElement('div');
    pillEl.className = 'global-pill';
    pillEl.dataset.state = 'idle';
    pillEl.innerHTML = '<span class="gp-dot"></span><span class="gp-text"></span>';
    pillText = pillEl.querySelector('.gp-text');
    $('titlebar-status').appendChild(pillEl);

    chart = new window.PulseChart($('chart'), $('chart-tooltip'));
    wireEvents();

    api.onSnapshot(applySnapshot);
    api.onStatus(handleStatus);
    api.onFocusServer((payload) => {
      if (payload && payload.id) selectServer(payload.id);
    });
    api.onAlert(handleAlert);
    api.onToast((payload) => {
      if (payload && payload.message) toast(payload.message, payload.type || 'info');
    });
    api.onHistoryReset(onHistoryReset);
    api.onHoverHidden(resetCompactHover);
    api.onRefitCompact(() => {
      if (!isCompactMode()) return;
      updateCompactLayout();
      updateCaptionSafe();
      fitCompactHeight(true);
    });

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => { if (isCompactMode()) updateCompactLayout(); });
      ro.observe($('server-list'));
    }
    if (navigator.windowControlsOverlay && typeof navigator.windowControlsOverlay.addEventListener === 'function') {
      navigator.windowControlsOverlay.addEventListener('geometrychange', () => updateCaptionSafe());
    }

    try {
      const snap = await api.getSnapshot();
      if (!state.snapshot) applySnapshot(snap);
    } catch (err) {
      toast('Не удалось загрузить данные приложения', 'error', 8000);
    }

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        if (chart) chart.render();
        if (isCompactMode()) fitCompactHeight(true);
      }).catch(() => {});
    }
    setInterval(tickDurations, 1000);
  }

  init().catch((err) => {
    console.error('[ServerPulse] Ошибка интерфейса:', err);
  });
})();
