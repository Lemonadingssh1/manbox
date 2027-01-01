/* Kumo：线路节点管理。
   节点来自 kumo-client 用的公开列表（barry-far / roosterkid / ShatakVPN / F0rc3Run）和用户自己的订阅；
   内核用 sing-box，在本机起一个混合代理（HTTP + SOCKS），程序自己的请求走这条线路。
   只在桌面版可用：手机端没有可以拉起内核的通道。 */
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const zlib = require('node:zlib');
const { spawn, execFile } = require('node:child_process');

const SINGBOX_VERSION = '1.13.21';
const DEFAULT_PORT = 17890;
const MAX_NODES = 400;
const PROBE_URL = 'http://cp.cloudflare.com/generate_204';
const SPEED_URL = 'https://speed.cloudflare.com/__down?bytes=12000000';

/* 公开节点列表：与 kumo-client 的 kMirrorSources / collector_sources 一致，先镜像后 GitHub */
const PUBLIC_SOURCES = [
  'https://cdn.jsdelivr.net/gh/barry-far/V2ray-Config@main/All_Configs_Sub.txt',
  'https://gcore.jsdelivr.net/gh/barry-far/V2ray-Config@main/All_Configs_Sub.txt',
  'https://fastly.jsdelivr.net/gh/barry-far/V2ray-Config@main/All_Configs_Sub.txt',
  'https://raw.githubusercontent.com/barry-far/V2ray-config/main/All_Configs_Sub.txt',
];
const EXTRA_LISTS = [
  ['https://cdn.jsdelivr.net/gh/roosterkid/openproxylist@main/V2RAY_RAW.txt',
    'https://raw.githubusercontent.com/roosterkid/openproxylist/refs/heads/main/V2RAY_RAW.txt'],
  ['https://cdn.jsdelivr.net/gh/ShatakVPN/ConfigForge-V2Ray@main/configs/all.txt',
    'https://raw.githubusercontent.com/ShatakVPN/ConfigForge-V2Ray/main/configs/all.txt'],
  ['https://cdn.jsdelivr.net/gh/F0rc3Run/F0rc3Run@main/Best-Results/proxies.txt',
    'https://raw.githubusercontent.com/F0rc3Run/F0rc3Run/main/Best-Results/proxies.txt'],
];
const USER_AGENTS = ['Mozilla/5.0', 'v2rayN/7.0', 'clash.meta', 'sing-box'];

function createKumo({ app, ipcMain, session, setComicProxy }) {
  const state = { proc: null, running: false, port: DEFAULT_PORT, node: null, logs: [] };

  const dir = () => path.join(app.getPath('userData'), 'kumo');
  const coreName = () => (process.platform === 'win32' ? 'sing-box.exe' : 'sing-box');
  const corePath = () => path.join(dir(), 'core', coreName());
  const configPath = () => path.join(dir(), 'config.json');
  const settingsPath = () => path.join(dir(), 'settings.json');

  function log(line) {
    const text = String(line || '').replace(/\r/g, '').trimEnd();
    if (!text) return;
    state.logs.push(text);
    if (state.logs.length > 200) state.logs.splice(0, state.logs.length - 200);
  }

  function readSettings() {
    try { return JSON.parse(fs.readFileSync(settingsPath(), 'utf8')) || {}; } catch (e) { return {}; }
  }

  function writeSettings(patch) {
    const next = { ...readSettings(), ...patch };
    try {
      fs.mkdirSync(dir(), { recursive: true });
      fs.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
    } catch (e) { /* 存不下不影响本次运行 */ }
    return next;
  }

  /* ---------- 抓文本：跟随跳转、解 gzip / deflate ---------- */
  function fetchText(url, { timeout = 15000, ua = USER_AGENTS[0], depth = 0 } = {}) {
    return new Promise((resolve, reject) => {
      if (depth > 5) { reject(new Error('跳转太多')); return; }
      let target;
      try { target = new URL(url); } catch (e) { reject(new Error('地址无效')); return; }
      const lib = target.protocol === 'https:' ? https : http;
      const req = lib.request({
        host: target.hostname,
        port: Number(target.port) || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        headers: { 'user-agent': ua, accept: 'application/json, text/plain, */*', 'accept-encoding': 'gzip, deflate' },
      }, (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          fetchText(new URL(location, target).toString(), { timeout, ua, depth: depth + 1 }).then(resolve, reject);
          return;
        }
        if (status !== 200) { res.resume(); reject(new Error('HTTP ' + status)); return; }
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        const stream = enc === 'gzip' ? res.pipe(zlib.createGunzip()) : enc === 'deflate' ? res.pipe(zlib.createInflate()) : res;
        const chunks = [];
        let size = 0;
        stream.on('data', (chunk) => {
          size += chunk.length;
          if (size > 20 * 1024 * 1024) { req.destroy(new Error('内容过大')); return; }
          chunks.push(chunk);
        });
        stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        stream.on('error', reject);
      });
      req.setTimeout(timeout, () => req.destroy(new Error('超时')));
      req.on('error', reject);
      req.end();
    });
  }

  /* ---------- 分享链接解析：与网页共用 assets/js/kumo-parse.js ---------- */
  let parser = null;
  async function getParser() {
    if (!parser) {
      /* 这个文件是 ES Module（带 export），主进程却是 CommonJS：
         直接按文件地址 import 会被当成 CJS 解析，报 Unexpected token 'export'。
         改成把源码读出来走 data: 地址导入，扩展名就无所谓了。 */
      const file = path.join(__dirname, '..', 'assets', 'js', 'kumo-parse.js');
      const src = fs.readFileSync(file, 'utf8');
      parser = await import('data:text/javascript;base64,' + Buffer.from(src, 'utf8').toString('base64'));
    }
    return parser;
  }

  /* ---------- sing-box 配置 ---------- */
  function tlsOf(n) {
    if (!n.tls) return undefined;
    const t = { enabled: true, server_name: n.sni || n.server, insecure: !!n.insecure };
    if (n.alpn && n.alpn.length) t.alpn = n.alpn;
    if (n.fingerprint) t.utls = { enabled: true, fingerprint: n.fingerprint };
    if (n.reality && n.pbk) t.reality = { enabled: true, public_key: n.pbk, short_id: n.sid || '' };
    return t;
  }

  function transportOf(n) {
    const type = String(n.net || 'tcp').toLowerCase();
    if (type === 'ws') {
      const out = { type: 'ws', path: n.path || '/' };
      if (n.host) out.headers = { Host: n.host };
      return out;
    }
    if (type === 'grpc') return { type: 'grpc', service_name: n.serviceName || '' };
    if (type === 'http' || type === 'h2') {
      const out = { type: 'http', path: n.path || '/' };
      if (n.host) out.host = [n.host];
      return out;
    }
    if (type === 'httpupgrade') {
      const out = { type: 'httpupgrade', path: n.path || '/' };
      if (n.host) out.host = n.host;
      return out;
    }
    return undefined;
  }

  function outboundOf(n, tag) {
    const base = { tag: tag || 'proxy', server: n.server, server_port: Number(n.port) };
    const tls = tlsOf(n);
    const transport = transportOf(n);
    let out;
    if (n.type === 'shadowsocks') {
      out = { ...base, type: 'shadowsocks', method: n.method || 'aes-256-gcm', password: n.password || '' };
      if (n.plugin === 'obfs' || n.plugin === 'v2ray-plugin') {
        out.plugin = n.plugin === 'obfs' ? 'obfs-local' : 'v2ray-plugin';
        out.plugin_opts = String(n.pluginOpts || '').split(';').slice(1).join(';');
      }
    } else if (n.type === 'vmess') {
      out = { ...base, type: 'vmess', uuid: n.uuid, security: n.security || 'auto' };
    } else if (n.type === 'vless') {
      out = { ...base, type: 'vless', uuid: n.uuid };
      if (n.flow) out.flow = n.flow;
    } else if (n.type === 'trojan') {
      out = { ...base, type: 'trojan', password: n.password || '' };
    } else if (n.type === 'hysteria2') {
      out = { ...base, type: 'hysteria2', password: n.password || '' };
      if (n.obfs) { out.obfs = { type: n.obfs, password: n.obfsPassword || '' }; }
    } else if (n.type === 'socks') {
      out = { ...base, type: 'socks', version: '5' };
      if (n.username) { out.username = n.username; out.password = n.password || ''; }
    } else {
      out = { ...base, type: 'http' };
      if (n.username) { out.username = n.username; out.password = n.password || ''; }
    }
    if (tls) out.tls = tls;
    if (transport) out.transport = transport;
    return out;
  }

  function buildConfig(node, port) {
    return {
      log: { level: 'warn', timestamp: true },
      inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: port }],
      outbounds: [outboundOf(node, 'proxy'), { type: 'direct', tag: 'direct' }],
      route: { final: 'proxy', auto_detect_interface: false },
    };
  }

  /* ---------- 内核 ---------- */
  function coreInstalled() {
    return fs.existsSync(corePath());
  }

  function downloadFile(url, dest, timeout = 180000) {
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      const lib = target.protocol === 'https:' ? https : http;
      const req = lib.request({
        host: target.hostname,
        port: Number(target.port) || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        headers: { 'user-agent': 'Mozilla/5.0' },
      }, (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          downloadFile(new URL(location, target).toString(), dest, timeout).then(resolve, reject);
          return;
        }
        if (status !== 200) { res.resume(); reject(new Error('HTTP ' + status)); return; }
        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve(dest)));
        file.on('error', reject);
      });
      req.setTimeout(timeout, () => req.destroy(new Error('下载超时')));
      req.on('error', reject);
      req.end();
    });
  }

  function run(cmd, args) {
    return new Promise((resolve) => {
      execFile(cmd, args, { windowsHide: true, timeout: 180000 }, (err, stdout, stderr) => {
        resolve({ ok: !err, out: String(stdout || ''), err: String((err && err.message) || stderr || '') });
      });
    });
  }

  async function installCore() {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
    const file = `sing-box-${SINGBOX_VERSION}-${process.platform}-${arch}.zip`;
    const direct = `https://github.com/SagerNet/sing-box/releases/download/v${SINGBOX_VERSION}/${file}`;
    const urls = [direct, `https://ghproxy.net/${direct}`, `https://mirror.ghproxy.com/${direct}`];
    fs.mkdirSync(path.join(dir(), 'core'), { recursive: true });
    const zip = path.join(dir(), 'core.zip');
    const tmp = path.join(dir(), 'unzip');
    let lastError = '下载失败';
    for (const url of urls) {
      try {
        log('下载内核：' + url);
        await downloadFile(url, zip);
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.mkdirSync(tmp, { recursive: true });
        const extracted = process.platform === 'win32'
          ? await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${tmp}' -Force`])
          : await run('unzip', ['-o', zip, '-d', tmp]);
        if (!extracted.ok) { lastError = extracted.err || '解压失败'; continue; }
        const stack = [tmp];
        let found = '';
        while (stack.length && !found) {
          const cur = stack.pop();
          for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, entry.name);
            if (entry.isDirectory()) stack.push(full);
            else if (entry.name === coreName()) { found = full; break; }
          }
        }
        if (!found) { lastError = '压缩包里没找到 ' + coreName(); continue; }
        fs.copyFileSync(found, corePath());
        try { fs.chmodSync(corePath(), 0o755); } catch (e) { /* Windows 没有可执行位 */ }
        fs.rmSync(tmp, { recursive: true, force: true });
        try { fs.rmSync(zip, { force: true }); } catch (e) { /* 留着也不影响 */ }
        log('内核已就绪：' + corePath());
        return { ok: true, path: corePath(), version: SINGBOX_VERSION };
      } catch (e) {
        lastError = e.message || String(e);
      }
    }
    return { ok: false, error: lastError };
  }

  function portOpen(port, timeout = 600) {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      const done = (ok) => { try { socket.destroy(); } catch (e) { /* 忽略 */ } resolve(ok); };
      socket.setTimeout(timeout);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
    });
  }

  async function start(node, port) {
    if (!coreInstalled()) return { ok: false, error: '还没下载内核' };
    if (!node || !node.server) return { ok: false, error: '没有选节点' };
    const usePort = Number(port) || state.port || DEFAULT_PORT;
    await stop();
    try {
      fs.mkdirSync(dir(), { recursive: true });
      fs.writeFileSync(configPath(), JSON.stringify(buildConfig(node, usePort), null, 2));
    } catch (e) {
      return { ok: false, error: '写配置失败：' + e.message };
    }
    const child = spawn(corePath(), ['run', '-c', configPath()], { cwd: dir(), windowsHide: true });
    state.proc = child;
    state.port = usePort;
    state.node = node;
    child.stdout.on('data', (buf) => log(buf));
    child.stderr.on('data', (buf) => log(buf));
    child.on('close', (code) => {
      log('内核退出（' + code + '）');
      if (state.proc === child) { state.proc = null; state.running = false; }
    });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await portOpen(usePort)) {
        state.running = true;
        applyProxy();
        return { ok: true, port: usePort, node };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    await stop();
    return { ok: false, error: '内核没起来，看日志' };
  }

  async function stop() {
    const child = state.proc;
    state.proc = null;
    state.running = false;
    if (child) {
      try { child.kill(); } catch (e) { /* 已经退出 */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    applyProxy();
    return { ok: true };
  }

  /* 程序自己的请求走这条线路：Chromium 网络栈改代理，Node 请求改隧道目标 */
  function proxy() {
    return state.running ? { host: '127.0.0.1', port: state.port } : null;
  }

  function applyProxy() {
    const p = proxy();
    try {
      if (p) {
        session.defaultSession.setProxy({
          mode: 'fixed_servers',
          proxyRules: `http=127.0.0.1:${p.port};https=127.0.0.1:${p.port}`,
          proxyBypassRules: '<local>',
        });
      } else {
        session.defaultSession.setProxy({ mode: 'system' });
      }
    } catch (e) { /* 改不了就退回系统代理 */ }
    if (setComicProxy) {
      const value = p ? `http://127.0.0.1:${p.port}` : '';
      Promise.resolve(setComicProxy(value)).catch(() => { /* 本地服务没开就不用管 */ });
    }
  }

  /* ---------- 测速 ---------- */
  function tcpLatency(host, port, timeout = 3000) {
    return new Promise((resolve) => {
      const started = Date.now();
      const socket = net.connect({ host, port: Number(port) || 443 });
      const done = (ok) => {
        try { socket.destroy(); } catch (e) { /* 忽略 */ }
        resolve(ok ? Date.now() - started : -1);
      };
      socket.setTimeout(timeout);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
    });
  }

  async function latency(nodes) {
    /* 节点太多时只测前 150 个：并发 12、单次 3 秒，最坏情况也不会拖太久 */
    const list = Array.isArray(nodes) ? nodes.slice(0, 150) : [];
    const out = new Array(list.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < list.length) {
        const i = cursor++;
        const n = list[i];
        out[i] = { id: n.id, ms: await tcpLatency(n.server, n.port) };
      }
    };
    await Promise.all(Array.from({ length: 12 }, worker));
    return out;
  }

  /* 走当前线路测一次真实延迟：连发两次请求，取第二次的首字节时间 */
  function proxyRequest(url, { timeout = 8000 } = {}) {
    return new Promise((resolve) => {
      const p = proxy();
      if (!p) { resolve({ ok: false, error: '线路没开' }); return; }
      const target = new URL(url);
      const started = Date.now();
      const req = http.request({
        host: p.host,
        port: p.port,
        method: 'GET',
        path: target.toString(),
        headers: { host: target.host, 'user-agent': 'Mozilla/5.0' },
      }, (res) => {
        let bytes = 0;
        res.on('data', (chunk) => { bytes += chunk.length; });
        res.on('end', () => resolve({ ok: true, ms: Date.now() - started, bytes, status: res.statusCode || 0 }));
        res.on('error', (err) => resolve({ ok: false, error: err.message }));
      });
      req.setTimeout(timeout, () => { req.destroy(new Error('超时')); });
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.end();
    });
  }

  async function ping() {
    await proxyRequest(PROBE_URL);
    const second = await proxyRequest(PROBE_URL);
    return second.ok ? { ok: true, ms: second.ms } : { ok: false, error: second.error || '测速失败' };
  }

  async function speed() {
    const first = await proxyRequest(PROBE_URL);
    if (!first.ok) return { ok: false, error: first.error || '线路没开' };
    const p = proxy();
    return new Promise((resolve) => {
      const target = new URL(SPEED_URL);
      const started = Date.now();
      let bytes = 0;
      const req = http.request({
        host: p.host,
        port: p.port,
        method: 'GET',
        path: target.toString(),
        headers: { host: target.host, 'user-agent': 'Mozilla/5.0' },
      }, (res) => {
        res.on('data', (chunk) => { bytes += chunk.length; });
        res.on('end', () => {
          const secs = Math.max(0.2, (Date.now() - started) / 1000);
          resolve({ ok: true, mbps: Math.round((bytes * 8 / 1000000 / secs) * 10) / 10, bytes });
        });
        res.on('error', (err) => resolve({ ok: false, error: err.message }));
      });
      req.setTimeout(20000, () => req.destroy(new Error('超时')));
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.end();
    });
  }

  /* 网络质量：直连几个关键主机要多久 */
  async function probeNetwork(hosts) {
    const list = (Array.isArray(hosts) && hosts.length) ? hosts : [
      { host: 'app-api.pixiv.net', port: 443 },
      { host: 'i.pximg.net', port: 443 },
      { host: 'www.google.com', port: 443 },
    ];
    const out = [];
    for (const item of list) {
      const ms = await tcpLatency(item.host, item.port || 443, 5000);
      out.push({ host: item.host, ms });
    }
    const ok = out.filter((x) => x.ms >= 0);
    return {
      results: out,
      avg: ok.length ? Math.round(ok.reduce((sum, x) => sum + x.ms, 0) / ok.length) : -1,
      failed: out.length - ok.length,
    };
  }

  /* ---------- 节点列表 ---------- */
  async function fetchNodes(extra) {
    const { parseNodes, nodeKey } = await getParser();
    const errors = [];
    const groups = [PUBLIC_SOURCES, ...EXTRA_LISTS];
    const all = [];
    const seen = new Set();
    const add = (nodes) => {
      for (const n of nodes) {
        const key = nodeKey(n);
        if (seen.has(key)) continue;
        seen.add(key);
        all.push(n);
        if (all.length >= MAX_NODES) return;
      }
    };
    const one = async (urls) => {
      for (const url of urls) {
        try {
          const text = await fetchText(url);
          const nodes = parseNodes(text, url);
          if (nodes.length) { add(nodes); return; }
          errors.push(url + '：没有可用节点');
        } catch (e) {
          errors.push(url + '：' + (e.message || e));
        }
      }
    };
    const jobs = groups.map(one);
    const subs = (Array.isArray(extra) ? extra : []).map((url) => one([url]));
    await Promise.all([...jobs, ...subs].map((p) => p.catch(() => {})));
    return { nodes: all.slice(0, MAX_NODES), errors };
  }

  /* ---------- 注册 ---------- */
  ipcMain.handle('kumo:status', () => ({
    supported: true,
    coreInstalled: coreInstalled(),
    coreVersion: SINGBOX_VERSION,
    running: state.running,
    port: state.port,
    node: state.node,
    settings: readSettings(),
    logs: state.logs.slice(-60),
  }));
  ipcMain.handle('kumo:install-core', () => installCore());
  ipcMain.handle('kumo:nodes', (_e, payload = {}) => fetchNodes(payload.subscriptions));
  ipcMain.handle('kumo:latency', (_e, nodes) => latency(nodes));
  ipcMain.handle('kumo:start', (_e, payload = {}) => start(payload.node, payload.port));
  ipcMain.handle('kumo:stop', () => stop());
  ipcMain.handle('kumo:ping', () => ping());
  ipcMain.handle('kumo:speed', () => speed());
  ipcMain.handle('kumo:probe', (_e, hosts) => probeNetwork(hosts));
  ipcMain.handle('kumo:settings', (_e, patch = {}) => writeSettings(patch));

  return {
    proxy,
    stop,
    stopAll() { stop(); },
  };
}

module.exports = { createKumo };
