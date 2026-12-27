#!/usr/bin/env node
/**
 * 漫匣同步服务 —— 零依赖 Node 服务
 *   启动：node server.js
 *   数据：./data/spaces/<同步码>/index.json + pages/*.bin
 *   接口：GET/PUT /api/space/:code、GET/PUT /api/space/:code/page/:comicId/:idx
 *         GET/PUT /api/space/:code/tr/:comicId/:idx、GET /api/space/:code/tr
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = __dirname;
const DEFAULT_PORT = Number(process.env.PORT || 8123);
// 数据目录：桌面版内置服务指向 userData；独立运行则落在项目 data/
const DEFAULT_DATA = path.join(process.env.MANBOX_DATA_DIR || path.join(ROOT, 'data'), 'spaces');
let DATA = DEFAULT_DATA;
const MAX_PAGE = 60 * 1024 * 1024;
const MAX_DOC = 24 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const codeOk = (c) => /^[A-Za-z0-9_-]{3,48}$/.test(c || '');const idOk = (c) => /^[A-Za-z0-9_-]{1,96}$/.test(c || '');

function spaceDir(code) {
  return path.join(DATA, code);
}
function docPath(code) {
  return path.join(spaceDir(code), 'index.json');
}
function pageDir(code) {
  return path.join(spaceDir(code), 'pages');
}
function pagePath(code, comicId, idx) {
  return path.join(pageDir(code), `${comicId}-${idx}.bin`);
}

/* 本地核心出的成品图，与原始页分开存 */
function trPath(code, comicId, idx) {
  return path.join(pageDir(code), `tr-${comicId}-${idx}.bin`);
}

/* 哪些书的哪些页已经有译图 */
function listTr(code) {
  const map = new Map();
  let names = [];
  try {
    names = fs.readdirSync(pageDir(code));
  } catch (e) {
    return { version: 1, comics: [] };
  }
  for (const name of names) {
    const m = name.match(/^tr-(.+)-(\d+)\.bin$/);
    if (!m) continue;
    const [, id, idx] = m;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(Number(idx));
  }
  return {
    version: 1,
    comics: [...map].map(([id, pages]) => ({ id, pages: pages.sort((a, b) => a - b) })),
  };
}

function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJSONAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e) return 'image/png';
  if (buf.length > 6 && buf.slice(0, 4).toString() === 'GIF8') return 'image/gif';
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  const head = buf.slice(0, 32).toString();
  if (head.includes('ftypavif') || head.includes('ftypavis')) return 'image/avif';
  return 'application/octet-stream';
}

function mergeDoc(existing, incoming) {
  const map = new Map();
  for (const c of (existing && existing.comics) || []) {
    if (c && c.id) map.set(c.id, c);
  }
  for (const c of (incoming && incoming.comics) || []) {
    if (!c || !c.id) continue;
    const old = map.get(c.id);
    if (!old) {
      map.set(c.id, c);
      continue;
    }
    if ((c.updatedAt || 0) > (old.updatedAt || 0)) {
      map.set(c.id, { ...old, ...c });
      continue;
    }
    if ((c.readAt || 0) > (old.readAt || 0)) {
      map.set(c.id, { ...old, lastPage: c.lastPage, progress: c.progress, readAt: c.readAt });
    }
    if (c.deleted && (c.updatedAt || 0) >= (old.updatedAt || 0)) {
      map.set(c.id, { ...old, ...c, deleted: true });
    }
  }
  return { version: 1, updatedAt: Date.now(), comics: [...map.values()] };
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* 原图与译图共用同一套读写 */
async function handleImage(req, res, file, limit) {
  if (req.method === 'PUT') {
    try {
      const buf = await readBody(req, limit);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, file);
      sendJSON(res, 200, { ok: true, bytes: buf.length });
    } catch (e) {
      sendJSON(res, e.message === 'payload too large' ? 413 : 500, { error: e.message });
    }
    return;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    fs.readFile(file, (err, buf) => {
      if (err) { sendJSON(res, 404, { error: 'not found' }); return; }
      res.writeHead(200, {
        'Content-Type': sniff(buf),
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      res.end(buf);
    });
    return;
  }
  sendJSON(res, 405, { error: 'method not allowed' });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel.includes('\0')) { res.writeHead(400); res.end('bad path'); return; }
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  const sub = path.relative(ROOT, file).split(path.sep)[0];
  if (['data', 'node_modules', 'dist', '.git'].includes(sub) || path.basename(file).startsWith('.')) {
    res.writeHead(403);
    res.end('forbidden');
    return;
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const etag = `W/"${stat.size}-${stat.mtimeMs}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=600',
      ETag: etag,
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------- 隔空投送：同一局域网内设备互传 ---------- */
function airRoot() {
  return path.join(DATA, '.air');
}

function airDevice() {
  const file = path.join(airRoot(), 'device.json');
  let device = readJSON(file, null);
  if (!device || !device.id) {
    device = { id: crypto.randomUUID().replace(/-/g, ''), name: os.hostname() };
    writeJSONAtomic(file, device);
  }
  return device;
}

function airPacketDir(id) {
  return path.join(airRoot(), 'packets', id);
}

/* 列出已完成的包：to=null 是本机要收的，to=<设备> 是指派给某台手机拉取的 */
function airPackets(to = null) {
  const dir = path.join(airRoot(), 'packets');
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const out = [];
  for (const name of names) {
    const manifest = readJSON(path.join(dir, name, 'manifest.json'), null);
    if (!manifest || !manifest.finished) continue;
    if ((manifest.to || null) !== to) continue;
    out.push(manifest);
  }
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
}

async function handleAir(req, res, pathname, url) {
  const device = airDevice();

  if (pathname === '/api/air/hello') {
    sendJSON(res, 200, {
      app: 'manbox',
      air: 1,
      deviceId: device.id,
      deviceName: device.name,
      inbox: airPackets(null).length,
    });
    return;
  }

  if (pathname === '/api/air/join' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 32 * 1024)).toString('utf8') || '{}');
    } catch (e) {
      body = {};
    }
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(body.deviceId || '')) {
      sendJSON(res, 400, { error: 'bad device' });
      return;
    }
    const file = path.join(airRoot(), 'devices.json');
    const devices = readJSON(file, {});
    devices[body.deviceId] = { name: String(body.name || '设备').slice(0, 64), at: Date.now() };
    writeJSONAtomic(file, devices);
    sendJSON(res, 200, { ok: true, hostId: device.id, hostName: device.name });
    return;
  }

  if (pathname === '/api/air/peers') {
    const devices = readJSON(path.join(airRoot(), 'devices.json'), {});
    const now = Date.now();
    const waiting = Object.entries(devices)
      .filter(([, item]) => now - (item.at || 0) < 180000)
      .map(([id, item]) => ({ deviceId: id, name: item.name, at: item.at }));
    sendJSON(res, 200, {
      deviceId: device.id,
      deviceName: device.name,
      waiting,
      incoming: airPackets(null),
    });
    return;
  }

  if (pathname === '/api/air/packet' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8') || '{}');
    } catch (e) {
      body = {};
    }
    if (!Array.isArray(body.comics) || !body.comics.length) {
      sendJSON(res, 400, { error: 'empty packet' });
      return;
    }
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    const dir = airPacketDir(id);
    fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tr'), { recursive: true });
    writeJSONAtomic(path.join(dir, 'manifest.json'), {
      id,
      from: { id: body.fromId || 'unknown', name: String(body.fromName || '设备').slice(0, 64) },
      to: body.to || null,
      at: Date.now(),
      finished: false,
      comics: body.comics,
    });
    sendJSON(res, 200, { ok: true, id });
    return;
  }

  const fileMatch = pathname.match(/^\/api\/air\/packet\/([A-Za-z0-9_-]{6,32})\/(page|tr)\/([^/]+)\/(\d+)$/);
  if (fileMatch) {
    const [, id, kind, comicId, idx] = fileMatch;
    if (!idOk(comicId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
    const file = path.join(airPacketDir(id), kind === 'page' ? 'pages' : 'tr', `${comicId}-${idx}.bin`);
    await handleImage(req, res, file, MAX_PAGE);
    return;
  }

  const doneMatch = pathname.match(/^\/api\/air\/packet\/([A-Za-z0-9_-]{6,32})\/done$/);
  if (doneMatch && req.method === 'POST') {
    const id = doneMatch[1];
    const file = path.join(airPacketDir(id), 'manifest.json');
    const manifest = readJSON(file, null);
    if (!manifest) { sendJSON(res, 404, { error: 'no packet' }); return; }
    let body = {};
    try {
      body = JSON.parse((await readBody(req, 32 * 1024)).toString('utf8') || '{}');
    } catch (e) {
      body = {};
    }
    manifest.finished = true;
    if (body.to !== undefined) manifest.to = body.to || null;
    writeJSONAtomic(file, manifest);
    sendJSON(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/air/pull') {
    const deviceId = url.searchParams.get('deviceId') || '';
    const file = path.join(airRoot(), 'devices.json');
    const devices = readJSON(file, {});
    if (devices[deviceId]) {
      devices[deviceId].at = Date.now();
      writeJSONAtomic(file, devices);
    }
    sendJSON(res, 200, { packets: airPackets(deviceId) });
    return;
  }

  const inboxMatch = pathname.match(/^\/api\/air\/inbox\/([A-Za-z0-9_-]{6,32})(\/(?:page|tr)\/([^/]+)\/(\d+))?$/);
  if (inboxMatch) {
    const [, id, sub, comicId, idxRaw] = inboxMatch;
    const dir = airPacketDir(id);
    if (!fs.existsSync(dir)) { sendJSON(res, 404, { error: 'no packet' }); return; }

    if (!sub && req.method === 'GET') {
      const manifest = readJSON(path.join(dir, 'manifest.json'), null);
      if (!manifest) { sendJSON(res, 404, { error: 'no manifest' }); return; }
      sendJSON(res, 200, manifest);
      return;
    }
    if (!sub && req.method === 'DELETE') {
      fs.rmSync(dir, { recursive: true, force: true });
      sendJSON(res, 200, { ok: true });
      return;
    }
    if (sub && req.method === 'GET') {
      if (!idOk(comicId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
      const kind = sub.includes('/tr/') ? 'tr' : 'pages';
      const file = path.join(dir, kind, `${comicId}-${Number(idxRaw)}.bin`);
      await handleImage(req, res, file, MAX_PAGE);
      return;
    }
  }

  if (pathname === '/api/air/inbox') {
    sendJSON(res, 200, { packets: airPackets(null), deviceId: device.id, deviceName: device.name });
    return;
  }

  sendJSON(res, 404, { error: 'unknown air api' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,PUT,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    });
    res.end();
    return;
  }

  if (pathname === '/api/health') {
    sendJSON(res, 200, { ok: true, app: 'manbox', version: 1, time: Date.now() });
    return;
  }

  if (pathname.startsWith('/api/air/')) {
    await handleAir(req, res, pathname, url);
    return;
  }

  const trListMatch = pathname.match(/^\/api\/space\/([^/]+)\/tr$/);
  if (trListMatch) {
    const code = trListMatch[1];
    if (!codeOk(code)) { sendJSON(res, 400, { error: 'bad code' }); return; }
    sendJSON(res, 200, listTr(code));
    return;
  }

  const trMatch = pathname.match(/^\/api\/space\/([^/]+)\/tr\/([^/]+)\/(\d+)$/);
  if (trMatch) {
    const [, code, comicId, idxRaw] = trMatch;
    if (!codeOk(code) || !idOk(comicId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
    await handleImage(req, res, trPath(code, comicId, Number(idxRaw)), MAX_PAGE);
    return;
  }

  const pageMatch = pathname.match(/^\/api\/space\/([^/]+)\/page\/([^/]+)\/(\d+)$/);
  if (pageMatch) {
    const [, code, comicId, idxRaw] = pageMatch;
    if (!codeOk(code) || !idOk(comicId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
    await handleImage(req, res, pagePath(code, comicId, Number(idxRaw)), MAX_PAGE);
    return;
  }

  const docMatch = pathname.match(/^\/api\/space\/([^/]+)$/);
  if (docMatch) {
    const code = docMatch[1];
    if (!codeOk(code)) { sendJSON(res, 400, { error: 'bad code' }); return; }
    if (req.method === 'GET') {
      const doc = readJSON(docPath(code), { version: 1, updatedAt: 0, comics: [] });
      sendJSON(res, 200, doc);
      return;
    }
    if (req.method === 'PUT') {
      try {
        const raw = await readBody(req, MAX_DOC);
        const incoming = JSON.parse(raw.toString('utf8'));
        const existing = readJSON(docPath(code), { version: 1, comics: [] });
        const merged = mergeDoc(existing, incoming);
        writeJSONAtomic(docPath(code), merged);
        sendJSON(res, 200, { ok: true, count: merged.comics.length, updatedAt: merged.updatedAt });
      } catch (e) {
        sendJSON(res, 400, { error: e.message });
      }
      return;
    }
    if (req.method === 'DELETE') {
      fs.rmSync(spaceDir(code), { recursive: true, force: true });
      sendJSON(res, 200, { ok: true });
      return;
    }
    sendJSON(res, 405, { error: 'method not allowed' });
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendJSON(res, 404, { error: 'unknown api' });
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, pathname);
    return;
  }
  res.writeHead(405);
  res.end('method not allowed');
});

/**
 * 启动同步服务。
 * 独立运行：node server.js
 * 桌面版内置：require('./server.js').startServer({ dataDir, port })
 */
function startServer({ port = DEFAULT_PORT, dataDir = DEFAULT_DATA, quiet = false } = {}) {
  DATA = dataDir;
  fs.mkdirSync(DATA, { recursive: true });
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', onError);
      const nets = os.networkInterfaces();
      const lan = [];
      Object.values(nets).forEach((arr) => {
        (arr || []).forEach((n) => {
          if (n.family === 'IPv4' && !n.internal) lan.push(n.address);
        });
      });
      if (!quiet) {
        console.log('');
        console.log('  漫匣 · 同步服务已启动');
        console.log(`  本机  http://localhost:${port}`);
        lan.forEach((ip) => console.log(`  局域网 http://${ip}:${port}   ← 手机/平板填这个地址`));
        console.log(`  数据  ${DATA}`);
        console.log('');
      }
      resolve({ server, port, dataDir: DATA, lan });
    });
  });
}

module.exports = { startServer };

if (require.main === module) {
  startServer().catch((error) => {
    console.error(`同步服务启动失败：${error.message}`);
    process.exit(1);
  });
}

