'use strict';

const net = require('node:net');
const { PROTOCOLS, parseExpectedStatus } = require('./checks');

const HOSTNAME_RE = /^(?=.{1,253}$)[a-zA-Z0-9а-яА-ЯёЁ_](?:[a-zA-Z0-9а-яА-ЯёЁ_-]{0,61}[a-zA-Z0-9а-яА-ЯёЁ_])?(?:\.[a-zA-Z0-9а-яА-ЯёЁ_](?:[a-zA-Z0-9а-яА-ЯёЁ_-]{0,61}[a-zA-Z0-9а-яА-ЯёЁ_])?)*\.?$/u;

function normalizeHost(raw) {
  let host = String(raw ?? '').trim();
  if (!host) return { ok: false, error: 'Укажите хост или IP-адрес' };
  if (/\s/.test(host)) return { ok: false, error: 'Хост не должен содержать пробелы' };
  if (/[/\\?#@]/.test(host) || host.includes('://')) return { ok: false, error: 'Укажите только хост, без протокола и пути' };
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (net.isIP(host)) return { ok: true, value: host };
  if (host.includes(':')) {
    return { ok: false, error: 'Похоже на хост:порт — укажите порт в отдельном поле' };
  }
  if (!HOSTNAME_RE.test(host)) return { ok: false, error: 'Некорректное имя хоста' };
  return { ok: true, value: host };
}

function normalizeUrl(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return { ok: false, error: 'Укажите URL, например https://example.com/health' };
  if (/\s/.test(value)) return { ok: false, error: 'URL не должен содержать пробелы' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: 'Некорректный URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'Поддерживаются только http:// и https://' };
  }
  if (!url.hostname) return { ok: false, error: 'В URL не указан хост' };
  if (url.username || url.password) return { ok: false, error: 'Не указывайте логин и пароль в URL' };
  url.hash = '';
  return { ok: true, value: url.href };
}

function parseIntStrict(value) {
  if (typeof value === 'number') return Number.isInteger(value) ? value : NaN;
  const s = String(value ?? '').trim();
  if (!/^-?\d+$/.test(s)) return NaN;
  return Number(s);
}

const MAX_CHECKS_PER_SERVER = 8;
const CHECK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Проверяет одну проверку сервера (TCP / HTTP(S) / ICMP).
 * Возвращает {ok:true, value} либо {ok:false, errors:{поле: сообщение}}.
 * options.legacy — данные старого формата (одна проверка лежала на верхнем уровне сервера).
 */
function normalizeCheckInput(raw, options = {}) {
  const legacy = !!options.legacy;
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const errors = {};

  const protocolRaw = src.protocol === undefined && legacy ? 'tcp' : src.protocol;
  const protocol = String(protocolRaw ?? '').trim().toLowerCase();
  if (!PROTOCOLS.includes(protocol)) errors.protocol = 'Неизвестный тип проверки';

  const intervalSec = parseIntStrict(src.intervalSec);
  if (!Number.isInteger(intervalSec) || intervalSec < 2 || intervalSec > 3600) {
    errors.intervalSec = 'Интервал — целое число от 2 до 3600 секунд';
  }

  const timeoutMs = parseIntStrict(src.timeoutMs);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30000) {
    errors.timeoutMs = 'Таймаут — целое число от 500 до 30 000 мс';
  }

  const failureThreshold = parseIntStrict(src.failureThreshold ?? 2);
  if (!Number.isInteger(failureThreshold) || failureThreshold < 1 || failureThreshold > 10) {
    errors.failureThreshold = 'Порог сбоев — целое число от 1 до 10';
  }

  // В старом формате enabled относился к серверу целиком, проверка всегда была активна.
  const enabled = legacy ? true : (src.enabled === undefined ? true : !!src.enabled);
  const value = { protocol, intervalSec, timeoutMs, failureThreshold, enabled };

  if (!legacy && typeof src.id === 'string' && CHECK_ID_RE.test(src.id.trim())) {
    value.id = src.id.trim();
  }

  if (protocol === 'tcp') {
    const host = normalizeHost(src.host);
    if (!host.ok) errors.host = host.error;
    else value.host = host.value;

    const port = parseIntStrict(src.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = 'Порт — целое число от 1 до 65535';
    else value.port = port;
  } else if (protocol === 'http') {
    const url = normalizeUrl(src.url);
    if (!url.ok) errors.url = url.error;
    else value.url = url.value;

    const expected = String(src.expectedStatus ?? '').trim() || '200-399';
    try {
      parseExpectedStatus(expected);
      value.expectedStatus = expected;
    } catch (err) {
      errors.expectedStatus = err.message;
    }
  } else if (protocol === 'icmp') {
    const host = normalizeHost(src.host);
    if (!host.ok) errors.host = host.error;
    else value.host = host.value;
  }

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value };
}

/**
 * Проверяет и нормализует данные сервера из формы/конфига.
 * Сервер содержит одну или несколько проверок (checks[]); старый формат с полями
 * protocol/host/port/url на верхнем уровне понимается как одна проверка.
 * Возвращает {ok:true, value:{name, enabled, checks}} либо {ok:false, errors:{ключ: сообщение}}.
 * Ошибки проверок адресуются как "checks.<индекс>.<поле>", общие — "name" / "checks".
 */
function normalizeServerInput(input) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = {};

  const name = String(src.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name) errors.name = 'Введите название сервера';
  else if (name.length > 48) errors.name = 'Название — не более 48 символов';

  const legacy = !Array.isArray(src.checks);
  const rawChecks = legacy ? [src] : src.checks;
  const checks = [];

  if (!rawChecks.length) {
    errors.checks = 'Добавьте хотя бы одну проверку';
  } else if (rawChecks.length > MAX_CHECKS_PER_SERVER) {
    errors.checks = `Не более ${MAX_CHECKS_PER_SERVER} проверок на сервер`;
  }

  rawChecks.slice(0, MAX_CHECKS_PER_SERVER).forEach((rawCheck, index) => {
    const res = normalizeCheckInput(rawCheck, { legacy });
    if (res.ok) {
      checks.push(res.value);
    } else {
      for (const [field, message] of Object.entries(res.errors)) {
        errors[`checks.${index}.${field}`] = message;
      }
    }
  });

  if (Object.keys(errors).length) return { ok: false, errors };
  const enabled = src.enabled === undefined ? true : !!src.enabled;
  return { ok: true, value: { name, enabled, checks } };
}

module.exports = {
  normalizeServerInput,
  normalizeCheckInput,
  normalizeHost,
  normalizeUrl,
  parseIntStrict,
  MAX_CHECKS_PER_SERVER
};
