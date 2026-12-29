'use strict';

const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { TextDecoder } = require('node:util');

const PROTOCOLS = ['tcp', 'http', 'icmp'];

const NET_ERRORS = {
  ECONNREFUSED: 'Соединение отклонено',
  ECONNRESET: 'Соединение сброшено',
  ENOTFOUND: 'Хост не найден (DNS)',
  EAI_AGAIN: 'DNS временно недоступен',
  ETIMEDOUT: 'Таймаут соединения',
  EHOSTUNREACH: 'Хост недоступен',
  ENETUNREACH: 'Сеть недоступна',
  EPIPE: 'Соединение разорвано',
  ECONNABORTED: 'Соединение прервано',
  EACCES: 'Доступ запрещён',
  EPERM: 'Операция запрещена',
  ERR_TLS_CERT_ALTNAME_INVALID: 'Ошибка TLS-сертификата',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'Самоподписанный сертификат',
  ERR_SSL_WRONG_VERSION_NUMBER: 'Ошибка TLS-соединения'
};

/**
 * Разбирает строку ожидаемых HTTP-кодов: "200-399", "200, 204, 301-302".
 * Возвращает массив диапазонов [lo, hi]. Бросает Error при ошибке формата.
 */
function parseExpectedStatus(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return [[200, 399]];
  }
  const parts = String(value).split(',');
  const ranges = [];
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^(\d{3})(?:\s*[-–—]\s*(\d{3}))?$/.exec(part);
    if (!m) throw new Error('Коды указываются как 200-399 или 200, 204');
    const lo = Number(m[1]);
    const hi = m[2] ? Number(m[2]) : lo;
    if (lo < 100 || lo > 599 || hi < 100 || hi > 599 || lo > hi) {
      throw new Error('Коды должны быть в диапазоне 100–599, начало не больше конца');
    }
    ranges.push([lo, hi]);
  }
  if (!ranges.length) throw new Error('Укажите ожидаемые коды, например 200-399');
  return ranges;
}

function isStatusExpected(code, expectedStatus) {
  let ranges;
  try {
    ranges = parseExpectedStatus(expectedStatus);
  } catch {
    ranges = [[200, 399]];
  }
  return ranges.some(([lo, hi]) => code >= lo && code <= hi);
}

function describeError(err) {
  if (!err) return 'Неизвестная ошибка';
  const code = err.code;
  if (code && NET_ERRORS[code]) return NET_ERRORS[code];
  if (code && String(code).startsWith('HPE_')) return 'Некорректный HTTP-ответ';
  if (err.name === 'AbortError') return 'Запрос отменён';
  const msg = String(err.message || code || 'Неизвестная ошибка').replace(/\s+/g, ' ').trim();
  return msg.length > 90 ? msg.slice(0, 87) + '…' : msg;
}

function timeoutError(timeoutMs) {
  return `Таймаут ${Math.round(timeoutMs)} мс`;
}

/**
 * Проверка TCP: измеряет время установки соединения.
 * @returns {Promise<{ok:boolean, latencyMs:number|null, error:string|null, detail:string}>}
 */
function checkTcp(server, options = {}) {
  const host = String(server.host || '').trim();
  const port = Number(server.port);
  const timeoutMs = Math.max(100, Number(options.timeoutMs || server.timeoutMs || 5000));
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let socket;
    const timer = setTimeout(() => finish(false, null, timeoutError(timeoutMs)), timeoutMs);

    function finish(ok, latencyMs, error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket) {
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.destroy();
      }
      resolve({
        ok,
        latencyMs,
        error: ok ? null : error,
        detail: ok ? 'TCP подключён' : ''
      });
    }

    try {
      socket = net.createConnection({ host, port });
    } catch (err) {
      finish(false, null, describeError(err));
      return;
    }
    socket.once('connect', () => {
      const ms = Math.max(1, Math.round(performance.now() - started));
      finish(true, ms, null);
    });
    socket.once('error', (err) => finish(false, null, describeError(err)));
  });
}

/**
 * Проверка HTTP/HTTPS: GET-запрос, ожидание заголовков ответа.
 * Сертификат не проверяется — важно лишь, отвечает ли сервис.
 */
function checkHttp(server, options = {}) {
  const timeoutMs = Math.max(100, Number(options.timeoutMs || server.timeoutMs || 5000));
  const expected = server.expectedStatus || '200-399';
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(server.url);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Поддерживаются только http:// и https://');
    } catch (err) {
      resolve({ ok: false, latencyMs: null, error: describeError(err), detail: '' });
      return;
    }

    const lib = url.protocol === 'https:' ? https : http;
    const started = performance.now();
    let settled = false;
    let req;
    let response;
    const timer = setTimeout(() => finish(false, null, timeoutError(timeoutMs)), timeoutMs);

    function finish(ok, latencyMs, error, detail = '') {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (req) {
        req.removeAllListeners();
        req.on('error', () => {});
      }
      if (response) {
        response.removeAllListeners();
        response.on('error', () => {});
        response.destroy();
      }
      if (req) req.destroy();
      resolve({ ok, latencyMs, error: ok ? null : error, detail });
    }

    try {
      req = lib.request({
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: 'GET',
        agent: false,
        rejectUnauthorized: false,
        headers: {
          Accept: '*/*',
          'Accept-Encoding': 'identity',
          'User-Agent': 'ServerPulse/1.0',
          Connection: 'close'
        }
      }, (res) => {
        response = res;
        const ms = Math.max(1, Math.round(performance.now() - started));
        const code = res.statusCode || 0;
        if (isStatusExpected(code, expected)) {
          finish(true, ms, null, `HTTP ${code}`);
        } else {
          finish(false, null, `HTTP ${code}`, `HTTP ${code}`);
        }
      });
    } catch (err) {
      finish(false, null, describeError(err));
      return;
    }
    req.once('error', (err) => finish(false, null, describeError(err)));
    req.end();
  });
}

/**
 * Разбирает вывод системного ping (Windows cp866 / UTF-8).
 * Экспортируется для тестов.
 */
function parsePingOutput(bufferOrString) {
  let text;
  if (typeof bufferOrString === 'string') {
    text = bufferOrString;
  } else {
    const buf = Buffer.isBuffer(bufferOrString) ? bufferOrString : Buffer.from(bufferOrString || '');
    try {
      text = new TextDecoder('ibm866').decode(buf);
    } catch {
      text = buf.toString('utf8');
    }
  }
  const patterns = [
    /(?:time|время|temps|zeit|tiempo|tid|tijd|tempo|aika|czas)[=<]\s*([\d.,]+)\s*(?:ms|мс)/i,
    /[=<]\s*([\d.,]+)\s*(?:ms|мс)/i,
    /ttl[=:]\s*\d+/i
  ];
  let latency = null;
  const m = text.match(patterns[0]) || text.match(patterns[1]);
  if (m) {
    const value = Number(m[1].replace(',', '.'));
    if (Number.isFinite(value)) latency = Math.max(1, Math.round(value));
  }
  const hasReply = /ttl[=:]\s*\d+/i.test(text) || /=\s*\d+\s*(?:ms|мс)|[<=]\s*[\d.,]+\s*(?:ms|мс)/i.test(text);
  return { latencyMs: latency, hasReply };
}

/**
 * ICMP-проверка через системный ping (Windows: ping -n 1 -w timeout host).
 */
function checkIcmp(server, options = {}) {
  const host = String(server.host || '').trim();
  const timeoutMs = Math.max(500, Number(options.timeoutMs || server.timeoutMs || 5000));
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    let child;
    const args = ['-n', '1', '-w', String(Math.round(timeoutMs))];
    if (host.includes(':')) args.push('-6');
    args.push(host);

    const timer = setTimeout(() => finish(false, null, timeoutError(timeoutMs)), timeoutMs + 2500);

    function finish(ok, latencyMs, error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (child && !child.killed) child.kill(); } catch { /* ignore */ }
      resolve({ ok, latencyMs, error: ok ? null : error, detail: ok ? 'Ответ получен' : '' });
    }

    try {
      child = spawn('ping', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, latencyMs: null, error: 'Системный ping недоступен', detail: '' });
      return;
    }

    const chunks = [];
    const errChunks = [];
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.once('error', () => finish(false, null, 'Системный ping недоступен'));
    child.once('close', (code) => {
      const parsed = parsePingOutput(Buffer.concat(chunks));
      if (code === 0 && (parsed.hasReply || parsed.latencyMs !== null)) {
        const latency = parsed.latencyMs !== null
          ? parsed.latencyMs
          : Math.max(1, Math.round(performance.now() - started));
        finish(true, latency, null);
      } else {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim();
        if (!host) finish(false, null, 'Не указан хост');
        else finish(false, null, stderr && stderr.length < 80 ? stderr : 'Нет ответа на ICMP-запрос');
      }
    });
  });
}

/**
 * Универсальная проверка сервера по его конфигурации.
 */
async function checkServer(server, options = {}) {
  switch (server.protocol) {
    case 'tcp': return checkTcp(server, options);
    case 'http': return checkHttp(server, options);
    case 'icmp': return checkIcmp(server, options);
    default:
      return { ok: false, latencyMs: null, error: `Неизвестный тип проверки: ${server.protocol}`, detail: '' };
  }
}

module.exports = {
  PROTOCOLS,
  checkServer,
  checkTcp,
  checkHttp,
  checkIcmp,
  parseExpectedStatus,
  isStatusExpected,
  parsePingOutput,
  describeError
};
