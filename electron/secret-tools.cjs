/* 隐藏服务的本地能力：Comic 接口服务一键安装/启停、Pixiv Refresh Token 工具调用。
   全部逻辑留在主进程，渲染层只通过 window.manbox 调用。 */
const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { createPixivLogin } = require('./pixiv-login.cjs');

const COMIC_PORT = 8699;
const MAX_LOG = 400;

function createTools({ app, ipcMain, BrowserWindow, netRequest }) {
  const state = {
    comic: { proc: null, logs: [], installing: false, starting: false },
    pixiv: { proc: null, logs: [], running: false },
  };

  function pushLog(bucket, line) {
    const text = String(line || '').replace(/\r/g, '').trimEnd();
    if (!text) return;
    bucket.logs.push(text);
    if (bucket.logs.length > MAX_LOG) bucket.logs.splice(0, bucket.logs.length - MAX_LOG);
  }

  function logFile(name) {
    return path.join(app.getPath('userData'), 'secret-tools', name + '.log');
  }

  function appendFile(name, line) {
    try {
      const file = logFile(name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, line + '\n');
    } catch (e) { /* 日志写不进去不影响功能 */ }
  }

  function log(bucket, name, line) {
    pushLog(bucket, line);
    appendFile(name, line);
  }

  function toolRoot() {
    return app.isPackaged
      ? path.join(process.resourcesPath, 'tools')
      : path.join(__dirname, '..', 'tools');
  }

  function comicData() {
    return path.join(app.getPath('userData'), 'comic-api');
  }

  function comicAppDir() {
    return path.join(comicData(), 'app');
  }

  function venvPython(root) {
    const win = path.join(root, 'venv', 'Scripts', 'python.exe');
    const nix = path.join(root, 'venv', 'bin', 'python');
    return process.platform === 'win32' ? win : nix;
  }

  function comicPython() {
    return venvPython(comicData());
  }

  // 找 Python 要起 2–3 个进程，界面每次轮询都调会卡；结果缓存一分钟
  let pythonCache = { at: 0, value: undefined };

  function pythonInfo() {
    if (Date.now() - pythonCache.at < 60000) return pythonCache.value;
    const value = findSystemPython();
    pythonCache = { at: Date.now(), value };
    return value;
  }

  function findSystemPython() {
    const candidates = process.platform === 'win32'
      ? [['python', []], ['py', ['-3']], ['python3', []]]
      : [['python3', []], ['python', []]];
    for (const [cmd, args] of candidates) {
      try {
        execFileSync(cmd, [...args, '--version'], { stdio: 'ignore', timeout: 6000 });
        return { cmd, args };
      } catch (e) { /* 换下一个 */ }
    }
    return null;
  }

  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
  }

  function writeJson(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    } catch (e) { /* 忽略 */ }
  }

  function comicConfig() {
    return readJson(path.join(comicData(), 'config.json'), {});
  }

  async function probe(url, ms = 1200) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
      return res.ok;
    } catch (e) {
      return false;
    }
  }

  function runStep(cmd, args, opts, bucket, name) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(cmd, args, { ...opts, windowsHide: true });
      } catch (error) {
        log(bucket, name, '启动失败：' + error.message);
        resolve({ ok: false, error: error.message });
        return;
      }
      child.stdout.on('data', (buf) => String(buf).split('\n').forEach((line) => log(bucket, name, line)));
      child.stderr.on('data', (buf) => String(buf).split('\n').forEach((line) => log(bucket, name, line)));
      child.on('error', (error) => {
        log(bucket, name, '执行出错：' + error.message);
        resolve({ ok: false, error: error.message });
      });
      child.on('close', (code) => resolve({ ok: code === 0, code }));
    });
  }

  /* ---------- Comic 服务 ---------- */
  async function comicStatus() {
    const installed = fs.existsSync(path.join(comicAppDir(), 'main.py')) && fs.existsSync(comicPython());
    const running = await probe('http://127.0.0.1:' + COMIC_PORT + '/health');
    const cfg = comicConfig();
    return {
      installed,
      running,
      base: 'http://127.0.0.1:' + COMIC_PORT,
      port: COMIC_PORT,
      pythonMissing: !pythonInfo(),
      proxy: cfg.proxy || '',
      logs: state.comic.logs.slice(-80),
    };
  }

  async function installComic(payload = {}) {
    if (state.comic.installing) return { ok: false, error: '正在安装中' };
    state.comic.installing = true;
    const bucket = state.comic;
    bucket.logs.length = 0;
    try {
      const proxy = String(payload.proxy || '').trim();
      if (/^https?:\/\//i.test(proxy) === false && proxy) { /* 允许 http(s) 代理地址 */ }
      writeJson(path.join(comicData(), 'config.json'), { ...comicConfig(), proxy });
      pythonCache = { at: 0, value: undefined };
      const py = pythonInfo();
      if (!py) {
        log(bucket, 'comic', '没有找到 Python，请先安装 Python 3.10+ 并勾选 Add to PATH');
        return { ok: false, error: '没有找到 Python' };
      }
      log(bucket, 'comic', '使用 ' + py.cmd + ' 准备运行环境…');
      const src = path.join(toolRoot(), 'comic-api');
      if (!fs.existsSync(src)) {
        log(bucket, 'comic', '缺少内置服务源码：' + src);
        return { ok: false, error: '缺少内置服务源码' };
      }
      fs.mkdirSync(comicAppDir(), { recursive: true });
      log(bucket, 'comic', '复制服务文件到 ' + comicAppDir());
      fs.cpSync(src, comicAppDir(), {
        recursive: true,
        force: true,
        filter: (p) => !/[\\/]__pycache__([\\/]|$)/.test(p),
      });
      const vpy = comicPython();
      if (!fs.existsSync(vpy)) {
        log(bucket, 'comic', '创建虚拟环境…');
        const made = await runStep(py.cmd, [...py.args, '-m', 'venv', path.join(comicData(), 'venv')], {}, bucket, 'comic');
        if (!made.ok || !fs.existsSync(vpy)) {
          log(bucket, 'comic', '虚拟环境创建失败');
          return { ok: false, error: '虚拟环境创建失败' };
        }
      }
      const req = path.join(comicAppDir(), 'requirements.txt');
      const proxyArgs = proxy ? ['--proxy', proxy] : [];
      log(bucket, 'comic', '安装依赖（可能需要几分钟）…');
      let pip = await runStep(vpy, ['-m', 'pip', 'install', '--upgrade', 'pip', '-q', ...proxyArgs], {}, bucket, 'comic');
      if (!pip.ok && !proxy) {
        log(bucket, 'comic', '官方源失败，改用国内镜像重试…');
        pip = await runStep(vpy, ['-m', 'pip', 'install', '--upgrade', 'pip', '-q', '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'], {}, bucket, 'comic');
      }
      let deps = await runStep(vpy, ['-m', 'pip', 'install', '-r', req, ...proxyArgs], {}, bucket, 'comic');
      if (!deps.ok && !proxy) {
        log(bucket, 'comic', '依赖安装失败，改用国内镜像重试…');
        deps = await runStep(vpy, ['-m', 'pip', 'install', '-r', req, '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'], {}, bucket, 'comic');
      }
      if (!deps.ok) return { ok: false, error: '依赖安装失败，看日志' };
      log(bucket, 'comic', '依赖装好了，正在启动服务…');
      const started = await startComic();
      return started.ok ? { ok: true } : { ok: false, error: started.error };
    } catch (error) {
      log(bucket, 'comic', '安装异常：' + error.message);
      return { ok: false, error: error.message };
    } finally {
      state.comic.installing = false;
    }
  }

  /* 局域网设备（手机 / 平板）要连本机服务：给 8699 端口放行入站。
     需要管理员权限（安装包默认就是管理员运行），失败就靠用户自己放行。 */
  async function ensureFirewallRule() {
    if (process.platform !== 'win32') return;
    const name = 'Manbox Comic Service ' + COMIC_PORT;
    const run = (args) => new Promise((resolve) => {
      execFile('netsh', args, { windowsHide: true }, (err, stdout) => resolve({ ok: !err, out: String(stdout || '') }));
    });
    try {
      const has = await run(['advfirewall', 'firewall', 'show', 'rule', 'name=' + name]);
      if (has.ok && has.out.includes(name)) return;
      await run(['advfirewall', 'firewall', 'add', 'rule', 'name=' + name, 'dir=in', 'action=allow',
        'protocol=TCP', 'localport=' + COMIC_PORT]);
      log(state.comic, 'comic', '已放行 ' + COMIC_PORT + ' 端口的局域网访问');
    } catch (e) { /* 没权限就跳过 */ }
  }

  async function startComic() {
    if (await probe('http://127.0.0.1:' + COMIC_PORT + '/health')) {
      await ensureFirewallRule();
      return { ok: true, reuse: true };
    }
    const vpy = comicPython();
    if (!fs.existsSync(vpy)) return { ok: false, error: '还没安装服务' };
    if (state.comic.proc) {
      try { state.comic.proc.kill(); } catch (e) { /* 忽略 */ }
      state.comic.proc = null;
    }
    await ensureFirewallRule();
    const cfg = comicConfig();
    const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
    if (cfg.proxy) {
      env.HTTP_PROXY = cfg.proxy;
      env.HTTPS_PROXY = cfg.proxy;
      env.http_proxy = cfg.proxy;
      env.https_proxy = cfg.proxy;
    }
    const child = spawn(vpy, ['main.py'], { cwd: comicAppDir(), env, windowsHide: true });
    state.comic.proc = child;
    child.stdout.on('data', (buf) => String(buf).split('\n').forEach((line) => log(state.comic, 'comic', line)));
    child.stderr.on('data', (buf) => String(buf).split('\n').forEach((line) => log(state.comic, 'comic', line)));
    child.on('close', (code) => log(state.comic, 'comic', '服务进程退出（' + code + '）'));
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (await probe('http://127.0.0.1:' + COMIC_PORT + '/health')) return { ok: true };
      await new Promise((r) => setTimeout(r, 900));
    }
    return { ok: false, error: '服务启动超时，看日志' };
  }

  async function stopComic() {
    if (state.comic.proc) {
      const pid = state.comic.proc.pid;
      try {
        if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F']);
        else state.comic.proc.kill('SIGTERM');
      } catch (e) { /* 忽略 */ }
      state.comic.proc = null;
    }
    return { ok: true };
  }

  /* ---------- Pixiv Token 工具 ---------- */
  function pixivData() {
    return path.join(app.getPath('userData'), 'pixiv-token');
  }

  function pixivAppDir() {
    return path.join(pixivData(), 'app');
  }

  function pixivPython() {
    return venvPython(pixivData());
  }

  function pixivTokenFile() {
    return path.join(pixivAppDir(), 'refresh_token.txt');
  }

  function readPixivToken() {
    try { return fs.readFileSync(pixivTokenFile(), 'utf8').trim(); } catch (e) { return ''; }
  }

  async function pixivStatus() {
    const pythonMissing = !findSystemPython();
    return {
      available: fs.existsSync(path.join(toolRoot(), 'pixiv-token', 'get_pixiv_token.py')) && !pythonMissing,
      installed: fs.existsSync(pixivPython()),
      pythonMissing,
      running: state.pixiv.running,
      token: readPixivToken(),
      logs: state.pixiv.logs.slice(-80),
    };
  }

  async function runPixivTool() {
    if (state.pixiv.running) return { ok: false, error: '工具已经在运行' };
    const bucket = state.pixiv;
    bucket.logs.length = 0;
    state.pixiv.running = true;
    try {
      const py = findSystemPython();
      if (!py) return { ok: false, error: '没有找到 Python，请先安装 Python 3.10+' };
      const src = path.join(toolRoot(), 'pixiv-token');
      if (!fs.existsSync(src)) return { ok: false, error: '缺少内置工具' };
      fs.mkdirSync(pixivAppDir(), { recursive: true });
      fs.cpSync(src, pixivAppDir(), { recursive: true, force: true });
      const vpy = pixivPython();
      if (!fs.existsSync(vpy)) {
        log(bucket, 'pixiv', '首次运行：创建虚拟环境…');
        const made = await runStep(py.cmd, [...py.args, '-m', 'venv', path.join(pixivData(), 'venv')], {}, bucket, 'pixiv');
        if (!made.ok) return { ok: false, error: '虚拟环境创建失败' };
      }
      log(bucket, 'pixiv', '检查依赖…');
      const deps = await runStep(vpy, ['-m', 'pip', 'install', '-r', path.join(pixivAppDir(), 'requirements.txt'), '-q'], {}, bucket, 'pixiv');
      if (!deps.ok) log(bucket, 'pixiv', '依赖安装可能失败，继续保持尝试…');
      log(bucket, 'pixiv', '打开浏览器，请在窗口里登录 Pixiv…');
      const token = await new Promise((resolve) => {
        const child = spawn(vpy, ['get_pixiv_token.py'], {
          cwd: pixivAppDir(),
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
          windowsHide: false,
        });
        state.pixiv.proc = child;
        let found = '';
        const timer = setTimeout(() => {
          try { child.kill(); } catch (e) { /* 忽略 */ }
          resolve('');
        }, 8 * 60 * 1000);
        const scan = (buf) => {
          const text = String(buf);
          text.split('\n').forEach((line) => log(bucket, 'pixiv', line));
          const m = text.match(/refresh_token[：:\s]+([A-Za-z0-9_\-*.]{20,})/);
          if (m && !found) {
            found = m[1].replace(/[.。]+$/, '').trim();
            try { fs.writeFileSync(pixivTokenFile(), found); } catch (e) { /* 忽略 */ }
          }
        };
        child.stdout.on('data', scan);
        child.stderr.on('data', scan);
        child.on('close', () => {
          clearTimeout(timer);
          state.pixiv.proc = null;
          resolve(found || readPixivToken());
        });
        child.on('error', (error) => {
          clearTimeout(timer);
          log(bucket, 'pixiv', '工具执行失败：' + error.message);
          resolve('');
        });
      });
      return token ? { ok: true, token } : { ok: false, error: '没有拿到令牌，检查日志或浏览器里是否登录成功' };
    } catch (error) {
      log(bucket, 'pixiv', '运行异常：' + error.message);
      return { ok: false, error: error.message };
    } finally {
      state.pixiv.running = false;
    }
  }

  /* ---------- 注册 ---------- */
  ipcMain.handle('comic:status', () => comicStatus());
  ipcMain.handle('comic:install', (_e, payload) => installComic(payload || {}));
  ipcMain.handle('comic:start', () => startComic());
  ipcMain.handle('comic:stop', () => stopComic());
  const pixivLogin = createPixivLogin({
    app,
    BrowserWindow,
    netRequest,
    log: (line) => log(state.pixiv, 'pixiv', line),
  });
  ipcMain.handle('pixiv:status', () => pixivLogin.status());
  ipcMain.handle('pixiv:run', () => pixivLogin.run());

  /* 启动时如果已经装过，就顺手把服务拉起来 */
  setTimeout(async () => {
    try {
      if (fs.existsSync(comicPython()) && !(await probe('http://127.0.0.1:' + COMIC_PORT + '/health'))) {
        log(state.comic, 'comic', '开机自启：拉起本地服务…');
        await startComic();
      }
    } catch (e) { /* 忽略 */ }
  }, 4000);

  return {
    stopComic,
    /* Kumo 线路开关时调用：把代理写进服务配置，服务在跑就重启一次让它生效 */
    async setComicProxy(proxy) {
      const value = String(proxy || '').trim();
      try {
        writeJson(path.join(comicData(), 'config.json'), { ...comicConfig(), proxy: value });
      } catch (e) {
        return { ok: false, error: e.message };
      }
      if (await probe('http://127.0.0.1:' + COMIC_PORT + '/health')) {
        await stopComic();
        return startComic();
      }
      return { ok: true };
    },
    stopAll() {
      stopComic();
      if (state.pixiv.proc) {
        try { state.pixiv.proc.kill(); } catch (e) { /* 忽略 */ }
        state.pixiv.proc = null;
      }
    },
  };
}

module.exports = { createTools };
