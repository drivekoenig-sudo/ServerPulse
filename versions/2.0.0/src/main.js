'use strict';

const {
  app, BrowserWindow, Tray, Menu, nativeImage, Notification, ipcMain,
  dialog, shell, clipboard, screen
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { ConfigStore } = require('./core/store');
const { HistoryStore, RANGE_MS } = require('./core/history');
const { MonitorService } = require('./core/monitor');

const APP_ID = 'ru.serverpulse.widget';
const APP_NAME = 'ServerPulse';
const NORMAL_MIN_WIDTH = 920;
const NORMAL_MIN_HEIGHT = 600;
const COMPACT_WIDTH = 360;
const COMPACT_MIN_HEIGHT = 200;
const COMPACT_MAX_HEIGHT = 860;
const COMPACT_INITIAL_HEIGHT = 470;
const HOVER_WIDTH = 372;
const HOVER_SHADOW_PAD = 16;
const HOVER_MIN_HEIGHT = 180;
const HOVER_MAX_HEIGHT = 780;
const DEFAULT_NORMAL = { width: 1180, height: 840 };

app.setAppUserModelId(APP_ID);
app.setName(APP_NAME);

let mainWindow = null;
let tray = null;
let store = null;
let historyStore = null;
let monitor = null;
let dataDir = '';
let isQuitting = false;
let compactApplied = false;
let historyTimer = null;
let boundsTimer = null;
let pendingFocusServerId = null;
let hoverWindow = null;
let hoverServerId = null;
let hoverAnchor = null;
let hoverHeight = 448;
let hoverPendingShow = false;
let hoverShowTimer = null;

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady()
    .then(init)
    .catch((err) => {
      console.error('[ServerPulse] Ошибка запуска:', err);
      try {
        dialog.showErrorBox('ServerPulse', `Не удалось запустить приложение:\n${err && err.message ? err.message : err}`);
      } catch { /* ignore */ }
      app.quit();
    });

  app.on('activate', () => {
    showMainWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (boundsTimer) { clearTimeout(boundsTimer); boundsTimer = null; }
    if (historyTimer) { clearInterval(historyTimer); historyTimer = null; }
    hideHover();
    destroyHoverWindow();
    saveNormalBoundsNow();
    if (monitor) monitor.stop();
    if (historyStore) {
      try { historyStore.saveSync(); } catch (err) { console.error('[ServerPulse] Не удалось сохранить историю:', err); }
    }
  });
}

/* ------------------------------------------------------------------ */
/*  Каталог данных                                                     */
/* ------------------------------------------------------------------ */

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function resolveDataDir() {
  const candidates = [];
  const arg = process.argv.find((a) => a.startsWith('--data-dir='));
  if (arg) {
    const value = arg.slice('--data-dir='.length).replace(/^"|"$/g, '').trim();
    if (value) candidates.push(path.resolve(value));
  }
  if (process.env.SERVERPULSE_DATA_DIR) {
    candidates.push(path.resolve(process.env.SERVERPULSE_DATA_DIR));
  }
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'ServerPulseData'));
  } else if (app.isPackaged) {
    candidates.push(path.join(path.dirname(app.getPath('exe')), 'ServerPulseData'));
  } else {
    candidates.push(path.join(app.getAppPath(), 'data'));
  }
  candidates.push(path.join(app.getPath('userData'), 'data'));

  for (const dir of candidates) {
    if (isWritableDir(dir)) {
      if (dir === candidates[0]) return dir;
      if (candidates.length && dir !== candidates[0]) {
        // Явный путь из --data-dir/переменной окружения не сработал — используем резервный.
        if (arg || process.env.SERVERPULSE_DATA_DIR) {
          console.warn(`[ServerPulse] Каталог данных недоступен, используется ${dir}`);
        }
      }
      return dir;
    }
  }
  return app.getPath('userData');
}

/* ------------------------------------------------------------------ */
/*  Инициализация                                                      */
/* ------------------------------------------------------------------ */

async function init() {
  dataDir = resolveDataDir();
  store = new ConfigStore(dataDir);
  historyStore = new HistoryStore(path.join(dataDir, 'history.json'));
  historyStore.load();
  historyStore.retain(store.servers.map((s) => s.id));

  // Приводим флаг автозагрузки в соответствие с реальным ярлыком в автозагрузке.
  if (process.platform === 'win32') {
    const actual = fs.existsSync(startupShortcutPath());
    if (store.settings.launchAtLogin !== actual) store.updateSettings({ launchAtLogin: actual });
  }

  registerIpc();

  monitor = new MonitorService({
    store,
    historyStore,
    onSnapshot: () => broadcastSnapshot(),
    onStatus: (payload, summary) => {
      sendToRenderer('status', { status: payload, summary });
      if (hoverServerId && payload && payload.id === hoverServerId) sendHoverData();
      updateTray();
    },
    onTransition: handleTransition
  });

  if (process.platform === 'win32') {
    createTray();
  }
  createWindow();
  createHoverWindow();
  monitor.start();

  historyTimer = setInterval(() => {
    try { historyStore.saveSync(); } catch (err) { console.error('[ServerPulse] Ошибка сохранения истории:', err); }
  }, 4000);
  if (historyTimer && typeof historyTimer.unref === 'function') historyTimer.unref();
}

/* ------------------------------------------------------------------ */
/*  Окно                                                               */
/* ------------------------------------------------------------------ */

function clampBounds(raw, options = {}) {
  const minWidth = options.minWidth ?? NORMAL_MIN_WIDTH;
  const minHeight = options.minHeight ?? NORMAL_MIN_HEIGHT;
  const primaryArea = screen.getPrimaryDisplay().workArea;
  const src = raw || DEFAULT_NORMAL;

  let width = Math.round(Number(src.width) || DEFAULT_NORMAL.width);
  let height = Math.round(Number(src.height) || DEFAULT_NORMAL.height);
  width = Math.min(Math.max(width, minWidth), primaryArea.width);
  height = Math.min(Math.max(height, minHeight), primaryArea.height);

  let x;
  let y;
  if (Number.isFinite(Number(src.x)) && Number.isFinite(Number(src.y))) {
    const rx = Math.round(Number(src.x));
    const ry = Math.round(Number(src.y));
    const area = screen.getDisplayMatching({ x: rx, y: ry, width, height }).workArea;
    x = Math.min(Math.max(rx, area.x), area.x + Math.max(0, area.width - width));
    y = Math.min(Math.max(ry, area.y), area.y + Math.max(0, area.height - height));
  } else {
    x = Math.round(primaryArea.x + (primaryArea.width - width) / 2);
    y = Math.round(primaryArea.y + (primaryArea.height - height) / 2);
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

function normalBoundsFromStore() {
  return clampBounds(store.settings.windowBounds || DEFAULT_NORMAL, {
    minWidth: NORMAL_MIN_WIDTH,
    minHeight: NORMAL_MIN_HEIGHT
  });
}

function computeCompactBounds(normalInput, desiredHeight) {
  const normal = normalInput || normalBoundsFromStore();
  const area = screen.getDisplayMatching(normal).workArea;
  const width = Math.min(COMPACT_WIDTH, area.width);
  const maxHeight = Math.min(Math.max(COMPACT_MIN_HEIGHT, area.height - 16), COMPACT_MAX_HEIGHT);
  const wanted = Number(desiredHeight) > 0 ? Number(desiredHeight) : COMPACT_INITIAL_HEIGHT;
  const height = Math.min(Math.max(wanted, COMPACT_MIN_HEIGHT), maxHeight);
  let x = normal.x + normal.width - width;
  let y = normal.y;
  x = Math.min(Math.max(x, area.x), area.x + Math.max(0, area.width - width));
  y = Math.min(Math.max(y, area.y), area.y + Math.max(0, area.height - height));
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** Подгоняет высоту компактного окна под список серверов, сохраняя ширину и позицию. */
function fitCompactHeight(desired) {
  if (!compactApplied || !mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  const value = Number(desired);
  if (!Number.isFinite(value) || value <= 0) return;
  const b = mainWindow.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const maxHeight = Math.min(Math.max(COMPACT_MIN_HEIGHT, area.height - 16), COMPACT_MAX_HEIGHT);
  const height = Math.round(Math.min(Math.max(value, COMPACT_MIN_HEIGHT), maxHeight));
  if (Math.abs(height - b.height) < 1) return;
  let y = b.y;
  if (y + height > area.y + area.height) y = Math.max(area.y, area.y + area.height - height);
  mainWindow.setBounds({ x: b.x, y, width: b.width, height });
}

function createWindow() {
  const isCompact = !!store.settings.compactMode;
  const normal = normalBoundsFromStore();
  const bounds = isCompact ? computeCompactBounds(normal) : normal;
  compactApplied = isCompact;

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: isCompact ? COMPACT_WIDTH : NORMAL_MIN_WIDTH,
    minHeight: isCompact ? COMPACT_MIN_HEIGHT : NORMAL_MIN_HEIGHT,
    resizable: !isCompact,
    maximizable: !isCompact,
    show: false,
    title: APP_NAME,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: '#070c16',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0a111e',
      symbolColor: '#a7b4c9',
      height: 46
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false
    }
  });

  Menu.setApplicationMenu(null);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());

  mainWindow.once('ready-to-show', () => {
    const startHidden = process.argv.includes('--hidden') || store.settings.startMinimized;
    if (!startHidden) {
      mainWindow.show();
      if (store.settings.alwaysOnTop) mainWindow.setAlwaysOnTop(true);
    }
    updateTray();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingFocusServerId) {
      sendToRenderer('focus-server', { id: pendingFocusServerId });
      pendingFocusServerId = null;
    }
  });

  mainWindow.on('resize', () => {
    hideHover();
    scheduleBoundsSave();
  });
  mainWindow.on('move', () => {
    hideHover();
    scheduleBoundsSave();
  });
  mainWindow.on('show', () => updateTray());
  mainWindow.on('hide', () => {
    hideHover();
    updateTray();
  });
  mainWindow.on('minimize', () => hideHover());
  mainWindow.on('blur', () => hideHover());
  mainWindow.on('restore', () => {
    if (compactApplied && mainWindow && !mainWindow.isDestroyed()) {
      sendToRenderer('compact:refit', {});
    }
  });

  mainWindow.on('close', (event) => {
    hideHover();
    saveNormalBoundsNow();
    if (!isQuitting && store.settings.closeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    destroyHoverWindow();
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

function scheduleBoundsSave() {
  if (compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  if (boundsTimer) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    boundsTimer = null;
    saveNormalBoundsNow();
  }, 350);
}

function saveNormalBoundsNow() {
  if (!store) return;
  if (compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized() || mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
  const b = mainWindow.getBounds();
  const prev = store.settings.windowBounds;
  if (prev && prev.x === b.x && prev.y === b.y && prev.width === b.width && prev.height === b.height) return;
  store.updateSettings({ windowBounds: { x: b.x, y: b.y, width: b.width, height: b.height } });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
  if (pendingFocusServerId && !mainWindow.webContents.isLoading()) {
    sendToRenderer('focus-server', { id: pendingFocusServerId });
    pendingFocusServerId = null;
  }
  updateTray();
}

function toggleMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) {
    mainWindow.hide();
  } else {
    showMainWindow();
  }
}

function applyAlwaysOnTop(value) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setAlwaysOnTop(!!value);
  }
}

function setCompactMode(enabled, options = {}) {
  const persist = options.persist !== false;
  const want = !!enabled;
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (persist) store.updateSettings({ compactMode: want });
    return;
  }
  if (want === compactApplied) {
    if (persist && store.settings.compactMode !== want) store.updateSettings({ compactMode: want });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();

  hideHover();
  if (want) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    saveNormalBoundsNow(); // успеть сохранить обычные размеры до переключения
    if (persist) store.updateSettings({ compactMode: true });
    compactApplied = true;
    const target = computeCompactBounds();
    mainWindow.setMinimumSize(COMPACT_WIDTH, COMPACT_MIN_HEIGHT);
    mainWindow.setResizable(false);
    mainWindow.setMaximizable(false);
    mainWindow.setBounds(target);
  } else {
    const current = mainWindow.getBounds();
    const saved = store.settings.windowBounds || DEFAULT_NORMAL;
    const target = clampBounds({
      width: saved.width,
      height: saved.height,
      x: current.x + current.width - saved.width,
      y: current.y
    }, { minWidth: NORMAL_MIN_WIDTH, minHeight: NORMAL_MIN_HEIGHT });
    if (persist) store.updateSettings({ compactMode: false });
    compactApplied = false;
    mainWindow.setResizable(true);
    mainWindow.setMaximizable(true);
    mainWindow.setMinimumSize(NORMAL_MIN_WIDTH, NORMAL_MIN_HEIGHT);
    mainWindow.setBounds(target);
  }
}

/* ------------------------------------------------------------------ */
/*  Всплывающая карточка сервера (компактный вид)                      */
/* ------------------------------------------------------------------ */

function createHoverWindow() {
  if (hoverWindow && !hoverWindow.isDestroyed()) return;
  hoverWindow = new BrowserWindow({
    width: HOVER_WIDTH,
    height: hoverHeight,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    hasShadow: false,
    title: `${APP_NAME} — карточка`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  try { hoverWindow.setAlwaysOnTop(true, 'pop-up-menu'); } catch { /* ignore */ }
  try { hoverWindow.setIgnoreMouseEvents(true); } catch { /* ignore */ }
  hoverWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  hoverWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  hoverWindow.webContents.on('did-finish-load', () => {
    if (hoverServerId) {
      hoverPendingShow = !hoverWindow.isVisible();
      sendHoverData();
      positionHover();
      scheduleHoverFallbackShow();
    }
  });
  hoverWindow.on('closed', () => {
    hoverWindow = null;
    hoverServerId = null;
    hoverAnchor = null;
    hoverPendingShow = false;
  });
  hoverWindow.loadFile(path.join(__dirname, 'renderer', 'hover.html'));
}

function destroyHoverWindow() {
  clearHoverTimer();
  hoverServerId = null;
  hoverAnchor = null;
  hoverPendingShow = false;
  if (hoverWindow && !hoverWindow.isDestroyed()) {
    try { hoverWindow.destroy(); } catch { /* ignore */ }
  }
  hoverWindow = null;
}

function clearHoverTimer() {
  if (hoverShowTimer) { clearTimeout(hoverShowTimer); hoverShowTimer = null; }
}

function scheduleHoverFallbackShow() {
  clearHoverTimer();
  hoverShowTimer = setTimeout(() => {
    hoverShowTimer = null;
    if (!hoverServerId || !hoverPendingShow) return;
    hoverPendingShow = false;
    positionHover();
    revealHover();
  }, 180);
  if (hoverShowTimer && typeof hoverShowTimer.unref === 'function') hoverShowTimer.unref();
}

function hoverDataFor(serverId) {
  const server = store && store.getServer(serverId);
  if (!server) return null;
  return {
    server,
    status: monitor ? monitor.getStatus(serverId) : null,
    summary: monitor ? monitor.getSummary() : null,
    settings: { pausedAll: !!(store.settings && store.settings.pausedAll) }
  };
}

function sendHoverData() {
  if (!hoverWindow || hoverWindow.isDestroyed() || !hoverServerId) return;
  if (hoverWindow.webContents.isLoading()) return;
  const data = hoverDataFor(hoverServerId);
  if (!data) {
    hideHover();
    return;
  }
  hoverWindow.webContents.send('hover:data', data);
}

function revealHover() {
  if (!hoverWindow || hoverWindow.isDestroyed() || !hoverServerId) return;
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) return;
  try { hoverWindow.showInactive(); } catch { /* ignore */ }
  try { hoverWindow.setAlwaysOnTop(true, 'pop-up-menu'); } catch { /* ignore */ }
}

function positionHover() {
  if (!hoverWindow || hoverWindow.isDestroyed() || !hoverServerId || !hoverAnchor) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const win = mainWindow.getBounds();
  const area = screen.getDisplayMatching(win).workArea;
  const width = HOVER_WIDTH;
  const height = Math.max(HOVER_MIN_HEIGHT, Math.min(HOVER_MAX_HEIGHT, Math.round(hoverHeight)));
  const gap = 4;
  const cardW = width - HOVER_SHADOW_PAD * 2;

  // По умолчанию карточка появляется справа от компактного окна, у правого края — слева.
  let x = win.x + win.width + gap - HOVER_SHADOW_PAD;
  if (x + width > area.x + area.width) {
    const leftX = win.x - gap - cardW - HOVER_SHADOW_PAD;
    if (leftX >= area.x) x = leftX;
    else x = Math.max(area.x, Math.min(x, area.x + area.width - width));
  }
  x = Math.round(Math.max(area.x, Math.min(x, area.x + area.width - width)));

  let y = Math.round(win.y + hoverAnchor.top - HOVER_SHADOW_PAD);
  const minY = area.y + 2;
  const maxY = area.y + area.height - height - 2;
  y = Math.max(minY, Math.min(y, Math.max(minY, maxY)));
  hoverWindow.setBounds({ x, y, width, height });
}

function showHover(serverId, rect) {
  if (!compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  if (!serverId || !store.getServer(serverId)) return;
  if (!hoverWindow || hoverWindow.isDestroyed()) createHoverWindow();
  const top = Number(rect && rect.top);
  const rowHeight = Number(rect && rect.height);
  if (!Number.isFinite(top) || !Number.isFinite(rowHeight)) return;
  if (hoverWindow.isVisible() && hoverServerId === serverId && hoverAnchor && Math.abs(hoverAnchor.top - top) < 1) {
    // Курсор всё ещё над той же строкой — достаточно освежить данные.
    sendHoverData();
    return;
  }

  hoverServerId = String(serverId);
  hoverAnchor = {
    top: Math.max(0, Math.min(20000, top)),
    height: Math.max(1, Math.min(2000, rowHeight))
  };
  clearHoverTimer();
  hoverPendingShow = !hoverWindow.isVisible();

  if (hoverWindow.webContents.isLoading()) return; // Данные отправим после did-finish-load.
  sendHoverData();
  positionHover();
  if (hoverPendingShow) scheduleHoverFallbackShow();
}

function hideHover() {
  clearHoverTimer();
  hoverPendingShow = false;
  hoverServerId = null;
  hoverAnchor = null;
  if (hoverWindow && !hoverWindow.isDestroyed() && hoverWindow.isVisible()) {
    try { hoverWindow.hide(); } catch { /* ignore */ }
  }
}

function applyImportedWindowSettings() {
  applyAlwaysOnTop(store.settings.alwaysOnTop);
  if (mainWindow && !mainWindow.isDestroyed() && !!store.settings.compactMode !== compactApplied) {
    setCompactMode(!!store.settings.compactMode, { persist: false });
  }
}

/* ------------------------------------------------------------------ */
/*  Трей и автозагрузка                                                */
/* ------------------------------------------------------------------ */

function startupShortcutPath() {
  return path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'ServerPulse.lnk');
}

function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        err.message = (stderr && String(stderr).trim()) || err.message;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function applyLaunchAtLogin(enabled) {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Автозагрузка поддерживается только в Windows' };
  }
  const lnk = startupShortcutPath();
  try {
    if (enabled) {
      const target = app.isPackaged ? (process.env.PORTABLE_EXECUTABLE_FILE || process.execPath) : process.execPath;
      const args = app.isPackaged ? '--hidden' : `"${app.getAppPath()}" --hidden`;
      const script = [
        "$ErrorActionPreference='Stop'",
        '$ws = New-Object -ComObject WScript.Shell',
        '$s = $ws.CreateShortcut($env:SP_LNK)',
        '$s.TargetPath = $env:SP_TARGET',
        '$s.Arguments = $env:SP_ARGS',
        '$s.WorkingDirectory = $env:SP_WORKDIR',
        '$s.IconLocation = $env:SP_ICON',
        "$s.Description = 'ServerPulse - мониторинг серверов'",
        '$s.Save()'
      ].join('; ');
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true,
        env: {
          ...process.env,
          SP_LNK: lnk,
          SP_TARGET: target,
          SP_ARGS: args,
          SP_WORKDIR: path.dirname(target),
          SP_ICON: `${target},0`
        }
      });
      if (!fs.existsSync(lnk)) throw new Error('Ярлык автозагрузки не создан');
    } else {
      const script = "$ErrorActionPreference='Stop'; if (Test-Path -LiteralPath $env:SP_LNK) { Remove-Item -LiteralPath $env:SP_LNK -Force }";
      await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        windowsHide: true,
        env: { ...process.env, SP_LNK: lnk }
      });
      if (fs.existsSync(lnk)) throw new Error('Не удалось удалить ярлык автозагрузки');
    }
    store.updateSettings({ launchAtLogin: !!enabled });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err && err.message) || 'Не удалось изменить автозагрузку' };
  }
}

function trayState(summary) {
  if (!store || !summary || summary.total === 0) return 'idle';
  if (store.settings.pausedAll) return 'idle';
  if (summary.offline > 0) return 'down';
  if (summary.degraded > 0 || summary.pending > 0) return 'warn';
  if (summary.online > 0) return 'up';
  return 'idle';
}

function trayTooltip(summary) {
  if (!summary || summary.total === 0) return `${APP_NAME} — нет серверов`;
  if (store.settings.pausedAll) return `${APP_NAME} — мониторинг на паузе`;
  const parts = [`${APP_NAME}: ${summary.online} из ${summary.total} в сети`];
  if (summary.offline > 0) parts.push(`недоступно ${summary.offline}`);
  if (summary.degraded > 0) parts.push(`нестабильно ${summary.degraded}`);
  return parts.join(' · ');
}

function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'tray-idle.png');
  try {
    tray = new Tray(nativeImage.createFromPath(iconPath));
  } catch (err) {
    console.error('[ServerPulse] Не удалось создать иконку трея:', err);
    return;
  }
  tray.on('click', toggleMainWindow);
  updateTray();
}

function updateTray() {
  if (!tray || !monitor || !store) return;
  const summary = monitor.getSummary();
  const state = trayState(summary);
  try {
    tray.setImage(nativeImage.createFromPath(path.join(__dirname, 'assets', `tray-${state}.png`)));
  } catch { /* ignore */ }
  tray.setToolTip(trayTooltip(summary));

  const anyVisible = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  const summaryLine = !summary.total
    ? 'Нет серверов'
    : store.settings.pausedAll
      ? `На паузе · ${summary.total} серв.`
      : `В сети ${summary.online} из ${summary.total}` +
        (summary.offline ? ` · недоступно ${summary.offline}` : '') +
        (summary.degraded ? ` · нестабильно ${summary.degraded}` : '');

  const template = [
    { label: summaryLine, enabled: false },
    { type: 'separator' },
    {
      label: anyVisible ? 'Скрыть виджет' : 'Открыть ServerPulse',
      click: () => toggleMainWindow()
    },
    {
      label: 'Проверить все сейчас',
      enabled: !store.settings.pausedAll && summary.total > 0,
      click: () => { monitor.refreshAll(); }
    },
    { type: 'separator' },
    {
      label: 'Пауза мониторинга',
      type: 'checkbox',
      checked: !!store.settings.pausedAll,
      click: (item) => {
        store.updateSettings({ pausedAll: !!item.checked });
        monitor.sync();
        broadcastSnapshot();
        updateTray();
      }
    },
    {
      label: 'Поверх всех окон',
      type: 'checkbox',
      checked: !!store.settings.alwaysOnTop,
      click: (item) => {
        store.updateSettings({ alwaysOnTop: !!item.checked });
        applyAlwaysOnTop(!!item.checked);
        broadcastSnapshot();
        updateTray();
      }
    },
    {
      label: 'Компактный вид',
      type: 'checkbox',
      checked: !!store.settings.compactMode,
      click: (item) => {
        setCompactMode(!!item.checked);
        broadcastSnapshot();
        updateTray();
      }
    },
    {
      label: 'Автозапуск с Windows',
      type: 'checkbox',
      checked: !!store.settings.launchAtLogin,
      click: async (item) => {
        const res = await applyLaunchAtLogin(!!item.checked);
        if (!res.ok) {
          sendToRenderer('toast', { type: 'error', message: `Автозапуск: ${res.error}` });
        } else {
          sendToRenderer('toast', { type: 'success', message: item.checked ? 'Автозапуск включён' : 'Автозапуск выключен' });
        }
        broadcastSnapshot();
        updateTray();
      }
    },
    { type: 'separator' },
    {
      label: 'Выход',
      click: () => { app.quit(); }
    }
  ];
  tray.setContextMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------------------------------------------ */
/*  События монитора и уведомления                                     */
/* ------------------------------------------------------------------ */

function handleTransition(evt) {
  const isDown = evt.nextStatus === 'offline' && evt.prevStatus !== 'offline';
  const isUp = evt.nextStatus === 'online' && evt.prevStatus === 'offline';
  if (!isDown && !isUp) return;

  sendToRenderer('alert', {
    type: isDown ? 'down' : 'up',
    serverId: evt.server.id,
    serverName: evt.server.name,
    error: evt.status ? evt.status.lastError : null,
    latency: evt.status ? evt.status.latency : null
  });

  if (!store.settings.notifications || !Notification.isSupported()) return;
  try {
    const title = isDown
      ? `${evt.server.name} — недоступен`
      : `${evt.server.name} — снова в сети`;
    const body = isDown
      ? (evt.status && evt.status.lastError ? evt.status.lastError : 'Сервер не отвечает')
      : `Задержка ${evt.status && evt.status.latency != null ? evt.status.latency : '—'} мс`;
    const notification = new Notification({
      title,
      body,
      icon: path.join(__dirname, 'assets', 'icon.png'),
      silent: !store.settings.soundAlerts
    });
    notification.on('click', () => {
      pendingFocusServerId = evt.server.id;
      showMainWindow();
    });
    notification.show();
  } catch (err) {
    console.error('[ServerPulse] Ошибка уведомления:', err);
  }
}

/* ------------------------------------------------------------------ */
/*  Связь с интерфейсом                                                */
/* ------------------------------------------------------------------ */

function getFullSnapshot() {
  const snap = monitor.getSnapshot();
  return {
    ...snap,
    meta: {
      version: app.getVersion(),
      dataDir,
      isPackaged: app.isPackaged,
      platform: process.platform
    }
  };
}

function sendToRenderer(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
}

function broadcastSnapshot() {
  if (!monitor) return;
  sendToRenderer('snapshot', getFullSnapshot());
  if (hoverServerId) {
    if (!compactApplied || !store.getServer(hoverServerId)) hideHover();
    else sendHoverData();
  }
  updateTray();
}

function registerIpc() {
  ipcMain.handle('app:get-snapshot', () => getFullSnapshot());

  /* --- Компактный вид и всплывающая карточка --- */
  ipcMain.on('compact:fit-height', (event, height) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    if (!compactApplied) return;
    fitCompactHeight(height);
  });

  ipcMain.on('hover:show', (event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    if (!payload || typeof payload !== 'object') return;
    showHover(String(payload.serverId || ''), payload.rect || null);
  });

  ipcMain.on('hover:hide', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    hideHover();
  });

  ipcMain.on('hover:height', (event, height) => {
    if (!hoverWindow || hoverWindow.isDestroyed() || event.sender !== hoverWindow.webContents) return;
    const value = Number(height);
    if (!Number.isFinite(value) || value <= 0) return;
    hoverHeight = Math.max(HOVER_MIN_HEIGHT, Math.min(HOVER_MAX_HEIGHT, Math.round(value)));
    if (!hoverServerId) return;
    positionHover();
    if (hoverPendingShow) {
      hoverPendingShow = false;
      clearHoverTimer();
      revealHover();
    }
  });

  ipcMain.handle('servers:add', (_event, input) => {
    try {
      const res = store.addServer(input);
      if (!res.ok) return res;
      historyStore.get(res.server.id);
      monitor.sync();
      broadcastSnapshot();
      return { ok: true, server: res.server };
    } catch (err) {
      return { ok: false, errors: { _form: err.message || 'Не удалось добавить сервер' } };
    }
  });

  ipcMain.handle('servers:update', (_event, id, input) => {
    try {
      const res = store.updateServer(String(id || ''), input);
      if (!res.ok) return res;
      monitor.sync({ restart: [res.server.id] });
      broadcastSnapshot();
      return { ok: true, server: res.server };
    } catch (err) {
      return { ok: false, errors: { _form: err.message || 'Не удалось сохранить сервер' } };
    }
  });

  ipcMain.handle('servers:delete', (_event, id) => {
    try {
      const removed = store.deleteServer(String(id || ''));
      if (!removed) return { ok: false, error: 'Сервер не найден' };
      historyStore.remove(String(id));
      monitor.sync();
      historyStore.saveSync();
      broadcastSnapshot();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось удалить сервер' };
    }
  });

  ipcMain.handle('servers:set-enabled', (_event, id, enabled) => {
    try {
      const server = store.setServerEnabled(String(id || ''), !!enabled);
      if (!server) return { ok: false, error: 'Сервер не найден' };
      monitor.sync();
      broadcastSnapshot();
      return { ok: true, server };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось изменить состояние' };
    }
  });

  ipcMain.handle('monitor:refresh', (_event, id) => {
    if (id === null || id === undefined) {
      const count = monitor.refreshAll();
      return { ok: true, count };
    }
    return { ok: monitor.refresh(String(id)) };
  });

  ipcMain.handle('history:query', (_event, id, range) => {
    try {
      const serverId = String(id || '');
      if (!store.getServer(serverId)) return { ok: false, error: 'Сервер не найден' };
      if (!Object.prototype.hasOwnProperty.call(RANGE_MS, range)) return { ok: false, error: 'Неизвестный диапазон' };
      const now = Date.now();
      const history = historyStore.get(serverId);
      const info = history.rangeInfo(range, now);
      const chart = history.query(range, now);
      return {
        ok: true,
        range,
        from: chart.from,
        to: chart.to,
        points: chart.points,
        stats: info.stats,
        incidents: info.incidents
      };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось получить историю' };
    }
  });

  ipcMain.handle('history:clear', () => {
    try {
      historyStore.resetAll(store.servers.map((s) => s.id));
      monitor.clearRecentActivity();
      historyStore.saveSync();
      broadcastSnapshot();
      sendToRenderer('history:reset', {});
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось сбросить статистику' };
    }
  });

  ipcMain.handle('settings:update', async (_event, patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: 'Некорректные настройки' };
    }
    try {
      if (Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin') && typeof patch.launchAtLogin === 'boolean') {
        const res = await applyLaunchAtLogin(patch.launchAtLogin);
        if (!res.ok) return res;
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'compactMode') && typeof patch.compactMode === 'boolean') {
        setCompactMode(patch.compactMode);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'alwaysOnTop') && typeof patch.alwaysOnTop === 'boolean') {
        store.updateSettings({ alwaysOnTop: patch.alwaysOnTop });
        applyAlwaysOnTop(patch.alwaysOnTop);
      }
      const simple = {};
      for (const key of ['notifications', 'soundAlerts', 'closeToTray', 'startMinimized', 'selectedServerId', 'chartRange', 'pausedAll']) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) simple[key] = patch[key];
      }
      if (Object.keys(simple).length) store.updateSettings(simple);
      if (Object.prototype.hasOwnProperty.call(simple, 'pausedAll')) monitor.sync();
      broadcastSnapshot();
      updateTray();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось применить настройки' };
    }
  });

  ipcMain.handle('config:export', async () => {
    try {
      const date = new Date().toISOString().slice(0, 10);
      const result = await dialog.showSaveDialog(mainWindow, {
        title: 'Экспорт настроек ServerPulse',
        defaultPath: path.join(app.getPath('documents'), `serverpulse-config-${date}.json`),
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['createDirectory', 'showOverwriteConfirmation']
      });
      if (result.canceled || !result.filePath) return { ok: false, canceled: true };
      await fs.promises.writeFile(result.filePath, JSON.stringify(store.exportConfig(app.getVersion()), null, 2), 'utf8');
      return { ok: true, path: result.filePath };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось экспортировать настройки' };
    }
  });

  ipcMain.handle('config:import', async () => {
    try {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: 'Импорт настроек ServerPulse',
        filters: [{ name: 'JSON', extensions: ['json'] }],
        properties: ['openFile']
      });
      if (result.canceled || !result.filePaths || !result.filePaths.length) return { ok: false, canceled: true };
      let parsed;
      try {
        parsed = JSON.parse(await fs.promises.readFile(result.filePaths[0], 'utf8'));
      } catch {
        throw new Error('Файл не является корректным JSON');
      }
      const imported = store.importConfig(parsed);
      historyStore.retain(store.servers.map((s) => s.id));
      historyStore.saveSync();
      monitor.sync();
      applyImportedWindowSettings();
      broadcastSnapshot();
      return { ok: true, serversCount: imported.serversCount };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось импортировать настройки' };
    }
  });

  ipcMain.handle('data:open-dir', async () => {
    try {
      const err = await shell.openPath(dataDir);
      return err ? { ok: false, error: err } : { ok: true };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось открыть папку' };
    }
  });

  ipcMain.handle('clipboard:write', (_event, text) => {
    try {
      clipboard.writeText(String(text ?? ''));
      return true;
    } catch {
      return false;
    }
  });
}
