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

/**
 * Проверяет и нормализует данные сервера из формы/конфига.
 * Возвращает {ok:true, value} либо {ok:false, errors:{поле: сообщение}}.
 */
function normalizeServerInput(input) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = {};

  const name = String(src.name ?? '').trim().replace(/\s+/g, ' ');
  if (!name) errors.name = 'Введите название сервера';
  else if (name.length > 48) errors.name = 'Название — не более 48 символов';

  const protocol = String(src.protocol ?? 'tcp').trim().toLowerCase();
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

  const enabled = src.enabled === undefined ? true : !!src.enabled;
  const value = { name, protocol, intervalSec, timeoutMs, failureThreshold, enabled };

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

module.exports = { normalizeServerInput, normalizeHost, normalizeUrl, parseIntStrict };
