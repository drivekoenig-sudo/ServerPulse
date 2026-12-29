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
  const MAX_CHECKS = 8;          // максимум проверок на один сервер
  const TOAST_ICON = { success: '#i-check', info: '#i-info', warn: '#i-alert', error: '#i-x', up: '#i-check', down: '#i-alert' };

  const state = {
    snapshot: null,
    servers: [],
    settings: null,
    updateInfo: null,
    updateStatus: null,
    statuses: {},
    summary: { total: 0, online: 0, offline: 0, degraded: 0, pending: 0, paused: 0 },
    selectedId: null,
    selectedCheckId: null,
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

  let appearance = { themes: [], sounds: [], themeIds: [], soundIds: [], defaultTheme: 'midnight', defaultSound: 'chime' };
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
  let pendingReorderFocus = null;
  let dragState = null;
  let dragJustEnded = false;
  let dragScrollTimer = null;
  let dragGhost = null;
  let formChecks = [];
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

  /* --- Проверки сервера -------------------------------------------------- */

  function serverChecks(server) {
    return server && Array.isArray(server.checks) ? server.checks : [];
  }

  function findServerCheck(server, checkId) {
    if (!server || !checkId) return null;
    const list = serverChecks(server);
    for (const check of list) {
      if (check.id === checkId) return check;
    }
    return null;
  }

  function isMultiCheck(server) {
    return serverChecks(server).length > 1;
  }

  /** Короткий протокол проверки: TCP / HTTP / HTTPS / ICMP. */
  function protoChip(check) {
    if (!check) return '—';
    if (check.protocol === 'tcp') return 'TCP';
    if (check.protocol === 'icmp') return 'ICMP';
    return /^https:/i.test(check.url || '') ? 'HTTPS' : 'HTTP';
  }

  function protoLabelShort(check) {
    if (!check) return '—';
    if (check.protocol === 'tcp') return 'TCP';
    if (check.protocol === 'icmp') return 'ICMP';
    return 'HTTP';
  }

  function targetOf(check) {
    if (!check) return '';
    if (check.protocol === 'tcp') return `${check.host}:${check.port}`;
    if (check.protocol === 'http') return check.url || '';
    return check.host || '';
  }

  /** Краткое описание проверки: «TCP 10.10.100.1:80», «HTTP https://…». */
  function checkLabel(check) {
    return check ? `${protoChip(check)} ${targetOf(check)}` : '';
  }

  /** Статус проверки из агрегированного статуса сервера (с запасным вариантом). */
  function checkState(server, check, st) {
    const list = st && Array.isArray(st.checks) ? st.checks : [];
    const found = list.find((c) => c.id === check.id);
    if (found) return found;
    const paused = !!(state.settings && state.settings.pausedAll) || !server.enabled || !check.enabled;
    return {
      id: check.id,
      status: paused ? 'paused' : 'pending',
      checking: false,
      latency: null,
      uptime24: null,
      uptime7d: null,
      checks24: 0,
      incidents24: 0,
      recent: [],
      lastError: null
    };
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
    if (dragState) finishDrag(false);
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
      const isDetached = compact && !!(state.settings && state.settings.detachedTiles && state.settings.detachedTiles[server.id]);
      if (isDetached) {
        const pin = document.createElement('span');
        pin.className = 'si-pin';
        pin.title = 'Карточка отделена на рабочий стол';
        pin.innerHTML = '<svg class="ico ico-xs"><use href="#i-pin"></use></svg>';
        btn.querySelector('.si-row').insertBefore(pin, btn.querySelector('.si-latency'));
      }
      const checks = serverChecks(server);
      const firstCheck = checks[0] || null;
      const multi = checks.length > 1;
      btn.querySelector('.si-proto').textContent = multi ? `${checks.length} пров.` : protoLabelShort(firstCheck);
      const target = multi ? `${targetOf(firstCheck)} +${checks.length - 1}` : targetOf(firstCheck);
      const targetEl = btn.querySelector('.si-target');
      targetEl.textContent = target;
      targetEl.title = compact ? '' : (multi ? checks.map(checkLabel).join('\n') : target);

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
      wrap.className = 'si-wrap' + (isDetached ? ' is-detached' : '');
      wrap.dataset.serverId = server.id;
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

    // После перемещения сервера (меню или Alt+↑/↓) возвращаем фокус на его строку.
    if (pendingReorderFocus) {
      const focusId = pendingReorderFocus;
      pendingReorderFocus = null;
      const focusWrap = list.querySelector(`.si-wrap[data-server-id="${focusId}"]`);
      if (focusWrap) {
        const focusTarget = compact ? focusWrap.querySelector('.si-more') : focusWrap.querySelector('.server-item');
        if (focusTarget) {
          try { focusTarget.focus({ preventScroll: false }); } catch { /* ignore */ }
        }
      }
    }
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
    if (!isCompactMode() || isContextMenuOpen() || dragState) return;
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
    const serverIndex = state.servers.findIndex((s) => s.id === server.id);
    const serverCount = state.servers.length;
    const parts = [];
    parts.push(`<div class="ctx-head" title="${esc(server.name)}">${esc(server.name)}</div>`);
    parts.push(item('open', 'i-activity', isCompactMode() ? 'Открыть подробный график' : 'Открыть карточку сервера'));
    if (isCompactMode()) {
      const detached = !!(state.settings && state.settings.detachedTiles && state.settings.detachedTiles[server.id]);
      parts.push(item(detached ? 'attach' : 'detach', 'i-pin', detached ? 'Вернуть карточку в список' : 'Отделить карточку на рабочий стол'));
    }
    parts.push('<div class="ctx-sep" role="separator"></div>');
    parts.push(item('move-up', 'i-arrow-up', 'Переместить вверх', { disabled: serverIndex <= 0 }));
    parts.push(item('move-down', 'i-arrow-down', 'Переместить вниз', { disabled: serverIndex < 0 || serverIndex >= serverCount - 1 }));
    parts.push('<div class="ctx-sep" role="separator"></div>');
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
    if (action === 'detach' || action === 'attach') {
      const row = $('server-list').querySelector(`.si-wrap[data-server-id="${server.id}"] .server-item`);
      const rect = row ? row.getBoundingClientRect() : null;
      try {
        const res = await api.toggleDetachedTile(server.id, rect ? { x: Math.round(rect.right + 12), y: Math.round(rect.top) } : null);
        if (!res || !res.ok) toast((res && res.error) || 'Не удалось изменить состояние карточки', 'error');
        else toast(res.detached ? `Карточка «${server.name}» отделена — перетащите её в удобное место` : `Карточка «${server.name}» возвращена в список`, 'success');
      } catch {
        toast('Не удалось изменить состояние карточки', 'error');
      }
      return;
    }
    if (action === 'refresh') {
      if (state.settings && state.settings.pausedAll) return;
      const res = await api.refresh(server.id);
      if (!res || !res.ok) toast('Не удалось запустить проверку', 'warn');
      return;
    }
    if (action === 'move-up') {
      moveServerBy(server.id, -1);
      return;
    }
    if (action === 'move-down') {
      moveServerBy(server.id, 1);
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
      text: `Графики, история проверок и инциденты всех проверок сервера «${server.name}» будут удалены. Сервер и его настройки сохранятся.`,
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
  /*  Порядок серверов: перетаскивание и кнопки «вверх/вниз»             */
  /* ------------------------------------------------------------------ */

  /** Меняет порядок серверов: плавно переносит сервер id на позицию toIndex. */
  async function moveServerToIndex(id, toIndex, options = {}) {
    const from = state.servers.findIndex((s) => s.id === id);
    if (from < 0) return false;
    const total = state.servers.length;
    const target = Math.max(0, Math.min(total - 1, toIndex));
    if (target === from) return false;
    if (options.focus !== false) pendingReorderFocus = id;
    try {
      const res = await api.moveServer(id, target);
      if (!res || !res.ok) {
        pendingReorderFocus = null;
        toast((res && res.error) || 'Не удалось изменить порядок серверов', 'error', 5000);
        return false;
      }
      if (!res.moved) pendingReorderFocus = null;
      return !!res.moved;
    } catch (err) {
      pendingReorderFocus = null;
      toast('Не удалось изменить порядок серверов', 'error', 5000);
      return false;
    }
  }

  function moveServerBy(id, delta, options = {}) {
    const from = state.servers.findIndex((s) => s.id === id);
    if (from < 0) return Promise.resolve(false);
    return moveServerToIndex(id, from + delta, options);
  }

  function removeDragGhost() {
    if (dragGhost && dragGhost.parentNode) dragGhost.parentNode.removeChild(dragGhost);
    dragGhost = null;
  }

  function clearDropIndicator() {
    const list = $('server-list');
    if (!list) return;
    list.querySelectorAll('.drag-before, .drag-after').forEach((node) => node.classList.remove('drag-before', 'drag-after'));
  }

  /**
   * Вычисляет позицию вставки перетаскиваемой строки (слот 0..n в текущем списке).
   * Для списка в одну колонку — по вертикальной середине строк, для сетки — по рядам и колонкам.
   */
  function computeDropSlot(clientX, clientY) {
    const list = $('server-list');
    if (!list) return null;
    const wraps = [...list.querySelectorAll('.si-wrap')];
    if (!wraps.length) return null;
    const rects = wraps.map((wrap) => wrap.getBoundingClientRect());
    const grid = $('app').classList.contains('compact-grid');

    if (!grid) {
      for (let i = 0; i < wraps.length; i++) {
        const rect = rects[i];
        if (clientY < rect.top + rect.height / 2) return { slot: i, wrap: wraps[i], pos: 'before' };
      }
      return { slot: wraps.length, wrap: wraps[wraps.length - 1], pos: 'after' };
    }

    // Сетка: объединяем карточки с одинаковым верхом в визуальные ряды.
    const bands = [];
    for (let i = 0; i < rects.length; i++) {
      const rect = rects[i];
      const last = bands[bands.length - 1];
      if (last && Math.abs(rect.top - last.top) <= 8) {
        last.end = i;
        last.bottom = Math.max(last.bottom, rect.bottom);
      } else {
        bands.push({ start: i, end: i, top: rect.top, bottom: rect.bottom, height: rect.height });
      }
    }
    for (const band of bands) {
      if (clientY < band.top + band.height / 2) {
        return { slot: band.start, wrap: wraps[band.start], pos: 'before' };
      }
      if (clientY <= band.bottom + 6) {
        for (let i = band.start; i <= band.end; i++) {
          const rect = rects[i];
          if (clientX < rect.left + rect.width / 2) return { slot: i, wrap: wraps[i], pos: 'before' };
        }
        return { slot: band.end + 1, wrap: wraps[band.end], pos: 'after' };
      }
    }
    return { slot: wraps.length, wrap: wraps[wraps.length - 1], pos: 'after' };
  }

  function updateDropIndicator(clientX, clientY) {
    if (!dragState || !dragState.active) return;
    clearDropIndicator();
    dragState.drop = null;
    const drop = computeDropSlot(clientX, clientY);
    if (!drop) return;
    const from = state.servers.findIndex((s) => s.id === dragState.serverId);
    if (from < 0) return;
    // Слот вставки в текущем массиве переводим в итоговый индекс после извлечения перетаскиваемого.
    const finalIndex = drop.slot > from ? drop.slot - 1 : drop.slot;
    dragState.drop = { slot: drop.slot, finalIndex };
    if (finalIndex === from) return; // возврат на то же место — индикатор не показываем
    if (drop.pos === 'before') drop.wrap.classList.add('drag-before');
    else drop.wrap.classList.add('drag-after');
  }

  function dragAutoScrollTick() {
    if (!dragState || !dragState.active) return;
    const list = $('server-list');
    if (!list) return;
    const rect = list.getBoundingClientRect();
    const y = dragState.lastY;
    let scrolled = false;
    if (y < rect.top + 34 && list.scrollTop > 0) {
      list.scrollTop = Math.max(0, list.scrollTop - 14);
      scrolled = true;
    } else if (y > rect.bottom - 34 && list.scrollTop + list.clientHeight < list.scrollHeight - 1) {
      list.scrollTop = Math.min(list.scrollHeight - list.clientHeight, list.scrollTop + 14);
      scrolled = true;
    }
    if (scrolled) updateDropIndicator(dragState.lastX, dragState.lastY);
  }

  function startDrag(event) {
    if (!dragState || !dragState.pending) return;
    const server = state.servers.find((s) => s.id === dragState.serverId);
    if (!server || !dragState.wrap) {
      cleanupDragUi();
      return;
    }
    dragState.pending = false;
    dragState.active = true;
    dragState.drop = null;
    dragState.wrap.classList.add('is-dragging');
    $('app').classList.add('is-reordering');
    document.body.classList.add('is-dragging-row');
    hideCompactHover();
    closeContextMenu();

    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.innerHTML = '<svg class="ico ico-sm"><use href="#i-more"></use></svg><span></span>';
    ghost.querySelector('span').textContent = server.name;
    const rowWidth = dragState.wrap.getBoundingClientRect().width;
    ghost.style.width = Math.round(Math.max(170, Math.min(280, rowWidth))) + 'px';
    $('app').appendChild(ghost);
    dragGhost = ghost;

    dragState.lastX = event.clientX;
    dragState.lastY = event.clientY;
    positionDragGhost(event.clientX, event.clientY);
    updateDropIndicator(event.clientX, event.clientY);
    if (!dragScrollTimer) dragScrollTimer = setInterval(dragAutoScrollTick, 45);
  }

  function positionDragGhost(x, y) {
    if (!dragGhost) return;
    dragGhost.style.transform = `translate(${Math.round(x + 14)}px, ${Math.round(y + 14)}px)`;
  }

  function cleanupDragUi() {
    if (dragScrollTimer) { clearInterval(dragScrollTimer); dragScrollTimer = null; }
    if (dragState && dragState.wrap) dragState.wrap.classList.remove('is-dragging');
    clearDropIndicator();
    removeDragGhost();
    document.body.classList.remove('is-dragging-row');
    const app = $('app');
    if (app) app.classList.remove('is-reordering');
    dragState = null;
  }

  function finishDrag(commit) {
    if (!dragState) return;
    const current = dragState;
    const wasActive = !!current.active;
    const drop = current.drop;
    cleanupDragUi();
    if (!wasActive) return;
    // Клик, который последует сразу за отпусканием кнопки мыши, не должен открывать сервер.
    dragJustEnded = true;
    setTimeout(() => { dragJustEnded = false; }, 0);
    if (!commit || !drop) return;
    const from = state.servers.findIndex((s) => s.id === current.serverId);
    if (from < 0 || drop.finalIndex === from) return;
    moveServerToIndex(current.serverId, drop.finalIndex, { focus: false });
  }

  function onListPointerDown(event) {
    if (event.button !== 0 || !event.isPrimary) return;
    const target = event.target;
    if (!target || !target.closest) return;
    if (target.closest('.si-more')) return; // кнопка меню не участвует в перетаскивании
    if (isContextMenuOpen()) return;
    const wrap = target.closest('.si-wrap');
    if (!wrap || !wrap.dataset.serverId) return;
    if (dragState) finishDrag(false);
    dragState = {
      pending: true,
      active: false,
      serverId: wrap.dataset.serverId,
      wrap,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      drop: null
    };
  }

  function onWindowPointerMove(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    if (!dragState.active) {
      if (!dragState.pending) return;
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      if (Math.hypot(dx, dy) < 6) return;
      startDrag(event);
      return;
    }
    event.preventDefault();
    dragState.lastX = event.clientX;
    dragState.lastY = event.clientY;
    positionDragGhost(event.clientX, event.clientY);
    updateDropIndicator(event.clientX, event.clientY);
  }

  function onWindowPointerUp(event) {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    finishDrag(event.type === 'pointerup');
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

    const checks = serverChecks(server);
    const firstCheck = checks[0] || null;
    const multi = checks.length > 1;
    $('hero-proto').textContent = multi ? `${checks.length} пров.` : protoChip(firstCheck);
    const targetEl = $('hero-target');
    const fullTargets = checks.map(checkLabel).join(' · ');
    const target = multi
      ? `${targetOf(firstCheck)} +${checks.length - 1}`
      : targetOf(firstCheck);
    targetEl.textContent = target;
    targetEl.title = multi ? fullTargets : target;
    $('btn-copy-target').title = multi ? 'Скопировать адрес выбранной проверки' : 'Скопировать адрес';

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
      const failing = findServerCheck(server, st.failingCheckId);
      const prefix = multi && failing ? `${protoChip(failing)}: ` : '';
      const threshold = failing ? failing.failureThreshold : 2;
      subText = st.checking
        ? 'Идёт проверка…'
        : `${prefix}${st.lastError || 'Нет ответа'} · сбой ${st.consecutiveFailures || 1} из ${threshold}`;
    } else if (stName === 'offline') {
      tone = 'bad';
      const failing = findServerCheck(server, st.failingCheckId);
      const prefix = multi && failing ? `${protoChip(failing)}: ` : '';
      subText = st.checking ? 'Идёт проверка…' : `${prefix}${st.lastError || 'Сервер не отвечает'}`;
    }
    latEl.textContent = latText;
    unitEl.textContent = unitText;
    subEl.textContent = subText;
    subEl.title = subText;
    metric.dataset.tone = tone;

    $('hero-uptime24').textContent = fmtUptime(st.uptime24, 2);
    const checksCount = Number(st.checks24) || 0;
    $('hero-checks24').textContent = `${fmtInt(checksCount)} ${plural(checksCount, 'проверка', 'проверки', 'проверок')}`;
    $('hero-uptime7d').textContent = fmtUptime(st.uptime7d, 2);
    const inc24 = Number(st.incidents24) || 0;
    $('hero-incidents24').textContent = `${fmtInt(inc24)} ${plural(inc24, 'инцидент', 'инцидента', 'инцидентов')} за сутки`;
    const avg = st.avgMs24;
    $('hero-avg24').textContent = avg != null ? fmtMsValue(avg) : '—';
    $('hero-avg24-unit').textContent = avg != null ? 'мс' : '';
    $('hero-minmax24').textContent = st.minMs24 != null
      ? `мин ${fmtMsValue(st.minMs24)} · макс ${fmtMsValue(st.maxMs24)} мс`
      : 'мин — · макс —';

    renderHeroChecks(server, st);
  }

  /** Список проверок сервера в шапке (показывается, когда проверок больше одной). */
  function renderHeroChecks(server, st) {
    const section = $('hero-checks');
    const grid = $('checks-grid');
    if (!section || !grid) return;
    const checks = serverChecks(server);
    if (checks.length < 2) {
      section.hidden = true;
      grid.innerHTML = '';
      return;
    }
    section.hidden = false;
    $('hero-checks-meta').textContent = `${checks.length} ${plural(checks.length, 'проверка', 'проверки', 'проверок')} · выберите проверку для графика`;
    grid.innerHTML = checks.map((check) => {
      const cs = checkState(server, check, st);
      const csName = cs.status || 'pending';
      const active = state.selectedCheckId === check.id;
      let latText = '…';
      if (csName === 'online') latText = cs.latency != null ? `${fmtMsValue(cs.latency)} мс` : '—';
      else if (csName === 'paused') latText = 'пауза';
      else if (csName === 'offline') latText = 'недоступна';
      else if (csName === 'degraded') latText = 'сбой';
      const uptime = cs.uptime24 != null ? fmtUptime(cs.uptime24, 1) : '—';
      const checkCount = Number(cs.checks24) || 0;
      const tooltip = `${checkLabel(check)} · ${STATUS_TEXT[csName] || csName}${check.enabled === false ? ' (выключена)' : ''}`;
      return `<button type="button" class="check-tile status-${csName}${active ? ' is-active' : ''}${check.enabled === false ? ' is-off' : ''}" data-check-id="${esc(check.id)}" aria-pressed="${active}" title="${esc(tooltip)}">`
        + `<span class="ct-top"><span class="ct-dot"></span><span class="ct-proto">${esc(protoChip(check))}</span><span class="ct-target">${esc(targetOf(check))}</span><span class="ct-lat">${esc(latText)}</span></span>`
        + `<span class="ct-bottom"><span class="ct-status">${esc(STATUS_TEXT[csName] || csName)}</span><span class="ct-up">24 ч · ${esc(uptime)}</span><span class="ct-up">${fmtInt(checkCount)} ${plural(checkCount, 'проверка', 'проверки', 'проверок')}</span></span>`
        + '</button>';
    }).join('');
  }

  function renderRecent(server) {
    const st = state.statuses[server.id];
    const recent = st && Array.isArray(st.recent) ? st.recent : [];
    const multi = isMultiCheck(server);
    $('recent-meta').textContent = recent.length ? `Последние ${recent.length}` : '';
    const sig = recent.map((r) => `${r.checkId || ''}|${r.t}|${r.ok ? 1 : 0}|${r.ms}|${r.error || ''}|${r.detail || ''}`).join('~');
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
      const chk = multi ? findServerCheck(server, r.checkId) : null;
      const tag = chk ? `<span class="row-tag" title="${esc(targetOf(chk))}">${esc(protoChip(chk))}</span>` : '';
      return `<div class="check-row ${ok ? 'ok' : 'fail'}"><span class="check-icon"><svg class="ico"><use href="#${ok ? 'i-check' : 'i-x'}"></use></svg></span><span class="check-body"><span class="check-main">${esc(main)}</span><span class="check-detail">${tag}${esc(detail)}</span></span><span class="check-time">${fmtClock(r.t)}</span></div>`;
    }).join('');
  }

  function renderIncidents(server) {
    const st = state.statuses[server.id];
    const incidents = st && Array.isArray(st.incidents) ? st.incidents : [];
    const multi = isMultiCheck(server);
    $('incident-count').textContent = String(incidents.length);
    const sig = incidents.map((i) => `${i.checkId || ''}|${i.start}|${i.end === null || i.end === undefined ? 'x' : i.end}|${i.reason}`).join('~');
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
      const chk = multi ? findServerCheck(server, inc.checkId) : null;
      const tag = chk ? `<span class="row-tag" title="${esc(targetOf(chk))}">${esc(protoChip(chk))}</span>` : '';
      return `<div class="incident-row ${active ? 'is-active' : ''}"><span class="incident-dot"></span><div class="incident-body"><div class="incident-top"><span class="incident-reason">${esc(inc.reason || 'Нет ответа')}</span>${duration}</div><div class="incident-sub">${tag}${esc(sub)}</div></div></div>`;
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

  /** Гарантирует, что для выбранного сервера выбрана существующая проверка (для графика). */
  function ensureSelectedCheck(server) {
    const checks = serverChecks(server);
    if (!checks.length) {
      state.selectedCheckId = null;
      return null;
    }
    if (!state.selectedCheckId || !checks.some((c) => c.id === state.selectedCheckId)) {
      state.selectedCheckId = checks[0].id;
    }
    return state.selectedCheckId;
  }

  function selectCheck(checkId) {
    const server = selectedServer();
    if (!server || !findServerCheck(server, checkId)) return;
    if (state.selectedCheckId === checkId) return;
    state.selectedCheckId = checkId;
    state.history = null;
    state.historyKey = null;
    if (chart) chart.setData(null);
    renderHero(server);
    renderChartInfo();
    loadHistory(true);
  }

  function currentHistoryForSelection() {
    const key = `${state.selectedCheckId}|${state.range}`;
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
    const check = server ? findServerCheck(server, state.selectedCheckId) : null;
    const globalPause = !!(state.settings && state.settings.pausedAll);
    const serverPaused = !!(server && (globalPause || !server.enabled));
    const checkPaused = !!(check && !check.enabled && !serverPaused);
    if (state.historyLoading) {
      titleEl.textContent = 'Загрузка истории…';
      textEl.textContent = 'Получаем данные наблюдений';
    } else if (serverPaused) {
      titleEl.textContent = 'Сервер на паузе';
      textEl.textContent = 'Проверки приостановлены — новые точки не появляются';
    } else if (checkPaused) {
      titleEl.textContent = 'Проверка на паузе';
      textEl.textContent = 'Эта проверка выключена — новые точки не появляются';
    } else {
      titleEl.textContent = 'Собираем данные';
      textEl.textContent = 'График появится после первых проверок';
    }
  }

  function renderChartInfo() {
    const server = selectedServer();
    const selectedCheck = server ? findServerCheck(server, state.selectedCheckId) : null;
    const period = RANGE_LABEL[state.range] || '24 часа';
    $('chart-sub').textContent = (server && isMultiCheck(server) && selectedCheck)
      ? `${protoChip(selectedCheck)} ${targetOf(selectedCheck)} · за ${period}`
      : `Задержка ответа и доступность за ${period}`;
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
    const server = selectedServer();
    const checkId = server ? ensureSelectedCheck(server) : null;
    const range = state.range;
    if (!checkId) {
      state.historySeq++;
      state.history = null;
      state.historyKey = null;
      state.historyLoading = false;
      if (chart) chart.setData(null);
      renderChartInfo();
      return;
    }
    const key = `${checkId}|${range}`;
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
      const res = await api.queryHistory(checkId, range);
      if (seq !== state.historySeq) return;
      if (!res || !res.ok) throw new Error((res && res.error) || 'Не удалось загрузить историю');
      if (state.selectedCheckId !== checkId || state.range !== range) return;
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
      state.selectedCheckId = null;
      loadHistory();
      return;
    }
    $('empty-state').hidden = true;
    $('detail').hidden = false;
    ensureSelectedCheck(server);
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
    if (state.selectedId !== id) state.selectedCheckId = null;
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

  function applyTheme(theme) {
    const valid = appearance.themeIds.includes(theme) ? theme : appearance.defaultTheme;
    if (document.documentElement.dataset.theme !== valid) {
      document.documentElement.dataset.theme = valid;
      if (window.PulseChart) window.PulseChart.refreshPalette();
      if (chart) chart.render();
    }
    const grid = $('theme-grid');
    if (grid) {
      grid.querySelectorAll('.theme-card').forEach((card) => {
        const active = card.dataset.themeId === valid;
        card.classList.toggle('is-active', active);
        card.setAttribute('aria-checked', String(active));
      });
    }
  }

  function applySnapshot(snap) {
    if (!snap || !Array.isArray(snap.servers) || !snap.settings) return;
    const prevSelected = state.selectedId;

    state.snapshot = snap;
    state.servers = snap.servers;
    state.settings = snap.settings;
    state.updateInfo = snap.updateInfo || null;
    applyTheme(state.settings.theme);
    state.statuses = snap.statuses || {};
    state.summary = snap.summary || { total: 0, online: 0, offline: 0, degraded: 0, pending: 0, paused: 0 };

    const ids = new Set(state.servers.map((s) => s.id));
    let selected = state.selectedId && ids.has(state.selectedId) ? state.selectedId : null;
    if (!selected) {
      if (state.settings.selectedServerId && ids.has(state.settings.selectedServerId)) selected = state.settings.selectedServerId;
      else if (state.servers.length) selected = state.servers[0].id;
    }
    state.selectedId = selected;

    // Проверка для графика должна существовать у выбранного сервера.
    const prevCheck = state.selectedCheckId;
    const selServer = selected ? state.servers.find((s) => s.id === selected) : null;
    if (selServer) ensureSelectedCheck(selServer);
    else state.selectedCheckId = null;
    if (prevCheck !== state.selectedCheckId) {
      state.history = null;
      state.historyKey = null;
    }

    if (RANGES.includes(state.settings.chartRange)) {
      if (state.settings.chartRange !== state.range) state.range = state.settings.chartRange;
    } else if (!RANGES.includes(state.range)) {
      state.range = '24h';
    }

    if (prevSelected !== state.selectedId || prevCheck !== state.selectedCheckId) {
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
    renderUpdateBanner();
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
        if (!findServerCheck(server, state.selectedCheckId)) {
          state.selectedCheckId = null;
          ensureSelectedCheck(server);
        }
        renderHero(server);
        renderRecent(server);
        renderIncidents(server);
      }
      scheduleHistoryRefresh();
    }
  }

  function handleAlert(alert) {
    if (!alert) return;
    if (state.settings && state.settings.soundAlerts && window.ServerPulseSounds) {
      window.ServerPulseSounds.play(state.settings.soundId);
    }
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
    const check = findServerCheck(server, state.selectedCheckId) || serverChecks(server)[0];
    if (!check) return;
    const ok = await api.copyText(targetOf(check));
    toast(ok ? 'Адрес скопирован в буфер обмена' : 'Не удалось скопировать адрес', ok ? 'success' : 'error');
  }

  async function deleteSelected() {
    const server = selectedServer();
    if (!server) return;
    const ok = await askConfirm({
      title: 'Удалить сервер?',
      text: `Сервер «${server.name}» и история всех его проверок будут удалены. Это действие нельзя отменить.`,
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

  function newFormCheck() {
    return {
      id: null,
      protocol: 'tcp',
      host: '',
      port: '80',
      url: '',
      expectedStatus: '200-399',
      intervalSec: '30',
      timeoutMs: '5000',
      failureThreshold: '2',
      enabled: true
    };
  }

  /** Разметка одной карточки проверки в форме сервера. */
  function checkCardHtml(check, index) {
    const proto = check.protocol === 'http' || check.protocol === 'icmp' ? check.protocol : 'tcp';
    const fieldId = (name) => `chk-${index}-${name}`;
    const errFor = (name) => `<div class="field-error" data-error-for="checks.${index}.${name}"></div>`;
    const attr = (name) => `data-check-field="${name}" data-field="checks.${index}.${name}"`;

    const protoOptions = [['tcp', 'TCP-порт'], ['http', 'HTTP / HTTPS'], ['icmp', 'ICMP (ping)']]
      .map(([value, label]) => `<option value="${value}"${proto === value ? ' selected' : ''}>${label}</option>`).join('');

    let thresholdOptions = '';
    const threshold = String(check.failureThreshold || '2');
    for (let i = 1; i <= 10; i++) {
      const note = i === 1 ? ' — сразу' : (i === 2 ? ' — оптимум' : (i === 3 ? ' — мягкий' : ''));
      thresholdOptions += `<option value="${i}"${String(i) === threshold ? ' selected' : ''}>${i}${note}</option>`;
    }

    let secondField = '';
    if (proto === 'tcp') {
      secondField = `<div class="field field-port"><label for="${fieldId('port')}">Порт</label>`
        + `<input id="${fieldId('port')}" ${attr('port')} type="number" inputmode="numeric" min="1" max="65535" value="${esc(check.port ?? '')}" placeholder="80">${errFor('port')}</div>`;
    } else if (proto === 'http') {
      secondField = `<div class="field"><label for="${fieldId('expected')}">Ожидаемые коды</label>`
        + `<input id="${fieldId('expected')}" ${attr('expectedStatus')} value="${esc(check.expectedStatus || '')}" placeholder="200-399" spellcheck="false" autocomplete="off">${errFor('expectedStatus')}</div>`;
    }

    let targetField = '';
    if (proto === 'http') {
      targetField = `<div class="field"><label for="${fieldId('url')}">URL для проверки</label>`
        + `<input id="${fieldId('url')}" ${attr('url')} value="${esc(check.url || '')}" placeholder="https://example.com/health" spellcheck="false" autocomplete="off">`
        + `<div class="field-hint">Если схема не указана, будет использован https://. Сертификат не проверяется — важен сам ответ.</div>${errFor('url')}</div>`;
    } else {
      const hint = proto === 'icmp'
        ? '<div class="field-hint">Используется системная команда ping. ICMP может быть закрыт файрволом.</div>'
        : '';
      targetField = `<div class="field"><label for="${fieldId('host')}">Хост или IP-адрес</label>`
        + `<input id="${fieldId('host')}" ${attr('host')} value="${esc(check.host || '')}" placeholder="10.10.100.1" spellcheck="false" autocomplete="off">${hint}${errFor('host')}</div>`;
    }

    const off = check.enabled === false;
    return `<div class="check-card${off ? ' is-off' : ''}" data-check-index="${index}">`
      + '<div class="check-card-head">'
      + `<span class="check-num">Проверка ${index + 1}</span>`
      + '<div class="check-card-actions">'
      + `<label class="check-toggle" title="Проверка активна"><input type="checkbox" ${attr('enabled')}${off ? '' : ' checked'}><span class="switch-ui sm"></span><span>вкл</span></label>`
      + `<button type="button" class="icon-btn danger-hover" data-check-remove title="Удалить проверку" aria-label="Удалить проверку №${index + 1}"${formChecks.length <= 1 ? ' disabled' : ''}><svg class="ico ico-sm"><use href="#i-trash"></use></svg></button>`
      + '</div></div>'
      + '<div class="field-row">'
      + `<div class="field grow"><label for="${fieldId('protocol')}">Тип проверки</label><select id="${fieldId('protocol')}" ${attr('protocol')}>${protoOptions}</select>${errFor('protocol')}</div>`
      + secondField
      + '</div>'
      + targetField
      + '<div class="form-grid check-limits">'
      + `<div class="field"><label for="${fieldId('interval')}">Интервал, сек</label><input id="${fieldId('interval')}" ${attr('intervalSec')} type="number" inputmode="numeric" min="2" max="3600" step="1" value="${esc(check.intervalSec ?? '30')}">${errFor('intervalSec')}</div>`
      + `<div class="field"><label for="${fieldId('timeout')}">Таймаут, мс</label><input id="${fieldId('timeout')}" ${attr('timeoutMs')} type="number" inputmode="numeric" min="500" max="30000" step="100" value="${esc(check.timeoutMs ?? '5000')}">${errFor('timeoutMs')}</div>`
      + `<div class="field"><label for="${fieldId('threshold')}">Порог сбоев</label><select id="${fieldId('threshold')}" ${attr('failureThreshold')}>${thresholdOptions}</select>${errFor('failureThreshold')}</div>`
      + '</div></div>';
  }

  function renderChecksEditor() {
    const editor = $('checks-editor');
    if (!editor) return;
    editor.innerHTML = formChecks.map((check, index) => checkCardHtml(check, index)).join('');
    const badge = $('checks-count');
    if (badge) badge.textContent = String(formChecks.length);
    const addBtn = $('btn-add-check');
    if (addBtn) {
      addBtn.disabled = formChecks.length >= MAX_CHECKS;
      addBtn.title = formChecks.length >= MAX_CHECKS ? `Не более ${MAX_CHECKS} проверок на сервер` : 'Добавить ещё одну проверку';
    }
  }

  /** Переносит введённые в карточки значения обратно в formChecks (перед добавлением/удалением/сохранением). */
  function syncFormChecksFromDom() {
    const editor = $('checks-editor');
    if (!editor) return;
    const cards = [...editor.querySelectorAll('.check-card')];
    cards.forEach((card, index) => {
      const target = formChecks[index];
      if (!target) return;
      card.querySelectorAll('[data-check-field]').forEach((input) => {
        const field = input.dataset.checkField;
        if (field === 'enabled') target.enabled = input.checked;
        else target[field] = input.value;
      });
    });
  }

  function clearFormErrors() {
    const form = $('server-form');
    if (!form) return;
    form.querySelectorAll('[data-error-for]').forEach((node) => { node.textContent = ''; });
    form.querySelectorAll('.has-error').forEach((node) => node.classList.remove('has-error'));
  }

  function clearFieldError(name) {
    if (!name || name === '_form') return;
    const form = $('server-form');
    if (!form) return;
    const err = form.querySelector(`[data-error-for="${name}"]`);
    if (err) err.textContent = '';
    form.querySelectorAll(`[data-field="${name}"]`).forEach((node) => node.classList.remove('has-error'));
  }

  function showFormErrors(errors) {
    clearFormErrors();
    const form = $('server-form');
    let first = null;
    for (const [key, message] of Object.entries(errors || {})) {
      const errEl = form.querySelector(`[data-error-for="${key}"]`);
      if (errEl) errEl.textContent = String(message || '');
      if (key === '_form' || key === 'checks') continue;
      const fields = form.querySelectorAll(`[data-field="${key}"]`);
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
      ? 'Изменения применятся сразу, накопленная история проверок сохранится'
      : 'У каждой проверки свой тип, адрес, интервал и порог сбоев';
    $('btn-save-server-label').textContent = server ? 'Сохранить' : 'Добавить сервер';

    const src = server || { name: '', enabled: true, checks: [] };
    $('f-name').value = src.name || '';
    $('f-enabled').checked = src.enabled !== false;

    const checks = serverChecks(src);
    formChecks = checks.length
      ? checks.map((check) => ({
          id: check.id || null,
          protocol: check.protocol === 'http' || check.protocol === 'icmp' ? check.protocol : 'tcp',
          host: check.host || '',
          port: check.port != null ? String(check.port) : '80',
          url: check.url || '',
          expectedStatus: check.expectedStatus || '200-399',
          intervalSec: check.intervalSec != null ? String(check.intervalSec) : '30',
          timeoutMs: check.timeoutMs != null ? String(check.timeoutMs) : '5000',
          failureThreshold: String(check.failureThreshold != null ? check.failureThreshold : 2),
          enabled: check.enabled !== false
        }))
      : [newFormCheck()];

    renderChecksEditor();
    openModal('modal-server');
    setTimeout(() => {
      const nameEl = $('f-name');
      if (nameEl) { nameEl.focus(); nameEl.select(); }
    }, 0);
  }

  function collectServerForm() {
    syncFormChecksFromDom();
    return {
      name: $('f-name').value,
      enabled: $('f-enabled').checked,
      checks: formChecks.map((check) => ({
        ...(check.id ? { id: check.id } : {}),
        protocol: check.protocol,
        host: check.host,
        port: check.port,
        url: check.url,
        expectedStatus: check.expectedStatus,
        intervalSec: check.intervalSec,
        timeoutMs: check.timeoutMs,
        failureThreshold: check.failureThreshold,
        enabled: !!check.enabled
      }))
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

  function renderThemeGrid() {
    const grid = $('theme-grid');
    if (!grid || !appearance.themes.length) return;
    if (grid.childElementCount) return;
    grid.innerHTML = appearance.themes.map((theme) => (
      `<button type="button" class="theme-card" data-theme-id="${theme.id}" role="radio" aria-checked="false" title="${esc(theme.name)}">`
      + '<span class="theme-swatches">'
      + `<i style="background:${theme.swatch[0]}"></i>`
      + `<i style="background:${theme.swatch[1]}"></i>`
      + `<i style="background:${theme.swatch[2]}"></i>`
      + '</span>'
      + `<span class="theme-name"><span>${esc(theme.name)}</span><svg class="ico"><use href="#i-check"></use></svg></span>`
      + '</button>'
    )).join('');
  }

  function renderSoundOptions() {
    const sel = $('sel-sound');
    if (!sel || !appearance.sounds.length) return;
    if (sel.options.length) return;
    sel.innerHTML = appearance.sounds.map((sound) => `<option value="${sound.id}">${esc(sound.name)}</option>`).join('');
  }

  function renderUpdateBanner() {
    const banner = $('update-banner');
    const info = state.updateInfo;
    if (!banner) return;
    banner.hidden = !info;
    if (info) {
      $('update-banner-text').innerHTML = `Доступна <b>ServerPulse ${esc(info.version)}</b> — портативная сборка на GitHub`;
    }
  }

  function syncUpdateStatus() {
    const text = $('update-status-text');
    const sub = $('update-status-sub');
    if (!text || !sub) return;
    const status = state.updateStatus;
    if (status && status.checking) {
      text.textContent = 'Проверяем GitHub…';
      return;
    }
    if (state.updateInfo) {
      text.textContent = `Доступна версия ${state.updateInfo.version}`;
      sub.textContent = 'Портативная версия: скачайте файл со страницы релиза вручную';
      return;
    }
    if (status && status.manual && status.result) {
      if (!status.result.ok) {
        text.textContent = 'Не удалось проверить обновления';
        sub.textContent = status.result.error || 'Проверьте подключение к интернету';
      } else {
        text.textContent = 'Установлена актуальная версия';
        sub.textContent = 'Портативная версия: обновление скачивается вручную со страницы релиза';
      }
      return;
    }
    text.textContent = state.settings && state.settings.updateChecks
      ? 'Автоматическая проверка включена'
      : 'Автоматическая проверка выключена';
    sub.textContent = 'Не чаще двух раз в сутки; при новой версии покажем ссылку на portable-сборку';
  }

  async function onCheckUpdates() {
    const btn = $('btn-check-updates');
    if (btn) btn.disabled = true;
    try {
      await api.checkUpdates();
    } catch {
      toast('Не удалось проверить обновления', 'error');
    } finally {
      if (btn) btn.disabled = false;
      syncUpdateStatus();
    }
  }

  function handleUpdateStatus(payload) {
    state.updateStatus = payload;
    if (payload && payload.manual && payload.result && !payload.checking) {
      if (payload.result.ok) {
        toast(payload.result.available
          ? `Доступна ServerPulse ${payload.result.version} — ссылка в настройках`
          : 'Установлена актуальная версия ServerPulse', 'success');
      } else {
        toast(`Проверка обновлений: ${payload.result.error || 'ошибка сети'}`, 'error');
      }
    }
    syncUpdateStatus();
  }

  function syncSettingsModal() {
    if (!state.settings) return;
    syncUpdateStatus();
    renderCompactZoom();
    renderThemeGrid();
    renderSoundOptions();
    applyTheme(state.settings.theme);
    $('modal-settings').querySelectorAll('[data-setting]').forEach((input) => {
      input.checked = !!state.settings[input.dataset.setting];
    });
    const soundSel = $('sel-sound');
    const soundId = appearance.soundIds.includes(state.settings.soundId)
      ? state.settings.soundId : appearance.defaultSound;
    if (soundSel) soundSel.value = soundId;
    const meta = (state.snapshot && state.snapshot.meta) || {};
    const dirEl = $('settings-data-dir');
    const dir = meta.dataDir || '—';
    dirEl.textContent = dir;
    dirEl.title = dir;
    $('settings-version').textContent = meta.version ? `v${meta.version}` : '';
  }

  async function onThemeSelect(id) {
    if (!appearance.themeIds.includes(id)) return;
    if (state.settings && state.settings.theme === id) return;
    const prev = state.settings ? state.settings.theme : appearance.defaultTheme;
    applyTheme(id);
    try {
      const res = await api.updateSettings({ theme: id });
      if (!res || !res.ok) {
        applyTheme(prev);
        toast((res && res.error) || 'Не удалось применить тему', 'error');
      }
    } catch {
      applyTheme(prev);
      toast('Не удалось применить тему', 'error');
    }
  }

  async function onSoundChange(id) {
    if (!appearance.soundIds.includes(id)) return;
    if (window.ServerPulseSounds) window.ServerPulseSounds.play(id);
    try {
      const res = await api.updateSettings({ soundId: id });
      if (!res || !res.ok) {
        syncSettingsModal();
        toast((res && res.error) || 'Не удалось сохранить мелодию', 'error');
      }
    } catch {
      syncSettingsModal();
      toast('Не удалось сохранить мелодию', 'error');
    }
  }

  function onPreviewSound() {
    if (!window.ServerPulseSounds || !state.settings) return;
    window.ServerPulseSounds.play(state.settings.soundId);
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
      } else if (key === 'soundAlerts' && value && state.settings && window.ServerPulseSounds) {
        window.ServerPulseSounds.play(state.settings.soundId);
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
      if (dragState) finishDrag(false);
      closeContextMenu();
      hideCompactHover();
    });

    // Перетаскивание строк для изменения порядка серверов.
    serverList.addEventListener('pointerdown', onListPointerDown);
    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerUp);
    // Клик сразу после перетаскивания не должен открывать сервер.
    serverList.addEventListener('click', (event) => {
      if (!dragJustEnded) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
    // Alt+↑ / Alt+↓ на сфокусированной строке — переместить сервер на шаг.
    serverList.addEventListener('keydown', (event) => {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const wrap = event.target && event.target.closest ? event.target.closest('.si-wrap') : null;
      if (!wrap || !wrap.dataset.serverId) return;
      event.preventDefault();
      moveServerBy(wrap.dataset.serverId, event.key === 'ArrowUp' ? -1 : 1, { focus: true });
    });

    // Правый клик по строке сервера (в компактном виде — основной способ вызвать меню, кроме кнопки «⋮»).
    serverList.addEventListener('contextmenu', (event) => {
      const wrap = event.target && event.target.closest ? event.target.closest('.si-wrap') : null;
      const row = wrap ? wrap.querySelector('.server-item') : null;
      if (!row) return;
      event.preventDefault();
      if (dragState) finishDrag(false);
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
      const key = event.target && event.target.dataset ? event.target.dataset.field : null;
      if (key) clearFieldError(key);
    });
    form.addEventListener('change', (event) => {
      const t = event.target;
      if (!t || !t.dataset) return;
      if (t.dataset.checkField === 'protocol') {
        const card = t.closest('.check-card');
        const idx = card ? Number(card.dataset.checkIndex) : -1;
        syncFormChecksFromDom();
        if (formChecks[idx]) formChecks[idx].protocol = t.value;
        clearFormErrors();
        renderChecksEditor();
        const sel = $('checks-editor').querySelector(`.check-card[data-check-index="${idx}"] [data-check-field="protocol"]`);
        if (sel) sel.focus({ preventScroll: true });
        return;
      }
      if (t.dataset.checkField === 'enabled') {
        const card = t.closest('.check-card');
        if (card) card.classList.toggle('is-off', !t.checked);
        return;
      }
      if (t.dataset.field) clearFieldError(t.dataset.field);
    });

    const checksEditor = $('checks-editor');
    checksEditor.addEventListener('click', (event) => {
      const rm = event.target && event.target.closest ? event.target.closest('[data-check-remove]') : null;
      if (!rm || rm.disabled || formChecks.length <= 1) return;
      const card = rm.closest('.check-card');
      const idx = card ? Number(card.dataset.checkIndex) : -1;
      if (idx < 0) return;
      syncFormChecksFromDom();
      formChecks.splice(idx, 1);
      clearFormErrors();
      renderChecksEditor();
    });

    $('btn-add-check').addEventListener('click', () => {
      if (formChecks.length >= MAX_CHECKS) return;
      syncFormChecksFromDom();
      formChecks.push(newFormCheck());
      clearFormErrors();
      renderChecksEditor();
      const cards = checksEditor.querySelectorAll('.check-card');
      const last = cards[cards.length - 1];
      if (last) {
        if (typeof last.scrollIntoView === 'function') last.scrollIntoView({ block: 'nearest' });
        const sel = last.querySelector('[data-check-field="protocol"]');
        if (sel) sel.focus({ preventScroll: true });
      }
    });

    $('checks-grid').addEventListener('click', (event) => {
      const tile = event.target && event.target.closest ? event.target.closest('.check-tile') : null;
      if (!tile || !tile.dataset.checkId) return;
      const id = tile.dataset.checkId;
      selectCheck(id);
      // renderHero перерисовывает плитки — возвращаем фокус на выбранную.
      const next = $('checks-grid').querySelector(`.check-tile[data-check-id="${id}"]`);
      if (next) { try { next.focus({ preventScroll: true }); } catch { /* ignore */ } }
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
    $('theme-grid').addEventListener('click', (event) => {
      const card = event.target && event.target.closest ? event.target.closest('.theme-card') : null;
      if (card && card.dataset.themeId) onThemeSelect(card.dataset.themeId);
    });
    $('sel-sound').addEventListener('change', (event) => onSoundChange(event.target.value));
    $('btn-preview-sound').addEventListener('click', onPreviewSound);
    $('btn-check-updates').addEventListener('click', onCheckUpdates);
    $('btn-update-open').addEventListener('click', () => {
      const info = state.updateInfo;
      const url = info && (info.downloadUrl || info.url);
      if (url) api.openExternal(url);
    });
    $('btn-update-dismiss').addEventListener('click', async () => {
      const info = state.updateInfo;
      if (!info) return;
      try { await api.dismissUpdate(info.version); } catch { /* ignore */ }
    });
    $('btn-open-data').addEventListener('click', onOpenDataDir);
    $('btn-export-config').addEventListener('click', onExportConfig);
    $('btn-import-config').addEventListener('click', onImportConfig);
    $('btn-reset-history').addEventListener('click', resetAllHistory);

    $('confirm-ok').addEventListener('click', () => finishConfirm(true));
    $('confirm-cancel').addEventListener('click', () => finishConfirm(false));

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && dragState) {
        event.preventDefault();
        finishDrag(false);
        return;
      }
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

    try {
      const catalog = await api.getAppearance();
      appearance = {
        themes: Array.isArray(catalog && catalog.themes) ? catalog.themes : [],
        sounds: Array.isArray(catalog && catalog.sounds) ? catalog.sounds : [],
        defaultTheme: (catalog && catalog.defaultTheme) || 'midnight',
        defaultSound: (catalog && catalog.defaultSound) || 'chime'
      };
      appearance.themeIds = appearance.themes.map((t) => t.id);
      appearance.soundIds = appearance.sounds.map((s) => s.id);
    } catch (err) {
      console.warn('[ServerPulse] Не удалось загрузить каталог тем и звуков:', err);
    }
    if (window.ServerPulseSounds) window.ServerPulseSounds.setCatalog(appearance.sounds);
    chart = new window.PulseChart($('chart'), $('chart-tooltip'));
    wireEvents();

    api.onSnapshot(applySnapshot);
    api.onStatus(handleStatus);
    api.onFocusServer((payload) => {
      if (payload && payload.id) selectServer(payload.id);
    });
    api.onAlert(handleAlert);
    api.onUpdateStatus(handleUpdateStatus);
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
