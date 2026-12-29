'use strict';

/**
 * Синтез звуков уведомлений через Web Audio API.
 * Каталог мелодий приходит из главного процесса (src/core/sounds.js).
 */
(function () {
  let ctx = null;
  let catalog = new Map();

  function ensureContext() {
    try {
      if (!ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        ctx = new AudioCtx();
      }
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      return ctx;
    } catch {
      return null;
    }
  }

  function setCatalog(sounds) {
    catalog = new Map();
    if (Array.isArray(sounds)) {
      for (const sound of sounds) {
        if (sound && typeof sound.id === 'string') catalog.set(sound.id, sound);
      }
    }
  }

  function noiseBuffer(ac) {
    if (ac._spNoiseBuffer) return ac._spNoiseBuffer;
    const len = Math.ceil(ac.sampleRate * 0.5);
    const buf = ac.createBuffer(1, len, ac.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    ac._spNoiseBuffer = buf;
    return buf;
  }

  function scheduleNoise(ac, master, spec, t0) {
    const [delay, dur, level, filterHz] = spec;
    const t = t0 + Math.max(0, Number(delay) || 0);
    const length = Math.max(0.01, Number(dur) || 0.03);
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const filter = ac.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = Math.max(100, Number(filterHz) || 1200);
    filter.Q.value = 1.1;
    const env = ac.createGain();
    const peak = Math.max(0.001, Number(level) || 0.2);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + Math.min(0.003, length * 0.2));
    env.gain.exponentialRampToValueAtTime(0.0001, t + length);
    src.connect(filter).connect(env).connect(master);
    src.start(t);
    src.stop(t + length + 0.01);
    return t + length;
  }

  function scheduleVoice(ac, master, freq, from, to, t, length, peak, wave) {
    const osc = ac.createOscillator();
    osc.type = wave;
    if (from !== null && to !== null) {
      osc.frequency.setValueAtTime(from, t);
      osc.frequency.linearRampToValueAtTime(to, t + length);
    } else {
      osc.frequency.setValueAtTime(freq, t);
    }
    const env = ac.createGain();
    const attack = Math.min(wave === 'sine' ? 0.012 : 0.006, length * 0.18);
    env.gain.setValueAtTime(0.0001, t);
    env.gain.linearRampToValueAtTime(peak, t + attack);
    env.gain.exponentialRampToValueAtTime(0.0001, t + length);
    osc.connect(env).connect(master);
    osc.start(t);
    osc.stop(t + length + 0.02);
  }

  function scheduleNote(ac, master, note, t0) {
    const [freqSpec, delay, durSpec, wave, levelSpec] = note;
    const t = t0 + Math.max(0, Number(delay) || 0);
    const length = Math.max(0.02, Number(durSpec) || 0.15);
    const peak = Math.max(0.001, Number(levelSpec) || 0.3);
    let from = null;
    let to = null;
    let base = Math.max(20, Number(freqSpec) || 440);
    if (Array.isArray(freqSpec) && freqSpec.length >= 2) {
      from = Math.max(20, Number(freqSpec[0]) || base);
      to = Math.max(20, Number(freqSpec[1]) || from);
      base = from;
    }
    if (wave === 'bell') {
      // Мягкий колокольчик/маримба: основной тон плюс быстро затухающие обертоны.
      scheduleVoice(ac, master, base, from, to, t, length, peak, 'sine');
      scheduleVoice(ac, master, base * 2.002, from === null ? null : from * 2.002, to === null ? null : to * 2.002, t, length * 0.52, peak * 0.26, 'sine');
      scheduleVoice(ac, master, base * 3.004, null, null, t, length * 0.3, peak * 0.08, 'sine');
    } else {
      const type = ['sine', 'triangle', 'square', 'sawtooth'].includes(wave) ? wave : 'sine';
      scheduleVoice(ac, master, base, from, to, t, length, peak, type);
    }
    return t + length;
  }

  function play(id) {
    const spec = catalog.get(id);
    if (!spec) return false;
    const ac = ensureContext();
    if (!ac) return false;
    try {
      const now = ac.currentTime + 0.01;
      const master = ac.createGain();
      master.gain.value = Math.max(0.01, Number(spec.master) || 0.5);
      master.connect(ac.destination);
      let end = now;
      for (const note of spec.notes || []) {
        end = Math.max(end, scheduleNote(ac, master, note, now));
      }
      if (spec.noise) {
        end = Math.max(end, scheduleNoise(ac, master, spec.noise, now));
      }
      const cleanup = setTimeout(() => {
        try { master.disconnect(); } catch { /* ignore */ }
      }, Math.ceil((end - ac.currentTime + 0.25) * 1000));
      if (typeof cleanup.unref === 'function') cleanup.unref();
      return true;
    } catch (err) {
      console.warn('[ServerPulse] Не удалось воспроизвести звук:', err);
      return false;
    }
  }

  window.ServerPulseSounds = { setCatalog, play };
})();
