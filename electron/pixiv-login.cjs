/* Pixiv Refresh Token 内置获取：打开登录窗口 -> 拦截 OAuth 回调 code -> 换 refresh_token。
   全程在程序内完成，不依赖 Python / Playwright。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const UA = 'PixivIOSApp/7.13.3 (iOS 14.6; iPhone13,2)';
const LOGIN_URL = 'https://app-api.pixiv.net/web/v1/login';
const CALLBACK = 'https://app-api.pixiv.net/web/v1/users/auth/pixiv/callback';
const TOKEN_URL = 'https://oauth.secure.pixiv.net/auth/token';
const CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createPixivLogin({ app, BrowserWindow, netRequest, log }) {
  const state = { running: false, logs: [] };

  function write(line) {
    const text = String(line || '').trim();
    if (!text) return;
    state.logs.push(text);
    if (state.logs.length > 200) state.logs.splice(0, state.logs.length - 200);
    try { if (log) log(text); } catch (e) { /* 忽略 */ }
  }

  function tokenFile() {
    return path.join(app.getPath('userData'), 'pixiv-token', 'refresh_token.txt');
  }

  function readToken() {
    try { return fs.readFileSync(tokenFile(), 'utf8').trim(); } catch (e) { return ''; }
  }

  function saveToken(token) {
    try {
      fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
      fs.writeFileSync(tokenFile(), token);
    } catch (e) { /* 忽略 */ }
  }

  function grabCode(url) {
    if (!url) return '';
    const m = /[?&]code=([^&]+)/.exec(url);
    return m ? decodeURIComponent(m[1]) : '';
  }

  async function exchange(code, verifier) {
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: CALLBACK,
      include_policy: true,
    }).toString();
    const headers = {
      'User-Agent': UA,
      'Content-Type': 'application/x-www-form-urlencoded',
      'App-OS': 'ios',
      'App-OS-Version': '14.6',
      'App-Version': '7.13.3',
      'Accept-Language': 'zh-CN',
    };
    let status = 0;
    let data = null;
    if (netRequest) {
      // 走 Chromium 网络栈，自动跟随系统代理（Pixiv 在部分网络下必须走代理）
      const res = await netRequest(TOKEN_URL, { method: 'POST', headers, body, timeout: 30000 });
      status = res.status || 0;
      const text = res.bodyBase64 ? Buffer.from(res.bodyBase64, 'base64').toString('utf8') : '';
      try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    } else {
      const res = await fetch(TOKEN_URL, { method: 'POST', headers, body });
      status = res.status;
      data = await res.json().catch(() => null);
    }
    const token = data && data.response && data.response.refresh_token;
    if (!token) {
      const msg = (data && data.error && (data.error.message || data.error.user_message)) || ('HTTP ' + status);
      throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
    }
    return token;
  }

  function openLogin() {
    return new Promise((resolve) => {
      const verifier = b64url(crypto.randomBytes(32));
      const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
      const loginUrl = LOGIN_URL + '?code_challenge=' + challenge
        + '&code_challenge_method=S256&client=pixiv-android';
      let settled = false;
      let win;
      try {
        win = new BrowserWindow({
          width: 520,
          height: 760,
          title: 'Pixiv 登录',
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          webPreferences: {
            partition: 'pixiv-login-' + Date.now(),
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
      } catch (e) {
        resolve({ ok: false, error: e.message });
        return;
      }
      win.webContents.setUserAgent(UA);

      const finish = (code, why) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { win.close(); } catch (e) { /* 忽略 */ }
        resolve(code ? { ok: true, code, verifier } : { ok: false, error: why || '没有拿到授权 code' });
      };

      const watch = (url) => {
        if (!url) return;
        if (!/pixiv:\/\/|accounts\.pixiv\.net|app-api\.pixiv\.net/.test(url)) return;
        const code = grabCode(url);
        if (code) finish(code);
      };

      win.webContents.on('will-redirect', (e, url) => watch(url));
      win.webContents.on('will-navigate', (e, url) => watch(url));
      win.webContents.on('did-start-navigation', (e, url) => watch(url));
      win.webContents.on('did-fail-load', (e, code, desc, url) => watch(url));
      try {
        win.webContents.session.webRequest.onBeforeRequest(
          { urls: ['pixiv://*', 'https://app-api.pixiv.net/*', 'https://accounts.pixiv.net/*'] },
          (details, cb) => { watch(details.url); cb({ cancel: false }); },
        );
      } catch (e) { /* 拦截不到就靠导航事件 */ }

      win.on('closed', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve({ ok: false, error: '登录窗口已关闭' });
        }
      });

      const timer = setTimeout(() => finish('', '等待登录超时'), 5 * 60 * 1000);
      win.loadURL(loginUrl).catch((e) => finish('', e.message));
      write('已打开 Pixiv 登录窗口，请在窗口里完成登录');
    });
  }

  async function run() {
    if (state.running) return { ok: false, error: '正在获取中' };
    state.running = true;
    state.logs.length = 0;
    try {
      const opened = await openLogin();
      if (!opened.ok) return { ok: false, error: opened.error };
      write('已拿到授权 code，正在换取令牌…');
      const token = await exchange(opened.code, opened.verifier);
      saveToken(token);
      write('获取成功，已自动填入设置');
      return { ok: true, token };
    } catch (e) {
      write('获取失败：' + e.message);
      return { ok: false, error: e.message };
    } finally {
      state.running = false;
    }
  }

  return {
    run,
    status: () => ({
      available: true,
      installed: true,
      running: state.running,
      token: readToken(),
      logs: state.logs.slice(-80),
    }),
  };
}

module.exports = { createPixivLogin };
