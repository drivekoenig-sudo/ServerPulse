'use strict';

const {
  app, BrowserWindow, Tray, Menu, nativeImage, Notification, ipcMain,
  dialog, shell, clipboard, screen
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { ConfigStore, COMPACT_SCALE_MIN, COMPACT_SCALE_MAX, DETACHED_TILE_MAX } = require('./core/store');
const { THEMES, DEFAULT_THEME } = require('./core/themes');
const { SOUNDS, DEFAULT_SOUND } = require('./core/sounds');
const {
  UPDATE_CHECK_DELAY_MS, UPDATE_CHECK_INTERVAL_MS,
  isSafeGitHubUrl, checkForUpdate
} = require('./core/updates');
const { HistoryStore, RANGE_MS } = require('./core/history');
const { MonitorService } = require('./core/monitor');

const APP_ID = 'ru.serverpulse.widget';
const APP_NAME = 'ServerPulse';
const NORMAL_MIN_WIDTH = 920;
const NORMAL_MIN_HEIGHT = 600;
const COMPACT_WIDTH = 360;
const COMPACT_MIN_WIDTH = 300;
const COMPACT_MIN_CONTENT_CSS = 210;   // минимум CSS-пикселей на содержимое заголовка
const COMPACT_CAPTION_RESERVE = 96;    // запас под нативные кнопки окна, DIP
const COMPACT_MIN_HEIGHT = 200;
const COMPACT_INITIAL_HEIGHT = 470;
const TITLEBAR_OVERLAY_HEIGHT = 46;
const HOVER_WIDTH = 372;
const HOVER_SHADOW_PAD = 16;
const HOVER_MIN_HEIGHT = 180;
const HOVER_MAX_HEIGHT = 780;
const TILE_WIDTH = 244;
const TILE_HEIGHT = 96;
const TILE_PAD = 14;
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
let compactAutoFit = false;
let compactAppliedBounds = null;
let compactAnchorY = null; // желаемая верхняя кромка окна: к ней окно возвращается, когда список сокращается
let compactDetectSuppressedUntil = 0;
let compactGeometryTimer = null;
let historyTimer = null;
let boundsTimer = null;
let pendingFocusServerId = null;
let hoverWindow = null;
let hoverServerId = null;
let hoverAnchor = null;
let hoverHeight = 448;
let hoverZoom = 1;
let hoverPendingShow = false;
let hoverShowTimer = null;
const tileWindows = new Map();
const tileBoundsTimers = new Map();
let tilesHidden = false;
let updateInfo = null;
let updateTimer = null;
let updateCheckInFlight = null;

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
    stopUpdateChecks();
    if (historyTimer) { clearInterval(historyTimer); historyTimer = null; }
    hideHover();
    destroyHoverWindow();
    destroyAllTileWindows();
    if (compactApplied) saveCompactGeometryNow(false);
    if (compactGeometryTimer) { clearTimeout(compactGeometryTimer); compactGeometryTimer = null; }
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
  historyStore.retain(store.allCheckIds());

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
      if (payload && tileWindows.has(payload.id)) sendTileData(payload.id);
      updateTray();
    },
    onTransition: handleTransition
  });

  if (process.platform === 'win32') {
    createTray();
  }
  createWindow();
  createHoverWindow();
  syncDetachedTiles();
  scheduleUpdateChecks();
  monitor.start();

  const clampAllTiles = () => {
    for (const [id, win] of tileWindows) {
      if (win.isDestroyed()) continue;
      const b = win.getBounds();
      const c = clampTileBounds(b, b.width, b.height);
      if (c.x !== b.x || c.y !== b.y) {
        win.setBounds(c);
        scheduleTileBoundsSave(id);
      }
    }
  };
  screen.on('display-metrics-changed', clampAllTiles);
  screen.on('display-removed', clampAllTiles);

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

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function getCompactScale() {
  const raw = store && store.settings ? Number(store.settings.compactScale) : 1;
  if (!Number.isFinite(raw)) return 1;
  return Math.round(clampNumber(raw, COMPACT_SCALE_MIN, COMPACT_SCALE_MAX) * 100) / 100;
}

/** Минимальная ширина компактного окна: заголовок должен помещаться рядом с кнопками окна. */
function compactMinWidth(scale) {
  const z = Number.isFinite(scale) ? scale : 1;
  return Math.max(COMPACT_MIN_WIDTH, Math.ceil(COMPACT_MIN_CONTENT_CSS * z - 0.01) + COMPACT_CAPTION_RESERVE);
}

/**
 * Ширина компактного окна в авторежиме: ровно 360 CSS-пикселей при любом масштабе
 * (в DIP растёт вместе с масштабом), чтобы раскладка списка оставалась прежней.
 */
function compactDefaultWidth(scale) {
  const z = Number.isFinite(scale) ? scale : 1;
  return Math.max(COMPACT_MIN_WIDTH, Math.ceil(COMPACT_WIDTH * z - 0.01));
}

function compactMaxAutoHeight(area) {
  return Math.min(area.height, Math.max(COMPACT_MIN_HEIGHT, area.height - 24));
}

function clampCompactBounds(bounds, area) {
  const minW = Math.min(compactMinWidth(getCompactScale()), area.width);
  const minH = Math.min(COMPACT_MIN_HEIGHT, area.height);
  const width = clampNumber(Math.round(bounds.width), minW, area.width);
  const height = clampNumber(Math.round(bounds.height), minH, Math.min(area.height, compactMaxAutoHeight(area)));
  const x = clampNumber(Math.round(bounds.x), area.x, area.x + Math.max(0, area.width - width));
  const y = clampNumber(Math.round(bounds.y), area.y, area.y + Math.max(0, area.height - height));
  return { x, y, width, height };
}

/** Начальные/восстанавливаемые размеры компактного окна. */
function computeCompactInitial() {
  const normal = normalBoundsFromStore();
  const pos = store.settings.compactPos;
  const area = pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)
    ? screen.getDisplayMatching({ x: pos.x, y: pos.y, width: 360, height: 360 }).workArea
    : screen.getDisplayMatching(normal).workArea;
  const savedSize = store.settings.compactSize;
  const hasManualSize = !!(savedSize && savedSize.width > 0 && savedSize.height > 0);
  const width = hasManualSize ? savedSize.width : compactDefaultWidth(getCompactScale());
  const height = hasManualSize ? savedSize.height : COMPACT_INITIAL_HEIGHT;
  let x;
  let anchorY;
  if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
    x = pos.x;
    anchorY = pos.y;
  } else {
    // По умолчанию компактное окно прижато к правому верхнему углу обычного окна.
    x = normal.x + normal.width - Math.min(width, area.width);
    anchorY = normal.y;
  }
  anchorY = clampNumber(Math.round(anchorY), area.y, area.y + Math.max(0, area.height - 1));
  return {
    bounds: clampCompactBounds({ x, y: anchorY, width, height }, area),
    autoFit: !hasManualSize,
    anchorY
  };
}

/** Применяет масштаб страницы, высоту родной шапки окна и минимальные размеры. */
function applyWindowChrome() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const zoom = compactApplied ? getCompactScale() : 1;
  try {
    mainWindow.webContents.setZoomFactor(zoom);
  } catch (err) {
    console.warn('[ServerPulse] Не удалось применить масштаб:', err);
  }
  try {
    mainWindow.setTitleBarOverlay({
      color: '#0a111e',
      symbolColor: '#a7b4c9',
      height: Math.max(28, Math.round(TITLEBAR_OVERLAY_HEIGHT * zoom))
    });
  } catch { /* ignore */ }
  try {
    if (compactApplied) mainWindow.setMinimumSize(compactMinWidth(zoom), COMPACT_MIN_HEIGHT);
    else mainWindow.setMinimumSize(NORMAL_MIN_WIDTH, NORMAL_MIN_HEIGHT);
  } catch { /* ignore */ }
}

/** Программная установка границ окна (её эхо в событиях resize/move не считается действием пользователя). */
function setCompactBounds(bounds) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const next = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height)
  };
  compactAppliedBounds = { ...next };
  compactDetectSuppressedUntil = Date.now() + 180;
  mainWindow.setBounds(next);
  // Позиция (и размер в ручном режиме) всегда должны совпадать с реальными границами окна.
  scheduleCompactSave();
}

/** Подгоняет высоту (и в авторежиме ширину) компактного окна под список серверов. */
function fitCompactHeight(desiredCssHeight) {
  if (!compactApplied || !compactAutoFit) return;
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
  const css = Number(desiredCssHeight);
  if (!Number.isFinite(css) || css <= 0) return;
  const zoom = getCompactScale();
  const b = mainWindow.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const width = Math.min(compactDefaultWidth(zoom), area.width);
  const maxH = compactMaxAutoHeight(area);
  const height = Math.round(clampNumber(css * zoom, Math.min(COMPACT_MIN_HEIGHT, area.height), maxH));
  // Правый край остаётся на месте, а по вертикали окно стремится к запомненной верхней кромке
  // и прижимается к экрану, только если не помещается целиком.
  const anchorY = compactAnchorY != null ? compactAnchorY : b.y;
  const y = clampNumber(anchorY, area.y, Math.max(area.y, area.y + area.height - height));
  const next = clampCompactBounds({ x: b.x + b.width - width, y, width, height }, area);
  if (next.x === b.x && next.y === b.y && next.width === b.width && next.height === b.height) return;
  setCompactBounds(next);
}

/** После смены масштаба в компактном виде: ширина в авторежиме и минимальные габариты. */
function relayoutCompactForScale() {
  if (!compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized() || mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
  const zoom = getCompactScale();
  const b = mainWindow.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const minW = compactMinWidth(zoom);
  const width = compactAutoFit ? compactDefaultWidth(zoom) : Math.max(minW, b.width);
  // При изменении ширины сохраняем правый край окна на месте.
  const next = clampCompactBounds({ x: b.x + b.width - width, y: b.y, width, height: b.height }, area);
  if (next.x === b.x && next.y === b.y && next.width === b.width && next.height === b.height) return;
  setCompactBounds(next);
}

/** Включает/выключает автоподбор размера компактного окна под список серверов. */
function setCompactAutoFit(enabled) {
  if (!compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  const want = !!enabled;
  if (want === compactAutoFit) return;
  const b = mainWindow.getBounds();
  hideHover();
  if (want) {
    compactAutoFit = true;
    compactAnchorY = b.y;
    store.updateSettings({ compactSize: null });
    relayoutCompactForScale();
    sendToRenderer('compact:refit', {});
  } else {
    compactAutoFit = false;
    store.updateSettings({ compactSize: { width: b.width, height: b.height } });
  }
}

/** Сохраняет позицию и (если пользователь менял размер) размер компактного окна. */
function saveCompactGeometryNow(notify = true) {
  if (compactGeometryTimer) { clearTimeout(compactGeometryTimer); compactGeometryTimer = null; }
  if (!compactApplied || !store || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized() || mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
  const b = mainWindow.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  const desiredY = Math.round(clampNumber(compactAnchorY != null ? compactAnchorY : b.y, area.y, area.y + Math.max(0, area.height - 1)));
  const patch = {};
  const prevPos = store.settings.compactPos;
  if (!prevPos || prevPos.x !== b.x || prevPos.y !== desiredY) patch.compactPos = { x: b.x, y: desiredY };
  if (!compactAutoFit) {
    const prevSize = store.settings.compactSize;
    if (!prevSize || prevSize.width !== b.width || prevSize.height !== b.height) {
      patch.compactSize = { width: b.width, height: b.height };
    }
  } else if (store.settings.compactSize !== null) {
    patch.compactSize = null;
  }
  if (!Object.keys(patch).length) return;
  store.updateSettings(patch);
  if (notify) broadcastSnapshot();
}

function scheduleCompactSave() {
  if (compactGeometryTimer) clearTimeout(compactGeometryTimer);
  compactGeometryTimer = setTimeout(() => {
    compactGeometryTimer = null;
    saveCompactGeometryNow(true);
  }, 280);
  if (compactGeometryTimer && typeof compactGeometryTimer.unref === 'function') compactGeometryTimer.unref();
}

/** Реакция на resize/move: если границы изменил пользователь — выходим из авторежима и запоминаем размер. */
function handleCompactBoundsChanged() {
  if (!compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMaximized() || mainWindow.isMinimized() || mainWindow.isFullScreen()) return;
  if (Date.now() < compactDetectSuppressedUntil) return;
  const b = mainWindow.getBounds();
  if (!compactAppliedBounds) { compactAppliedBounds = { ...b }; return; }
  const sizeChanged = Math.abs(b.width - compactAppliedBounds.width) > 1 || Math.abs(b.height - compactAppliedBounds.height) > 1;
  const posChanged = Math.abs(b.x - compactAppliedBounds.x) > 1 || Math.abs(b.y - compactAppliedBounds.y) > 1;
  if (!sizeChanged && !posChanged) return;
  compactAppliedBounds = { x: b.x, y: b.y, width: b.width, height: b.height };
  // Пользователь сам передвинул или изменил размер окна — запоминаем новую верхнюю кромку.
  compactAnchorY = b.y;
  if (sizeChanged) compactAutoFit = false;
  scheduleCompactSave();
  if (compactAutoFit) sendToRenderer('compact:refit', {});
}

function createWindow() {
  const isCompact = !!store.settings.compactMode;
  const normal = normalBoundsFromStore();
  const compactInitial = isCompact ? computeCompactInitial() : null;
  const bounds = isCompact ? compactInitial.bounds : normal;
  compactApplied = isCompact;
  compactAutoFit = isCompact ? compactInitial.autoFit : false;
  compactAnchorY = isCompact ? compactInitial.anchorY : null;
  compactAppliedBounds = { ...bounds };
  const zoom = isCompact ? getCompactScale() : 1;

  mainWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: isCompact ? compactMinWidth(zoom) : NORMAL_MIN_WIDTH,
    minHeight: isCompact ? COMPACT_MIN_HEIGHT : NORMAL_MIN_HEIGHT,
    resizable: true,
    maximizable: !isCompact,
    fullscreenable: !isCompact,
    show: false,
    title: APP_NAME,
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: '#070c16',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0a111e',
      symbolColor: '#a7b4c9',
      height: Math.round(TITLEBAR_OVERLAY_HEIGHT * zoom)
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
    applyWindowChrome();
    if (compactApplied) fitHoverWindowHeight(getCompactScale());
    if (pendingFocusServerId) {
      sendToRenderer('focus-server', { id: pendingFocusServerId });
      pendingFocusServerId = null;
    }
  });

  mainWindow.on('resize', () => {
    hideHover();
    if (compactApplied) handleCompactBoundsChanged();
    else scheduleBoundsSave();
  });
  mainWindow.on('move', () => {
    hideHover();
    if (compactApplied) handleCompactBoundsChanged();
    else scheduleBoundsSave();
  });
  mainWindow.on('maximize', () => hideHover());
  mainWindow.on('enter-full-screen', () => hideHover());
  mainWindow.on('show', () => {
    if (compactApplied && mainWindow && !mainWindow.isDestroyed()) sendToRenderer('compact:refit', {});
    updateTray();
  });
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
    if (compactApplied) saveCompactGeometryNow(false);
    else saveNormalBoundsNow();
    if (!isQuitting && store.settings.closeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    compactAppliedBounds = null;
    compactAnchorY = null;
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
  if (compactGeometryTimer) { clearTimeout(compactGeometryTimer); compactGeometryTimer = null; }
  if (want) {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
    saveNormalBoundsNow(); // успеть сохранить обычные размеры до переключения
    if (persist) store.updateSettings({ compactMode: true });
    compactApplied = true;
    const initial = computeCompactInitial();
    compactAutoFit = initial.autoFit;
    compactAnchorY = initial.anchorY;
    try { mainWindow.setMaximizable(false); } catch { /* ignore */ }
    try { mainWindow.setFullScreenable(false); } catch { /* ignore */ }
    applyWindowChrome();
    fitHoverWindowHeight(getCompactScale());
    compactAppliedBounds = { ...initial.bounds };
    setCompactBounds(initial.bounds);
    sendToRenderer('compact:refit', {});
  } else {
    saveCompactGeometryNow(false);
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
    compactAutoFit = false;
    compactAppliedBounds = null;
    compactAnchorY = null;
    try { mainWindow.setMaximizable(true); } catch { /* ignore */ }
    try { mainWindow.setFullScreenable(true); } catch { /* ignore */ }
    applyWindowChrome();
    fitHoverWindowHeight(1);
    mainWindow.setBounds(target);
  }
}

/** Пересчёт масштаба/минимальных размеров, когда настройки компактного вида изменены из интерфейса. */
function refreshCompactScale() {
  if (!compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  applyWindowChrome();
  relayoutCompactForScale();
  fitHoverWindowHeight(getCompactScale());
  refreshTiles();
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
    fitHoverWindowHeight(compactApplied ? getCompactScale() : 1);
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
    settings: {
      pausedAll: !!(store.settings && store.settings.pausedAll),
      theme: store.settings && store.settings.theme
    }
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

/** Масштабирует и подгоняет окно-подсказку под текущий масштаб компактного вида. */
function fitHoverWindowHeight(scale) {
  const z = Number.isFinite(scale) ? scale : 1;
  if (hoverZoom !== z) {
    hoverZoom = z;
    if (hoverWindow && !hoverWindow.isDestroyed()) {
      try { hoverWindow.webContents.setZoomFactor(z); } catch { /* ignore */ }
    }
  }
  if (!hoverWindow || hoverWindow.isDestroyed()) return;
  const maxH = Math.round(HOVER_MAX_HEIGHT * z);
  const minH = Math.round(HOVER_MIN_HEIGHT * z);
  const height = Math.round(Math.min(maxH, Math.max(minH, hoverHeight * z)));
  const width = Math.round(HOVER_WIDTH * z);
  const b = hoverWindow.getBounds();
  if (b.width === width && b.height === height) return;
  hoverWindow.setBounds({ x: b.x, y: b.y, width, height });
}

function positionHover() {
  if (!hoverWindow || hoverWindow.isDestroyed() || !hoverServerId || !hoverAnchor) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const win = mainWindow.getBounds();
  const area = screen.getDisplayMatching(win).workArea;
  const z = hoverZoom;
  const width = Math.round(HOVER_WIDTH * z);
  const height = Math.round(Math.min(HOVER_MAX_HEIGHT * z, Math.max(HOVER_MIN_HEIGHT * z, hoverHeight * z)));
  const pad = Math.round(HOVER_SHADOW_PAD * z);
  const gap = 6;
  const cardW = width - pad * 2;

  // По умолчанию карточка появляется справа от компактного окна, у правого края — слева.
  let x = win.x + win.width + gap - pad;
  if (x + width > area.x + area.width) {
    const leftX = win.x - gap - cardW - pad;
    if (leftX >= area.x) x = leftX;
    else x = Math.max(area.x, Math.min(x, area.x + area.width - width));
  }
  x = Math.round(Math.max(area.x, Math.min(x, area.x + area.width - width)));

  // Якорь строки приходит в CSS-пикселях страницы — переводим в экранные с учётом масштаба.
  const anchorTop = Math.round(hoverAnchor.top * z);
  let y = Math.round(win.y + anchorTop - pad);
  const minY = area.y + 2;
  const maxY = area.y + area.height - height - 2;
  y = Math.max(minY, Math.min(y, Math.max(minY, maxY)));
  hoverWindow.setBounds({ x, y, width, height });
}

function showHover(serverId, rect) {
  if (!compactApplied || !mainWindow || mainWindow.isDestroyed()) return;
  if (!serverId || !store.getServer(serverId)) return;
  // Для серверов с отдельной карточкой подсказка при наведении не нужна.
  if (store.settings.detachedTiles && store.settings.detachedTiles[serverId]) return;
  if (!hoverWindow || hoverWindow.isDestroyed()) createHoverWindow();
  const top = Number(rect && rect.top);
  const rowHeight = Number(rect && rect.height);
  if (!Number.isFinite(top) || !Number.isFinite(rowHeight)) return;
  if (hoverWindow.isVisible() && hoverServerId === serverId && hoverAnchor && Math.abs(hoverAnchor.top - top) < 1) {
    // Курсор всё ещё над той же строкой — достаточно освежить данные.
    positionHover();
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
  const hadHover = !!hoverServerId;
  hoverPendingShow = false;
  hoverServerId = null;
  hoverAnchor = null;
  if (hoverWindow && !hoverWindow.isDestroyed() && hoverWindow.isVisible()) {
    try { hoverWindow.hide(); } catch { /* ignore */ }
  }
  // Сообщаем интерфейсу, что карточка скрыта не по его инициативе (перетаскивание, масштаб и т. п.).
  if (hadHover) sendToRenderer('hover:hidden', {});
}

/* ------------------------------------------------------------------ */
/*  Отделённые карточки серверов (свободное размещение на экране)      */
/* ------------------------------------------------------------------ */

function defaultTilePosition(serverId) {
  const area = screen.getPrimaryDisplay().workArea;
  const z = compactApplied ? getCompactScale() : 1;
  const w = Math.round(TILE_WIDTH * z);
  const h = Math.round(TILE_HEIGHT * z);
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null;
  const count = Object.keys(store.settings.detachedTiles || {}).length;
  let x = win ? win.x + win.width + 12 : area.x + 24;
  let y = (win ? win.y : area.y) + 16 + count * (h + 10);
  x = Math.max(area.x, Math.min(x, area.x + Math.max(0, area.width - w)));
  y = Math.max(area.y, Math.min(y, area.y + Math.max(0, area.height - h)));
  return { x: Math.round(x), y: Math.round(y) };
}

function clampTileBounds(bounds, width, height) {
  const x0 = Number.isFinite(Number(bounds && bounds.x)) ? Math.round(Number(bounds.x)) : 0;
  const y0 = Number.isFinite(Number(bounds && bounds.y)) ? Math.round(Number(bounds.y)) : 0;
  const area = screen.getDisplayMatching({ x: x0, y: y0, width, height }).workArea;
  return {
    x: Math.round(Math.max(area.x, Math.min(x0, area.x + Math.max(0, area.width - width)))),
    y: Math.round(Math.max(area.y, Math.min(y0, area.y + Math.max(0, area.height - height))))
  };
}

function applyTileAlwaysOnTop(win) {
  try { win.setAlwaysOnTop(!!store.settings.alwaysOnTop, 'floating'); }
  catch { try { win.setAlwaysOnTop(!!store.settings.alwaysOnTop); } catch { /* ignore */ } }
}

function sendTileData(serverId) {
  const win = tileWindows.get(serverId);
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  const data = hoverDataFor(serverId);
  if (!data) { closeTileWindow(serverId); return; }
  win.webContents.send('tile:data', {
    ...data,
    compactScale: compactApplied ? getCompactScale() : 1
  });
}

function sendAllTileData() {
  for (const id of [...tileWindows.keys()]) sendTileData(id);
}

function clearTileBoundsTimer(serverId) {
  const t = tileBoundsTimers.get(serverId);
  if (t) { clearTimeout(t); tileBoundsTimers.delete(serverId); }
}

function scheduleTileBoundsSave(serverId) {
  clearTileBoundsTimer(serverId);
  const t = setTimeout(() => {
    tileBoundsTimers.delete(serverId);
    const win = tileWindows.get(serverId);
    if (!win || win.isDestroyed() || !store.settings.detachedTiles[serverId]) return;
    const b = win.getBounds();
    store.updateSettings({
      detachedTiles: { ...store.settings.detachedTiles, [serverId]: { x: b.x, y: b.y } }
    });
  }, 450);
  if (t && typeof t.unref === 'function') t.unref();
  tileBoundsTimers.set(serverId, t);
}

function closeTileWindow(serverId) {
  clearTileBoundsTimer(serverId);
  const win = tileWindows.get(serverId);
  tileWindows.delete(serverId);
  if (win && !win.isDestroyed()) {
    try { win.destroy(); } catch { /* ignore */ }
  }
}

function createTileWindow(serverId) {
  if (tileWindows.has(serverId)) return tileWindows.get(serverId);
  const z = compactApplied ? getCompactScale() : 1;
  const width = Math.round(TILE_WIDTH * z);
  const height = Math.round(TILE_HEIGHT * z);
  const pos = clampTileBounds(store.settings.detachedTiles[serverId] || defaultTilePosition(serverId), width, height);
  const win = new BrowserWindow({
    x: pos.x, y: pos.y, width, height,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: true,
    alwaysOnTop: !!store.settings.alwaysOnTop,
    hasShadow: false,
    title: `${APP_NAME} — ${serverId}`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  applyTileAlwaysOnTop(win);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('did-finish-load', () => {
    try { win.webContents.setZoomFactor(z); } catch { /* ignore */ }
    sendTileData(serverId);
    if (!tilesHidden) win.showInactive();
  });
  win.on('moved', () => {
    if (win.isDestroyed()) return;
    const b = win.getBounds();
    const c = clampTileBounds(b, b.width, b.height);
    if (c.x !== b.x || c.y !== b.y) win.setBounds(c);
    scheduleTileBoundsSave(serverId);
  });
  win.on('closed', () => {
    clearTileBoundsTimer(serverId);
    tileWindows.delete(serverId);
    // Плитку закрыли извне (например, Alt+F4): возвращаем сервер в общий список,
    // иначе следующая рассылка статуса создаст окно заново.
    if (!isQuitting && store && store.settings.detachedTiles && store.settings.detachedTiles[serverId]) {
      const next = { ...store.settings.detachedTiles };
      delete next[serverId];
      store.updateSettings({ detachedTiles: next });
      broadcastSnapshot();
      updateTray();
    }
  });
  tileWindows.set(serverId, win);
  win.loadFile(path.join(__dirname, 'renderer', 'tile.html'), { query: { id: serverId } });
  return win;
}

function syncDetachedTiles() {
  if (!store) return;
  const wanted = store.settings.detachedTiles || {};
  for (const id of [...tileWindows.keys()]) {
    if (!wanted[id] || !store.getServer(id)) closeTileWindow(id);
  }
  for (const id of Object.keys(wanted)) {
    if (!store.getServer(id)) continue;
    const win = createTileWindow(id);
    if (tilesHidden && win.isVisible()) win.hide();
    else if (!tilesHidden && !win.isVisible() && !win.webContents.isLoading()) win.showInactive();
  }
  sendAllTileData();
}

function refreshTiles() {
  const z = compactApplied ? getCompactScale() : 1;
  for (const [id, win] of [...tileWindows]) {
    if (win.isDestroyed()) continue;
    try { win.webContents.setZoomFactor(z); } catch { /* ignore */ }
    const b = win.getBounds();
    const w = Math.round(TILE_WIDTH * z);
    const h = Math.round(TILE_HEIGHT * z);
    const pos = clampTileBounds(b, w, h);
    win.setBounds({ ...pos, width: w, height: h });
    applyTileAlwaysOnTop(win);
    sendTileData(id);
  }
}

function destroyAllTileWindows() {
  for (const id of [...tileWindows.keys()]) closeTileWindow(id);
}

function setDetachedTile(serverId, detached, rect = null) {
  const id = String(serverId || '');
  if (!store.getServer(id)) return { ok: false, error: 'Сервер не найден' };
  const next = { ...(store.settings.detachedTiles || {}) };
  if (detached) {
    if (next[id]) return { ok: true, detached: true };
    if (Object.keys(next).length >= DETACHED_TILE_MAX) {
      return { ok: false, error: `Максимум ${DETACHED_TILE_MAX} отдельных карточек` };
    }
    const z = compactApplied ? getCompactScale() : 1;
    const w = Math.round(TILE_WIDTH * z);
    const h = Math.round(TILE_HEIGHT * z);
    const base = rect && Number.isFinite(Number(rect.x)) && Number.isFinite(Number(rect.y))
      ? { x: Number(rect.x), y: Number(rect.y) }
      : defaultTilePosition(id);
    next[id] = clampTileBounds(base, w, h);
  } else {
    if (!next[id]) return { ok: true, detached: false };
    delete next[id];
  }
  tilesHidden = false;
  store.updateSettings({ detachedTiles: next });
  syncDetachedTiles();
  broadcastSnapshot();
  return { ok: true, detached };
}

function applyImportedWindowSettings() {
  applyAlwaysOnTop(store.settings.alwaysOnTop);
  syncDetachedTiles();
  if (mainWindow && !mainWindow.isDestroyed() && !!store.settings.compactMode !== compactApplied) {
    setCompactMode(!!store.settings.compactMode, { persist: false });
  } else if (compactApplied) {
    refreshCompactScale();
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
  const info = visibleUpdateInfo();
  if (info) parts.push(`доступна версия ${info.version}`);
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
        refreshTiles();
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
    ...(visibleUpdateInfo() ? [
      { type: 'separator' },
      {
        label: `Доступна ServerPulse ${visibleUpdateInfo().version} — скачать portable`,
        click: () => {
          const info = visibleUpdateInfo();
          const target = info && (info.downloadUrl || info.url);
          if (isSafeGitHubUrl(target)) shell.openExternal(target);
        }
      }
    ] : []),
    ...(Object.keys(store.settings.detachedTiles || {}).length ? [
      { type: 'separator' },
      {
        label: tilesHidden ? 'Показать отдельные карточки' : 'Скрыть отдельные карточки',
        click: () => {
          tilesHidden = !tilesHidden;
          for (const win of tileWindows.values()) {
            if (win.isDestroyed()) continue;
            if (tilesHidden) win.hide();
            else win.showInactive();
          }
          updateTray();
        }
      },
      {
        label: 'Вернуть все карточки в список',
        click: () => {
          tilesHidden = false;
          store.updateSettings({ detachedTiles: {} });
          syncDetachedTiles();
          broadcastSnapshot();
        }
      }
    ] : []),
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

/** Короткое описание проверки для уведомлений: «TCP 10.10.100.1:80», «HTTP https://…», «ICMP 1.1.1.1». */
function checkLabel(check) {
  if (!check) return '';
  if (check.protocol === 'tcp') return `TCP ${check.host}:${check.port}`;
  if (check.protocol === 'http') return `HTTP ${check.url}`;
  return `ICMP ${check.host}`;
}

function handleTransition(evt) {
  const isDown = evt.nextStatus === 'offline' && evt.prevStatus !== 'offline';
  const isUp = evt.nextStatus === 'online' && evt.prevStatus === 'offline';
  if (!isDown && !isUp) return;

  // Если у сервера несколько проверок, в сообщении указываем, какая именно не прошла.
  const multi = Array.isArray(evt.server.checks) && evt.server.checks.length > 1;
  const prefix = multi && evt.check ? `${checkLabel(evt.check)}: ` : '';
  const errorText = evt.status && evt.status.lastError ? `${prefix}${evt.status.lastError}` : null;

  sendToRenderer('alert', {
    type: isDown ? 'down' : 'up',
    serverId: evt.server.id,
    serverName: evt.server.name,
    error: errorText,
    latency: evt.status ? evt.status.latency : null
  });

  if (!store.settings.notifications || !Notification.isSupported()) return;
  try {
    const title = isDown
      ? `${evt.server.name} — недоступен`
      : `${evt.server.name} — снова в сети`;
    const body = isDown
      ? (errorText || 'Сервер не отвечает')
      : `Задержка ${evt.status && evt.status.latency != null ? evt.status.latency : '—'} мс`;
    const notification = new Notification({
      title,
      body,
      icon: path.join(__dirname, 'assets', 'icon.png'),
      // Звук проигрывается интерфейсом (выбранная мелодия), системный звук выключен.
      silent: true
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

/* ------------------------------------------------------------------ */
/*  Проверка обновлений на GitHub (только уведомление, без установки)   */
/* ------------------------------------------------------------------ */

function visibleUpdateInfo() {
  if (!updateInfo || !updateInfo.available) return null;
  if (store.settings.dismissedUpdateVersion === updateInfo.version) return null;
  return updateInfo;
}

function stopUpdateChecks() {
  if (updateTimer) {
    clearTimeout(updateTimer);
    clearInterval(updateTimer);
    updateTimer = null;
  }
}

function scheduleUpdateChecks() {
  stopUpdateChecks();
  if (!store.settings.updateChecks) return;
  const since = store.settings.lastUpdateCheckAt;
  // Автоматическая проверка не чаще раза в 12 часов, даже если приложение перезапускали.
  const delay = since ? Math.max(0, UPDATE_CHECK_INTERVAL_MS - (Date.now() - since)) : UPDATE_CHECK_DELAY_MS;
  const kick = setTimeout(() => {
    updateTimer = null;
    performUpdateCheck(false);
    updateTimer = setInterval(() => performUpdateCheck(false), UPDATE_CHECK_INTERVAL_MS);
    if (updateTimer && typeof updateTimer.unref === 'function') updateTimer.unref();
  }, delay);
  if (kick && typeof kick.unref === 'function') kick.unref();
  updateTimer = kick;
}

async function performUpdateCheck(manual = false) {
  if (updateCheckInFlight) return updateCheckInFlight;
  const now = Date.now();
  if (!manual && (
    !store.settings.updateChecks
    || (store.settings.lastUpdateCheckAt && now - store.settings.lastUpdateCheckAt < UPDATE_CHECK_INTERVAL_MS)
  )) return null;

  sendToRenderer('update:status', { checking: true, manual });
  const task = checkForUpdate(app.getVersion())
    .then((res) => {
      store.updateSettings({ lastUpdateCheckAt: Date.now() });
      if (res.ok) {
        const prevVersion = updateInfo && updateInfo.version;
        updateInfo = res.available ? res : null;
        const shown = visibleUpdateInfo();
        const isNew = !!(shown && shown.version !== prevVersion);
        // Напоминаем только о новой версии и не чаще одной проверки в 12 часов.
        if (isNew && !manual) {
          sendToRenderer('toast', {
            type: 'info',
            message: `Доступна ServerPulse ${shown.version} — портативная сборка на GitHub`
          });
        }
        sendToRenderer('update:available', shown);
        broadcastSnapshot();
        updateTray();
      } else if (manual) {
        sendToRenderer('toast', { type: 'error', message: `Проверка обновлений: ${res.error}` });
      }
      sendToRenderer('update:status', { checking: false, manual, result: res });
      return res;
    })
    .catch((err) => {
      const res = { ok: false, error: (err && err.message) || 'Не удалось проверить обновления' };
      sendToRenderer('update:status', { checking: false, manual, result: res });
      return res;
    })
    .finally(() => { updateCheckInFlight = null; });
  updateCheckInFlight = task;
  return task;
}

function getFullSnapshot() {
  const snap = monitor.getSnapshot();
  return {
    ...snap,
    updateInfo: visibleUpdateInfo(),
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
  syncDetachedTiles();
  updateTray();
}

function registerIpc() {
  ipcMain.handle('app:get-snapshot', () => getFullSnapshot());
  ipcMain.handle('appearance:get', () => ({
    themes: THEMES,
    sounds: SOUNDS,
    defaultTheme: DEFAULT_THEME,
    defaultSound: DEFAULT_SOUND
  }));
  ipcMain.handle('updates:check', () => performUpdateCheck(true));
  ipcMain.handle('updates:dismiss', (event, version) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return { ok: false };
    const info = visibleUpdateInfo();
    if (info && typeof version === 'string' && version === info.version) {
      store.updateSettings({ dismissedUpdateVersion: version });
      broadcastSnapshot();
      updateTray();
    }
    return { ok: true };
  });
  ipcMain.handle('shell:open-external', (_event, url) => {
    if (!isSafeGitHubUrl(url)) return { ok: false, error: 'Недопустимая ссылка' };
    return shell.openExternal(url).then(() => ({ ok: true })).catch(() => ({ ok: false, error: 'Не удалось открыть браузер' }));
  });

  /* --- Компактный вид и всплывающая карточка --- */
  ipcMain.on('compact:fit-height', (event, height) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
    if (!compactApplied) return;
    fitCompactHeight(height);
  });

  ipcMain.handle('compact:scale', (event, action) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return { ok: false };
    if (!compactApplied) return { ok: false };
    const current = getCompactScale();
    let next = current;
    if (action === 'reset') next = 1;
    else if (action === 'in' || action === 'out') {
      const step = 0.1;
      const raw = current + (action === 'in' ? step : -step);
      next = Math.round(Math.min(COMPACT_SCALE_MAX, Math.max(COMPACT_SCALE_MIN, raw)) * 100) / 100;
    } else {
      next = Math.round(Number(action) * 100) / 100;
      if (!Number.isFinite(next)) return { ok: false };
      next = Math.min(COMPACT_SCALE_MAX, Math.max(COMPACT_SCALE_MIN, next));
    }
    if (next !== current) {
      store.updateSettings({ compactScale: next });
      refreshCompactScale();
      broadcastSnapshot();
    }
    return { ok: true, scale: getCompactScale() };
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

  /* --- Отделённые карточки серверов --- */
  function tileSenderAllowed(event, serverId) {
    const id = String(serverId || '');
    if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) return true;
    const tile = tileWindows.get(id);
    return !!(tile && !tile.isDestroyed() && event.sender === tile.webContents);
  }

  ipcMain.handle('tiles:toggle', (event, serverId, rect) => {
    if (!tileSenderAllowed(event, serverId)) return { ok: false };
    const detached = !!(store.settings.detachedTiles && store.settings.detachedTiles[String(serverId)]);
    return setDetachedTile(serverId, !detached, rect);
  });

  ipcMain.handle('tiles:reattach', (event, serverId) => {
    if (!tileSenderAllowed(event, serverId)) return { ok: false };
    return setDetachedTile(serverId, false);
  });

  ipcMain.handle('tiles:open', (event, serverId) => {
    const id = String(serverId || '');
    const win = tileWindows.get(id);
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return { ok: false };
    pendingFocusServerId = id;
    if (store.settings.compactMode) setCompactMode(false, { persist: true });
    showMainWindow();
    broadcastSnapshot();
    return { ok: true };
  });

  ipcMain.on('tiles:bounds', (event, serverId, bounds) => {
    const win = tileWindows.get(String(serverId || ''));
    if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
    const b = win.getBounds();
    const c = clampTileBounds(bounds, b.width, b.height);
    win.setBounds(c);
    scheduleTileBoundsSave(String(serverId));
  });

  ipcMain.handle('servers:add', (_event, input) => {
    try {
      const res = store.addServer(input);
      if (!res.ok) return res;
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
      // Удалённые проверки больше не нужны — освобождаем их историю; у оставшихся id сохранены.
      const removed = Array.isArray(res.removedCheckIds) ? res.removedCheckIds : [];
      if (removed.length) {
        for (const checkId of removed) historyStore.remove(checkId);
        historyStore.saveSync();
      }
      monitor.sync({ restart: [res.server.id] });
      broadcastSnapshot();
      return { ok: true, server: res.server };
    } catch (err) {
      return { ok: false, errors: { _form: err.message || 'Не удалось сохранить сервер' } };
    }
  });

  ipcMain.handle('servers:delete', (_event, id) => {
    try {
      const serverId = String(id || '');
      const existing = store.getServer(serverId);
      const checkIds = existing ? existing.checks.map((c) => c.id) : [];
      const removed = store.deleteServer(serverId);
      if (!removed) return { ok: false, error: 'Сервер не найден' };
      for (const checkId of checkIds) historyStore.remove(checkId);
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

  ipcMain.handle('servers:move', (_event, id, toIndex) => {
    try {
      const res = store.moveServer(String(id || ''), toIndex);
      if (!res.ok) return res;
      if (res.moved) broadcastSnapshot();
      return { ok: true, moved: !!res.moved, index: res.index };
    } catch (err) {
      return { ok: false, error: err.message || 'Не удалось изменить порядок серверов' };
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
      const checkId = String(id || '');
      if (!store.findCheck(checkId)) return { ok: false, error: 'Проверка не найдена' };
      if (!Object.prototype.hasOwnProperty.call(RANGE_MS, range)) return { ok: false, error: 'Неизвестный диапазон' };
      const now = Date.now();
      const history = historyStore.get(checkId);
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

  ipcMain.handle('history:clear', (_event, serverId) => {
    try {
      const id = serverId === null || serverId === undefined || serverId === '' ? null : String(serverId);
      if (id) {
        // Сброс статистики только одного сервера (всех его проверок): сам сервер и его настройки остаются.
        const server = store.getServer(id);
        if (!server) return { ok: false, error: 'Сервер не найден' };
        const checkIds = server.checks.map((c) => c.id);
        for (const checkId of checkIds) historyStore.reset(checkId);
        monitor.clearRecentActivity(checkIds);
        historyStore.saveSync();
        broadcastSnapshot();
        sendToRenderer('history:reset', { serverId: id });
        return { ok: true, serverId: id };
      }
      historyStore.resetAll(store.allCheckIds());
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
        refreshTiles();
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'compactAutoFit') && typeof patch.compactAutoFit === 'boolean') {
        setCompactAutoFit(patch.compactAutoFit);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'updateChecks') && typeof patch.updateChecks === 'boolean') {
        store.updateSettings({ updateChecks: patch.updateChecks });
        if (patch.updateChecks) scheduleUpdateChecks();
        else stopUpdateChecks();
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'dismissUpdateVersion')) {
        const version = patch.dismissUpdateVersion;
        if (typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version)) {
          store.updateSettings({ dismissedUpdateVersion: version });
        }
      }
      const simple = {};
      for (const key of ['notifications', 'soundAlerts', 'soundId', 'theme', 'closeToTray', 'startMinimized', 'selectedServerId', 'chartRange', 'pausedAll', 'compactScale']) {
        if (Object.prototype.hasOwnProperty.call(patch, key)) simple[key] = patch[key];
      }
      const prevScale = getCompactScale();
      if (Object.keys(simple).length) store.updateSettings(simple);
      if (Object.prototype.hasOwnProperty.call(simple, 'compactScale') && getCompactScale() !== prevScale) refreshCompactScale();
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
      historyStore.retain(store.allCheckIds());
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
