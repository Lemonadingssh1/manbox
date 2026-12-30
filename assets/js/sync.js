/* 局域网同步：搜索设备 → 发送 / 接收 / 完全同步。不用账号，也没有同步码 */
import { $, $$, esc, toast, fmtBytes, blobToDataURL } from './ui.js';
import {
  listComics, listAllComics, getComic, putComic, getPage, putPage, deletePage, clearComicCaches,
  getTrPage, putTrPage, countTrPages,
  getColorPage, putColorPage, countColorPages,
} from './db.js';
import { prefs, savePrefs } from './prefs.js';
import { t, tf, currentLang } from './i18n.js';
import { shelfOrder, BLANK_IMG } from './library.js';
import { displayTitle } from './titles.js';
import { verifyPrivacyPassword } from './privacy.js';

const PORT = 8123;

const isDesktop = () => !!window.manbox;
const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

const S = {
  mode: 'send',
  me: { id: '', name: '', kind: 'phone' },
  base: '',
  hostId: '',
  hostLan: [],
  hubName: '',
  devices: [],
  hiddenPeers: new Set(),
  picked: new Set(),
  books: [],
  pickedBooks: new Set(),
  inbox: [],
  incoming: [],
  outgoing: [],
  scanning: false,
  busy: false,
  withPages: true,
  withTr: true,
  withColor: true,
  withPrivate: false,
  infoOnly: false,
  peerLibs: new Map(),
  // 发送前查重：对方已有的书、可以在对方那边更新的书
  peerHave: new Set(),
  peerUpd: new Map(),
  scanState: 'idle',
  scanSeq: 0,
  bookView: 'list',
  longPressAt: 0,
  coverSrc: new Map(),
  optBackup: {},
  libAt: 0,
  libSig: '',
  autoImport: new Set(),
  expect: new Map(),      // deviceId → { requestId, want }
  watch: new Map(),       // deviceId → base：对方的服务也要看一眼（两台电脑互传时用）
  handled: new Set(),     // 已经处理过的回复
  importing: new Set(),
  tasks: new Map(),
  logs: [],
  timer: 0,
  deviceSig: '',
  subnetTouched: false,
  me: null,
};

/* ---------- 基础工具 ---------- */
let wakeLock = null;

async function holdWake() {
  if (wakeLock || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } catch (e) {
    wakeLock = null;
  }
}

function releaseWake() {
  if (!wakeLock) return;
  try { wakeLock.release(); } catch (e) { /* 已经释放 */ }
  wakeLock = null;
}

function syncWake() {
  const running = S.busy || S.importing.size > 0
    || [...S.tasks.values()].some((task) => task.state === 'run' || task.state === 'wait');
  if (running) holdWake();
  else releaseWake();
}

function timeout(ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
}

async function getJSON(url, ms = 4000) {
  const gate = timeout(ms);
  try {
    const res = await fetch(url, { signal: gate.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    gate.clear();
  }
}

async function postJSON(url, body, ms = 8000) {
  const gate = timeout(ms);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: gate.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    gate.clear();
  }
}

async function putBlob(url, blob) {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: blob,
  });
  return res.ok;
}

async function getBlob(url) {
  try {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) return null;
    return await res.blob();
  } catch (e) {
    return null;
  }
}

async function hello(base) {
  const body = await getJSON(`${base}/api/air/hello`, 1500);
  return body && body.app === 'manbox' ? body : null;
}

function hostOf(url) {
  try {
    const host = new URL(url).hostname;
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ? host : '';
  } catch (e) {
    return '';
  }
}

/* 设备类型：iPadOS 会把自己伪装成 Macintosh，靠触摸点判断；
   安卓平板则看 UA 里有没有 Mobile。 */
function deviceKind() {
  if (isDesktop()) return 'desktop';
  const ua = navigator.userAgent || '';
  const touch = (navigator.maxTouchPoints || 0) > 1;
  // 普通浏览器开在电脑上：宽屏且没有触摸，算电脑
  if (!isNative() && !touch && (window.screen?.width || 0) >= 900) return 'desktop';
  const ipad = /iPad/.test(ua) || (/Macintosh/.test(ua) && touch);
  const androidTablet = /Android/i.test(ua) && !/Mobile/i.test(ua);
  const shortSide = Math.min(window.screen?.width || 0, window.screen?.height || 0);
  if (ipad || androidTablet || (isNative() && shortSide >= 600) || (shortSide >= 700 && touch)) return 'tablet';
  return 'phone';
}

function localIdentity() {
  const kind = deviceKind();
  const hostname = String(window.manbox?.hostname || '').trim();
  const label = kind === 'desktop'
    ? t('sync.computer')
    : kind === 'tablet' ? t('sync.tablet') : (isNative() ? t('sync.phone') : t('sync.browser'));
  try {
    const saved = JSON.parse(localStorage.getItem('manbox:lan-device') || 'null');
    if (saved && saved.id) {
      // 设备类型判断改过之后，名字里旧的「手机」要跟着换成「平板」
      if (saved.kind !== kind) {
        saved.kind = kind;
        saved.name = `${label}-${saved.id.slice(-4).toUpperCase()}`;
        localStorage.setItem('manbox:lan-device', JSON.stringify(saved));
      }
      // 桌面版直接用系统电脑名，不再把自己叫成「浏览器」
      if (kind === 'desktop' && hostname && saved.name !== hostname) {
        saved.name = hostname;
        localStorage.setItem('manbox:lan-device', JSON.stringify(saved));
      }
      return saved;
    }
  } catch (e) { /* 忽略 */ }
  const id = `d${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
  const name = kind === 'desktop' && hostname ? hostname : `${label}-${id.slice(-4).toUpperCase()}`;
  const device = { id, kind, name };
  try { localStorage.setItem('manbox:lan-device', JSON.stringify(device)); } catch (e) { /* 忽略 */ }
  return device;
}

/* 桌面版自带同步服务：本机身份必须和服务端一致，否则列表里会出现
   「浏览器-xxxx」和电脑名两台设备，看起来像电脑被改了个名字。 */
function adoptHostIdentity() {
  if (!isDesktop() || !S.hostId) return;
  const name = S.hubName || S.me?.name || t('sync.computer');
  S.me = { id: S.hostId, name, kind: 'desktop' };
  S.devices = S.devices.filter((d) => d.id !== S.hostId);
  S.picked.delete(S.hostId);
}

/* ---------- 日志 ---------- */
function log(line) {
  const time = new Date().toLocaleTimeString(currentLang() === 'en' ? 'en-GB' : 'zh-CN', { hour12: false });
  S.logs.push(`[${time}] ${line}`);
  if (S.logs.length > 60) S.logs.shift();
  const box = $('#lan-log');
  if (box) {
    box.textContent = S.logs.join('\n');
    box.scrollTop = box.scrollHeight;
  }
}

/* ---------- 并发池：254 个地址一起探，快很多 ---------- */
async function pool(items, limit, worker) {
  const queue = [...items];
  const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      try {
        await worker(item);
      } catch (e) { /* 单个失败不影响整体 */ }
    }
  });
  await Promise.all(runners);
}

/* ---------- 身份与连接 ---------- */
async function identify() {
  const local = localIdentity();
  if (!isDesktop()) {
    return { id: local.id, name: local.name, kind: deviceKind() };
  }
  try {
    const body = await hello(`http://127.0.0.1:${PORT}`);
    if (body) {
      S.base = `http://127.0.0.1:${PORT}`;
      S.hostId = body.deviceId;
      S.hostLan = Array.isArray(body.lan) ? body.lan : [];
      S.hubName = body.deviceName || t('sync.computer');
      return { id: body.deviceId, name: body.deviceName || t('sync.computer'), kind: 'desktop' };
    }
  } catch (e) { /* 服务还没起来 */ }
  return { id: local.id, name: local.name, kind: 'desktop' };
}

async function resolveBase() {
  if (isDesktop()) return `http://127.0.0.1:${PORT}`;
  if (!isNative() && /^https?:$/.test(location.protocol) && !/^localhost$/.test(location.hostname)) {
    return location.origin.replace(/\/+$/, '');
  }
  return (prefs().lanHost || '').trim().replace(/\/+$/, '');
}

async function tryConnect(base, { quiet = false } = {}) {
  try {
    const body = await hello(base);
    if (!body) throw new Error(t('sync.noService'));
    S.base = base;
    S.hostId = body.deviceId;
    S.hostLan = Array.isArray(body.lan) ? body.lan : [];
    S.hubName = body.deviceName || t('sync.computer');
    // 服务端在这台电脑上，它的局域网地址就是最靠谱的网段
    const lanIp = S.hostLan.find((ip) => !ip.startsWith('127.'));
    const baseHost = hostOf(base);
    const subnet = (lanIp || (/^127\./.test(baseHost) ? '' : baseHost)).split('.').slice(0, 3).join('.');
    const patch = { lanHost: base };
    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(subnet)) patch.lanSubnet = subnet;
    await savePrefs(patch);
    adoptHostIdentity();
    ensureHubDevice();
    renderDevices(true);
    setHub(true);
    await refresh(false);
    if (!quiet) toast(tf('sync.connected', { name: S.hubName }));
    return true;
  } catch (e) {
    if (!quiet) toast(tf('sync.connectFail', { base, msg: e.message }), 4200);
    return false;
  }
}

function ensureHubDevice() {
  if (!S.base || !S.hostId || S.hostId === S.me?.id) return;
  if (S.devices.some((d) => d.id === S.hostId)) return;
  S.devices.push({
    id: S.hostId,
    name: S.hubName || t('sync.computer'),
    kind: 'desktop',
    ip: hostOf(S.base),
    base: S.base,
    online: true,
    source: 'hub',
  });
}

/* ---------- 设备列表 ---------- */
/* 联系过的设备存在 localStorage：升级 / 重启后仍然在列表里，只是显示为离线 */
const KNOWN_KEY = 'manbox:lan-known';
function myDeviceId() {
  return (S.me && S.me.id) || localIdentity().id;
}
function loadKnownDevices() {
  try {
    const meId = myDeviceId();
    const list = JSON.parse(localStorage.getItem(KNOWN_KEY) || '[]');
    (Array.isArray(list) ? list : []).forEach((d) => {
      if (!d || !d.id || d.id === meId) return;
      if (S.devices.some((x) => x.id === d.id)) return;
      S.devices.push({ id: d.id, name: d.name || t('sync.device'), kind: d.kind || 'phone', ip: d.ip || '', online: false, source: 'known' });
    });
  } catch (e) { /* 忽略 */ }
}
function saveKnownDevices() {
  try {
    const meId = myDeviceId();
    const list = S.devices
      .filter((d) => d.id !== meId && d.id !== S.hostId && !S.hiddenPeers.has(d.id))
      .map((d) => ({ id: d.id, name: d.name, kind: d.kind, ip: d.ip || '' }));
    localStorage.setItem(KNOWN_KEY, JSON.stringify(list.slice(0, 20)));
  } catch (e) { /* 忽略 */ }
}

function deviceById(id) {
  return S.devices.find((d) => d.id === id) || null;
}

function selectedDevices() {
  return S.devices.filter((d) => d.id !== S.me?.id && S.picked.has(d.id));
}

function mergePeer(peer) {
  if (!peer || peer.id === S.me?.id || S.hiddenPeers.has(peer.id)) return;
  const old = deviceById(peer.id);
  if (old) {
    old.name = peer.name || old.name;
    old.kind = peer.kind || old.kind;
    old.online = true;
    old.source = old.source === 'hub' ? 'hub' : 'peer';
    return;
  }
  S.devices.push({
    id: peer.id,
    name: peer.name || t('sync.device'),
    kind: peer.kind || 'phone',
    base: S.base,
    online: true,
    source: 'peer',
  });
  saveKnownDevices();
}

function mergeFound(found) {
  found.forEach((item) => {
    if (S.hiddenPeers.has(item.id)) return;
    const old = deviceById(item.id);
    if (old) {
      Object.assign(old, item, { online: true });
      return;
    }
    S.devices.push({ ...item, online: true });
  });
  saveKnownDevices();
}

function renderDevices(force = false) {
  const list = $('#lan-devices');
  if (!list) return;
  const sig = [
    S.devices.map((d) => `${d.id}:${d.name}:${d.online}:${d.kind}`).join('|'),
    [...S.picked].join(','),
  ].join('#');
  if (!force && sig === S.deviceSig) return;
  S.deviceSig = sig;

  list.innerHTML = '';
  const others = S.devices.filter((d) => d.id !== S.me?.id);
  if (!others.length) {
    const empty = document.createElement('p');
    empty.className = 'lan-empty';
    empty.textContent = t('sync.noDevices');
    list.appendChild(empty);
    updateTaskPanel();
    return;
  }
  others.forEach((dev) => {
    const row = document.createElement('div');
    const offline = !dev.online;
    row.className = `lan-device${S.picked.has(dev.id) ? ' is-on' : ''}${offline ? ' is-off' : ''}`;
    row.innerHTML = `
      <input type="checkbox" ${S.picked.has(dev.id) ? 'checked' : ''}${offline ? ' disabled' : ''} />
      <span class="lan-device-ic">${dev.kind === 'desktop'
        ? '<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="4.5" width="18" height="12" rx="1.8" stroke="currentColor" stroke-width="1.5"/><path d="M8.5 20h7M12 16.5V20" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
        : dev.kind === 'tablet'
          ? '<svg viewBox="0 0 24 24" fill="none"><rect x="4" y="3.2" width="16" height="17.6" rx="2.2" stroke="currentColor" stroke-width="1.5"/><path d="M10.6 18.2h2.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
          : '<svg viewBox="0 0 24 24" fill="none"><rect x="7" y="2.6" width="10" height="18.8" rx="2.4" stroke="currentColor" stroke-width="1.5"/><path d="M11 18.6h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'}</span>
      <span class="lan-device-txt"><b></b><i></i></span>
      <span class="lan-device-tag"></span>`;
    row.querySelector('b').textContent = dev.name;
    const meta = [];
    meta.push(dev.kind === 'desktop' ? t('sync.computer') : dev.kind === 'tablet' ? t('sync.tablet') : t('sync.phone'));
    if (dev.ip) meta.push(dev.ip);
    if (dev.source === 'peer' && dev.online) meta.push(t('sync.justNow'));
    row.querySelector('i').textContent = meta.join(' · ');
    const tag = row.querySelector('.lan-device-tag');
    tag.textContent = dev.online ? t('sync.online') : t('sync.offline');
    tag.classList.toggle('is-off', !dev.online);
    const box = row.querySelector('input');
    box.addEventListener('change', () => {
      if (box.checked) S.picked.add(dev.id);
      else S.picked.delete(dev.id);
      row.classList.toggle('is-on', box.checked);
      S.deviceSig = '';
      updateTaskPanel();
      if (S.infoOnly) detectPeerLibs();
      if (S.mode === 'send') scheduleScanDup();
    });
    // 点行切换勾选；点删除按钮只删这条记录
    row.addEventListener('click', (e) => {
      if (e.target.closest('.lan-device-del') || e.target.closest('input')) return;
      if (offline) return;
      box.checked = !box.checked;
      box.dispatchEvent(new Event('change'));
    });
    // 在线设备也能从列表里删掉，删完这次搜索期间不再自动冒出来
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'lan-device-del';
    del.title = t('sync.forgetDevice');
    del.setAttribute('aria-label', t('sync.forgetDevice'));
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none"><path d="M6.4 6.4l11.2 11.2M17.6 6.4 6.4 17.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    del.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      forgetDevice(dev.id);
    });
    row.appendChild(del);
    list.appendChild(row);
  });
  updateTaskPanel();
}

/* 从「联系过的设备」里删掉一条；在线设备下次搜索还会回来 */
function forgetDevice(id) {
  S.hiddenPeers.add(id);
  S.devices = S.devices.filter((d) => d.id !== id);
  S.picked.delete(id);
  S.peerLibs.delete(id);
  S.deviceSig = '';
  saveKnownDevices();
  renderDevices(true);
  radarBlips(S.devices);
  toast(t('sync.deviceRemoved'), 3200);
  if (S.infoOnly) detectPeerLibs();
  if (S.mode === 'send') scheduleScanDup();
}

/* ---------- 资料同步：先看对方书架上有什么 ---------- */
function compactLibrary() {
  return S.books.map((c) => ({
    id: c.id,
    title: c.title || '',
    seriesId: c.seriesId || '',
    seriesTitle: c.seriesTitle || '',
    volumeNo: c.volumeNo || 0,
    pageCount: c.pageCount || 0,
  }));
}

/* 把自己的书架目录报给服务端，别人开资料同步时能先看到 */
async function publishLibrary() {
  if (!S.base || !S.me || !S.books.length) return;
  const lib = compactLibrary();
  const sig = `${lib.length}|${lib.slice(0, 3).map((x) => x.id).join(',')}|${lib.reduce((s, x) => s + x.pageCount, 0)}`;
  if (sig === S.libSig) return;
  S.libSig = sig;
  try {
    await postJSON(`${S.base}/api/air/lib`, { deviceId: S.me.id, lib }, 8000);
  } catch (e) { /* 对方还是旧版本时忽略 */ }
}

function peerHasBook(lib, book) {
  return (lib || []).some((p) => {
    if (!p) return false;
    if (p.id && p.id === book.id) return true;
    if (book.seriesId && p.seriesId === book.seriesId && Number(p.volumeNo) === Number(book.volumeNo || 0)) return true;
    return String(p.title || '').trim() === String(book.title || '').trim()
      && Number(p.pageCount) === Number(book.pageCount || 0);
  });
}

/* ---------- 发送前查重 ---------- */
function sameBook(p, b) {
  if (!p) return false;
  if (p.id && p.id === b.id) return true;
  if (b.seriesId && p.seriesId === b.seriesId && Number(p.volumeNo) === Number(b.volumeNo || 0)) return true;
  return String(p.title || '').trim() === String(b.title || '').trim()
    && Number(p.pageCount) === Number(b.pageCount || 0);
}

let scanTimer = 0;
function scheduleScanDup() {
  clearTimeout(scanTimer);
  scanTimer = setTimeout(() => { scanPeerDup().catch(() => {}); }, 450);
}

function paintDedupBtn() {
  const btn = $('#lan-dedup');
  if (!btn) return;
  btn.classList.toggle('is-busy', S.scanState === 'scanning');
  const label = btn.querySelector('span');
  if (label) label.textContent = S.scanState === 'done' ? t('sync.recheck') : t('sync.scanDup');
}

function renderDupNote() {
  const note = $('#lan-dedup-note');
  if (!note) return;
  if (S.scanState === 'scanning') {
    note.textContent = t('sync.scanning');
    return;
  }
  if (S.scanState === 'fail') {
    note.textContent = t('sync.scanFail');
    return;
  }
  if (S.scanState === 'done') {
    const have = S.peerHave.size;
    const upd = S.peerUpd.size;
    if (!have && !upd) { note.textContent = t('sync.scanNone'); return; }
    const parts = [];
    if (have) parts.push(tf('sync.scanDone', { n: have }));
    if (upd) parts.push(tf('sync.scanUpd', { n: upd }));
    note.textContent = parts.join(' · ');
    return;
  }
  note.textContent = '';
}

/* 读取所选设备已经报给服务端的书架目录，标出对方已有的书并自动取消勾选 */
async function scanPeerDup() {
  if (S.mode !== 'send') return;
  const devs = selectedDevices();
  const seq = ++S.scanSeq;
  if (!devs.length) {
    S.scanState = 'idle';
    S.peerHave = new Set();
    S.peerUpd = new Map();
    renderDupNote();
    paintDedupBtn();
    renderBooks();
    return;
  }
  S.scanState = 'scanning';
  renderDupNote();
  paintDedupBtn();
  const libs = [];
  await Promise.all(devs.map(async (dev) => {
    const base = dev.base || S.base;
    if (!base) return;
    try {
      const r = await getJSON(`${base}/api/air/lib?deviceId=${encodeURIComponent(dev.id)}`, 4000);
      if (r && Array.isArray(r.lib)) libs.push(r.lib);
    } catch (e) { /* 对方还没上报过书架 */ }
  }));
  if (seq !== S.scanSeq || S.mode !== 'send') return;
  const have = new Set();
  const upd = new Map();
  if (libs.length) {
    const picked = new Set(S.pickedBooks);
    S.books.forEach((b) => {
      const hits = libs.map((lib) => lib.find((p) => sameBook(p, b))).filter(Boolean);
      if (!hits.length) return;
      const pages = Math.max(...hits.map((p) => Number(p.pageCount) || 0));
      if (pages >= (b.pageCount || 0)) {
        have.add(b.id);
        picked.delete(b.id);
      } else {
        upd.set(b.id, pages);
      }
    });
    S.pickedBooks = picked;
  }
  S.peerHave = have;
  S.peerUpd = upd;
  S.scanState = libs.length ? 'done' : 'fail';
  renderBooks();
  renderDupNote();
  paintDedupBtn();
}

let infoToken = 0;
async function detectPeerLibs() {
  if (!S.infoOnly) return;
  const note = $('#lan-info-note');
  const devs = selectedDevices();
  const token = ++infoToken;
  S.peerLibs = new Map();
  if (!devs.length) {
    if (note) note.textContent = t('sync.infoNeedDevice');
    return;
  }
  if (note) note.textContent = t('sync.infoDetecting');
  await Promise.all(devs.map(async (dev) => {
    const base = dev.base || S.base;
    if (!base) { S.peerLibs.set(dev.id, null); return; }
    try {
      const r = await getJSON(`${base}/api/air/lib?deviceId=${encodeURIComponent(dev.id)}`, 3500);
      S.peerLibs.set(dev.id, r && Array.isArray(r.lib) ? r.lib : null);
    } catch (e) {
      S.peerLibs.set(dev.id, null);
    }
  }));
  if (token !== infoToken || !S.infoOnly) return;
  const ready = devs.filter((d) => Array.isArray(S.peerLibs.get(d.id)));
  if (!ready.length) {
    if (note) note.textContent = t('sync.infoNoLib');
    return;
  }
  const books = S.books.filter((c) => S.pickedBooks.has(c.id));
  const matched = books.filter((b) => ready.some((d) => peerHasBook(S.peerLibs.get(d.id), b)));
  const total = ready.reduce((sum, d) => sum + S.peerLibs.get(d.id).length, 0);
  if (note) note.textContent = tf('sync.infoDetected', { total, matched: matched.length, picked: books.length });
}

/* 资料同步开关：其它传输选项跟着变灰，并且先去问对方有什么书 */
function setInfoOnly(on) {
  S.infoOnly = !!on;
  ['lan-with-pages', 'lan-with-tr', 'lan-with-color'].forEach((id) => {
    const box = document.getElementById(id);
    if (!box) return;
    const row = box.closest('.row');
    if (on) {
      if (!box.disabled) S.optBackup[id] = box.checked;
      box.checked = false;
      box.disabled = true;
      if (row) row.classList.add('is-disabled');
    } else {
      box.disabled = false;
      if (row) row.classList.remove('is-disabled');
      if (id in S.optBackup) box.checked = S.optBackup[id];
    }
  });
  const note = $('#lan-info-note');
  if (on) detectPeerLibs();
  else if (note) note.textContent = '';
}

/* ---------- 雷达 ---------- */
function setRadar(state, label) {
  const radar = $('#lan-radar');
  if (radar) radar.dataset.state = state;
  const text = $('#lan-radar-label');
  if (text) text.textContent = label;
}

function clearBlips() {
  const box = $('#lan-radar-blips');
  if (box) box.innerHTML = '';
}

function radarBlips(devices) {
  const box = $('#lan-radar-blips');
  if (!box) return;
  box.innerHTML = '';
  const show = devices.slice(0, 8);
  show.forEach((dev, i) => {
    const spread = show.length === 1 ? 0 : 150 / (show.length - 1);
    const angle = (-75 + i * spread) * (Math.PI / 180);
    const radius = 27 + (i % 3) * 8;
    const dot = document.createElement('i');
    dot.style.left = `${50 + Math.cos(angle) * radius}%`;
    dot.style.top = `${50 + Math.sin(angle) * radius}%`;
    dot.style.animationDelay = `${i * 60}ms`;
    dot.title = dev.name;
    box.appendChild(dot);
  });
}

/* ---------- 搜索 ---------- */
/* 手机 / 平板 / 浏览器拿不到网卡列表，用 WebRTC 的本机候选地址推网段 */
let localSubnetPromise = null;
function detectLocalSubnet() {
  if (localSubnetPromise) return localSubnetPromise;
  localSubnetPromise = new Promise((resolve) => {
    if (typeof RTCPeerConnection !== 'function') { localSubnetPromise = null; resolve(''); return; }
    let pc;
    try {
      pc = new RTCPeerConnection({ iceServers: [] });
    } catch (e) {
      localSubnetPromise = null;
      resolve('');
      return;
    }
    const ips = new Set();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try { pc.close(); } catch (e) { /* 忽略 */ }
      const list = [...ips];
      const priv = list.find((ip) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip));
      const pick = priv || list[0] || '';
      if (!pick) localSubnetPromise = null;
      resolve(pick ? pick.split('.').slice(0, 3).join('.') : '');
    };
    pc.onicecandidate = (e) => {
      const c = e.candidate && e.candidate.candidate;
      if (!c) { finish(); return; }
      const m = c.match(/(\d{1,3}(?:\.\d{1,3}){3})/);
      if (m && !/^(0\.|127\.)/.test(m[1])) ips.add(m[1]);
    };
    try { pc.createDataChannel('manbox'); } catch (e) { /* 忽略 */ }
    pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => finish());
    setTimeout(finish, 1600);
  });
  return localSubnetPromise;
}

async function resolveSubnet() {
  const input = $('#lan-subnet');
  const raw = (input && input.value ? input.value : '').trim();
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(raw) && !raw.startsWith('127.')) return raw;
  // 手机 / 平板 / 浏览器：先按当前 Wi-Fi 的真实地址推网段，换网也不会用旧值
  if (!isDesktop()) {
    const local = await detectLocalSubnet();
    if (local) {
      if (prefs().lanSubnet !== local) savePrefs({ lanSubnet: local }).catch(() => {});
      return local;
    }
  }
  const saved = (prefs().lanSubnet || '').trim();
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(saved) && !saved.startsWith('127.')) return saved;
  // 服务端知道自己电脑的局域网地址，用它推网段最准
  const hostLan = (S.hostLan || []).find((ip) => !ip.startsWith('127.'));
  if (hostLan) return hostLan.split('.').slice(0, 3).join('.');
  if (isDesktop() && window.manbox && window.manbox.syncInfo) {
    try {
      const info = await window.manbox.syncInfo();
      const ip = (info.lan || []).find((item) => !item.startsWith('127.'));
      if (ip) return ip.split('.').slice(0, 3).join('.');
    } catch (e) { /* 忽略 */ }
  }
  const host = hostOf(S.base || prefs().lanHost || '');
  if (host && !host.startsWith('127.')) return host.split('.').slice(0, 3).join('.');
  const local = await detectLocalSubnet();
  if (local) {
    if (prefs().lanSubnet !== local) savePrefs({ lanSubnet: local }).catch(() => {});
    return local;
  }
  return '';
}

async function primeSubnet() {
  const input = $('#lan-subnet');
  if (!input) return;
  const subnet = await resolveSubnet();
  if (subnet) {
    const current = (input.value || '').trim();
    if (!S.subnetTouched && (!current || /^127\./.test(current))) input.value = subnet;
    if (prefs().lanSubnet !== subnet) savePrefs({ lanSubnet: subnet }).catch(() => {});
  }
  const hint = $('#lan-scan-hint');
  if (hint && subnet && !S.base) hint.textContent = tf('sync.autoSubnet', { subnet: `${subnet}.x` });
}

/* 完全不知道网段时（典型是 iPad），先扫常见网段的几个常见地址，命中就自动填上 */
const COMMON_SUBNETS = ['192.168.1', '192.168.0', '192.168.31', '192.168.2', '192.168.3', '10.0.0', '10.0.1', '172.20.10'];
async function quickSubnetGuess() {
  const hosts = [1, 2, 3, 10, 20, 50, 100, 101, 102, 200, 254];
  let hit = '';
  const targets = [];
  COMMON_SUBNETS.forEach((s) => hosts.forEach((h) => targets.push(`${s}.${h}`)));
  await pool(targets, 40, async (ip) => {
    if (hit) return;
    const body = await hello(`http://${ip}:${PORT}`).catch(() => null);
    if (body && body.deviceId !== S.me?.id) hit = ip.split('.').slice(0, 3).join('.');
  });
  return hit;
}

async function scan() {
  if (S.scanning || S.busy) return;
  let subnet = await resolveSubnet();
  if (!subnet) {
    setRadar('scanning', t('sync.guessSubnet'));
    subnet = await quickSubnetGuess();
  }
  if (!subnet) {
    toast(t('sync.needSubnet'), 4200);
    const input = $('#lan-subnet');
    if (input) input.focus();
    return;
  }
  const input = $('#lan-subnet');
  if (input && !input.value) input.value = subnet;
  await savePrefs({ lanSubnet: subnet });

  S.scanning = true;
  S.hiddenPeers.clear();
  const btn = $('#lan-scan');
  if (btn) btn.disabled = true;
  clearBlips();
  setRadar('scanning', t('sync.scanning'));
  log(tf('sync.searchLog', { range: `${subnet}.1-254` }));

  const found = [];
  const paint = () => {
    radarBlips(found);
    renderDevices(true);
  };

  // 上次连过的电脑先探一下，动画刚开就有结果
  if (S.base) {
    const body = await hello(S.base).catch(() => null);
    if (body && body.deviceId !== S.me.id) {
      found.push({
        id: body.deviceId,
        name: body.deviceName || S.hubName || t('sync.computer'),
        kind: 'desktop',
        ip: hostOf(S.base),
        base: S.base,
        source: 'hub',
      });
      paint();
    }
  }

  const hosts = [];
  for (let i = 1; i <= 254; i++) hosts.push(`${subnet}.${i}`);
  await pool(hosts, 40, async (ip) => {
    const base = `http://${ip}:${PORT}`;
    if (S.base && base === S.base) return;
    const body = await hello(base).catch(() => null);
    if (!body || body.deviceId === S.me.id) return;
    if (found.some((d) => d.id === body.deviceId)) return;
    found.push({
      id: body.deviceId,
      name: body.deviceName || ip,
      kind: 'desktop',
      ip,
      base,
      source: 'scan',
    });
    paint();
  });

  // 电脑端：手机不跑服务，靠 beacon 报到，这里把它们并进来
  if (isDesktop() && S.base) {
    const snap = await getJSON(`${S.base}/api/air/peers?deviceId=${encodeURIComponent(S.me.id)}`, 4000).catch(() => null);
    (snap && snap.peers ? snap.peers : []).forEach((peer) => {
      if (peer.id === S.me.id || found.some((d) => d.id === peer.id)) return;
      found.push({
        id: peer.id,
        name: peer.name,
        kind: peer.kind || 'phone',
        base: S.base,
        source: 'peer',
      });
    });
  }

  S.scanning = false;
  if (btn) btn.disabled = false;
  mergeFound(found);
  found.forEach((item) => S.picked.add(item.id));
  S.devices = S.devices.filter((d) => d.id !== S.me.id);
  renderDevices(true);
  if (S.infoOnly) detectPeerLibs();
  radarBlips(S.devices);
  setRadar(S.devices.length ? 'done' : 'idle', S.devices.length
    ? tf('sync.deviceCount', { n: S.devices.length })
    : t('sync.radarNone'));
  log(S.devices.length ? tf('sync.foundLog', { n: S.devices.length }) : t('sync.noneLog'));
  if (!S.devices.length) toast(t('sync.radarNone'), 3600);

  // 手机第一次搜到电脑：直接连上，之后就能收到对方推过来的包
  if (!isDesktop() && !S.base) {
    const desktop = S.devices.find((d) => d.kind === 'desktop' && d.base);
    if (desktop) {
      S.base = desktop.base;
      S.hostId = desktop.id;
      S.hubName = desktop.name;
      await savePrefs({ lanHost: S.base });
      ensureHubDevice();
      setHub(true, S.hubName);
      refresh(false);
    }
  }
}

/* ---------- 轮询：收件箱、同步请求 ---------- */
let refreshing = false;
async function refresh(quiet = true) {
  if (refreshing || !S.base || !S.me.id) return;
  refreshing = true;
  try {
    const snap = isDesktop()
      ? await getJSON(`${S.base}/api/air/peers?deviceId=${encodeURIComponent(S.me.id)}`, 5000)
      : await postJSON(`${S.base}/api/air/beacon`, (() => {
        const body = { deviceId: S.me.id, name: S.me.name, kind: S.me.kind };
        // 手机顺带把书架目录报上去，别人开资料同步就能先看到
        if (S.books.length && Date.now() - S.libAt > 15000) {
          body.lib = compactLibrary();
          S.libAt = Date.now();
        }
        return body;
      })());
    const extra = await watchSnapshots();
    if (extra.packets.length) snap.inbox = dedupe([...(snap.inbox || []), ...extra.packets]);
    if (extra.outgoing.length) snap.outgoing = dedupe([...(snap.outgoing || []), ...extra.outgoing]);
    applySnapshot(snap);
  } catch (e) {
    if (!quiet) log(`! ${e.message}`);
    setHub(false);
  } finally {
    refreshing = false;
  }
}

function dedupe(list) {
  const seen = new Set();
  const out = [];
  list.forEach((item) => {
    if (!item || seen.has(item.id)) return;
    seen.add(item.id);
    out.push(item);
  });
  return out;
}

/* 对方也是电脑时，它的服务不在我的轮询范围里，单独看一眼 */
async function watchSnapshots() {
  const packets = [];
  const outgoing = [];
  for (const [deviceId, base] of [...S.watch]) {
    if (!base || base === S.base) continue;
    try {
      const inbox = await getJSON(`${base}/api/air/inbox?deviceId=${encodeURIComponent(S.me.id)}`, 3500);
      (inbox.packets || []).forEach((p) => packets.push({ ...p, _base: base }));
      const reqs = await getJSON(`${base}/api/air/requests?deviceId=${encodeURIComponent(S.me.id)}`, 3500);
      (reqs.outgoing || []).forEach((r) => outgoing.push(r));
    } catch (e) { /* 对方关了就算了 */ }
  }
  return { packets, outgoing };
}

function applySnapshot(snap) {
  if (!snap || snap.app !== 'manbox') return;
  setHub(true, snap.host ? snap.host.name : '');
  if (snap.host && snap.host.id) S.hostId = snap.host.id;
  adoptHostIdentity();
  S.inbox = Array.isArray(snap.inbox) ? snap.inbox : [];
  S.incoming = (Array.isArray(snap.incoming) ? snap.incoming : []).filter((r) => !r.reply);
  S.outgoing = Array.isArray(snap.outgoing) ? snap.outgoing : [];

  if (isDesktop()) {
    const online = new Set((snap.peers || []).map((p) => p.id));
    S.devices.forEach((d) => {
      if (d.source === 'peer') d.online = online.has(d.id);
    });
    (snap.peers || []).forEach(mergePeer);
    ensureHubDevice();
    renderDevices();
    if (S.devices.length) radarBlips(S.devices);
  }

  renderInbox();
  renderRequests();
  updateNavDot();
  advanceOutgoing();
  consumeInbox();
}

function updateNavDot() {
  const dot = $('#nav-sync-dot');
  if (dot) dot.hidden = !(S.inbox.length || S.incoming.length);
}

function setHub(ok, name) {
  const el = $('#lan-hub');
  if (!el) return;
  el.dataset.on = ok ? '1' : '0';
  if (ok) el.textContent = tf('sync.hubOn', { name: name ? ` ${name}` : '' });
  else el.textContent = isDesktop() ? t('sync.hubDown') : t('sync.hubNone');
}

/* ---------- 收件箱 ---------- */
let inboxSig = '';
function renderInbox(force = false) {
  const card = $('#lan-inbox-card');
  const list = $('#lan-inbox');
  if (!card || !list) return;
  const sig = S.inbox.map((p) => `${p.id}:${p.from.id}`).join('|');
  if (!force && sig === inboxSig) return;
  inboxSig = sig;
  card.hidden = !S.inbox.length;
  const count = $('#lan-inbox-count');
  if (count) count.textContent = S.inbox.length ? String(S.inbox.length) : '';
  list.innerHTML = '';
  S.inbox.forEach((packet) => {
    const pages = packet.comics.reduce((sum, c) => sum + (c.pages || 0), 0);
    const row = document.createElement('div');
    row.className = 'lan-packet';
    row.innerHTML = `
      <span class="lan-packet-ic"><svg viewBox="0 0 24 24" fill="none"><path d="M12 4v11m0 0 3.6-3.6M12 15l-3.6-3.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><path d="M4.6 16.4V19a1.4 1.4 0 0 0 1.4 1.4h12a1.4 1.4 0 0 0 1.4-1.4v-2.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg></span>
      <span class="lan-packet-txt"><b></b><i></i></span>
      <span class="lan-packet-act">
        <button class="btn sm" type="button" data-ignore>${t('sync.ignore')}</button>
        <button class="btn sm accent" type="button" data-import>${t('sync.import')}</button>
      </span>`;
    row.querySelector('b').textContent = tf('sync.fromPacket', { name: packet.from.name, n: packet.comics.length });
    row.querySelector('i').textContent = tf('sync.packetMeta', {
      pages,
      time: new Date(packet.at).toLocaleTimeString(currentLang() === 'en' ? 'en-GB' : 'zh-CN', { hour: '2-digit', minute: '2-digit' }),
    });
    row.querySelector('[data-ignore]').addEventListener('click', async () => {
      row.style.opacity = '.45';
      await fetch(`${packet._base || S.base}/api/air/inbox/${packet.id}`, { method: 'DELETE' }).catch(() => {});
      S.inbox = S.inbox.filter((p) => p.id !== packet.id);
      renderInbox();
      updateNavDot();
    });
    row.querySelector('[data-import]').addEventListener('click', async () => {
      const btn = row.querySelector('[data-import]');
      btn.disabled = true;
      btn.textContent = t('sync.importing');
      try {
        await importPacket(packet, `recv:${packet.from.id}`);
        S.inbox = S.inbox.filter((p) => p.id !== packet.id);
        renderInbox();
        updateNavDot();
        await loadBooks();
        toast(tf('sync.imported', { n: packet.comics.length }));
      } catch (e) {
        toast(tf('sync.importFail', { msg: e.message }), 4200);
        btn.disabled = false;
        btn.textContent = t('sync.import');
      }
    });
    list.appendChild(row);
  });
}

let consuming = false;
async function consumeInbox() {
  if (consuming) return;
  const packet = S.inbox.find((p) => S.autoImport.has(p.from.id) && !S.importing.has(p.id));
  if (!packet) return;
  consuming = true;
  S.importing.add(packet.id);
  try {
    await importPacket(packet, `recv:${packet.from.id}`);
    S.autoImport.delete(packet.from.id);
    S.watch.delete(packet.from.id);
    finishExpect(packet.from.id);
    await loadBooks();
    window.dispatchEvent(new CustomEvent('manbox:library-changed'));
  } catch (e) {
    log(tf('sync.logImportFail', { msg: e.message }));
    toast(tf('sync.importFail', { msg: e.message }), 4200);
  } finally {
    S.importing.delete(packet.id);
    consuming = false;
    S.inbox = S.inbox.filter((p) => p.id !== packet.id);
    renderInbox();
    updateNavDot();
    syncWake();
  }
}

/* 同一本书在两台设备上各自导入时 id 不同，用「书名+页数+体积」当身份证查重 */
function bookKey(c) {
  return `${String(c && c.title || '').trim().toLowerCase()}|${(c && c.pageCount) || 0}|${(c && c.bytes) || 0}`;
}

async function importPacket(packet, key) {
  const base = packet._base || S.base;
  // 隐私书架也要参与查重，否则同一本私密漫画会被重复收进来
  const localBooks = await listAllComics();
  const byId = new Map(localBooks.map((c) => [c.id, c]));
  const byKey = new Map(localBooks.map((c) => [bookKey(c), c]));
  const total = packet.comics.reduce(
    (s, c) => s + (c.pageCount || 0) + (c.tr ? c.pageCount || 0 : 0) + (c.color ? c.pageCount || 0 : 0) + (c.hasCover ? 1 : 0),
    0,
  );
  let done = 0;
  let bytes = 0;
  let skipped = 0;
  taskSet(key, { name: packet.from.name, action: t('sync.modeRecv'), state: 'run', done, total, bytes, note: '' });
  try {
    for (const comic of packet.comics) {
      const local = byId.get(comic.id) || byKey.get(bookKey(comic)) || null;
      const sameId = !!local && local.id === comic.id;
      const sameBook = !!local
        && (local.pageCount || 0) === (comic.pageCount || 0)
        && (Number(local.bytes) || 0) === (Number(comic.bytes) || 0);
      const pages = comic.pageCount || 0;
      const oldCount = local ? (local.pageCount || 0) : 0;
      const infoOnly = !!comic.infoOnly;
      const pageTransfer = comic.hasPages !== false;
      // 资料同步：本机没有这本书、也不属于已有系列时整本跳过，绝不新增陌生漫画
      if (infoOnly && !local) {
        const host = comic.seriesId ? localBooks.find((x) => x.seriesId === comic.seriesId) : null;
        if (!host) {
          skipped++;
          done += pages + (comic.tr ? pages : 0) + (comic.color ? pages : 0);
          taskSet(key, { done, bytes });
          continue;
        }
      }
      // 封面单独传，几十 KB，但有它书架才好看；本机已有的封面不用再下
      let cover = null;
      if (comic.hasCover && (infoOnly || !(local && local.cover))) {
        cover = await getBlob(`${base}/api/air/inbox/${packet.id}/cover/${encodeURIComponent(comic.id)}`);
        if (cover) bytes += cover.size;
      }
      done++;
      taskSet(key, { done, bytes });

      const meta = {
        id: comic.id,
        title: comic.title || t('common.untitled'),
        author: comic.author || '',
        tags: comic.tags || [],
        serial: comic.serial || '',
        desc: comic.desc || '',
        publishedAt: comic.publishedAt || '',
        colorize: comic.colorize,
        pageCount: pages,
        createdAt: comic.createdAt || Date.now(),
        updatedAt: comic.updatedAt || Date.now(),
        readAt: comic.readAt || 0,
        lastPage: comic.lastPage || 0,
        progress: comic.progress || 0,
        mode: comic.mode || 'ltr',
        fit: comic.fit || 'contain',
        seriesId: comic.seriesId || '',
        seriesTitle: comic.seriesTitle || '',
        volumeNo: comic.volumeNo || 0,
        multiVolume: !!comic.multiVolume,
        rating: comic.rating || 0,
        private: !!comic.private,
        privateAt: comic.privateAt || 0,
      };

      // 同一个文件、不同 id：说明两台设备各自导入过，直接跳过整本
      if (local && !sameId) {
        skipped++;
        done += pages + (comic.tr ? pages : 0) + (comic.color ? pages : 0);
        taskSet(key, { done, bytes });
        continue;
      }

      if (!local) {
        await putComic({ ...meta, cover, existed: true });
      } else {
        const next = { ...local };
        if (infoOnly) {
          const keepRead = (local.readAt || 0) > (comic.readAt || 0);
          Object.assign(next, meta);
          if (keepRead) {
            next.lastPage = local.lastPage || 0;
            next.progress = local.progress || 0;
            next.readAt = local.readAt;
          }
        } else if ((comic.updatedAt || 0) > (local.updatedAt || 0)) {
          Object.assign(next, meta);
        }
        if ((comic.readAt || 0) > (local.readAt || 0) && !infoOnly) {
          next.lastPage = comic.lastPage || 0;
          next.progress = comic.progress || 0;
          next.readAt = comic.readAt;
        }
        // “最近添加”是这台设备的导入时间：传输只补内容，不拿对方的 createdAt 覆盖，
        // 否则传完一批书，书架会把老书按对方的时间重新排一遍
        next.createdAt = local.createdAt || comic.createdAt || next.createdAt || Date.now();
        if (local.privateAt) next.privateAt = local.privateAt;
        if (cover) next.cover = cover;
        await putComic(next);
      }

      // 内容完全一致（页数、体积都对得上）或发送方没带图片时，不搬页面
      if (sameBook || !pageTransfer) {
        skipped++;
        done += pages + (comic.tr ? pages : 0) + (comic.color ? pages : 0);
        taskSet(key, { done, bytes });
        continue;
      }

      let comicBytes = 0;
      for (let i = 0; i < pages; i++) {
        const blob = await getBlob(`${base}/api/air/inbox/${packet.id}/page/${encodeURIComponent(comic.id)}/${i}`);
        if (blob) {
          await putPage(comic.id, i, blob);
          bytes += blob.size;
          comicBytes += blob.size;
        }
        done++;
        if (done % 2 === 0 || done === total) taskSet(key, { done, bytes });
      }
      // 页数变少 / 页序变了：删掉多余的页，并清空会错位的译图、彩漫与页面比例
      if (local && sameId) {
        for (let i = pages; i < oldCount; i++) await deletePage(comic.id, i).catch(() => {});
        if (!sameBook) {
          await clearComicCaches(comic.id).catch(() => {});
          const cur = await getComic(comic.id);
          if (cur) {
            cur.aspects = {};
            await putComic(cur);
          }
        }
      }
      if (comic.tr) {
        for (let i = 0; i < pages; i++) {
          const blob = await getBlob(`${base}/api/air/inbox/${packet.id}/tr/${encodeURIComponent(comic.id)}/${i}`);
          if (blob) await putTrPage(comic.id, i, blob, { engine: 'lan' });
          done++;
          if (done % 2 === 0 || done === total) taskSet(key, { done, bytes });
        }
      }
      if (comic.color) {
        for (let i = 0; i < pages; i++) {
          const blob = await getBlob(`${base}/api/air/inbox/${packet.id}/color/${encodeURIComponent(comic.id)}/${i}`);
          if (blob) await putColorPage(comic.id, i, blob, { engine: 'lan' });
          done++;
          if (done % 2 === 0 || done === total) taskSet(key, { done, bytes });
        }
      }
      // 落一下体积，详情页不再显示 0 MB
      const fresh = await getComic(comic.id);
      if (fresh) {
        const nextBytes = comicBytes
          ? comicBytes + (cover ? cover.size : (fresh.cover ? fresh.cover.size : 0))
          : Math.max(fresh.bytes || 0, comicBytes + (cover ? cover.size : 0));
        if (nextBytes !== fresh.bytes) {
          fresh.bytes = nextBytes;
          await putComic(fresh);
        }
      }
    }
    await fetch(`${base}/api/air/inbox/${packet.id}`, { method: 'DELETE' }).catch(() => {});
    taskSet(key, {
      state: 'done',
      done: total,
      bytes,
      note: `${tf('common.books', { n: packet.comics.length })} · ${fmtBytes(bytes)}`
        + (skipped ? ` · ${tf('sync.skipped', { n: skipped })}` : ''),
    });
    log(tf('sync.logSent', { n: packet.comics.length, size: fmtBytes(bytes) }));
    if (skipped) toast(tf('sync.skippedToast', { n: skipped }), 3200);
    window.dispatchEvent(new CustomEvent('manbox:library-changed'));
  } catch (e) {
    taskSet(key, { state: 'fail', note: e.message });
    throw e;
  }
}

/* ---------- 同步请求 ---------- */
let requestSig = '';
function renderRequests(force = false) {
  const box = $('#lan-requests');
  if (!box) return;
  const sig = S.incoming.map((r) => `${r.id}:${r.at}`).join('|');
  if (!force && sig === requestSig) return;
  requestSig = sig;
  box.innerHTML = '';
  box.hidden = !S.incoming.length;
  S.incoming.forEach((req) => {
    const row = document.createElement('div');
    row.className = 'lan-request';
    row.innerHTML = `
      <span class="lan-request-ic"><svg viewBox="0 0 24 24" fill="none"><path d="M17.6 9.3A5.6 5.6 0 0 0 7.1 8M6.4 14.7a5.6 5.6 0 0 0 10.5 1.3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M17.7 4.8v4.5h-4.5M6.3 19.2v-4.5h4.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
      <span class="lan-request-txt"><b></b><i></i></span>
      <span class="lan-request-act">
        <button class="btn sm" type="button" data-no>${t('sync.ignore')}</button>
        <button class="btn sm accent" type="button" data-yes>${t('sync.accept')}</button>
      </span>`;
    row.querySelector('b').textContent = `${req.from.name} ${req.want === 'both' ? t('sync.requestBoth') : t('sync.requestPull')}`;
    row.querySelector('i').textContent = tf('sync.peerShelf', { n: req.manifest ? req.manifest.length : 0 });
    row.querySelector('[data-no]').addEventListener('click', () => replyRequest(req, false));
    row.querySelector('[data-yes]').addEventListener('click', () => replyRequest(req, true));
    box.appendChild(row);
  });
}

async function replyRequest(req, accept) {
  const dev = { id: req.from.id, name: req.from.name };
  try {
    await postJSON(`${S.base}/api/air/request/${req.id}/reply`, {
      deviceId: S.me.id,
      accept,
      manifest: accept ? await buildManifest(S.books) : [],
    });
    S.incoming = S.incoming.filter((r) => r.id !== req.id);
    renderRequests();
    updateNavDot();
    if (!accept) {
      toast(t('sync.dismissed'));
      return;
    }
    toast(tf('sync.acceptedToast', { name: dev.name }));
    beginRun();
    if (req.want === 'both') {
      S.autoImport.add(dev.id);
      S.expect.set(dev.id, { requestId: req.id, want: 'both' });
    }
    await sendMissing(dev, req.manifest, `send:${dev.id}`);
  } catch (e) {
    toast(tf('sync.replyFail', { msg: e.message }), 4200);
  } finally {
    endRun();
    refresh(false);
  }
}

function finishExpect(deviceId) {
  const item = S.expect.get(deviceId);
  if (!item) return;
  S.expect.delete(deviceId);
  const key = `req:${item.requestId}`;
  const task = S.tasks.get(key);
  if (task && task.state !== 'done') {
    taskSet(key, { state: 'done', note: t('sync.taskDone') });
  }
}

let advancing = false;
async function advanceOutgoing() {
  if (advancing) return;
  advancing = true;
  try {
    for (const req of S.outgoing) {
      const stamp = `${req.id}:${req.reply ? req.reply.at : 0}`;
      if (!req.reply || S.handled.has(stamp)) continue;
      S.handled.add(stamp);
      const dev = deviceById(req.to) || { id: req.to, name: t('sync.peer') };
      if (!req.reply.accept) {
        taskSet(`req:${req.id}`, { state: 'fail', note: t('sync.peerDenied') });
        S.autoImport.delete(dev.id);
        S.expect.delete(dev.id);
        toast(tf('sync.declinedToast', { name: dev.name }), 4200);
        continue;
      }
      taskSet(`req:${req.id}`, { state: 'run', note: t('sync.peerAccepted') });
      log(tf('sync.acceptedLog', { name: dev.name }));
      if (req.want === 'both') {
        try {
          await sendMissing(dev, req.reply.manifest || [], `send:${dev.id}`);
        } catch (e) {
          taskSet(`send:${dev.id}`, { name: dev.name, action: t('sync.sendAction'), state: 'fail', note: e.message });
          log(tf('sync.logResendFail', { msg: e.message }));
        }
      } else {
        setRadar('scanning', t('sync.recvWaiting'));
      }
    }
  } finally {
    advancing = false;
  }
}

/* ---------- 发送 ---------- */
async function buildManifest(books) {
  const out = [];
  for (const comic of books) {
    out.push({
      id: comic.id,
      title: comic.title || t('common.untitled'),
      author: comic.author || '',
      tags: comic.tags || [],
      serial: comic.serial || '',
      desc: comic.desc || '',
      publishedAt: comic.publishedAt || '',
      pageCount: comic.pageCount || 0,
      pages: comic.pageCount || 0,
      tr: comic.trPages || 0,
      color: comic.colorPages || 0,
      bytes: comic.bytes || 0,
      hasCover: !!comic.cover,
      hasPages: !!S.withPages,
      colorize: comic.colorize,
      infoOnly: !!S.infoOnly,
      createdAt: comic.createdAt || 0,
      updatedAt: comic.updatedAt || 0,
      readAt: comic.readAt || 0,
      lastPage: comic.lastPage || 0,
      progress: comic.progress || 0,
      mode: comic.mode || 'ltr',
      fit: comic.fit || 'contain',
      seriesId: comic.seriesId || '',
      seriesTitle: comic.seriesTitle || '',
      volumeNo: comic.volumeNo || 0,
      multiVolume: !!comic.multiVolume,
      rating: comic.rating || 0,
      private: !!comic.private,
      privateAt: comic.privateAt || 0,
    });
  }
  return out;
}

async function sendPacket(dev, books, key, action) {
  const base = (dev && dev.base) || S.base;
  if (!books.length) {
    taskSet(key, { name: dev.name, action, state: 'done', note: t('sync.noBooksToSend') });
    return;
  }
  const manifest = await buildManifest(books);
  const created = await postJSON(`${base}/api/air/packet`, {
    fromId: S.me.id,
    fromName: S.me.name,
    toId: dev.id,
    comics: manifest,
  }, 20000);
  if (!created || !created.id) throw new Error(t('sync.noPacket'));

  const total = books.reduce(
    (sum, c) => sum
      + (S.withPages ? (c.pageCount || 0) : 0)
      + (S.withTr ? (c.trPages || 0) : 0)
      + (S.withColor ? (c.colorPages || 0) : 0)
      + (c.cover ? 1 : 0),
    0,
  );
  let done = 0;
  let bytes = 0;
  taskSet(key, { name: dev.name, action, state: 'run', done, total, bytes, note: '' });

  for (const comic of books) {
    // 封面很小，但少了书架就会空一块，始终带上
    if (comic.cover) {
      const ok = await putBlob(
        `${base}/api/air/packet/${created.id}/cover/${encodeURIComponent(comic.id)}`,
        comic.cover,
      );
      if (ok) bytes += comic.cover.size;
      done++;
      taskSet(key, { done, bytes });
    }
    if (S.withPages) {
      for (let i = 0; i < (comic.pageCount || 0); i++) {
        const blob = await getPage(comic.id, i).catch(() => null);
        if (!blob) continue;
        const ok = await putBlob(
          `${base}/api/air/packet/${created.id}/page/${encodeURIComponent(comic.id)}/${i}`,
          blob,
        );
        if (!ok) log(tf('sync.pageFail', { t: comic.title, n: i + 1 }));
        done++;
        bytes += blob.size;
        if (done % 2 === 0 || done === total) taskSet(key, { done, bytes });
      }
    }
    if (S.withTr) {
      for (let i = 0; i < (comic.pageCount || 0); i++) {
        const row = await getTrPage(comic.id, i).catch(() => null);
        if (!row || !row.blob) continue;
        await putBlob(
          `${base}/api/air/packet/${created.id}/tr/${encodeURIComponent(comic.id)}/${i}`,
          row.blob,
        );
        done++;
        bytes += row.blob.size;
        if (done % 2 === 0 || done === total) taskSet(key, { done, bytes });
      }
    }
    if (S.withColor) {
      for (let i = 0; i < (comic.pageCount || 0); i++) {
        const row = await getColorPage(comic.id, i).catch(() => null);
        if (!row || !row.blob) continue;
        await putBlob(
          `${base}/api/air/packet/${created.id}/color/${encodeURIComponent(comic.id)}/${i}`,
          row.blob,
        );
        done++;
        bytes += row.blob.size;
        if (done % 2 === 0 || done === total) taskSet(key, { done, bytes });
      }
    }
  }

  await postJSON(`${base}/api/air/packet/${created.id}/done`, { toId: dev.id });
  taskSet(key, {
    state: 'done',
    done: total,
    bytes,
    note: `${tf('common.books', { n: books.length })} · ${fmtBytes(bytes)}`,
  });
  log(tf('sync.sentLog', { name: dev.name, n: books.length, size: fmtBytes(bytes) }));
}

async function sendMissing(dev, peerManifest, key) {
  const peer = new Map((peerManifest || []).map((c) => [c.id, c]));
  const books = S.books.filter((comic) => {
    const remote = peer.get(comic.id);
    if (!remote) return true;
    return (comic.pageCount || 0) > (remote.pages || 0);
  });
  await sendPacket(dev, books, key, t('sync.modeSend'));
}

async function requestSync(dev, want) {
  const manifest = await buildManifest(S.books);
  const base = dev.base || S.base;
  const created = await postJSON(`${base}/api/air/request`, {
    fromId: S.me.id,
    fromName: S.me.name,
    toId: dev.id,
    want,
    manifest,
  });
  if (!created || !created.id) throw new Error(t('sync.handshakeFail'));
  S.autoImport.add(dev.id);
  S.expect.set(dev.id, { requestId: created.id, want });
  if (base !== S.base) S.watch.set(dev.id, base);
  taskSet(`req:${created.id}`, {
    name: dev.name,
    action: want === 'both' ? t('sync.modeBoth') : t('sync.modeRecv'),
    state: 'wait',
    note: t('sync.waitPeer'),
    at: Date.now(),
  });
  log(tf('sync.requestLog', { name: dev.name, kind: want === 'both' ? t('sync.kindBoth') : t('sync.kindPull') }));
}

/* ---------- 进度 ---------- */
function taskSet(key, patch) {
  const old = S.tasks.get(key) || {
    key,
    name: '',
    action: '',
    done: 0,
    total: 0,
    bytes: 0,
    state: 'run',
    note: '',
  };
  S.tasks.set(key, { ...old, ...patch });
  renderTasks();
  syncWake();
}

function renderTasks() {
  const box = $('#lan-tasks');
  const live = $('#lan-live');
  const rows = [...S.tasks.values()];
  if (live) live.hidden = rows.length === 0;
  if (!box) return;
  box.innerHTML = '';
  rows.forEach((task) => {
    const raw = task.total
      ? Math.min(100, (task.done / task.total) * 100)
      : (task.state === 'wait' ? 18 : task.state === 'done' ? 100 : 30);
    // 百分比精确到小数点后一位，和电脑端 / iOS 保持一致
    const pct = task.total ? Math.round(raw * 10) / 10 : Math.round(raw);
    const pctText = task.total ? (pct >= 100 ? '100%' : `${pct.toFixed(1)}%`) : '';
    const row = document.createElement('div');
    row.className = 'lan-task';
    row.dataset.state = task.state;
    row.innerHTML = `
      <div class="lan-task-top"><b></b><em></em></div>
      <div class="lan-bar"><span></span></div>
      <p class="lan-task-note"></p>`;
    row.querySelector('b').textContent = `${task.action || t('sync.taskSync')} · ${task.name || ''}`;
    row.querySelector('em').textContent = task.state === 'done'
      ? '✓'
      : task.state === 'fail'
        ? '✕'
        : task.state === 'wait'
          ? '…'
          : pctText;
    row.querySelector('.lan-bar span').style.width = `${pct}%`;
    row.querySelector('.lan-task-note').textContent = task.note
      || (task.total ? `${task.done} / ${task.total} · ${fmtBytes(task.bytes || 0)}` : '');
    box.appendChild(row);
  });
  const sub = $('#lan-live-sub');
  if (sub) {
    const running = rows.filter((r) => r.state === 'run' || r.state === 'wait').length;
    sub.textContent = running ? tf('sync.tasksRunning', { n: running }) : t('sync.allDone');
  }
}

function beginRun() {
  S.busy = true;
  S.tasks.clear();
  renderTasks();
  S.logs = [];
  const logBox = $('#lan-log');
  if (logBox) logBox.textContent = '';
  log(t('sync.logStart'));
  setRadar('scanning', S.mode === 'receive' ? t('sync.recvWaiting') : t('sync.working'));
}

function endRun() {
  S.busy = false;
  const running = [...S.tasks.values()].some((x) => x.state === 'run' || x.state === 'wait');
  if (!running) {
    const failed = [...S.tasks.values()].some((x) => x.state === 'fail');
    setRadar(failed ? 'idle' : 'done', failed ? t('sync.radarIdle') : t('sync.done'));
  }
  syncWake();
}

/* ---------- 交互 ---------- */
function setMode(mode) {
  S.mode = mode;
  $$('#lan-modes [data-mode]').forEach((btn) => {
    btn.classList.toggle('is-on', btn.dataset.mode === mode);
    btn.setAttribute('aria-selected', btn.dataset.mode === mode ? 'true' : 'false');
  });
  const send = $('#lan-send-panel');
  const both = $('#lan-both-panel');
  const recv = $('#lan-recv-panel');
  if (send) send.hidden = mode !== 'send';
  if (both) both.hidden = mode !== 'both';
  if (recv) recv.hidden = mode !== 'receive';
  const opts = $('#lan-opts');
  if (opts) opts.hidden = mode === 'receive';
  // 资料同步只作用于「发送」；切走时把其它开关恢复可用
  if (mode !== 'send' && S.infoOnly) {
    const info = $('#lan-info-only');
    if (info) info.checked = false;
    setInfoOnly(false);
  }
  const goSend = $('#lan-go-send');
  const goRecv = $('#lan-go-recv');
  const goBoth = $('#lan-go-both');
  if (goSend) goSend.hidden = mode !== 'send';
  if (goRecv) goRecv.hidden = mode !== 'receive';
  if (goBoth) goBoth.hidden = mode !== 'both';
  if (mode === 'both') renderBothStat();
  if (mode === 'send' && S.picked.size) scheduleScanDup();
  updateTaskPanel();
}

/* 发送列表按书架的排序来：同一系列的卷排在一起，卷内按卷号 */
function shelfBooks(list) {
  const sorted = shelfOrder(list);
  const first = new Map();
  sorted.forEach((c) => {
    const key = c.seriesId || c.id;
    const vol = Number(c.volumeNo) || 1;
    const cur = first.get(key);
    if (!cur || vol < cur.vol) first.set(key, { c, vol });
  });
  const reps = [...first.values()].map((x) => x.c);
  shelfOrder(reps);
  const rank = new Map(reps.map((c, i) => [c.seriesId || c.id, i]));
  return sorted.sort((a, b) => {
    const d = (rank.get(a.seriesId || a.id) || 0) - (rank.get(b.seriesId || b.id) || 0);
    if (d) return d;
    return (Number(a.volumeNo) || 1) - (Number(b.volumeNo) || 1);
  });
}

async function loadBooks() {
  const list = S.withPrivate ? await listAllComics() : await listComics();
  const out = [];
  for (const comic of list) {
    let trPages = 0;
    let colorPages = 0;
    try {
      trPages = await countTrPages(comic.id);
    } catch (e) {
      trPages = 0;
    }
    try {
      colorPages = await countColorPages(comic.id);
    } catch (e) {
      colorPages = 0;
    }
    out.push({ ...comic, trPages, colorPages });
  }
  S.books = shelfBooks(out);
  S.pickedBooks = new Set(out.map((c) => c.id));
  S.bookView = prefs().syncBookView === 'cover' ? 'cover' : 'list';
  S.peerHave = new Set();
  S.peerUpd = new Map();
  S.scanState = 'idle';
  endDragSel();
  renderBooks();
  renderDupNote();
  paintDedupBtn();
  renderBothStat();
  publishLibrary();
  if (S.infoOnly) detectPeerLibs();
  if (S.mode === 'send' && S.picked.size) scheduleScanDup();
}

function bookBadge(comic) {
  if (comic.private) {
    return `<em class="lan-book-badge is-private">${esc(t('sync.privateBadge'))}</em>`;
  }
  if (S.peerHave.has(comic.id)) {
    return `<em class="lan-book-badge is-dup">${esc(t('sync.dupBadge'))}</em>`;
  }
  if (S.peerUpd.has(comic.id)) {
    return `<em class="lan-book-badge is-upd">${esc(t('sync.updBadge'))}</em>`;
  }
  return '';
}

function toggleBook(id, on) {
  if (on) S.pickedBooks.add(id);
  else S.pickedBooks.delete(id);
  updateBooksNote();
}

/* ---------- 长按拖动多选：按住一本不放，拖过哪些书就连续选中哪些 ---------- */
const dragSel = { active: false, add: true };

function paintBookNode(node, on) {
  if (!node) return;
  node.classList.toggle('is-on', on);
  if (node.classList.contains('lan-bookcard')) {
    node.setAttribute('aria-pressed', on ? 'true' : 'false');
    return;
  }
  const box = node.querySelector('input');
  if (box) box.checked = on;
}

function applyDragTo(node) {
  const id = node ? (node.dataset.bookId || '') : '';
  if (!id) return;
  if (S.pickedBooks.has(id) === dragSel.add) return;
  if (dragSel.add) S.pickedBooks.add(id);
  else S.pickedBooks.delete(id);
  paintBookNode(node, dragSel.add);
  updateBooksNote();
}

function bookUnderPointer(x, y) {
  const hit = document.elementFromPoint(x, y);
  return hit ? hit.closest('#lan-books .lan-book, #lan-books .lan-bookcard') : null;
}

/* 拖到列表或页面上沿 / 下沿时帮一把，别让手停在边缘选不到后面的书 */
function scrollForDrag(y) {
  const step = 16;
  const list = $('#lan-books');
  const content = $('.content');
  [list, content].forEach((box) => {
    if (!box || box.scrollHeight <= box.clientHeight + 1) return;
    const r = box.getBoundingClientRect();
    if (y < r.top + 44) box.scrollTop -= step;
    else if (y > r.bottom - 44) box.scrollTop += step;
  });
}

function endDragSel() {
  if (!dragSel.active) return;
  dragSel.active = false;
  document.body.classList.remove('is-dragsel');
  $('#lan-books')?.classList.remove('is-dragsel');
}

/* 长按 480ms 后拖动：起手那本决定这一趟是加选还是取消，拖过谁就套用到谁 */
function bindBookPress(node, comic) {
  let timer = 0;
  let sx = 0;
  let sy = 0;
  let pid = null;

  const clear = () => {
    if (timer) { clearTimeout(timer); timer = 0; }
  };

  node.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    pid = e.pointerId;
    sx = e.clientX;
    sy = e.clientY;
    clear();
    timer = setTimeout(() => {
      timer = 0;
      S.longPressAt = Date.now();
      dragSel.active = true;
      dragSel.add = !S.pickedBooks.has(comic.id);
      document.body.classList.add('is-dragsel');
      $('#lan-books')?.classList.add('is-dragsel');
      try { node.setPointerCapture(pid); } catch (err) { /* 忽略 */ }
      applyDragTo(node);
      if (navigator.vibrate) {
        try { navigator.vibrate(10); } catch (err) { /* 不支持震动就算了 */ }
      }
    }, 480);
  });

  node.addEventListener('pointermove', (e) => {
    if (dragSel.active) {
      e.preventDefault();
      scrollForDrag(e.clientY);
      applyDragTo(bookUnderPointer(e.clientX, e.clientY));
      return;
    }
    if (timer && (Math.abs(e.clientX - sx) > 8 || Math.abs(e.clientY - sy) > 8)) clear();
  });

  const done = () => {
    clear();
    endDragSel();
  };
  node.addEventListener('pointerup', done);
  node.addEventListener('pointercancel', done);
  node.addEventListener('click', (e) => {
    if (Date.now() - S.longPressAt < 700) {
      e.preventDefault();
      e.stopPropagation();
      S.longPressAt = 0;
    }
  }, true);
}

function paintBookView() {
  $$('#lan-book-view [data-bview]').forEach((btn) => {
    const on = btn.dataset.bview === S.bookView;
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
}

function paintBookCover(comic, img) {
  if (!comic.cover) return;
  const cached = S.coverSrc.get(comic.id);
  if (cached) { img.src = cached; return; }
  blobToDataURL(comic.cover).then((src) => {
    if (!src) return;
    S.coverSrc.set(comic.id, src);
    if (img.isConnected) img.src = src;
  }).catch(() => {});
}

const CHECK_SVG = '<svg viewBox="0 0 16 16" fill="none"><path d="m3.4 8.3 2.8 2.8 6.4-6.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function renderBooks() {
  const list = $('#lan-books');
  if (!list) return;
  const keepTop = list.scrollTop;
  list.innerHTML = '';
  list.classList.toggle('is-cover', S.bookView === 'cover');
  if (!S.books.length) {
    const empty = document.createElement('p');
    empty.className = 'lan-empty';
    empty.textContent = t('sync.booksEmpty');
    list.appendChild(empty);
  }
  S.books.forEach((comic) => {
    const on = S.pickedBooks.has(comic.id);
    const meta = `${tf('common.pages', { n: comic.pageCount || 0 })}${comic.trPages ? ` · ${tf('sync.trPages', { n: comic.trPages })}` : ''}`;
    if (S.bookView === 'cover') {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `lan-bookcard${on ? ' is-on' : ''}`;
      card.dataset.bookId = comic.id;
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
      card.innerHTML = `
        <span class="lan-bookcard-cover"><span class="lan-card-check">${CHECK_SVG}</span>${bookBadge(comic)}</span>
        <b></b><i></i>`;
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      img.src = BLANK_IMG;
      card.querySelector('.lan-bookcard-cover').appendChild(img);
      paintBookCover(comic, img);
      card.querySelector('b').textContent = displayTitle(comic.title, t('common.untitled'));
      card.querySelector('i').textContent = meta;
      card.addEventListener('click', () => {
        const next = !S.pickedBooks.has(comic.id);
        toggleBook(comic.id, next);
        paintBookNode(card, next);
      });
      bindBookPress(card, comic);
      list.appendChild(card);
      return;
    }
    const row = document.createElement('label');
    row.className = `lan-book${on ? ' is-on' : ''}`;
    row.dataset.bookId = comic.id;
    row.innerHTML = `<input type="checkbox" ${on ? 'checked' : ''} /><span class="lan-book-txt"><b></b><i></i></span>${bookBadge(comic)}`;
    row.querySelector('b').textContent = displayTitle(comic.title, t('common.untitled'));
    row.querySelector('i').textContent = meta;
    const box = row.querySelector('input');
    box.addEventListener('change', () => {
      toggleBook(comic.id, box.checked);
      row.classList.toggle('is-on', box.checked);
    });
    bindBookPress(row, comic);
    list.appendChild(row);
  });
  const all = $('#lan-all-books');
  if (all) {
    all.checked = S.books.length > 0 && S.pickedBooks.size === S.books.length;
    all.disabled = !S.books.length;
  }
  paintBookView();
  updateBooksNote();
  list.scrollTop = keepTop;
}

function updateBooksNote() {
  const note = $('#lan-books-note');
  if (note) {
    note.textContent = t('sync.booksNote')
      .replace('{n}', String(S.pickedBooks.size))
      .replace('{m}', String(S.books.length));
  }
  // 长按勾选时不一定重画整个列表，顶部「全选」状态在这里同步
  const all = $('#lan-all-books');
  if (all) all.checked = S.books.length > 0 && S.pickedBooks.size === S.books.length;
  updateTaskPanel();
}

/* 右侧任务概览：选了几本、多少页、多大、发给谁、上次同步 */
function updateTaskPanel() {
  const books = $('#lan-ov-books');
  if (!books) return;
  const list = S.mode === 'send'
    ? S.books.filter((c) => S.pickedBooks.has(c.id))
    : S.books;
  const pages = list.reduce((sum, c) => sum + (c.pageCount || 0), 0);
  const bytes = list.reduce((sum, c) => sum + (c.bytes || 0), 0);
  books.textContent = String(list.length);
  const pagesEl = $('#lan-ov-pages');
  if (pagesEl) pagesEl.textContent = String(pages);
  const sizeEl = $('#lan-ov-size');
  if (sizeEl) sizeEl.textContent = fmtBytes(bytes || 0);
  const kicker = $('#lan-ov-kicker');
  if (kicker) {
    kicker.textContent = t(S.mode === 'send' ? 'sync.overviewSend' : S.mode === 'receive' ? 'sync.overviewRecv' : 'sync.overviewBoth');
  }
  const targets = selectedDevices();
  const name = $('#lan-ov-name');
  if (name) name.textContent = targets.length ? targets.map((d) => d.name).join('、') : t('sync.ovNoTarget');
  const targetBox = $('#lan-ov-target');
  if (targetBox) targetBox.classList.toggle('is-on', targets.length > 0);
  const lastEl = $('#lan-ov-last');
  if (lastEl) {
    const last = Number(prefs().lastSyncAt) || 0;
    lastEl.textContent = last
      ? tf('sync.ovLast', {
        t: new Date(last).toLocaleString(currentLang() === 'en' ? 'en-GB' : 'zh-CN', {
          month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
        }),
      })
      : t('sync.ovNever');
  }
}

function renderBothStat() {
  const el = $('#lan-both-stat');
  if (!el) return;
  const pages = S.books.reduce((sum, c) => sum + (c.pageCount || 0), 0);
  el.textContent = t('sync.bothStat')
    .replace('{n}', String(S.books.length))
    .replace('{p}', String(pages));
}

function setMeUI() {
  const name = $('#lan-me-name');
  if (name && document.activeElement !== name) name.value = S.me.name;
  const sub = $('#lan-me-sub');
  if (sub) {
    sub.textContent = isNative() ? t('sync.thisPhone') : isDesktop() ? t('sync.thisComputer') : t('sync.thisDeviceName');
  }
  const ic = $('#lan-me-ic');
  if (ic) {
    ic.innerHTML = S.me.kind === 'phone'
      ? '<svg viewBox="0 0 24 24" fill="none"><rect x="7" y="2.6" width="10" height="18.8" rx="2.4" stroke="currentColor" stroke-width="1.5"/><path d="M11 18.6h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none"><rect x="3" y="4.6" width="18" height="11.6" rx="1.8" stroke="currentColor" stroke-width="1.5"/><path d="M8.6 20h6.8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  }
}

async function renameMe(value) {
  const name = String(value || '').trim().slice(0, 32);
  if (!name) {
    toast(t('sync.needName'));
    setMeUI();
    return;
  }
  if (name === S.me.name) return;
  try {
    if (isDesktop()) {
      await postJSON(`${S.base}/api/air/name`, { name });
    } else {
      const local = localIdentity();
      local.name = name;
      localStorage.setItem('manbox:lan-device', JSON.stringify(local));
    }
    S.me.name = name;
    setMeUI();
    toast(t('sync.nameUpdated'));
    refresh(true);
  } catch (e) {
    toast(tf('sync.renameFail', { msg: e.message }), 4200);
    setMeUI();
  }
}

async function confirmPrivateSend() {
  const box = $('#lan-with-private');
  S.withPrivate = !!box?.checked;
  if (!S.withPrivate) return true;
  const ok = await verifyPrivacyPassword(t('sync.privatePrompt'));
  if (!ok) {
    if (box) box.checked = false;
    S.withPrivate = false;
    await loadBooks();
    return false;
  }
  return true;
}

async function goSend() {
  const targets = selectedDevices();
  if (!targets.length) { toast(t('sync.noDevice')); return; }
  if (!(await confirmPrivateSend())) return;
  const books = S.books.filter((c) => S.pickedBooks.has(c.id));
  if (!books.length) { toast(t('sync.noBook')); return; }
  S.withPages = !!($('#lan-with-pages') && $('#lan-with-pages').checked);
  S.withTr = !!($('#lan-with-tr') && $('#lan-with-tr').checked);
  S.withColor = !!($('#lan-with-color') && $('#lan-with-color').checked);
  S.infoOnly = !!($('#lan-info-only') && $('#lan-info-only').checked);
  if (S.infoOnly) {
    // 资料同步完全看对方有什么：先确认对方书架上报名单，再按单子挑书
    S.withPages = false;
    S.withTr = false;
    S.withColor = false;
    if (!S.peerLibs.size) await detectPeerLibs();
    const ready = targets.filter((d) => Array.isArray(S.peerLibs.get(d.id)));
    if (!ready.length) {
      toast(t('sync.infoNoLib'), 4600);
      return;
    }
  }
  beginRun();
  try {
    let sentTotal = 0;
    for (const dev of targets) {
      let list = books;
      if (S.infoOnly) {
        const lib = S.peerLibs.get(dev.id);
        if (!Array.isArray(lib)) {
          log(tf('sync.infoSkipNoLib', { name: dev.name }));
          continue;
        }
        list = books.filter((b) => peerHasBook(lib, b));
        if (!list.length) {
          taskSet(`send:${dev.id}`, { name: dev.name, action: t('sync.infoOnly'), state: 'done', note: t('sync.infoNoMatch') });
          log(tf('sync.infoSkipNone', { name: dev.name }));
          continue;
        }
      }
      sentTotal += list.length;
      await sendPacket(dev, list, `send:${dev.id}`, S.infoOnly ? t('sync.infoOnly') : t('sync.modeSend'));
    }
    await savePrefs({ lastSyncAt: Date.now() });
    updateTaskPanel();
    toast(tf('sync.sentToast', { n: sentTotal, m: targets.length }));
  } catch (e) {
    log(tf('sync.sendFail', { msg: e.message }));
    toast(tf('sync.sendFail', { msg: e.message }), 4600);
  } finally {
    endRun();
    refresh(false);
  }
}

async function goBoth() {
  const targets = selectedDevices();
  if (!targets.length) { toast(t('sync.noDevice')); return; }
  if (!(await confirmPrivateSend())) return;
  S.withPages = !!($('#lan-with-pages') && $('#lan-with-pages').checked);
  S.withTr = !!($('#lan-with-tr') && $('#lan-with-tr').checked);
  S.withColor = !!($('#lan-with-color') && $('#lan-with-color').checked);
  beginRun();
  try {
    for (const dev of targets) await requestSync(dev, 'both');
    setRadar('waiting', t('sync.waitPeer'));
    toast(t('sync.requestSent'));
  } catch (e) {
    log(tf('sync.syncFail', { msg: e.message }));
    toast(tf('sync.syncFail', { msg: e.message }), 4600);
  } finally {
    // 请求发出后由轮询接手，这里不结束 busy
    S.busy = false;
    syncWake();
    refresh(false);
  }
}

async function goRecv() {
  const targets = selectedDevices();
  if (!targets.length) { toast(t('sync.noDevice')); return; }
  S.withPages = !!($('#lan-with-pages') && $('#lan-with-pages').checked);
  S.withTr = !!($('#lan-with-tr') && $('#lan-with-tr').checked);
  S.withColor = !!($('#lan-with-color') && $('#lan-with-color').checked);
  beginRun();
  try {
    for (const dev of targets) await requestSync(dev, 'pull');
    setRadar('waiting', t('sync.waitPeer'));
    toast(t('sync.requestSent'));
  } catch (e) {
    log(tf('sync.recvFail', { msg: e.message }));
    toast(tf('sync.recvFail', { msg: e.message }), 4600);
  } finally {
    S.busy = false;
    syncWake();
    refresh(false);
  }
}

/* ---------- 启动 ---------- */
function bind() {
  const modes = $('#lan-modes');
  if (modes) {
    modes.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mode]');
      if (btn) setMode(btn.dataset.mode);
    });
  }

  $('#lan-scan')?.addEventListener('click', scan);
  $('#lan-subnet')?.addEventListener('input', () => { S.subnetTouched = true; });
  $('#lan-go-send')?.addEventListener('click', goSend);
  $('#lan-go-both')?.addEventListener('click', goBoth);
  $('#lan-go-recv')?.addEventListener('click', goRecv);

  const all = $('#lan-all-books');
  if (all) {
    all.addEventListener('change', () => {
      S.pickedBooks = all.checked ? new Set(S.books.map((c) => c.id)) : new Set();
      renderBooks();
      if (S.infoOnly) detectPeerLibs();
    });
  }

  $('#lan-dedup')?.addEventListener('click', () => {
    if (!selectedDevices().length) { toast(t('sync.scanNeedDevice'), 2800); return; }
    scanPeerDup().catch(() => {});
  });

  // 长按拖动多选时锁住页面滚动，让手指可以一路扫过中间的书
  document.addEventListener('touchmove', (e) => {
    if (dragSel.active) e.preventDefault();
  }, { passive: false });

  const viewSeg = $('#lan-book-view');
  if (viewSeg) {
    viewSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-bview]');
      if (!btn) return;
      S.bookView = btn.dataset.bview === 'cover' ? 'cover' : 'list';
      savePrefs({ syncBookView: S.bookView });
      renderBooks();
    });
  }

  $('#lan-info-only')?.addEventListener('change', (e) => setInfoOnly(e.target.checked));
  $('#lan-with-private')?.addEventListener('change', async (e) => {
    if (e.target.checked) {
      const ok = await verifyPrivacyPassword(t('sync.privatePrompt'));
      if (!ok) {
        e.target.checked = false;
        S.withPrivate = false;
        await loadBooks();
        return;
      }
    }
    S.withPrivate = e.target.checked;
    await loadBooks();
  });

  const name = $('#lan-me-name');
  if (name) {
    name.addEventListener('change', () => renameMe(name.value));
    name.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') name.blur();
    });
  }

  const subnet = $('#lan-subnet');
  if (subnet) {
    subnet.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') scan();
    });
  }

  window.addEventListener('manbox:library-changed', () => {
    if (!S.busy) loadBooks();
  });

  // 切回同步页时重新读一遍书架，避免在书架里导入/放样书后这里还是旧列表
  const reload = () => {
    if (S.busy) return;
    loadBooks().catch(() => {});
    refresh(true);
  };
  $$('[data-nav="sync"]').forEach((btn) => btn.addEventListener('click', reload));
  window.addEventListener('manbox:nav', (e) => {
    if (e.detail && e.detail.view === 'sync') reload();
  });

  // 切换语言：静态文案由 applyI18n 负责，这里重画设备、收件箱和进度
  window.addEventListener('manbox:lang', () => {
    S.deviceSig = '';
    inboxSig = '';
    requestSig = '';
    setMeUI();
    renderDevices(true);
    renderInbox(true);
    renderRequests(true);
    renderTasks();
    renderBooks();
    renderBothStat();
    setHub(!!S.base, S.hubName);
    const hint = $('#lan-scan-hint');
    if (hint) hint.textContent = isNative() ? t('sync.hintPhone') : t('sync.hintDesktop');
  });
}

export function initSync() {
  bind();
  setMode('send');
  renderTasks();
  loadKnownDevices();
  renderDevices(true);
  loadBooks().catch(() => {});

  const hint = $('#lan-scan-hint');
  if (hint) hint.textContent = isNative() ? t('sync.hintPhone') : t('sync.hintDesktop');

  (async () => {
    S.me = await identify();
    setMeUI();
    const base = (await resolveBase()) || '';
    if (base) await tryConnect(base, { quiet: true });
    await primeSubnet();
    if (!S.base) setRadar('idle', t('sync.radarIdle'));
    setHub(!!S.base);
    refresh(false);
  })().catch((e) => {
    log(tf('sync.bootFail', { msg: e.message }));
  });

  clearInterval(S.timer);
  S.timer = setInterval(() => {
    // 接收 / 发送没结束时后台也要继续轮询，否则切出去就停了
    if (!S.base) {
      // 手机端别闲着：没连上就再试一次上次的地址
      if (!isDesktop()) {
        const saved = (prefs().lanHost || '').trim();
        if (saved) tryConnect(saved, { quiet: true }).then((ok) => { if (ok) refresh(false); });
      }
      return;
    }
    refresh(true);
    // 等待对方同意的请求，90 秒还没动静就提示一下
    const now = Date.now();
    S.tasks.forEach((task) => {
      if (task.state !== 'wait' || !task.at) return;
      if (now - task.at > 90000 && task.note !== t('sync.noReply')) {
        taskSet(task.key, { note: t('sync.noReply') });
      }
    });
  }, 4000);

  // 回到前台时补一次刷新，并把被系统释放的 Wake Lock 重新拿回来
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    syncWake();
    if (S.base) refresh(true);
  });
}
