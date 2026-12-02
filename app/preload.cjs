'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('trio', {
  onInit: (fn) => ipcRenderer.on('trio:init', (_e, info) => fn(info)),
  onData: (fn) => ipcRenderer.on('term:data', (_e, payload) => fn(payload)),
  onStatus: (fn) => ipcRenderer.on('term:status', (_e, payload) => fn(payload)),
  onSessionsUpdated: (fn) => ipcRenderer.on('trio:sessions-updated', (_e, ids) => fn(ids)),
  onNameUpdated: (fn) => ipcRenderer.on('trio:name-updated', (_e, name) => fn(name)),
  ready: (sizes) => ipcRenderer.send('term:ready', sizes),
  ensureSpawned: (id, cols, rows) => ipcRenderer.send('term:ensure-spawned', { id, cols, rows }),
  input: (id, data) => ipcRenderer.send('term:input', { id, data }),
  resize: (id, cols, rows) => ipcRenderer.send('term:resize', { id, cols, rows }),
  refresh: (id, cols, rows) => ipcRenderer.send('term:refresh', { id, cols, rows }),
  restart: (id, cols, rows) => ipcRenderer.send('term:restart', { id, cols, rows }),
  refreshWindow: (opts) => ipcRenderer.send('trio:refresh-window', opts),
  restartWindow: () => ipcRenderer.send('trio:restart-window'),
  resizeWindowFraction: (fraction, align) => ipcRenderer.send('trio:resize-window-fraction', { fraction, align }),
  broadcast: (targets, text, attachments, options) =>
    ipcRenderer.send('term:broadcast', {
      targets,
      text,
      attachments,
      immediate: Boolean(options && options.immediate),
    }),
  trustAll: () => ipcRenderer.send('term:trust-all'),
  saveLayout: (layout) => ipcRenderer.send('trio:save-layout', layout),
  saveSessions: () => ipcRenderer.invoke('trio:save-sessions'),
  getSessions: () => ipcRenderer.invoke('trio:get-sessions'),
  loadSessions: (text, sizes) => ipcRenderer.invoke('trio:load-sessions', { text, sizes }),
  setSessionName: (name) => ipcRenderer.invoke('trio:set-session-name', name),
  getSessionName: () => ipcRenderer.invoke('trio:get-session-name'),
  writeClipboard: (text) => ipcRenderer.send('trio:write-clipboard', text),
  openExternal: (url) => ipcRenderer.invoke('trio:open-external', url),
  readClipboard: () => ipcRenderer.invoke('trio:read-clipboard'),
  readClipboardRich: () => ipcRenderer.invoke('trio:read-clipboard-rich'),
  pickAttachments: () => ipcRenderer.invoke('trio:pick-attachments'),
  inspectFiles: (paths) => ipcRenderer.invoke('trio:inspect-files', paths),
  saveAttachmentBytes: (payload) => ipcRenderer.invoke('trio:save-attachment-bytes', payload),
  getPathForFile: (file) => {
    try {
      if (webUtils?.getPathForFile) {
        const p = webUtils.getPathForFile(file);
        if (p) return p;
      }
    } catch {}
    return file?.path || '';
  },
});
