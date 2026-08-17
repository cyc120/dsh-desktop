'use strict'
/**
 * Minimal, sandboxed preload bridge for the DSH Desktop window.
 * The dsh web UI itself never touches these APIs; the splash/error pages use
 * the status feed and the retry/settings actions.
 * @module dsh-desktop/preload
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dshDesktop', {
  retry: () => ipcRenderer.invoke('dsh:retry'),
  openSettings: () => ipcRenderer.invoke('dsh:open-settings'),
  openLog: () => ipcRenderer.invoke('dsh:open-log'),
  getLogTail: () => ipcRenderer.invoke('dsh:get-log-tail'),
  getStatus: () => ipcRenderer.invoke('dsh:get-status'),
  onStatus: (callback) => {
    const listener = (_event, status) => callback(status)
    ipcRenderer.on('dsh:status', listener)
    return () => ipcRenderer.removeListener('dsh:status', listener)
  },
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
})
