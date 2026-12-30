/* 隐藏服务的配置同步：只在隐私空间、已解锁、对应服务开启时出现在云同步页。
   两台设备通过同一个同步中枢（/api/air/secret/*）交换「是否开启」和一次性配置包。 */
import { getKV, setKV } from './db.js';
import { toast } from './ui.js';
import { netJSON } from './net.js';
import { prefs } from './prefs.js';
import { secretUnlocked } from './secret.js';

const PORT = 8123;
const COMIC_KEY = 'comicapi.cfg';
const PIXIV_KEY = 'pixiv.cfg';

const S = {
  base: '',
  me: null,
  peers: [],
  busy: false,
  timer: 0,
  lastAd: 0,
  visible: false,
  started: false,
};

const isDesktop = () => !!window.manbox;
const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
const card = () => document.getElementById('secret-sync-card');
const rows = () => document.getElementById('secret-sync-rows');
const hint = () => document.getElementById('secret-sync-hint');

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ---------- 连接 ---------- */
async function resolveBase() {
  if (isDesktop()) return 'http://127.0.0.1:' + PORT;
  if (!isNative() && /^https?:$/.test(location.protocol)) return location.origin.replace(/\/+$/, '');
  return String(prefs().lanHost || '').trim().replace(/\/+$/, '') || 'http://127.0.0.1:' + PORT;
}

async function hello(base) {
  try {
    const data = await netJSON(base + '/api/air/hello', { timeout: 2500 });
    return data && data.app === 'manbox' ? data : null;
  } catch (e) {
    return null;
  }
}

function localDevice() {
  try {
    const saved = JSON.parse(localStorage.getItem('manbox:lan-device') || 'null');
    if (saved && saved.id) return saved;
  } catch (e) { /* 忽略 */ }
  return { id: '', name: '设备' };
}

async function identify() {
  if (!S.base) S.base = await resolveBase();
  const info = await hello(S.base);
  if (info) {
    // 桌面版自己就是同步服务所在的那台电脑，用服务端身份，避免出现两台「本机」
    S.me = {
      id: info.deviceId,
      name: info.deviceName || localDevice().name,
      hub: true,
      lan: Array.isArray(info.lan) ? info.lan : [],
    };
  } else {
    const local = localDevice();
    S.me = { id: local.id, name: local.name, hub: false, lan: [] };
  }
  return S.me;
}

/* 本机服务地址：同一台电脑给 127.0.0.1，别的设备给同步中枢的局域网地址 */
function localComicBase(forSameHost) {
  if (forSameHost) return 'http://127.0.0.1:8699';
  const lan = (S.me && S.me.lan ? S.me.lan : []).find((ip) => ip && ip.indexOf('127.') !== 0);
  return lan ? 'http://' + lan + ':8699' : 'http://192.168.3.9:8699';
}

/* ---------- 本机能力 ---------- */
async function selfFeatures() {
  const comic = await getKV(COMIC_KEY, null).catch(() => null);
  const pixiv = await getKV(PIXIV_KEY, null).catch(() => null);
  return {
    comic: !!(comic && comic.base),
    comicBase: String((comic && comic.base) || ''),
    pixiv: !!(pixiv && pixiv.refreshToken),
    pixivReady: !!(pixiv && pixiv.apiBase),
  };
}

async function advertise(force) {
  if (!S.me || !S.me.id) return;
  const now = Date.now();
  if (!force && now - S.lastAd < 8000) return;
  S.lastAd = now;
  const feat = await selfFeatures();
  try {
    await netJSON(S.base + '/api/air/secret/advertise', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: S.me.id,
        name: S.me.name,
        features: { comic: feat.comic, pixiv: feat.pixiv },
        comicBase: feat.comicBase,
        pixivReady: feat.pixivReady,
      }),
      timeout: 4000,
    });
  } catch (e) { /* 中枢不在线时静默 */ }
}

/* ---------- 应用配置 ---------- */
function sameHostAsHub(peer) {
  return !!(S.me && S.me.hub && peer && peer.deviceId === S.me.id);
}

async function applyComic(payload) {
  const cur = (await getKV(COMIC_KEY, null).catch(() => null)) || { base: '', password: '' };
  const next = { ...cur };
  let changed = false;
  let base = String(payload.base || '');
  // 对方发来回环地址时，本机若不是那台服务所在的电脑，就换成同步中枢的局域网地址
  if (base && !(S.me && S.me.hub) && /^(https?:\/\/)?(127\.0\.0\.1|localhost)(:\d+)?/i.test(base)) {
    const lan = (S.me && S.me.lan ? S.me.lan : []).find((ip) => ip && ip.indexOf('127.') !== 0);
    if (lan) base = base.replace(/^(https?:\/\/)?(127\.0\.0\.1|localhost)/i, 'http://' + lan);
  }
  if (!next.base && base) { next.base = base; changed = true; }
  if (!next.password && payload.password) { next.password = payload.password; changed = true; }
  if (!changed) return false;
  await setKV(COMIC_KEY, next);
  return true;
}

async function applyPixiv(payload) {
  const cur = (await getKV(PIXIV_KEY, null).catch(() => null)) || { refreshToken: '' };
  if (cur.refreshToken) return false;
  if (!payload.refreshToken) return false;
  await setKV(PIXIV_KEY, { ...cur, refreshToken: payload.refreshToken });
  return true;
}

/* ---------- 收发 ---------- */
async function sendConfig(peer, kind) {
  if (S.busy || !peer) return;
  S.busy = true;
  paint();
  try {
    let payload = {};
    if (kind === 'comic') {
      const cfg = (await getKV(COMIC_KEY, null).catch(() => null)) || {};
      let base = cfg.base || localComicBase(false);
      // 发给别的设备时不能给 127.0.0.1：那是对方自己的回环地址，换成这台电脑的局域网地址
      if (!sameHostAsHub(peer) && /^(https?:\/\/)?(127\.0\.0\.1|localhost)(:\d+)?/i.test(base)) {
        base = localComicBase(false);
      }
      payload = { base: base, password: cfg.password || '' };
    } else {
      const cfg = (await getKV(PIXIV_KEY, null).catch(() => null)) || {};
      if (!cfg.refreshToken) { toast('本机还没填 Refresh Token', 2200); return; }
      payload = { refreshToken: cfg.refreshToken, apiBase: cfg.apiBase || '', imageProxy: cfg.imageProxy || '' };
    }
    await netJSON(S.base + '/api/air/secret/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromId: S.me.id, fromName: S.me.name, toId: peer.deviceId, kind: kind, payload: payload }),
      timeout: 6000,
    });
    toast(kind === 'comic' ? '已把接口配置发给「' + peer.name + '」' : '已把登录令牌发给「' + peer.name + '」', 2400);
  } catch (e) {
    toast('发送失败：' + (e.message || e), 2600);
  } finally {
    S.busy = false;
    paint();
  }
}

async function pullInbox() {
  if (!S.me || !S.me.id) return;
  try {
    const data = await netJSON(S.base + '/api/air/secret/inbox?deviceId=' + encodeURIComponent(S.me.id), { timeout: 4000 });
    if (data && Array.isArray(data.peers)) S.peers = data.peers;
    const items = (data && data.items) || [];
    for (const item of items) {
      if (item.kind === 'comic') {
        const ok = await applyComic(item.payload || {});
        if (ok) {
          toast('已接收「' + item.fromName + '」的接口配置', 2600);
          window.dispatchEvent(new CustomEvent('manbox:secret-config', { detail: { kind: 'comic' } }));
        }
      } else if (item.kind === 'pixiv') {
        const ok = await applyPixiv(item.payload || {});
        if (ok) {
          toast('已接收「' + item.fromName + '」的登录令牌', 2600);
          window.dispatchEvent(new CustomEvent('manbox:secret-config', { detail: { kind: 'pixiv' } }));
        }
      }
    }
  } catch (e) { /* 中枢不在线时静默 */ }
}

/* ---------- 渲染 ---------- */
function rowHtml(peer, kind, label, sub, actions) {
  return '<div class="secret-sync-row"><span class="secret-sync-name"><b>' + label + '</b><i>' + sub + '</i></span>'
    + '<span class="secret-sync-acts">' + actions + '</span></div>';
}

function paint() {
  const box = rows();
  if (!box) return;
  const peers = (S.peers || []).filter((p) => p && p.deviceId && p.features && (p.features.comic || p.features.pixiv));
  if (!peers.length) {
    box.innerHTML = '<p class="secret-sync-empty">还没发现同样开启隐藏服务的设备。两台设备都打开同步页后会自动出现。</p>';
    if (hint()) hint().textContent = '';
    return;
  }
  box.innerHTML = peers.map((p) => {
    let html = '<div class="secret-sync-peer"><div class="secret-sync-head"><b>' + esc(p.name || '设备') + '</b><span>'
      + (p.features.comic ? 'Comic' : '') + (p.features.comic && p.features.pixiv ? ' · ' : '') + (p.features.pixiv ? 'Pixiv' : '')
      + '</span></div>';
    if (p.features.comic) {
      const acts = '<button class="btn sm" type="button" data-act="send" data-kind="comic" data-peer="' + esc(p.deviceId) + '">发送本机配置</button>'
        + '<button class="btn sm ghost" type="button" data-act="pull" data-kind="comic" data-peer="' + esc(p.deviceId) + '">从对方获取</button>';
      html += rowHtml(p, 'comic', 'Comic', p.comicBase ? '已填服务地址' : '还没填服务地址', acts);
      if (!p.comicBase) {
        html += '<div class="secret-sync-fill"><button class="btn sm accent" type="button" data-act="send" data-kind="comic" data-peer="'
          + esc(p.deviceId) + '">帮它填地址 ' + esc(localComicBase(false)) + '</button></div>';
      }
    }
    if (p.features.pixiv) {
      const acts = '<button class="btn sm" type="button" data-act="send" data-kind="pixiv" data-peer="' + esc(p.deviceId) + '">发送登录令牌</button>'
        + '<button class="btn sm ghost" type="button" data-act="pull" data-kind="pixiv" data-peer="' + esc(p.deviceId) + '">从对方获取</button>';
      html += rowHtml(p, 'pixiv', 'Pixiv', '已开启', acts);
    }
    return html + '</div>';
  }).join('');
  if (hint()) hint().textContent = '只补本机还没填的项目；双方都填过时保留本机配置。';
}

/* ---------- 生命周期 ---------- */
async function tick(force) {
  if (!S.visible) return;
  if (!S.me) {
    await identify();
    if (!S.me || !S.me.id) return;
  }
  await advertise(force);
  await pullInbox();
  paint();
}

function startLoop() {
  if (S.timer) return;
  tick(true);
  S.timer = setInterval(() => tick(false), 4000);
}

function stopLoop() {
  clearInterval(S.timer);
  S.timer = 0;
}

function shouldShow() {
  return secretUnlocked()
    && document.body.classList.contains('privacy-space')
    && !!(document.getElementById('view-sync') && document.getElementById('view-sync').classList.contains('is-active'));
}

export function initSecretSync() {
  if (S.started) return;
  S.started = true;
  const el = card();
  if (!el) return;
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const peer = S.peers.find((p) => p.deviceId === btn.dataset.peer);
    if (!peer) return;
    if (btn.dataset.act === 'send') return sendConfig(peer, btn.dataset.kind);
    if (btn.dataset.act === 'pull') {
      toast('让对方在同步页点「发送」即可，收到后会自动补上', 3000);
      return pullInbox();
    }
  });
  const sync = () => {
    const on = shouldShow();
    el.hidden = !on;
    S.visible = on;
    if (on) startLoop(); else stopLoop();
  };
  window.addEventListener('manbox:view', () => setTimeout(sync, 60));
  window.addEventListener('manbox:space', () => setTimeout(sync, 60));
  new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  setTimeout(sync, 400);
}
