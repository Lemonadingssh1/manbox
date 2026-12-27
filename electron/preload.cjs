const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('manbox', {
  isElectron: true,
  window: (action) => {
    if (action === 'minimize') return ipcRenderer.invoke('win:minimize');
    if (action === 'maximize') return ipcRenderer.invoke('win:maximize');
    if (action === 'portrait') return ipcRenderer.invoke('win:portrait');
    if (action === 'close') return ipcRenderer.invoke('win:close');
    return Promise.resolve();
  },
  onMaximizeChange: (cb) => {
    ipcRenderer.on('win:maximized', (_e, value) => cb(value));
  },
  /* 自动找本机正在跑的同步服务 */
  syncDetect: () => ipcRenderer.invoke('sync:detect'),
  syncInfo: () => ipcRenderer.invoke('sync:info'),
  /* 18comic 相册信息（主进程抓页面，绕开 CORS） */
  albumMeta: (url) => ipcRenderer.invoke('meta:album', url),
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
