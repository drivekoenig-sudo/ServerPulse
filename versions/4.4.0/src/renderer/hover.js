'use strict';

/**
 * Всплывающая карточка сервера для компактного вида.
 * Получает данные от главного процесса (статус сервера целиком, включая все его проверки)
 * и сообщает актуальную высоту контента, чтобы окно-подсказка точно облегало карточку.
 */
(function () {
  const api = window.serverPulse;
  const $ = (id) => document.getElementById(id);
  const STATUS_TEXT = { pending: 'Проверка', online: 'В сети', degraded: 'Нестабильно', offline: 'Недоступен', paused: 'На паузе' };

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

  function fmtClock(ts) {
    const d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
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

  function markIndex(id) {
    let sum = 0;
    for (let i = 0; i < id.length; i++) sum = (sum + id.charCodeAt(i)) % 997;
    return sum % 6;
  }

  function markLetter(name) {
    const m = String(name || '').match(/[\p{L}\p{N}]/u);
    return m ? m[0].toUpperCase() : '•';
  }

  function protoChip(check) {
    if (!check) return '—';
    if (check.protocol === 'tcp') return 'TCP';
    if (check.protocol === 'icmp') return 'ICMP';
    return /^https:/i.test(check.url || '') ? 'HTTPS' : 'HTTP';
  }

  function targetOf(check) {
    if (!check) return '';
    if (check.protocol === 'tcp') return `${check.host}:${check.port}`;
    if (check.protocol === 'http') return check.url || '';
    return check.host || '';
  }

  function sparkSvg(spark) {
    const SLOTS = 24;
    const W = 306;
    const H = 32;
    if (!spark || !spark.length) return '';
    const vals = [];
    for (const p of spark) {
      if (p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) vals.push(p.ms);
    }
    const maxMs = vals.length ? Math.max.apply(null, vals) : 0;
    const count = Math.min(SLOTS, spark.length);
    const offset = SLOTS - count;
    const slot = W / SLOTS;
    const bw = Math.max(3, slot - 3.2);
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
        height = Math.round(23 - 10 * ratio);
        fill = '#38bdf8';
        opacity = 0.96 - 0.44 * ratio;
      } else if (p.uptime > 0) {
        height = 8 + Math.round(12 * p.uptime);
        fill = '#fbbf24';
        opacity = 0.92;
      } else {
        height = 8;
        fill = '#fb7185';
        opacity = 0.96;
      }
      const y = H - height - 0.5;
      out += `<rect x="${x.toFixed(2)}" y="${y}" width="${bw.toFixed(2)}" height="${height}" rx="1.6" fill="${fill}" opacity="${opacity.toFixed(2)}"/>`;
    }
    if (!out) return '';
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${out}</svg>`;
  }

  let lastData = null;
  let lastReported = 0;

  function reportHeight(force = false) {
    if (!lastData) return;
    const pad = $('hc-pad');
    if (!pad) return;
    const height = Math.ceil(pad.getBoundingClientRect().height);
    if (!height) return;
    if (!force && Math.abs(height - lastReported) < 1) return;
    lastReported = height;
    if (api && typeof api.reportHoverHeight === 'function') api.reportHoverHeight(height);
  }

  function renderRecent(recent, checks, multi) {
    const box = $('hc-recent');
    if (!recent.length) {
      box.innerHTML = '<div class="hc-recent-empty"><svg class="ico"><use href="#i-clock"></use></svg><span>Проверок ещё не было</span></div>';
      return;
    }
    const rows = recent.slice(0, 3).map((r) => {
      const ok = !!r.ok;
      const main = ok ? `Успешно${r.ms != null ? ` · ${r.ms} мс` : ''}` : (r.error || 'Ошибка проверки');
      const chk = multi ? checks.find((c) => c.id === r.checkId) : null;
      const tag = chk ? `<span class="hc-check-tag">${esc(protoChip(chk))}</span>` : '';
      return `<div class="hc-check ${ok ? 'ok' : 'fail'}"><span class="hc-check-ico"><svg class="ico"><use href="#${ok ? 'i-check' : 'i-x'}"></use></svg></span>${tag}<span class="hc-check-main">${esc(main)}</span><span class="hc-check-time">${fmtClock(r.t)}</span></div>`;
    }).join('');
    box.innerHTML = rows;
  }

  function checkStateOf(check, st, pausedAll, serverEnabled) {
    const list = st && Array.isArray(st.checks) ? st.checks : [];
    const found = list.find((c) => c.id === check.id);
    if (found) return found;
    const paused = pausedAll || !serverEnabled || !check.enabled;
    return { status: paused ? 'paused' : 'pending', latency: null, uptime24: null, checks24: 0 };
  }

  function checkValueText(cs, csName) {
    if (csName === 'online') return cs.latency != null ? `${fmtMsValue(cs.latency)} мс` : '—';
    if (csName === 'offline') return 'недоступна';
    if (csName === 'degraded') return 'сбой';
    if (csName === 'paused') return 'пауза';
    return '…';
  }

  function renderChecks(checks, st, pausedAll, serverEnabled) {
    const block = $('hc-checks-block');
    if (!block) return;
    if (checks.length < 2) {
      block.hidden = true;
      $('hc-checks').innerHTML = '';
      return;
    }
    block.hidden = false;
    $('hc-checks-meta').textContent = `${checks.length} ${plural(checks.length, 'проверка', 'проверки', 'проверок')}`;
    $('hc-checks').innerHTML = checks.map((check) => {
      const cs = checkStateOf(check, st, pausedAll, serverEnabled);
      const csName = cs.status || 'pending';
      const val = checkValueText(cs, csName);
      const target = targetOf(check);
      return `<div class="hc-chk status-${csName}${check.enabled === false ? ' is-off' : ''}">`
        + '<span class="hc-chk-dot"></span>'
        + `<span class="proto-chip">${esc(protoChip(check))}</span>`
        + `<span class="hc-chk-target" title="${esc(target)}">${esc(target)}</span>`
        + `<span class="hc-chk-val">${esc(val)}</span>`
        + '</div>';
    }).join('');
  }

  function render(data) {
    if (!data || !data.server) return;
    lastData = data;

    const server = data.server;
    const st = data.status || {};
    const settings = data.settings || {};
    if (typeof settings.theme === 'string' && /^[a-z]+$/.test(settings.theme)) {
      document.documentElement.dataset.theme = settings.theme;
    }
    const pausedAll = !!settings.pausedAll;
    const stName = st.status || (pausedAll || !server.enabled ? 'paused' : 'pending');
    const checks = Array.isArray(server.checks) ? server.checks : [];
    const multi = checks.length > 1;
    const firstCheck = checks[0] || null;

    const card = $('hc-card');
    card.className = 'hc-card status-' + stName;
    card.dataset.status = stName;

    const mark = $('hc-mark');
    mark.className = 'hc-mark mark-' + markIndex(server.id);
    mark.textContent = markLetter(server.name);

    $('hc-name').textContent = server.name;
    const pill = $('hc-status');
    pill.className = 'status-pill status-' + stName;
    $('hc-status-text').textContent = STATUS_TEXT[stName] || stName;

    /* --- Тип и цель: для нескольких проверок — краткая сводка, подробности ниже --- */
    const targetEl = $('hc-target');
    if (multi) {
      $('hc-proto').textContent = `${checks.length} пров.`;
      targetEl.textContent = `${targetOf(firstCheck)} +${checks.length - 1}`;
      targetEl.title = checks.map((c) => `${protoChip(c)} ${targetOf(c)}`).join('\n');
    } else {
      $('hc-proto').textContent = protoChip(firstCheck);
      const target = targetOf(firstCheck);
      targetEl.textContent = target;
      targetEl.title = target;
    }

    renderChecks(checks, st, pausedAll, server.enabled !== false);

    /* --- Задержка и состояние --- */
    let latText = '—';
    let unitText = '';
    let subText = '';
    let tone = '';
    if (stName === 'paused') {
      subText = pausedAll ? 'Общая пауза мониторинга' : 'Проверки приостановлены';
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
      const failing = multi ? checks.find((c) => c.id === st.failingCheckId) : null;
      const prefix = failing ? `${protoChip(failing)}: ` : '';
      const threshold = failing ? failing.failureThreshold : (firstCheck ? firstCheck.failureThreshold : 2);
      subText = st.checking
        ? 'Идёт проверка…'
        : `${prefix}${st.lastError || 'Нет ответа'} · сбой ${st.consecutiveFailures || 1} из ${threshold}`;
    } else if (stName === 'offline') {
      tone = 'bad';
      const failing = multi ? checks.find((c) => c.id === st.failingCheckId) : null;
      const prefix = failing ? `${protoChip(failing)}: ` : '';
      subText = st.checking ? 'Идёт проверка…' : `${prefix}${st.lastError || 'Сервер не отвечает'}`;
    }
    $('hc-lat').textContent = latText;
    $('hc-lat-unit').textContent = unitText;
    const subEl = $('hc-lat-sub');
    subEl.textContent = subText;
    subEl.title = subText;
    $('hc-metric-lat').dataset.tone = tone;

    $('hc-uptime24').textContent = fmtUptime(st.uptime24, 2);
    const checksCount = Number(st.checks24) || 0;
    $('hc-checks24').textContent = `${fmtInt(checksCount)} ${plural(checksCount, 'проверка', 'проверки', 'проверок')}`;
    $('hc-uptime7d').textContent = fmtUptime(st.uptime7d, 2);
    const inc24 = Number(st.incidents24) || 0;
    $('hc-incidents24').textContent = `${fmtInt(inc24)} ${plural(inc24, 'инцидент', 'инцидента', 'инцидентов')} за сутки`;
    const avg = st.avgMs24;
    $('hc-avg24').textContent = avg != null ? fmtMsValue(avg) : '—';
    $('hc-avg24-unit').textContent = avg != null ? 'мс' : '';
    $('hc-minmax24').textContent = st.minMs24 != null
      ? `мин ${fmtMsValue(st.minMs24)} · макс ${fmtMsValue(st.maxMs24)} мс`
      : 'мин — · макс —';

    const intervals = checks.map((c) => Number(c.intervalSec)).filter((v) => Number.isFinite(v) && v > 0);
    if (intervals.length > 1) {
      const minI = Math.min.apply(null, intervals);
      const maxI = Math.max.apply(null, intervals);
      $('hc-interval').textContent = minI === maxI ? `интервал ${minI} с` : `интервалы ${minI}–${maxI} с`;
    } else if (intervals.length === 1) {
      $('hc-interval').textContent = `интервал ${intervals[0]} с`;
    } else {
      $('hc-interval').textContent = '';
    }

    const sparkBox = $('hc-spark');
    const spark = sparkSvg(st.spark || []);
    sparkBox.innerHTML = spark || '<div class="hc-spark-empty">Проверок за последний час пока нет</div>';

    $('hc-last-check').textContent = st.lastCheck ? fmtClock(st.lastCheck) : '';
    renderRecent(Array.isArray(st.recent) ? st.recent : [], checks, multi);

    reportHeight(true);
  }

  if (api) {
    api.onHoverData(render);
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => reportHeight());
      ro.observe($('hc-pad'));
    }
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => reportHeight(true)).catch(() => {});
    }
  }
})();
