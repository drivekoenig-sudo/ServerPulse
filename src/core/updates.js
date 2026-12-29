'use strict';

/**
 * Проверка обновлений через публичный GitHub Releases API.
 * Приложение портативное: оно только сообщает о новой версии и открывает страницу
 * релиза / ссылку на portable-файл в браузере, без автоустановки и самообновления.
 */

const UPDATE_REPO = 'drivekoenig-sudo/ServerPulse';
const RELEASES_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const RELEASES_PAGE = `https://github.com/${UPDATE_REPO}/releases`;
const UPDATE_CHECK_DELAY_MS = 10000;
// Не чаще двух автоматических проверок в сутки; время последней проверки сохраняется в настройках,
// поэтому перезапуски приложения не вызывают дополнительных напоминаний.
const UPDATE_CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 6000;

const TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const SAFE_GITHUB_URL = /^https:\/\/github\.com\/drivekoenig-sudo\/ServerPulse\/(?:releases|tag)\//;

function isSafeGitHubUrl(url) {
  return typeof url === 'string' && /^https:\/\/github\.com\/drivekoenig-sudo\/ServerPulse\//.test(url);
}

function parseVersion(raw) {
  const match = typeof raw === 'string' ? raw.trim().match(TAG_RE) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Возвращает 1, если a новее b; -1, если старше; 0 при равенстве или некорректных версиях. */
function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] > vb[i] ? 1 : -1;
  }
  return 0;
}

function parseLatestRelease(data, currentVersion) {
  if (!data || typeof data !== 'object') return { ok: false, error: 'Некорректный ответ GitHub' };
  const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
  const parsed = parseVersion(tag);
  if (!parsed) return { ok: false, error: 'Не удалось разобрать версию последнего релиза' };

  const version = parsed.join('.');
  const url = typeof data.html_url === 'string' && SAFE_GITHUB_URL.test(data.html_url)
    ? data.html_url : RELEASES_PAGE;
  const expected = `ServerPulse-${version}-portable.exe`;
  const assets = Array.isArray(data.assets) ? data.assets : [];
  const asset = assets.find((item) => item
    && item.name === expected
    && typeof item.browser_download_url === 'string'
    && /^https:\/\/github\.com\//.test(item.browser_download_url));
  const downloadUrl = asset ? asset.browser_download_url : null;
  const newer = compareVersions(version, currentVersion) > 0;

  return {
    ok: true,
    available: newer,
    version,
    url,
    downloadUrl,
    publishedAt: typeof data.published_at === 'string' ? data.published_at : null
  };
}

async function checkForUpdate(currentVersion, options = {}) {
  const fetchFn = options.fetch || globalThis.fetch;
  const apiUrl = options.apiUrl || RELEASES_API;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : UPDATE_TIMEOUT_MS;
  if (typeof fetchFn !== 'function') return { ok: false, error: 'Нет доступа к сети' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `ServerPulse/${currentVersion} (portable; win32)`
      },
      signal: controller.signal
    });
    if (!response.ok) return { ok: false, error: `GitHub вернул код ${response.status}` };
    const data = await response.json();
    return parseLatestRelease(data, currentVersion);
  } catch (err) {
    return {
      ok: false,
      error: err && err.name === 'AbortError'
        ? 'Превышено время ожидания ответа GitHub'
        : (err && err.message) || 'Не удалось связаться с GitHub'
    };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  UPDATE_REPO,
  RELEASES_API,
  RELEASES_PAGE,
  UPDATE_CHECK_DELAY_MS,
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_TIMEOUT_MS,
  isSafeGitHubUrl,
  parseVersion,
  compareVersions,
  parseLatestRelease,
  checkForUpdate
};
