'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('serverPulse', {
  // Запросы к главному процессу
  getAppearance: () => ipcRenderer.invoke('appearance:get'),
  getSnapshot: () => ipcRenderer.invoke('app:get-snapshot'),
  addServer: (input) => ipcRenderer.invoke('servers:add', input),
  updateServer: (id, input) => ipcRenderer.invoke('servers:update', id, input),
  deleteServer: (id) => ipcRenderer.invoke('servers:delete', id),
  setServerEnabled: (id, enabled) => ipcRenderer.invoke('servers:set-enabled', id, enabled),
  moveServer: (id, toIndex) => ipcRenderer.invoke('servers:move', id, toIndex),
  refresh: (id) => ipcRenderer.invoke('monitor:refresh', id ?? null),
  queryHistory: (id, range) => ipcRenderer.invoke('history:query', id, range),
  clearHistory: (id) => ipcRenderer.invoke('history:clear', id ?? null),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  dismissUpdate: (version) => ipcRenderer.invoke('updates:dismiss', version),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  exportConfig: () => ipcRenderer.invoke('config:export'),
  importConfig: () => ipcRenderer.invoke('config:import'),
  openDataDir: () => ipcRenderer.invoke('data:open-dir'),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),

  // Компактный вид: подгонка высоты окна под список серверов и масштаб
  fitCompactHeight: (height) => ipcRenderer.send('compact:fit-height', height),
  compactScale: (action) => ipcRenderer.invoke('compact:scale', action),
  // Отделённые карточки серверов
  toggleDetachedTile: (serverId, rect) => ipcRenderer.invoke('tiles:toggle', serverId, rect),
  reattachTile: (serverId) => ipcRenderer.invoke('tiles:reattach', serverId),
  tileOpenServer: (serverId) => ipcRenderer.invoke('tiles:open', serverId),
  tileSetBounds: (serverId, bounds) => ipcRenderer.send('tiles:bounds', serverId, bounds),
  // Всплывающая карточка сервера (для окна-подсказки)
  reportHoverHeight: (height) => ipcRenderer.send('hover:height', height),
  hoverShow: (payload) => ipcRenderer.send('hover:show', payload),
  hoverHide: () => ipcRenderer.send('hover:hide'),

  // События от главного процесса
  onSnapshot: (cb) => subscribe('snapshot', cb),
  onStatus: (cb) => subscribe('status', cb),
  onFocusServer: (cb) => subscribe('focus-server', cb),
  onAlert: (cb) => subscribe('alert', cb),
  onToast: (cb) => subscribe('toast', cb),
  onHistoryReset: (cb) => subscribe('history:reset', cb),
  onHoverData: (cb) => subscribe('hover:data', cb),
  onTileData: (cb) => subscribe('tile:data', cb),
  onUpdateStatus: (cb) => subscribe('update:status', cb),
  onHoverHidden: (cb) => subscribe('hover:hidden', cb),
  onRefitCompact: (cb) => subscribe('compact:refit', cb)
});
