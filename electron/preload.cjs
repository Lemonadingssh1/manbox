const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('manbox', {
  isElectron: true,
  window: (action, value) => {
    if (action === 'minimize') return ipcRenderer.invoke('win:minimize');
    if (action === 'maximize') return ipcRenderer.invoke('win:maximize');
    if (action === 'portrait') return ipcRenderer.invoke('win:portrait');
    if (action === 'fullscreen') return ipcRenderer.invoke('win:fullscreen', !!value);
    if (action === 'close') return ipcRenderer.invoke('win:close');
    return Promise.resolve();
  },
  windowState: () => ipcRenderer.invoke('win:state'),
  onWindowState: (cb) => {
    ipcRenderer.on('win:state', (_e, state) => cb(state));
  },
  onMaximizeChange: (cb) => {
    ipcRenderer.on('win:maximized', (_e, value) => cb(value));
  },
  /* 自动找本机正在跑的同步服务 */
  syncDetect: () => ipcRenderer.invoke('sync:detect'),
  syncInfo: () => ipcRenderer.invoke('sync:info'),
  /* 内置译制核心：本机流水线，不需要另装任何软件 */
  core: {
    detect: () => ipcRenderer.invoke('core:detect'),
    translate: (payload) => ipcRenderer.invoke('core:translate', payload),
    stop: () => ipcRenderer.invoke('core:stop'),
    onProgress: (cb) => {
      ipcRenderer.on('core:progress', (_e, value) => cb(value));
    },
  },
});
