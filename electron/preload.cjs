const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('manbox', {
  isElectron: true,
  arch: process.arch,
  // 沙箱里的 preload 不能 require('node:os')，电脑名由主进程同步返回
  hostname: (() => {
    try { return ipcRenderer.sendSync('app:hostname') || ''; } catch (e) { return ''; }
  })(),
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
  onWindowAnimating: (cb) => {
    ipcRenderer.on('win:animating', (_e, value) => cb(value));
  },
  /* 跨域请求：封面 / 图片 / 第三方接口，桌面版不受 CORS 限制 */
  netFetch: (payload) => ipcRenderer.invoke('net:fetch', payload),
  /* 流式请求：动图 ZIP 边下边播 */
  netStream: (payload) => ipcRenderer.invoke('net:stream', payload),
  netStreamAbort: (id) => ipcRenderer.send('net:stream-abort', id),
  onNetStream: (cb) => {
    ipcRenderer.on('net:stream-head', (_e, id, data) => cb({ type: 'head', id, data }));
    ipcRenderer.on('net:stream-data', (_e, id, data) => cb({ type: 'data', id, data }));
    ipcRenderer.on('net:stream-end', (_e, id) => cb({ type: 'end', id }));
    ipcRenderer.on('net:stream-error', (_e, id, msg) => cb({ type: 'error', id, data: msg }));
  },
  /* 自动找本机正在跑的同步服务 */
  syncDetect: () => ipcRenderer.invoke('sync:detect'),
  syncInfo: () => ipcRenderer.invoke('sync:info'),
  /* 导出文件：桌面版用系统保存框，文件名不会变成 blob: 随机串 */
  file: {
    save: (payload) => ipcRenderer.invoke('file:save', payload),
  },
  /* 漫画数据目录：查看 / 选择 / 迁移 / 打开 */
  storage: {
    info: () => ipcRenderer.invoke('storage:info'),
    choose: () => ipcRenderer.invoke('storage:choose'),
    migrate: (target) => ipcRenderer.invoke('storage:migrate', target),
    open: () => ipcRenderer.invoke('storage:open'),
  },
  /* 内置译制核心：本机流水线，不需要另装任何软件 */
  core: {
    detect: () => ipcRenderer.invoke('core:detect'),
    translate: (payload) => ipcRenderer.invoke('core:translate', payload),
    stop: () => ipcRenderer.invoke('core:stop'),
    onProgress: (cb) => {
      ipcRenderer.on('core:progress', (_e, value) => cb(value));
    },
  },
  /* 隐藏服务：Comic 接口服务一键安装 / 启停 */
  comicService: {
    status: () => ipcRenderer.invoke('comic:status'),
    install: (payload) => ipcRenderer.invoke('comic:install', payload || {}),
    start: () => ipcRenderer.invoke('comic:start'),
    stop: () => ipcRenderer.invoke('comic:stop'),
  },
  /* 隐藏服务：Pixiv Refresh Token 本地工具 */
  pixivToken: {
    status: () => ipcRenderer.invoke('pixiv:status'),
    run: () => ipcRenderer.invoke('pixiv:run'),
  },
  /* 前台保持屏幕常亮：true 申请电源锁，false 放开 */
  keepAwake: {
    set: (on) => ipcRenderer.invoke('keepawake:set', !!on),
  },
  /* 线路节点（仅桌面版）：内核下载、节点列表、测速、启停 */
  kumo: {    status: () => ipcRenderer.invoke('kumo:status'),
    installCore: () => ipcRenderer.invoke('kumo:install-core'),
    nodes: (subscriptions) => ipcRenderer.invoke('kumo:nodes', { subscriptions }),
    latency: (nodes) => ipcRenderer.invoke('kumo:latency', nodes),
    start: (node, port) => ipcRenderer.invoke('kumo:start', { node, port }),
    stop: () => ipcRenderer.invoke('kumo:stop'),
    ping: () => ipcRenderer.invoke('kumo:ping'),
    speed: () => ipcRenderer.invoke('kumo:speed'),
    probe: (hosts) => ipcRenderer.invoke('kumo:probe', hosts),
    settings: (patch) => ipcRenderer.invoke('kumo:settings', patch),
  },
  /* 桌面版自动更新：程序内下载进度 + 拉起安装器 */
  updater: {
    download: (payload) => ipcRenderer.invoke('update:download', payload),
    install: (filePath) => ipcRenderer.invoke('update:install', filePath),
    onProgress: (cb) => {
      ipcRenderer.on('update:progress', (_e, value) => cb(value));
    },
  },
});
