/* Electron 主进程：无边框 Fluent 窗口 + 自绘标题栏 + 内置译制核心 */
const { app, BrowserWindow, ipcMain, Menu, shell, screen, dialog, net, session, powerSaveBlocker } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { createTools } = require('./secret-tools.cjs');
const { createKumo } = require('./kumo.cjs');

/* ---------- 前台保持屏幕常亮 ---------- */
let keepAwakeId = null;
function setKeepAwake(on) {
  try {
    if (on && keepAwakeId === null) {
      keepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
    } else if (!on && keepAwakeId !== null) {
      powerSaveBlocker.stop(keepAwakeId);
      keepAwakeId = null;
    }
  } catch (e) { /* 拿不到电源锁不影响使用 */ }
}
ipcMain.handle('keepawake:set', (_e, on) => {
  setKeepAwake(!!on);
  return { ok: true };
});

// AI 上色的 ONNX Runtime 用多线程 WASM，需要 SharedArrayBuffer（桌面版默认放开）
app.commandLine.appendSwitch('enable-features', 'SharedArrayBuffer');

/* ---------- 漫画数据目录（可在设置里改，改完迁移并重启） ---------- */
const LOCATION_FILE = path.join(app.getPath('appData'), 'Manbox-location.json');
const DEFAULT_DATA_DIR = app.getPath('userData');
const CACHE_DIRS = new Set(['Cache', 'Code Cache', 'GPUCache', 'DawnCache', 'ShaderCache', 'GrShaderCache', 'Crashpad', 'logs', 'blob_storage', 'Session Storage']);

function readLocation() {
  try {
    return JSON.parse(fs.readFileSync(LOCATION_FILE, 'utf8')) || {};
  } catch (e) {
    return {};
  }
}

function writeLocation(data) {
  try {
    fs.mkdirSync(path.dirname(LOCATION_FILE), { recursive: true });
    fs.writeFileSync(LOCATION_FILE, JSON.stringify(data, null, 2));
    return true;
  } catch (e) {
    return false;
  }
}

/* 上次要求迁移：趁这次启动、还没有窗口和数据库占用时先复制 */
(function applyStorageLocation() {
  const cfg = readLocation();
  if (cfg.pending) {
    const { from, to } = cfg.pending;
    try {
      if (from && to && fs.existsSync(from) && from !== to) {
        fs.mkdirSync(to, { recursive: true });
        fs.cpSync(from, to, {
          recursive: true,
          force: true,
          filter: (src) => !CACHE_DIRS.has(path.basename(src)),
        });
      }
      cfg.dir = to;
      cfg.lastError = '';
    } catch (e) {
      cfg.lastError = `迁移失败：${e.message}`;
    }
    delete cfg.pending;
    writeLocation(cfg);
  }
  const dir = cfg.dir;
  if (dir && fs.existsSync(dir)) {
    app.setPath('userData', dir);
  }
})();

let win = null;
let portrait = false;
let restoreBounds = null;
let restoreMaximized = false;
let restoreFullscreen = false;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function winState() {
  if (!win || win.isDestroyed()) {
    return { portrait: false, maximized: false, fullscreen: false };
  }
  return {
    portrait,
    maximized: win.isMaximized(),
    fullscreen: win.isFullScreen(),
  };
}

function sendWinState() {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send('win:state', winState()); } catch (e) { /* 窗口正在关闭 */ }
}

/* ---------- 内置译制核心（manbox-core.exe，无窗口常驻） ---------- */
let core = null;

function coreBinary() {
  const candidates = [];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'core', 'manbox-core.exe'));
  }
  candidates.push(path.join(__dirname, '..', 'native', 'target', 'release', 'manbox-core.exe'));
  candidates.push(path.join(__dirname, '..', 'native', 'target', 'debug', 'manbox-core.exe'));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch (e) { /* 忽略 */ }
  }
  return '';
}

function coreHome() {
  return path.join(app.getPath('userData'), 'core');
}

function coreDetect() {
  const binary = coreBinary();
  return {
    available: !!binary,
    running: !!(core && core.proc && core.proc.exitCode === null),
    path: binary,
    home: coreHome(),
  };
}

function settle(state, error) {
  for (const pending of state.pending.values()) pending.reject(error);
  state.pending.clear();
}

function stopCore() {
  if (!core) return;
  const state = core;
  core = null;
  try { state.proc.stdin.end(); } catch (e) { /* 忽略 */ }
  try { state.proc.kill(); } catch (e) { /* 忽略 */ }
  settle(state, new Error('译制核心已停止'));
}

function ensureCore(envKey, env) {
  if (core && core.envKey === envKey && core.proc.exitCode === null) return core;
  stopCore();

  const binary = coreBinary();
  if (!binary) throw new Error('本地译制核心还没构建好');

  fs.mkdirSync(coreHome(), { recursive: true });
  const proc = spawn(binary, ['serve'], {
    cwd: path.dirname(binary),
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      MANBOX_CORE_HOME: coreHome(),
      // 模型从 Hugging Face 拉取；国内直连不通，默认走镜像，用户可自行覆盖
      HF_ENDPOINT: process.env.HF_ENDPOINT || 'https://hf-mirror.com',
      ...env,
    },
  });

  const state = { proc, envKey, buffer: '', pending: new Map(), nextId: 1 };
  core = state;

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    state.buffer += chunk;
    let at;
    while ((at = state.buffer.indexOf('\n')) >= 0) {
      const line = state.buffer.slice(0, at).trim();
      state.buffer = state.buffer.slice(at + 1);
      if (!line) continue;
      let message = null;
      try { message = JSON.parse(line); } catch (e) { continue; }
      if (message) onCoreMessage(state, message);
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    process.stdout.write(`[manbox-core] ${chunk}`);
  });

  const fail = (error) => {
    if (core === state) core = null;
    settle(state, error);
  };
  proc.on('exit', (code) => fail(new Error(`译制核心退出（代码 ${code}）`)));
  proc.on('error', (error) => fail(new Error(`译制核心启动失败：${error.message}`)));

  return state;
}

function onCoreMessage(state, message) {
  const send = (value) => {
    if (win && !win.isDestroyed()) win.webContents.send('core:progress', value);
  };
  if (message.kind === 'ready') {
    send({ kind: 'ready', version: message.version });
    return;
  }
  const id = message.id != null ? String(message.id) : '';
  if (!id) {
    send(message);
    return;
  }
  if (message.kind === 'stage') {
    send(message);
    return;
  }
  const pending = state.pending.get(id);
  if (!pending) return;
  state.pending.delete(id);
  if (message.kind === 'done') pending.resolve(message);
  else pending.reject(new Error(message.message || '译制失败'));
}

ipcMain.handle('core:detect', () => coreDetect());
ipcMain.handle('core:stop', () => {
  stopCore();
  return true;
});

ipcMain.handle('core:translate', async (event, payload) => {
  if (!coreBinary()) return { ok: false, error: '本地译制核心还没构建好' };

  const apiBase = String(payload.apiBase || '').trim();
  const apiKey = String(payload.apiKey || '').trim();
  const env = {};
  if (apiBase) env.MANBOX_CORE_API_BASE = apiBase;
  if (apiKey) env.MANBOX_CORE_API_KEY = apiKey;

  let state;
  try {
    state = ensureCore(`${apiBase}|${apiKey}`, env);
  } catch (error) {
    return { ok: false, error: error.message };
  }

  const id = String(state.nextId++);
  const dir = path.join(app.getPath('temp'), 'manbox-core');
  fs.mkdirSync(dir, { recursive: true });
  const input = path.join(dir, `page-${id}-${Date.now()}-in.png`);
  const output = path.join(dir, `page-${id}-${Date.now()}-out.png`);

  try {
    fs.writeFileSync(input, Buffer.from(payload.bytes));
  } catch (error) {
    return { ok: false, error: `写入临时图失败：${error.message}` };
  }

  const timeoutMs = Number(payload.timeout) || 10 * 60 * 1000;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (!state.pending.has(id)) return;
      state.pending.delete(id);
      reject(new Error('译制超时：本地模型首次加载会比较久，可稍后重试'));
    }, timeoutMs);
    state.pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
  });

  const request = {
    id,
    input,
    output,
    target: payload.target || 'zh-Hans',
    translator: payload.translator || '',
    stages: payload.stages || undefined,
  };

  try {
    state.proc.stdin.write(`${JSON.stringify(request)}\n`);
  } catch (error) {
    state.pending.delete(id);
    return { ok: false, error: `请求译制核心失败：${error.message}` };
  }

  try {
    const result = await done;
    const data = fs.readFileSync(output);
    return { ok: true, data, texts: result.texts || 0, translated: result.translated || 0 };
  } catch (error) {
    return { ok: false, error: error.message || '译制失败' };
  } finally {
    fs.rm(input, { force: true }, () => {});
    fs.rm(output, { force: true }, () => {});
  }
});

/* ---------- 内置同步服务（随应用启动，不再需要手动开终端） ---------- */
let syncServer = null;

function syncDataDir() {
  return path.join(app.getPath('userData'), 'sync-data');
}

async function probeSync(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return false;
    const body = await res.json().catch(() => null);
    return !!(body && body.app === 'manbox');
  } catch (e) {
    return false;
  }
}

async function startSyncServer() {
  const port = 8123;
  if (await probeSync(port)) {
    console.log(`[sync] ${port} 端口已有漫匣同步服务，直接复用`);
    return;
  }
  try {
    const { startServer } = require(path.join(__dirname, '..', 'server.js'));
    const info = await startServer({ port, dataDir: syncDataDir(), quiet: true });
    syncServer = info.server;
    console.log(`[sync] 已启动 :${info.port}，数据在 ${info.dataDir}`);
  } catch (error) {
    console.error(`[sync] 启动失败：${error.message}`);
  }
}

function stopSyncServer() {
  if (!syncServer) return;
  try { syncServer.close(); } catch (e) { /* 忽略 */ }
  syncServer = null;
}

/* ---------- 窗口 ---------- */
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 940,
    minHeight: 620,
    show: false,
    frame: false,
    backgroundColor: '#f3f3f3',
    title: '漫匣',
    icon: path.join(__dirname, '..', 'icons', 'icon-512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      // 窗口最小化 / 被遮住时不要降频，上色与译制要继续跑
      backgroundThrottling: false,
    },
  });

  /* 前台保持屏幕常亮：窗口有焦点且可见时才申请电源锁，最小化 / 失焦立刻放开 */
  const syncKeepAwake = () => {
    const on = !!(win && !win.isDestroyed() && win.isFocused() && win.isVisible() && !win.isMinimized());
    setKeepAwake(on);
  };
  ['focus', 'blur', 'show', 'hide', 'minimize', 'restore'].forEach((evt) => win.on(evt, syncKeepAwake));

  if (process.platform === 'darwin') {
    // macOS 需要保留应用菜单，否则 Cmd+C / Cmd+V / Cmd+Q 这些系统快捷键会失效
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about', label: '关于 漫匣' },
          { type: 'separator' },
          { role: 'hide', label: '隐藏 漫匣' },
          { role: 'hideOthers', label: '隐藏其他' },
          { role: 'unhide', label: '全部显示' },
          { type: 'separator' },
          { role: 'quit', label: '退出 漫匣' },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '复制' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { role: 'minimize', label: '最小化' },
          { role: 'zoom', label: '缩放' },
          { role: 'close', label: '关闭窗口' },
        ],
      },
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
  win.loadFile(path.join(__dirname, '..', 'index.html')).catch(() => {});

  win.once('ready-to-show', () => {
    if (!win.isVisible()) win.show();
  });
  win.webContents.on('did-finish-load', () => {
    if (!win.isVisible()) win.show();
  });
  win.on('closed', () => { win = null; });

  const sendMax = () => {
    if (win && !win.isDestroyed()) win.webContents.send('win:maximized', win.isMaximized());
    sendWinState();
  };
  win.on('maximize', sendMax);
  win.on('unmaximize', sendMax);
  win.on('enter-full-screen', sendWinState);
  win.on('leave-full-screen', sendWinState);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

ipcMain.handle('win:minimize', () => win && win.minimize());
ipcMain.handle('win:maximize', async () => {
  if (!win) return false;
  // 竖屏模式就是手机尺寸，双击标题栏也不应该把窗口拉成全屏
  if (portrait) return false;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
  sendWinState();
  return win.isMaximized();
});
ipcMain.handle('win:close', () => win && win.close());
ipcMain.handle('win:state', () => winState());
ipcMain.handle('win:fullscreen', (_e, on) => {
  if (!win) return false;
  win.setFullScreen(!!on);
  sendWinState();
  return win.isFullScreen();
});

/* 窗口尺寸补间：横屏 ↔ 竖屏切换时一帧一帧推过去，不再硬跳 */
function sendToWin(channel, value) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, value);
}

function animateBounds(target, ms = 280) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) { resolve(); return; }
    const from = win.getBounds();
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    const started = Date.now();
    sendToWin('win:animating', true);
    const timer = setInterval(() => {
      if (!win || win.isDestroyed()) { clearInterval(timer); resolve(); return; }
      const t = Math.min(1, (Date.now() - started) / ms);
      const e = ease(t);
      try {
        win.setBounds({
          x: Math.round(from.x + (target.x - from.x) * e),
          y: Math.round(from.y + (target.y - from.y) * e),
          width: Math.round(from.width + (target.width - from.width) * e),
          height: Math.round(from.height + (target.height - from.height) * e),
        }, false);
      } catch (err) { /* 窗口正在关闭 */ }
      if (t >= 1) {
        clearInterval(timer);
        sendToWin('win:animating', false);
        resolve();
      }
    }, 16);
  });
}

async function togglePortrait(force) {
  if (!win || win.isDestroyed()) return winState();
  const next = typeof force === 'boolean' ? force : !portrait;
  if (next === portrait) return winState();

  if (next) {
    // 先记住「正常」尺寸与窗口状态；最大化 / 全屏时 getBounds 不可靠
    restoreBounds = win.getNormalBounds();
    restoreMaximized = win.isMaximized();
    restoreFullscreen = win.isFullScreen();
    if (restoreFullscreen) {
      win.setFullScreen(false);
      await wait(140);
    }
    if (restoreMaximized) {
      win.unmaximize();
      await wait(90);
    }
    const display = screen.getDisplayMatching(restoreBounds || win.getBounds());
    const area = display.workArea;
    const height = Math.max(560, Math.min(900, area.height - 80));
    const width = Math.round(height * 0.462);
    win.setMinimumSize(360, 520);
    win.setMaximizable(false);
    portrait = true;
    await animateBounds({
      x: Math.round(area.x + (area.width - width) / 2),
      y: Math.round(area.y + (area.height - height) / 2),
      width,
      height,
    }, 300);
  } else {
    win.setMaximizable(true);
    portrait = false;
    if (restoreBounds) await animateBounds(restoreBounds, 300);
    win.setMinimumSize(940, 620);
    if (restoreMaximized) win.maximize();
    if (restoreFullscreen) win.setFullScreen(true);
  }
  sendWinState();
  return winState();
}

/* 竖屏模式：把窗口收成手机尺寸，界面与手机端一致 */
ipcMain.handle('win:portrait', async () => togglePortrait());

/* 漫画数据放在哪里：查看、选择、迁移（下次启动前复制） */
ipcMain.handle('storage:info', () => {
  const cfg = readLocation();
  return {
    dir: app.getPath('userData'),
    defaultDir: DEFAULT_DATA_DIR,
    lastError: cfg.lastError || '',
  };
});

ipcMain.handle('storage:choose', async () => {
  const opts = {
    title: '选择漫画数据目录',
    defaultPath: app.getPath('userData'),
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: '用这个目录',
  };
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? '' : (r.filePaths[0] || '');
});

ipcMain.handle('storage:migrate', (_e, target) => {
  const dir = String(target || '').trim();
  const current = app.getPath('userData');
  if (!dir || !path.isAbsolute(dir)) return { ok: false, error: '目录无效' };
  const norm = (p) => path.resolve(p).toLowerCase();
  if (norm(dir) === norm(current)) return { ok: false, error: '已经是当前目录' };
  if (norm(dir).startsWith(norm(current) + path.sep)) return { ok: false, error: '不能选当前目录的子目录' };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.manbox-write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (e) {
    return { ok: false, error: `目录不可写：${e.message}` };
  }
  const cfg = readLocation();
  cfg.pending = { from: current, to: dir };
  cfg.lastError = '';
  if (!writeLocation(cfg)) return { ok: false, error: '无法写入目录配置' };
  // 复制放在下次启动、窗口还没创建时做，避免 IndexedDB 正被占用
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 300);
  return { ok: true, dir };
});

ipcMain.handle('storage:open', () => shell.openPath(app.getPath('userData')));

/* 导出文件：桌面版走系统保存框，避免 blob: 随机文件名 */
ipcMain.handle('file:save', async (_e, payload) => {
  const name = String((payload && payload.name) || 'manbox.bin');
  const ext = (path.extname(name).replace(/^\./, '') || 'bin').toLowerCase();
  const opts = {
    title: '保存文件',
    defaultPath: path.join(app.getPath('downloads'), name),
    filters: [{ name: ext === 'manbox' ? 'Manbox 备份' : '文件', extensions: [ext] }],
  };
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  try {
    const bytes = payload && payload.bytes;
    await fs.promises.writeFile(r.filePath, Buffer.from(bytes));
    return { ok: true, path: r.filePath };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

/* ---------- 程序内更新：下载安装包 + 启动 NSIS 安装器 ---------- */
function updateDir() {
  return path.join(app.getPath('temp'), 'manbox-update');
}

function safeFileName(raw) {
  const name = String(raw || '').trim().replace(/[^\w.\- ]+/g, '_').slice(0, 160);
  const ext = path.extname(name).toLowerCase();
  if (['.exe', '.dmg', '.zip', '.apk', '.ipa'].includes(ext)) return name;
  const base = name.trim() || `Manbox-Setup-${Date.now()}`;
  return `${base}.exe`;
}

function downloadInstaller(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(String(url || '')); } catch (e) { reject(new Error('更新地址无效')); return; }
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'https:' || !(host === 'github.com' || host.endsWith('.githubusercontent.com') || host === 'objects.githubusercontent.com')) {
      reject(new Error('更新地址不在允许的下载域名内'));
      return;
    }
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { fs.unlinkSync(dest); } catch (e) { /* 没有临时文件 */ }
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolve({ path: dest, size: fs.statSync(dest).size });
    };
    const request = net.request({ url: parsed.toString(), redirect: 'follow' });
    request.setHeader('User-Agent', 'Manbox-Updater');
    request.on('error', fail);
    request.on('response', (response) => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        fail(new Error(`下载失败：HTTP ${response.statusCode}`));
        return;
      }
      const total = Number(response.headers['content-length']) || 0;
      let received = 0;
      let lastAt = 0;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const file = fs.createWriteStream(dest);
      file.on('error', fail);
      file.on('finish', done);
      response.on('error', fail);
      response.on('aborted', () => fail(new Error('下载被中断')));
      response.on('data', (chunk) => {
        received += chunk.length;
        if (!file.write(chunk)) {
          response.pause();
          file.once('drain', () => response.resume());
        }
        const now = Date.now();
        if (now - lastAt > 120 || (total && received >= total)) {
          lastAt = now;
          onProgress(received, total);
        }
      });
      response.on('end', () => {
        file.end();
        onProgress(received, total || received);
      });
    });
    request.end();
  });
}

ipcMain.handle('update:download', async (event, payload = {}) => {
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return { ok: false, error: '当前平台不支持程序内下载' };
  }
  try {
    const fallback = process.platform === 'darwin'
      ? `Manbox-${payload.version || 'latest'}.dmg`
      : `Manbox-Setup-${payload.version || 'latest'}.exe`;
    const name = safeFileName(payload.name || fallback);
    const dir = updateDir();
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, name);
    try { fs.unlinkSync(dest); } catch (e) { /* 没有旧文件 */ }
    const sender = event.sender;
    const result = await downloadInstaller(payload.url, dest, (received, total) => {
      if (sender && !sender.isDestroyed()) {
        sender.send('update:progress', { received, total, pct: total ? (received / total) * 100 : null });
      }
    });
    return { ok: true, path: result.path, size: result.size };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('update:install', async (_event, rawPath) => {
  try {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      return { ok: false, error: '当前平台不支持程序内安装' };
    }
    const target = path.resolve(String(rawPath || ''));
    const dir = path.resolve(updateDir());
    const mac = process.platform === 'darwin';
    const valid = mac ? /\.(dmg|zip)$/i.test(target) : /\.exe$/i.test(target);
    if (!target.startsWith(dir + path.sep) || !valid) {
      return { ok: false, error: '安装包路径无效' };
    }
    if (!fs.existsSync(target)) return { ok: false, error: '安装包已不存在，请重新下载' };
    if (mac) {
      if (/\.zip$/i.test(target)) shell.showItemInFolder(target);
      else {
        const err = await shell.openPath(target);
        if (err) return { ok: false, error: err };
      }
      return { ok: true };
    }
    const child = spawn(target, [], { detached: true, stdio: 'ignore' });
    child.unref();
    setTimeout(() => app.quit(), 900);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

/* 找本机正在跑的同步服务：枚举局域网 IPv4，逐个探 /api/health */
ipcMain.handle('sync:info', () => {
  const nets = os.networkInterfaces();
  const lan = [];
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      if (net.address.startsWith('169.254.')) continue;
      lan.push(net.address);
    }
  }
  return { port: 8123, lan, running: !!syncServer };
});

ipcMain.handle('sync:detect', async () => {
  const port = 8123;
  const hosts = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      hosts.push(net.address);
    }
  }
  hosts.push('127.0.0.1');

  const found = [];
  await Promise.all(hosts.map(async (host) => {
    const url = `http://${host}:${port}`;
    try {
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) return;
      const body = await res.json().catch(() => null);
      if (body && body.app === 'manbox') found.push({ url, host });
    } catch (e) { /* 没在跑就跳过 */ }
  }));

  // 局域网地址优先，手机才连得上
  found.sort((a, b) => (a.host === '127.0.0.1' ? 1 : 0) - (b.host === '127.0.0.1' ? 1 : 0));
  return { port, hosts, found };
});

/* 跨域请求转发：桌面版权限不受浏览器 CORS 限制，Pixiv / 自建漫画接口都走这里 */
function netRequestBuffer(url, { method = 'GET', headers = {}, body = null, bodyBase64 = null, timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    let req = null;
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      req = net.request({ url, method, redirect: 'follow', session: session.defaultSession });
    } catch (err) {
      finish({ ok: false, status: 0, error: err && err.message ? err.message : String(err) });
      return;
    }
    timer = setTimeout(() => {
      try { req.abort(); } catch (e) { /* 已经结束 */ }
      finish({ ok: false, status: 0, error: 'timeout' });
    }, Math.max(1000, Math.min(120000, Number(timeout) || 30000)));
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const out = {};
        for (const [k, v] of Object.entries(res.headers || {})) {
          out[k] = Array.isArray(v) ? v.join(', ') : v;
        }
        finish({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: out,
          bodyBase64: buf.toString('base64'),
        });
      });
      res.on('error', (err) => finish({ ok: false, status: res.statusCode || 0, error: String(err && err.message ? err.message : err) }));
    });
    req.on('error', (err) => finish({ ok: false, status: 0, error: String(err && err.message ? err.message : err) }));
    for (const [k, v] of Object.entries(headers || {})) {
      try { req.setHeader(k, v); } catch (e) { /* 个别受限请求头跳过 */ }
    }
    if (bodyBase64) req.write(Buffer.from(bodyBase64, 'base64'));
    else if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

/* 需要自定义 Referer 的图片（pixiv 的 i.pximg.net 会校验）走 Node 的 http(s)：
   Chromium 的网络栈把 Referer 当受限请求头，主进程直接设置会被拦掉。
   Node 默认不读系统代理，这里问一次 Chromium 的解析结果，有代理就走隧道。 */
const proxyCache = new Map();
let kumo = null;

async function systemProxyFor(url) {
  /* Kumo 线路开着就优先走它 */
  if (kumo) {
    const viaKumo = kumo.proxy();
    if (viaKumo) return viaKumo;
  }
  let host = '';
  try { host = new URL(url).hostname; } catch (e) { return null; }
  const hit = proxyCache.get(host);
  if (hit && Date.now() - hit.at < 10000) return hit.value;
  let value = null;
  try {
    const list = await session.defaultSession.resolveProxy(url);
    const first = String(list || '').split(';')[0].trim();
    const m = /^PROXY\s+([^:\s]+):(\d+)/i.exec(first);
    if (m) value = { host: m[1], port: Number(m[2]) };
  } catch (e) { /* 没有代理就直连 */ }
  proxyCache.set(host, { at: Date.now(), value });
  return value;
}

function requestThroughProxy(target, opts, proxy) {
  return new Promise((resolve) => {
    const host = target.hostname;
    const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    if (target.protocol !== 'https:') {
      const req = http.request({
        host: proxy.host,
        port: proxy.port,
        method: opts.method || 'GET',
        path: target.toString(),
        headers: { ...(opts.headers || {}), Host: host },
      }, (res) => collectResponse(res, resolve, opts));
      req.on('error', (err) => resolve({ ok: false, status: 0, error: String(err && err.message ? err.message : err) }));
      req.setTimeout(opts.timeout || 30000, () => req.destroy(new Error('timeout')));
      if (opts.bodyBase64) req.write(Buffer.from(opts.bodyBase64, 'base64'));
      else if (opts.body != null) req.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
      req.end();
      return;
    }
    const tunnel = http.request({
      host: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: host + ':' + port,
      headers: { Host: host + ':' + port },
    });
    tunnel.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        resolve({ ok: false, status: res.statusCode || 0, error: 'proxy connect failed' });
        socket.destroy();
        return;
      }
      const req = https.request({
        host,
        port,
        method: opts.method || 'GET',
        path: target.pathname + target.search,
        headers: { ...(opts.headers || {}), Host: host },
        socket,
        agent: false,
        servername: host,
      }, (r) => collectResponse(r, resolve, opts));
      req.on('error', (err) => resolve({ ok: false, status: 0, error: String(err && err.message ? err.message : err) }));
      req.setTimeout(opts.timeout || 30000, () => req.destroy(new Error('timeout')));
      if (opts.bodyBase64) req.write(Buffer.from(opts.bodyBase64, 'base64'));
      else if (opts.body != null) req.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
      req.end();
    });
    tunnel.on('error', (err) => resolve({ ok: false, status: 0, error: String(err && err.message ? err.message : err) }));
    tunnel.setTimeout(opts.timeout || 30000, () => tunnel.destroy(new Error('timeout')));
    tunnel.end();
  });
}

function collectResponse(res, resolve, opts) {
  const status = res.statusCode || 0;
  const location = res.headers.location;
  if (location && [301, 302, 303, 307, 308].includes(status) && (opts.redirects || 0) < 5) {
    res.resume();
    const next = new URL(location, opts.baseUrl || opts.url).toString();
    nodeRequestBuffer(next, { ...opts, redirects: (opts.redirects || 0) + 1 }).then(resolve);
    return;
  }
  const chunks = [];
  res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
  res.on('end', () => resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: res.headers,
    bodyBase64: Buffer.concat(chunks).toString('base64'),
  }));
  res.on('error', (err) => resolve({ ok: false, status, error: String(err && err.message ? err.message : err) }));
}

async function nodeRequestBuffer(url, { method = 'GET', headers = {}, body = null, bodyBase64 = null, timeout = 30000, redirects = 0 } = {}) {
  let target;
  try { target = new URL(url); } catch (e) {
    return { ok: false, status: 0, error: 'bad url' };
  }
  const opts = {
    url,
    baseUrl: url,
    method,
    headers: { 'Accept-Encoding': 'identity', ...headers },
    body,
    bodyBase64,
    timeout,
    redirects,
  };
  const proxy = await systemProxyFor(url);
  if (proxy) return requestThroughProxy(target, opts, proxy);
  return new Promise((resolve) => {
    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.request(target, {
      method,
      headers: { 'Accept-Encoding': 'identity', ...headers },
    }, (res) => {
      const status = res.statusCode || 0;
      const location = res.headers.location;
      if (location && [301, 302, 303, 307, 308].includes(status) && redirects < 5) {
        res.resume();
        const next = new URL(location, target).toString();
        const nextMethod = status === 303 ? 'GET' : method;
        nodeRequestBuffer(next, {
          method: nextMethod,
          headers,
          body: nextMethod === 'GET' ? null : body,
          bodyBase64: nextMethod === 'GET' ? null : bodyBase64,
          timeout,
          redirects: redirects + 1,
        }).then(resolve);
        return;
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: res.headers,
        bodyBase64: Buffer.concat(chunks).toString('base64'),
      }));
      res.on('error', (err) => resolve({ ok: false, status, error: String(err && err.message ? err.message : err) }));
    });
    req.setTimeout(Math.max(1000, Math.min(120000, Number(timeout) || 30000)), () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', (err) => resolve({ ok: false, status: 0, error: String(err && err.message ? err.message : err) }));
    if (bodyBase64) req.write(Buffer.from(bodyBase64, 'base64'));
    else if (body != null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

ipcMain.handle('net:fetch', async (_e, payload = {}) => {
  const url = String(payload.url || '');
  if (!/^https?:\/\//i.test(url)) return { ok: false, status: 0, error: 'bad url' };
  const wantsReferer = Object.keys(payload.headers || {}).some((k) => k.toLowerCase() === 'referer');
  return wantsReferer ? nodeRequestBuffer(url, payload) : netRequestBuffer(url, payload);
});

/* 流式下载：Pixiv 动图 ZIP 边下边解析，第一帧不用等整包 */
const liveStreams = new Map();
ipcMain.handle('net:stream', async (e, payload = {}) => {
  const url = String(payload.url || '');
  const id = String(payload.id || '');
  if (!id || !/^https?:\/\//i.test(url)) return { ok: false, error: 'bad url' };
  let target;
  try { target = new URL(url); } catch (err) { return { ok: false, error: 'bad url' }; }
  const sender = e.sender;
  const headers = Object.assign({}, payload.headers || {}, { Host: target.hostname });
  const timeout = Math.max(5000, Number(payload.timeout) || 180000);
  const proxy = await systemProxyFor(url);
  const host = target.hostname;
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  let closed = false;
  const cleanup = () => { closed = true; liveStreams.delete(id); };
  const send = (type, data) => { if (closed) return; try { sender.send(type, id, data); } catch (err) { /* 忽略 */ } };
  const sendEnd = () => { try { sender.send('net:stream-end', id); } catch (err) { /* 忽略 */ } };
  const fail = (msg) => { cleanup(); try { sender.send('net:stream-error', id, msg); } catch (err) { /* 忽略 */ } };
  const handle = (res) => {
    send('net:stream-head', { status: res.statusCode || 0, headers: res.headers || {} });
    res.on('data', (chunk) => send('net:stream-data', Buffer.from(chunk)));
    res.on('end', () => { cleanup(); sendEnd(); });
    res.on('error', (err) => fail(String((err && err.message) || err)));
  };
  try {
    let req;
    if (target.protocol === 'https:' && proxy) {
      const tunnel = http.request({ host: proxy.host, port: proxy.port, method: 'CONNECT', path: host + ':' + port, headers: { Host: host + ':' + port } });
      tunnel.on('connect', (res, socket) => {
        if (res.statusCode !== 200) { socket.destroy(); fail('proxy connect failed'); return; }
        req = https.request({ host: host, port: port, method: 'GET', path: target.pathname + target.search, headers: headers, socket: socket, agent: false, servername: host }, handle);
        req.on('error', (err) => fail(String((err && err.message) || err)));
        req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
        req.end();
        liveStreams.set(id, req);
      });
      tunnel.on('error', (err) => fail(String((err && err.message) || err)));
      tunnel.setTimeout(timeout, () => tunnel.destroy(new Error('timeout')));
      tunnel.end();
    } else {
      const lib = target.protocol === 'https:' ? https : http;
      req = lib.request({ host: host, port: port, method: 'GET', path: target.pathname + target.search, headers: headers }, handle);
      req.on('error', (err) => fail(String((err && err.message) || err)));
      req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
      req.end();
      liveStreams.set(id, req);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
});

ipcMain.on('net:stream-abort', (_e, id) => {
  const req = liveStreams.get(String(id));
  if (req) { try { req.abort(); } catch (err) { /* 忽略 */ } }
  liveStreams.delete(String(id));
});

ipcMain.on('app:hostname', (e) => {
  e.returnValue = os.hostname();
});

let secretTools = null;

app.whenReady().then(() => {
  app.setAppUserModelId('com.manbox.app');
  // 隐藏服务的本地能力（Comic 接口服务 / Pixiv 令牌工具），渲染层按需调用
  try {
    secretTools = createTools({
      app,
      ipcMain,
      BrowserWindow,
      netRequest: (url, opts) => netRequestBuffer(url, opts),
    });
  } catch (e) { console.error('[tools] 初始化失败：' + e.message); }
  try {
    kumo = createKumo({
      app,
      ipcMain,
      session,
      setComicProxy: (value) => (secretTools && secretTools.setComicProxy ? secretTools.setComicProxy(value) : null),
    });
  } catch (e) { console.error('[kumo] 初始化失败：' + e.message); }
  // 老板模式的天气伪装需要读取真实位置；只放行定位，其余权限保持默认
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
    callback(permission === 'geolocation');
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => permission === 'geolocation');
  startSyncServer();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  setKeepAwake(false);
  stopCore();
  stopSyncServer();
  if (kumo) kumo.stopAll();
  if (secretTools) secretTools.stopAll();
});
app.on('window-all-closed', () => {
  stopCore();
  stopSyncServer();
  if (kumo) kumo.stopAll();
  if (process.platform !== 'darwin') app.quit();
});
