'use strict';

/**
 * PulseChart — лёгкий canvas-график задержки и доступности без внешних библиотек.
 * Рисует линию задержки с заливкой, зоны сбоев, полосу доступности и подсказку при наведении.
 */
(function () {
  const FONT = '500 10px "JetBrains Mono", "Cascadia Mono", Consolas, monospace';
  const CHECK_FORMS = ['проверка', 'проверки', 'проверок'];

  let C = {};

  /** Палитра графика синхронизируется с активной цветовой темой (CSS-переменные). */
  function refreshPalette() {
    const s = getComputedStyle(document.documentElement);
    const get = (name, fallback) => s.getPropertyValue(name).trim() || fallback;
    const slate = get('--slate-rgb', '148 163 184');
    const accent = get('--accent-rgb', '56 189 248');
    const rose = get('--rose-rgb', '251 113 133');
    const tint = get('--tint-rgb', '6 12 22');
    const highlight = get('--highlight-rgb', '255 255 255');
    C = {
      grid: `rgb(${slate} / 0.085)`,
      gridStrong: `rgb(${slate} / 0.17)`,
      gridFaint: `rgb(${slate} / 0.045)`,
      axisText: get('--faint', '#62748e'),
      lineFrom: get('--green', '#34d399'),
      lineTo: get('--accent', '#38bdf8'),
      lineGlow: `rgb(${accent} / 0.35)`,
      fillTop: `rgb(${accent} / 0.22)`,
      fillBottom: `rgb(${accent} / 0)`,
      dotHalo: `rgb(${accent} / 0.18)`,
      dotInner: get('--bright-text', '#f3f9ff'),
      dotSmall: get('--accent-text', '#bae6fd'),
      failWash: (frac) => `rgb(${rose} / ${(0.05 + frac * 0.14).toFixed(3)})`,
      stripOk: get('--green', '#34d399'),
      stripWarn: get('--amber', '#fbbf24'),
      stripBad: get('--rose', '#fb7185'),
      stripTrack: `rgb(${slate} / 0.075)`,
      crosshair: `rgb(${slate} / 0.32)`,
      hoverBorder: `rgb(${highlight} / 0.55)`,
      markerFill: `rgb(${tint} / 0.92)`
    };
  }
  refreshPalette();

  function plural(n, forms) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b > 1 && b < 5) return forms[1];
    if (b === 1) return forms[0];
    return forms[2];
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function fmtClock(ts) {
    const d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtDay(ts) {
    const d = new Date(ts);
    return pad2(d.getDate()) + '.' + pad2(d.getMonth() + 1);
  }

  function fmtShortTime(ts) {
    const d = new Date(ts);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtTick(ts, range) {
    return range === '7d' ? fmtDay(ts) : fmtShortTime(ts);
  }

  function fmtMs(v) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    return Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : v.toFixed(1);
  }

  function fmtUptimePct(u) {
    const p = Math.max(0, Math.min(1, u)) * 100;
    if (p >= 99.995) return '100%';
    if (p >= 99.9) return p.toFixed(2) + '%';
    return p.toFixed(1) + '%';
  }

  function niceStep(raw) {
    if (!(raw > 0) || !Number.isFinite(raw)) return 1;
    const exp = Math.floor(Math.log10(raw));
    const base = Math.pow(10, exp);
    const f = raw / base;
    const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
    return nf * base;
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.max(0, Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  class PulseChart {
    constructor(canvas, tooltipEl) {
      this.canvas = canvas;
      this.wrap = canvas.parentElement;
      this.tooltipEl = tooltipEl || null;
      this.ctx = canvas.getContext('2d');
      this.data = null;
      this.width = 0;
      this.height = 0;
      this.dpr = 1;
      this.hoverIndex = -1;
      this.geom = null;

      this._onMove = (e) => this._handleMove(e);
      this._onLeave = () => this._handleLeave();
      this._onResize = () => this.resize();

      canvas.addEventListener('mousemove', this._onMove);
      canvas.addEventListener('mouseleave', this._onLeave);
      window.addEventListener('resize', this._onResize);
      if (typeof ResizeObserver !== 'undefined') {
        this._ro = new ResizeObserver(this._onResize);
        this._ro.observe(this.wrap);
      }
      this.resize();
    }

    resize() {
      const w = this.wrap.clientWidth;
      const h = this.wrap.clientHeight;
      if (!w || !h) return;
      const dpr = Math.max(1, window.devicePixelRatio || 1);
      this.width = w;
      this.height = h;
      this.dpr = dpr;
      const pxW = Math.max(1, Math.round(w * dpr));
      const pxH = Math.max(1, Math.round(h * dpr));
      if (this.canvas.width !== pxW) this.canvas.width = pxW;
      if (this.canvas.height !== pxH) this.canvas.height = pxH;
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.hoverIndex = -1;
      this.render();
    }

    setData(data) {
      if (!data || !Array.isArray(data.points) || !data.points.length) {
        this.data = null;
      } else {
        const points = data.points
          .filter((p) => p && Number.isFinite(p.t))
          .sort((a, b) => a.t - b.t);
        const from = Number.isFinite(data.from) ? data.from : (points[0] ? points[0].t : 0);
        const to = Number.isFinite(data.to) ? data.to : (points.length ? points[points.length - 1].t : from + 1);
        this.data = points.length ? { points, from, to: Math.max(to, from + 1), range: data.range || '24h' } : null;
      }
      this.hoverIndex = -1;
      this._hideTooltip();
      this.render();
    }

    _hideTooltip() {
      if (this.tooltipEl) this.tooltipEl.hidden = true;
    }

    destroy() {
      this.canvas.removeEventListener('mousemove', this._onMove);
      this.canvas.removeEventListener('mouseleave', this._onLeave);
      window.removeEventListener('resize', this._onResize);
      if (this._ro) this._ro.disconnect();
    }

    _handleLeave() {
      if (this.hoverIndex !== -1) {
        this.hoverIndex = -1;
        this.render();
      }
      this._hideTooltip();
    }

    _handleMove(e) {
      const g = this.geom;
      if (!g) {
        this._hideTooltip();
        return;
      }
      const rect = this.canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const mx = (e.clientX - rect.left) * (this.width / rect.width);
      const my = (e.clientY - rect.top) * (this.height / rect.height);

      if (mx < g.plotL - 10 || mx > g.plotR + 10 || my < g.plotT - 8 || my > g.stripBottom + 8) {
        if (this.hoverIndex !== -1) {
          this.hoverIndex = -1;
          this.render();
        }
        return;
      }

      let best = -1;
      let bestDist = Infinity;
      for (let i = 0; i < g.xs.length; i++) {
        const d = Math.abs(g.xs[i] - mx);
        if (d < bestDist) {
          bestDist = d;
          best = i;
        }
      }
      const threshold = Math.max(16, g.halfCell * 2.4 + 4);
      const next = bestDist <= threshold ? best : -1;
      if (next !== this.hoverIndex) {
        this.hoverIndex = next;
        this.render();
      }
    }

    render() {
      const ctx = this.ctx;
      const w = this.width;
      const h = this.height;
      if (!w || !h) return;
      ctx.clearRect(0, 0, w, h);
      this.geom = null;
      refreshPalette();

      const data = this.data;
      if (!data || !data.points.length) {
        this._hideTooltip();
        return;
      }

      const compact = w < 430;
      const padL = compact ? 36 : 44;
      const padR = 12;
      const padT = 14;
      const padB = 20;
      const stripH = 7;
      const stripGap = 9;
      const plotL = padL;
      const plotR = w - padR;
      const plotT = padT;
      const stripBottom = h - padB;
      const stripTop = stripBottom - stripH;
      const plotB = stripTop - stripGap;
      const plotW = Math.max(10, plotR - plotL);
      const plotH = Math.max(10, plotB - plotT);

      const from = data.from;
      const to = data.to;
      const span = Math.max(1, to - from);
      const xOf = (t) => plotL + ((t - from) / span) * plotW;
      const points = data.points;
      const xs = points.map((p) => xOf(p.t));
      const n = points.length;

      /* --- Шкала задержки --- */
      let maxMs = 0;
      let validCount = 0;
      for (const p of points) {
        if (p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) {
          validCount++;
          if (p.ms > maxMs) maxMs = p.ms;
        }
      }
      const yCap = validCount ? Math.max(2, maxMs * 1.15) : 100;
      const tickCount = Math.max(3, Math.min(5, Math.floor(plotH / 38)));
      const step = niceStep(yCap / tickCount);
      const yMax = Math.max(step, Math.ceil(yCap / step) * step);
      const yOf = (ms) => plotB - (Math.max(0, Math.min(yMax, ms)) / yMax) * plotH;

      /* --- Полуширина точки на оси времени --- */
      let halfCell = 2.5;
      let medPx = 0;
      if (n > 1) {
        const deltas = [];
        for (let i = 1; i < n; i++) deltas.push(xs[i] - xs[i - 1]);
        deltas.sort((a, b) => a - b);
        medPx = deltas[Math.floor(deltas.length / 2)] || 0;
        halfCell = Math.max(1.2, Math.min(10, medPx * 0.38));
      }
      const gapLimit = medPx > 0 ? Math.max(medPx * 4.5, plotW / 42) : Infinity;

      /* --- Сетка и подписи Y --- */
      ctx.font = FONT;
      ctx.lineWidth = 1;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      const yTickCount = Math.round(yMax / step);
      for (let i = 0; i <= yTickCount; i++) {
        const v = i * step;
        const y = Math.round(yOf(v)) + 0.5;
        ctx.strokeStyle = i === 0 ? C.gridStrong : C.grid;
        ctx.beginPath();
        ctx.moveTo(plotL, y);
        ctx.lineTo(plotR, y);
        ctx.stroke();
        ctx.fillStyle = C.axisText;
        ctx.fillText(fmtMs(v), plotL - 8, y);
      }

      /* --- Вертикальная сетка и подписи X --- */
      const xTickCount = plotW < 300 ? 3 : plotW < 520 ? 5 : 6;
      ctx.textBaseline = 'alphabetic';
      for (let i = 0; i < xTickCount; i++) {
        const frac = i / (xTickCount - 1);
        const x = Math.round(plotL + plotW * frac) + 0.5;
        if (i > 0 && i < xTickCount - 1) {
          ctx.strokeStyle = C.gridFaint;
          ctx.beginPath();
          ctx.moveTo(x, plotT);
          ctx.lineTo(x, plotB);
          ctx.stroke();
        }
        ctx.fillStyle = C.axisText;
        if (i === 0) {
          ctx.textAlign = 'left';
          ctx.fillText(fmtTick(from, data.range), plotL, h - 5);
        } else if (i === xTickCount - 1) {
          ctx.textAlign = 'right';
          ctx.fillText('сейчас', plotR, h - 5);
        } else {
          ctx.textAlign = 'center';
          ctx.fillText(fmtTick(from + span * frac, data.range), plotL + plotW * frac, h - 5);
        }
      }

      /* --- Зоны сбоев --- */
      for (let i = 0; i < n; i++) {
        const p = points[i];
        if (!(p.total > 0) || p.uptime >= 0.9995) continue;
        const failFrac = Math.max(0, Math.min(1, 1 - p.uptime));
        const x0 = Math.max(plotL, xs[i] - halfCell);
        const x1 = Math.min(plotR, xs[i] + halfCell);
        ctx.fillStyle = C.failWash(failFrac);
        ctx.fillRect(x0, plotT, Math.max(1, x1 - x0), plotH);
      }

      /* --- Полоса доступности --- */
      ctx.fillStyle = C.stripTrack;
      ctx.fillRect(plotL, stripTop, plotW, stripH);
      for (let i = 0; i < n; i++) {
        const p = points[i];
        if (!(p.total > 0)) continue;
        const x0 = Math.max(plotL, xs[i] - halfCell);
        const x1 = Math.min(plotR, xs[i] + halfCell);
        const barW = Math.max(1.5, x1 - x0);
        ctx.fillStyle = p.uptime >= 0.9995 ? C.stripOk : (p.uptime > 0 ? C.stripWarn : C.stripBad);
        roundRect(ctx, x0, stripTop, barW, stripH, 1.5);
        ctx.fill();
      }

      /* --- Сегменты линии задержки --- */
      const segments = [];
      let cur = null;
      for (let i = 0; i < n; i++) {
        const p = points[i];
        const ms = (p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) ? p.ms : null;
        if (ms === null) {
          cur = null;
          continue;
        }
        const x = xs[i];
        const y = yOf(ms);
        if (cur && x - cur[cur.length - 1].x > gapLimit) cur = null;
        if (!cur) {
          cur = [];
          segments.push(cur);
        }
        cur.push({ x, y, i });
      }

      const lineGrad = ctx.createLinearGradient(plotL, 0, plotR, 0);
      lineGrad.addColorStop(0, C.lineFrom);
      lineGrad.addColorStop(1, C.lineTo);
      const fillGrad = ctx.createLinearGradient(0, plotT, 0, plotB);
      fillGrad.addColorStop(0, C.fillTop);
      fillGrad.addColorStop(1, C.fillBottom);

      ctx.fillStyle = fillGrad;
      for (const seg of segments) {
        if (seg.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(seg[0].x, plotB);
        for (const pt of seg) ctx.lineTo(pt.x, pt.y);
        ctx.lineTo(seg[seg.length - 1].x, plotB);
        ctx.closePath();
        ctx.fill();
      }

      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.lineWidth = 2;
      ctx.strokeStyle = lineGrad;
      ctx.save();
      ctx.shadowColor = C.lineGlow;
      ctx.shadowBlur = 8;
      for (const seg of segments) {
        if (seg.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(seg[0].x, seg[0].y);
        for (let k = 1; k < seg.length; k++) ctx.lineTo(seg[k].x, seg[k].y);
        ctx.stroke();
      }
      ctx.restore();

      /* --- Отдельные точки и маркер последнего значения --- */
      for (const seg of segments) {
        if (seg.length !== 1) continue;
        ctx.beginPath();
        ctx.arc(seg[0].x, seg[0].y, 2.6, 0, Math.PI * 2);
        ctx.fillStyle = C.lineTo;
        ctx.fill();
      }
      if (n <= 36) {
        for (let i = 0; i < n; i++) {
          const p = points[i];
          if (p.ms === null || p.ms === undefined || !Number.isFinite(p.ms)) continue;
          ctx.beginPath();
          ctx.arc(xs[i], yOf(p.ms), 1.9, 0, Math.PI * 2);
          ctx.fillStyle = C.dotSmall;
          ctx.fill();
        }
      }
      let lastIdx = -1;
      for (let i = n - 1; i >= 0; i--) {
        const p = points[i];
        if (p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) {
          lastIdx = i;
          break;
        }
      }
      if (lastIdx >= 0) {
        const lx = xs[lastIdx];
        const ly = yOf(points[lastIdx].ms);
        ctx.beginPath();
        ctx.arc(lx, ly, 6.5, 0, Math.PI * 2);
        ctx.fillStyle = C.dotHalo;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(lx, ly, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = C.dotInner;
        ctx.fill();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = C.lineTo;
        ctx.stroke();
      }

      /* --- Геометрия для наведения --- */
      this.geom = {
        plotL, plotR, plotT, plotB, stripTop, stripBottom,
        xs, halfCell, points, yOf, range: data.range, from, to
      };
      if (this.hoverIndex >= n) this.hoverIndex = -1;

      const hi = this.hoverIndex;
      if (hi >= 0) {
        const p = points[hi];
        const x = xs[hi];
        ctx.save();
        ctx.strokeStyle = C.crosshair;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 4]);
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, plotT);
        ctx.lineTo(Math.round(x) + 0.5, stripBottom);
        ctx.stroke();
        ctx.restore();

        const bx0 = Math.max(plotL, x - halfCell);
        const bx1 = Math.min(plotR, x + halfCell);
        ctx.lineWidth = 1;
        ctx.strokeStyle = C.hoverBorder;
        ctx.strokeRect(Math.round(bx0) + 0.5, stripTop + 0.5, Math.max(1, bx1 - bx0 - 1), stripH - 1);

        if (p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) {
          const y = yOf(p.ms);
          ctx.beginPath();
          ctx.arc(x, y, 6, 0, Math.PI * 2);
          ctx.fillStyle = C.markerFill;
          ctx.fill();
          ctx.beginPath();
          ctx.arc(x, y, 3.6, 0, Math.PI * 2);
          ctx.fillStyle = C.dotInner;
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = C.lineTo;
          ctx.stroke();
        }
        this._showTooltip(hi, x);
      } else {
        this._hideTooltip();
      }
    }

    _showTooltip(index, x) {
      const g = this.geom;
      const tip = this.tooltipEl;
      if (!g || !tip) return;
      const p = g.points[index];
      const timeLabel = g.range === '7d' ? `${fmtDay(p.t)} · ${fmtClock(p.t)}` : fmtClock(p.t);
      let html = `<div class="tt-time">${timeLabel}</div>`;

      if (p.ms !== null && p.ms !== undefined && Number.isFinite(p.ms)) {
        html += `<div class="tt-row"><span class="tt-label"><i class="tt-dot lat"></i>Задержка</span><span class="tt-value">${fmtMs(p.ms)} мс</span></div>`;
        if (p.total > 1 && p.minMs !== null && p.maxMs !== null && p.maxMs !== p.minMs) {
          html += `<div class="tt-row"><span class="tt-label"><i class="tt-dot muted"></i>Разброс</span><span class="tt-value">${fmtMs(p.minMs)}–${fmtMs(p.maxMs)} мс</span></div>`;
        }
      } else {
        html += `<div class="tt-row"><span class="tt-label"><i class="tt-dot bad"></i>Задержка</span><span class="tt-value">нет ответа</span></div>`;
      }

      const dotClass = p.uptime >= 0.9995 ? 'ok' : (p.uptime > 0 ? 'warn' : 'bad');
      let upText = 'нет данных';
      if (p.total > 0) {
        upText = fmtUptimePct(p.uptime);
        if (p.total > 1) upText += ` · ${p.total} ${plural(p.total, CHECK_FORMS)}`;
      }
      html += `<div class="tt-row"><span class="tt-label"><i class="tt-dot ${dotClass}"></i>Доступность</span><span class="tt-value">${upText}</span></div>`;

      tip.innerHTML = html;
      tip.hidden = false;

      const wrapW = this.width;
      const tw = tip.offsetWidth;
      let left = x + 14;
      if (left + tw > wrapW - 4) left = x - tw - 14;
      left = Math.max(4, Math.min(wrapW - tw - 4, left));
      tip.style.left = Math.round(left) + 'px';
      tip.style.top = '6px';
    }
  }

  PulseChart.refreshPalette = refreshPalette;
  window.PulseChart = PulseChart;
})();
