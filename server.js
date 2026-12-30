#!/usr/bin/env node
/**
 * 漫匣同步服务 —— 零依赖 Node 服务
 *   启动：node server.js
 *   作用：把本机变成局域网里的同步中枢
 *   接口：/api/air/hello      我是谁（扫描用）
 *         /api/air/beacon     手机定时报到，顺带取收件箱与同步请求、上报书架目录
 *         /api/air/peers      电脑取在线设备、收件箱、同步请求
 *         /api/air/lib        上报 / 读取某台设备的书架目录（资料同步用）
 *         /api/air/packet     建包 / 传页 / 收尾
 *         /api/air/inbox      收件箱
 *         /api/air/request    发送 / 接收 / 完全同步的握手
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = __dirname;
const DEFAULT_PORT = Number(process.env.PORT || 8123);
// 数据目录：桌面版内置服务指向 userData；独立运行则落在项目 data/
const DEFAULT_DATA = process.env.MANBOX_DATA_DIR || path.join(ROOT, 'data');
let DATA = DEFAULT_DATA;
const MAX_PAGE = 60 * 1024 * 1024;
const MAX_JSON = 8 * 1024 * 1024;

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

const idOk = (c) => /^[A-Za-z0-9_-]{1,96}$/.test(c || '');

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

async function readJSONBody(req, limit) {
  try {
    const raw = await readBody(req, limit);
    return JSON.parse(raw.toString('utf8') || '{}');
  } catch (e) {
    return {};
  }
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
  if (['data', 'node_modules', 'dist', '.git', 'www', 'android', 'ios'].includes(sub) || path.basename(file).startsWith('.')) {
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

/* ---------- 局域网同步：设备发现、收发、完全同步 ---------- */
const PRESENCE_TTL = 25000;          // 手机 5 秒报到一次，25 秒没动静算离线
const REQUEST_TTL = 10 * 60 * 1000;  // 同步请求十分钟内有效

function airRoot() {
  return path.join(DATA, '.air');
}

/* 本机（电脑）的身份：这个名字会显示在手机的设备列表里 */
function airDevice() {
  const file = path.join(airRoot(), 'device.json');
  let device = readJSON(file, null);
  if (!device || !device.id) {
    device = { id: crypto.randomUUID().replace(/-/g, ''), name: os.hostname() || '电脑' };
    writeJSONAtomic(file, device);
  }
  return device;
}

function airPacketDir(id) {
  return path.join(airRoot(), 'packets', id);
}

/* 收件箱：to 为空表示发给这台电脑，否则只给对应设备看 */
function airPacketsFor(deviceId) {
  const host = airDevice().id;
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
    if ((manifest.to || host) !== deviceId) continue;
    out.push(manifest);
  }
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
}

function airPresence() {
  return readJSON(path.join(airRoot(), 'devices.json'), {});
}

/* 手机报到：记下它在线，顺便把十分钟没动静的清掉 */
function touchPresence(id, name, kind) {
  const file = path.join(airRoot(), 'devices.json');
  const map = readJSON(file, {});
  map[id] = {
    id,
    name: String(name || '设备').slice(0, 64),
    kind: kind === 'desktop' ? 'desktop' : kind === 'tablet' ? 'tablet' : 'phone',
    at: Date.now(),
  };
  const now = Date.now();
  for (const [key, item] of Object.entries(map)) {
    if (now - (item.at || 0) > 10 * 60 * 1000) delete map[key];
  }
  writeJSONAtomic(file, map);
}

function airPeers(hostId) {
  const now = Date.now();
  return Object.values(airPresence())
    .filter((item) => item.id !== hostId && now - (item.at || 0) < PRESENCE_TTL)
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .map(({ id, name, kind, at }) => ({ id, name, kind, at }));
}

function airRequests() {
  return readJSON(path.join(airRoot(), 'requests.json'), {});
}

/* 每台设备上报的「书架目录」：资料同步前先看对方有哪些书 */
function airLibFile(id) {
  return path.join(airRoot(), 'libs', `${id}.json`);
}

function airLib(id) {
  const rec = readJSON(airLibFile(id), null);
  return rec && Array.isArray(rec.lib) ? rec : null;
}

function saveAirLib(id, lib) {
  const slim = lib.slice(0, 4000).map((item) => ({
    id: String((item && item.id) || '').slice(0, 96),
    title: String((item && item.title) || '').slice(0, 200),
    seriesId: String((item && item.seriesId) || '').slice(0, 96),
    seriesTitle: String((item && item.seriesTitle) || '').slice(0, 200),
    volumeNo: Number((item && item.volumeNo) || 0),
    pageCount: Number((item && item.pageCount) || 0),
  })).filter((item) => item.id);
  writeJSONAtomic(airLibFile(id), { at: Date.now(), lib: slim });
  return slim.length;
}

function saveAirRequests(map) {
  writeJSONAtomic(path.join(airRoot(), 'requests.json'), map);
}

function airRequestsFor(deviceId, hostId) {
  const map = airRequests();
  const now = Date.now();
  const incoming = [];
  const outgoing = [];
  let pruned = false;
  for (const [id, req] of Object.entries(map)) {
    if (!req || !req.from || now - (req.at || 0) > REQUEST_TTL) {
      delete map[id];
      pruned = true;
      continue;
    }
    const target = req.to || hostId;
    if (target === deviceId) incoming.push({ ...req, id, to: target });
    else if (req.from.id === deviceId) outgoing.push({ ...req, id, to: target });
  }
  if (pruned) saveAirRequests(map);
  return { incoming, outgoing };
}

function airSnapshot(deviceId, hostId) {
  const device = airDevice();
  const { incoming, outgoing } = airRequestsFor(deviceId, hostId);
  return {
    app: 'manbox',
    air: 2,
    host: { id: device.id, name: device.name },
    peers: airPeers(hostId),
    inbox: airPacketsFor(deviceId),
    incoming,
    outgoing,
    time: Date.now(),
  };
}

/* 隐藏服务的配置信箱：只存"是否开启"和一次性配置包，按目标设备投递 */
const SECRET_TTL = 10 * 60 * 1000;

function secretDir() {
  return path.join(airRoot(), 'secret');
}

function secretAds() {
  return readJSON(path.join(secretDir(), 'ads.json'), {});
}

function secretAdSave(deviceId, ad) {
  const map = secretAds();
  map[deviceId] = ad;
  writeJSONAtomic(path.join(secretDir(), 'ads.json'), map);
}

function secretPeers(selfId) {
  const map = secretAds();
  const now = Date.now();
  const out = [];
  for (const [id, ad] of Object.entries(map)) {
    if (!ad || id === selfId) continue;
    if (now - (ad.at || 0) > SECRET_TTL) continue;
    out.push({ deviceId: id, ...ad });
  }
  return out;
}

function secretBoxFile(deviceId) {
  return path.join(secretDir(), `box-${deviceId}.json`);
}

function secretBoxPush(deviceId, item) {
  const file = secretBoxFile(deviceId);
  const list = readJSON(file, []);
  list.push(item);
  writeJSONAtomic(file, list.slice(-20));
}

function secretBoxTake(deviceId) {
  const file = secretBoxFile(deviceId);
  const list = readJSON(file, []);
  if (!list.length) return [];
  try { fs.unlinkSync(file); } catch (e) { /* 读走即清空 */ }
  return list;
}

function lanAddresses() {
  const out = [];
  Object.values(os.networkInterfaces()).forEach((list) => {
    (list || []).forEach((net) => {
      if (net.family !== 'IPv4' || net.internal) return;
      if (net.address.startsWith('169.254.')) return;
      out.push(net.address);
    });
  });
  return out;
}

async function handleAir(req, res, pathname, url) {
  const device = airDevice();

  if (pathname === '/api/air/hello') {
    sendJSON(res, 200, {
      app: 'manbox',
      air: 2,
      deviceId: device.id,
      deviceName: device.name,
      kind: 'desktop',
      lan: lanAddresses(),
      time: Date.now(),
    });
    return;
  }

  if (pathname === '/api/air/name' && req.method === 'POST') {
    const body = await readJSONBody(req, 8 * 1024);
    const name = String(body.name || '').trim().slice(0, 32);
    if (!name) { sendJSON(res, 400, { error: 'bad name' }); return; }
    device.name = name;
    writeJSONAtomic(path.join(airRoot(), 'device.json'), device);
    sendJSON(res, 200, { ok: true, deviceId: device.id, deviceName: name });
    return;
  }

  if (pathname === '/api/air/beacon' && req.method === 'POST') {
    const body = await readJSONBody(req, 1024 * 1024);
    const id = String(body.deviceId || '');
    if (!idOk(id)) { sendJSON(res, 400, { error: 'bad device' }); return; }
    touchPresence(id, body.name, body.kind);
    if (Array.isArray(body.lib)) saveAirLib(id, body.lib);
    sendJSON(res, 200, airSnapshot(id, device.id));
    return;
  }

  if (pathname === '/api/air/lib') {
    if (req.method === 'POST') {
      const body = await readJSONBody(req, 1024 * 1024);
      const id = String(body.deviceId || '');
      if (!idOk(id) || !Array.isArray(body.lib)) { sendJSON(res, 400, { error: 'bad lib' }); return; }
      const count = saveAirLib(id, body.lib);
      sendJSON(res, 200, { ok: true, count });
      return;
    }
    const asked = String(url.searchParams.get('deviceId') || '');
    if (!idOk(asked)) { sendJSON(res, 400, { error: 'bad device' }); return; }
    const rec = airLib(asked);
    sendJSON(res, 200, { deviceId: asked, at: rec ? rec.at : 0, lib: rec ? rec.lib : null });
    return;
  }

  if (pathname === '/api/air/peers') {
    const asked = String(url.searchParams.get('deviceId') || '');
    sendJSON(res, 200, airSnapshot(idOk(asked) ? asked : device.id, device.id));
    return;
  }

  if (pathname === '/api/air/packet' && req.method === 'POST') {
    const body = await readJSONBody(req, MAX_JSON);
    if (!Array.isArray(body.comics) || !body.comics.length) {
      sendJSON(res, 400, { error: 'empty packet' });
      return;
    }
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    const dir = airPacketDir(id);
    fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tr'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'color'), { recursive: true });
    writeJSONAtomic(path.join(dir, 'manifest.json'), {
      id,
      from: {
        id: idOk(body.fromId) ? body.fromId : 'unknown',
        name: String(body.fromName || '设备').slice(0, 64),
      },
      to: idOk(body.toId) ? body.toId : null,
      at: Date.now(),
      finished: false,
      comics: body.comics,
    });
    sendJSON(res, 200, { ok: true, id });
    return;
  }

  const coverMatch = pathname.match(/^\/api\/air\/packet\/([A-Za-z0-9_-]{6,32})\/cover\/([^/]+)$/);
  if (coverMatch) {
    const [, id, comicId] = coverMatch;
    if (!idOk(comicId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
    await handleImage(req, res, path.join(airPacketDir(id), 'cover', `${comicId}.bin`), MAX_PAGE);
    return;
  }

  const fileMatch = pathname.match(/^\/api\/air\/packet\/([A-Za-z0-9_-]{6,32})\/(page|tr|color)\/([^/]+)\/(\d+)$/);
  if (fileMatch) {
    const [, id, kind, comicId, idx] = fileMatch;
    if (!idOk(comicId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
    const folder = kind === 'page' ? 'pages' : kind;
    const file = path.join(airPacketDir(id), folder, `${comicId}-${idx}.bin`);
    await handleImage(req, res, file, MAX_PAGE);
    return;
  }

  const doneMatch = pathname.match(/^\/api\/air\/packet\/([A-Za-z0-9_-]{6,32})\/done$/);
  if (doneMatch && req.method === 'POST') {
    const id = doneMatch[1];
    const file = path.join(airPacketDir(id), 'manifest.json');
    const manifest = readJSON(file, null);
    if (!manifest) { sendJSON(res, 404, { error: 'no packet' }); return; }
    const body = await readJSONBody(req, 32 * 1024);
    manifest.finished = true;
    if (body.toId !== undefined) manifest.to = idOk(body.toId) ? body.toId : null;
    writeJSONAtomic(file, manifest);
    sendJSON(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/air/secret/advertise' && req.method === 'POST') {
    const body = await readJSONBody(req, 32 * 1024);
    if (!idOk(body.deviceId)) { sendJSON(res, 400, { error: 'bad device' }); return; }
    secretAdSave(body.deviceId, {
      name: String(body.name || '设备').slice(0, 64),
      at: Date.now(),
      features: {
        comic: !!(body.features && body.features.comic),
        pixiv: !!(body.features && body.features.pixiv),
      },
      comicBase: String(body.comicBase || '').slice(0, 200),
      pixivReady: !!(body.pixivReady),
    });
    sendJSON(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/air/secret/peers') {
    const asked = String(url.searchParams.get('deviceId') || '');
    sendJSON(res, 200, { peers: secretPeers(idOk(asked) ? asked : '') });
    return;
  }

  if (pathname === '/api/air/secret/send' && req.method === 'POST') {
    const body = await readJSONBody(req, 256 * 1024);
    if (!idOk(body.toId) || !idOk(body.fromId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
    if (!body.payload || typeof body.payload !== 'object') { sendJSON(res, 400, { error: 'empty payload' }); return; }
    secretBoxPush(body.toId, {
      at: Date.now(),
      fromId: body.fromId,
      fromName: String(body.fromName || '设备').slice(0, 64),
      kind: String(body.kind || '').slice(0, 32),
      payload: body.payload,
    });
    sendJSON(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/air/secret/inbox') {
    const asked = String(url.searchParams.get('deviceId') || '');
    if (!idOk(asked)) { sendJSON(res, 400, { error: 'bad device' }); return; }
    sendJSON(res, 200, { items: secretBoxTake(asked), peers: secretPeers(asked) });
    return;
  }

  if (pathname === '/api/air/inbox') {
    const asked = String(url.searchParams.get('deviceId') || '');
    sendJSON(res, 200, { packets: airPacketsFor(idOk(asked) ? asked : device.id) });
    return;
  }

  const inboxCoverMatch = pathname.match(/^\/api\/air\/inbox\/([A-Za-z0-9_-]{6,32})\/cover\/([^/]+)$/);
  if (inboxCoverMatch) {
    const [, id, comicId] = inboxCoverMatch;
    if (!idOk(comicId)) { sendJSON(res, 400, { error: 'bad id' }); return; }
    const dir = airPacketDir(id);
    if (!fs.existsSync(dir)) { sendJSON(res, 404, { error: 'no packet' }); return; }
    await handleImage(req, res, path.join(dir, 'cover', `${comicId}.bin`), MAX_PAGE);
    return;
  }

  const inboxMatch = pathname.match(/^\/api\/air\/inbox\/([A-Za-z0-9_-]{6,32})(\/(?:page|tr|color)\/([^/]+)\/(\d+))?$/);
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
      const kind = sub.includes('/tr/') ? 'tr' : sub.includes('/color/') ? 'color' : 'pages';
      const file = path.join(dir, kind, `${comicId}-${Number(idxRaw)}.bin`);
      await handleImage(req, res, file, MAX_PAGE);
      return;
    }
  }

  if (pathname === '/api/air/request' && req.method === 'POST') {
    const body = await readJSONBody(req, MAX_JSON);
    const fromId = String(body.fromId || '');
    const toId = String(body.toId || '');
    const want = body.want === 'both' ? 'both' : 'pull';
    if (!idOk(fromId) || !idOk(toId)) { sendJSON(res, 400, { error: 'bad device' }); return; }
    const id = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
    const map = airRequests();
    map[id] = {
      from: { id: fromId, name: String(body.fromName || '设备').slice(0, 64) },
      to: toId,
      want,
      manifest: Array.isArray(body.manifest) ? body.manifest : [],
      at: Date.now(),
      reply: null,
    };
    saveAirRequests(map);
    sendJSON(res, 200, { ok: true, id });
    return;
  }

  if (pathname === '/api/air/requests') {
    const asked = String(url.searchParams.get('deviceId') || '');
    const { incoming, outgoing } = airRequestsFor(idOk(asked) ? asked : device.id, device.id);
    sendJSON(res, 200, { incoming, outgoing });
    return;
  }

  const replyMatch = pathname.match(/^\/api\/air\/request\/([A-Za-z0-9_-]{6,32})\/reply$/);
  if (replyMatch && req.method === 'POST') {
    const id = replyMatch[1];
    const body = await readJSONBody(req, MAX_JSON);
    const map = airRequests();
    const item = map[id];
    if (!item) { sendJSON(res, 404, { error: 'no request' }); return; }
    const target = item.to || device.id;
    if (target !== String(body.deviceId || '')) {
      sendJSON(res, 403, { error: 'not yours' });
      return;
    }
    item.reply = {
      accept: !!body.accept,
      at: Date.now(),
      manifest: Array.isArray(body.manifest) ? body.manifest : [],
    };
    saveAirRequests(map);
    sendJSON(res, 200, { ok: true, request: { ...item, id, to: target } });
    return;
  }

  const cancelMatch = pathname.match(/^\/api\/air\/request\/([A-Za-z0-9_-]{6,32})$/);
  if (cancelMatch && req.method === 'DELETE') {
    const id = cancelMatch[1];
    const map = airRequests();
    const item = map[id];
    if (item) {
      const who = String(url.searchParams.get('deviceId') || '');
      if (item.from.id === who || (item.to || device.id) === who) {
        delete map[id];
        saveAirRequests(map);
      }
    }
    sendJSON(res, 200, { ok: true });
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
    sendJSON(res, 200, { ok: true, app: 'manbox', version: 2, time: Date.now() });
    return;
  }

  if (pathname.startsWith('/api/air/')) {
    try {
      await handleAir(req, res, pathname, url);
    } catch (error) {
      if (!res.headersSent) sendJSON(res, 400, { error: error.message });
      else res.end();
    }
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
      const lan = lanAddresses();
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
