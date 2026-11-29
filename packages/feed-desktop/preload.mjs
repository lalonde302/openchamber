import { contextBridge, ipcRenderer } from 'electron';

import { FEED_ORIGIN } from './app-config.mjs';

/** The only bridge into main. It carries no token and is absent on other origins. */
if (location.origin === FEED_ORIGIN) {
  contextBridge.exposeInMainWorld('__OPENCHAMBER_FEED_DESKTOP__', {
    getState: () => ipcRenderer.invoke('feed:get-state'),
    connect: (link) => ipcRenderer.invoke('feed:connect', link),
    activate: (id) => ipcRenderer.invoke('feed:activate', id),
    forget: (id) => ipcRenderer.invoke('feed:forget', id),
    disconnect: () => ipcRenderer.invoke('feed:disconnect'),
    request: (path, method, body) => ipcRenderer.invoke('feed:request', path, method, body),
  });
}
