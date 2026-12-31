// SPDX-License-Identifier: AGPL-3.0-only
const { contextBridge, ipcRenderer, webUtils } = require('electron');
const overlay = location.href === 'app://localhost/ui/overlay.html';
if (process.isMainFrame && (overlay || location.href === 'app://localhost/ui/index.html')) {
  const listeners = new Map();
  ipcRenderer.on('launcher-event', (_, channel, payload) => {
    listeners.get(channel)?.({ payload });
  });
  contextBridge.exposeInMainWorld('linuxHost', {
    core: { invoke: (kind, { channel, args }) => ipcRenderer.invoke('launcher', kind, channel, args) },
    webviewWindow: { getCurrentWebviewWindow: () => ({
      label: overlay ? 'overlay' : 'main',
      listen(channel, fn) { listeners.set(channel, fn); }
    }) },
    ...(overlay ? { ready: () => ipcRenderer.invoke('launcher', 'ipc', 'overlay:ready', []) }
      : { pathForFile: file => webUtils.getPathForFile(file) })
  });
}
