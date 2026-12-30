/* Pixiv：App API 客户端（OAuth 刷新令牌 + App API）。
   入口默认隐藏，设置页连点标题解锁后出现。 */
import { esc, toast, fmtNum } from './ui.js';
import { getKV, setKV } from './db.js';
import { netRequest } from './net.js';
import { openViewer, remoteImage, remoteEmpty, remoteError } from './remote-ui.js';

const CFG_KEY = 'pixiv.cfg';
const AUTH_KEY = 'pixiv.auth';
const CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';
const HASH_SALT = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c';
const UA = 'PixivAndroidApp/5.0.155 (Android 10.0; Pixel C)';
const DEFAULT_API = 'https://app-api.pixiv.net';
const OAUTH_URL = 'https://oauth.secure.pixiv.net/auth/token';

const S = {
  cfg: { apiBase: DEFAULT_API, refreshToken: '', imageProxy: '' },
  auth: { accessToken: '', refreshToken: '', expiresAt: 0, user: null },
  tab: 'recommend',
  ranking: 'day',
  contentType: 'illust',
  searchTarget: 'partial_match_for_tags',
  sort: 'date_desc',
  q: '',
  offset: 0,
  list: [],
  opened: false,
  scope: null,
};

const shell = () => document.getElementById('pixiv-shell');
const apiBase = () => String(S.cfg.apiBase || DEFAULT_API).replace(/\/+$/, '');

/* ---------- MD5（X-Client-Hash 用） ---------- */
function md5(input) {
  const s = new TextEncoder().encode(input);
  const bytes = new Uint8Array(((s.length + 8) >> 6 << 6) + 64);
  bytes.set(s);
  bytes[s.length] = 0x80;
  const bitLen = s.length * 8;
  const view = new DataView(bytes.buffer);
  view.setUint32(bytes.length - 8, bitLen >>> 0, true);
  view.setUint32(bytes.length - 4, Math.floor(bitLen / 4294967296), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  const R = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const M = new Uint32Array(16);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const tmp = D;
      D = C;
      C = B;
      B = (B + ((A + F + K[i] + M[g]) >>> 0)) >>> 0;
      B = (B << R[i] | B >>> (32 - R[i])) >>> 0;
      B = (B + 0) >>> 0;
      A = tmp;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true); ov.setUint32(4, b0, true); ov.setUint32(8, c0, true); ov.setUint32(12, d0, true);
  return Array.from(out).map((x) => x.toString(16).padStart(2, '0')).join('');
}

function isoTime() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+00:00`;
}

function appHeaders(extra = {}) {
  const time = isoTime();
  return {
    'App-OS': 'Android',
    'App-OS-Version': 'Android 10.0',
    'App-Version': '5.0.166',
    'User-Agent': UA,
    'Accept-Language': 'zh-CN',
    'X-Client-Time': time,
    'X-Client-Hash': md5(time + HASH_SALT),
    ...extra,
  };
}

/* ---------- 认证 ---------- */
async function tokenGrant(grant) {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    ...grant,
  }).toString();
  const res = await netRequest(OAUTH_URL, {
    method: 'POST',
    headers: appHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
    body,
    timeout: 30000,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.response) {
    const msg = (data && data.error && (data.error.user_message || data.error.message)) || '登录失败，检查刷新令牌';
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  const r = data.response;
  S.auth = {
    accessToken: r.access_token || '',
    refreshToken: r.refresh_token || grant.refresh_token || '',
    expiresAt: Date.now() + (Number(r.expires_in) || 3600) * 1000,
    user: r.user || S.auth.user,
  };
  await setKV(AUTH_KEY, S.auth).catch(() => {});
  return S.auth.accessToken;
}

async function ensureToken(force = false) {
  if (!force && S.auth.accessToken && S.auth.expiresAt - Date.now() > 60000) return S.auth.accessToken;
  const refresh = S.auth.refreshToken || S.cfg.refreshToken;
  if (!refresh) throw new Error('还没有登录，先在接口设置里填刷新令牌');
  return tokenGrant({ grant_type: 'refresh_token', refresh_token: refresh, include_policy: true });
}

function apiHeaders(extra = {}) {
  return appHeaders({ Authorization: 'Bearer ' + S.auth.accessToken, ...extra });
}

async function apiGet(path, params = {}, retry = true) {
  await ensureToken();
  const url = new URL(apiBase() + path);
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== '') url.searchParams.set(k, v);
  }
  const res = await netRequest(url.toString(), { headers: apiHeaders(), timeout: 30000 });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && retry) {
    await ensureToken(true);
    return apiGet(path, params, false);
  }
  if (!res.ok) {
    const msg = (data && data.error && (data.error.user_message || data.error.message)) || `HTTP ${res.status}`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return data;
}

async function apiPost(path, form = {}) {
  await ensureToken();
  const body = new URLSearchParams(form).toString();
  const res = await netRequest(apiBase() + path, {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': 'application/x-www-form-urlencoded' }),
    body,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    const msg = (data && data.error && (data.error.user_message || data.error.message)) || `HTTP ${res.status}`;
    throw new Error(typeof msg === 'string' ? msg : JSON.stringify(msg));
  }
  return true;
}

/* ---------- 图片 ---------- */
function imageHeaders() {
  return { Referer: 'https://www.pixiv.net/' };
}
function proxied(url) {
  if (!url) return '';
  if (url.startsWith('/')) url = apiBase() + url;
  const p = String(S.cfg.imageProxy || '').trim();
  if (!p) return url;
  if (p.includes('{url}')) return p.replace('{url}', encodeURIComponent(url)).replace('{raw}', url);
  return p + encodeURIComponent(url);
}
function imageOf(item) {
  return proxied((item.image_urls && (item.image_urls.large || item.image_urls.medium)) || '');
}

/* ---------- 骨架 ---------- */
function renderShell() {
  const el = shell();
  if (!el) return;
  el.innerHTML = `
    <header class="remote-head">
      <div class="remote-head-txt">
        <h1>Pixiv</h1>
        <p class="sub" id="pixiv-status">未登录</p>
      </div>
      <div class="page-actions">
        <button class="btn sm" type="button" data-p="cfg">接口设置</button>
        <button class="btn sm" type="button" data-p="reload">刷新</button>
      </div>
    </header>
    <div class="remote-cfg" id="pixiv-cfg" hidden>
      <div class="remote-cfg-grid">
        <label class="is-wide"><span>Refresh Token</span><input id="pixiv-token" type="password" spellcheck="false" autocomplete="off" placeholder="Pixiv 登录后的 refresh_token" /></label>
        <label><span>API 地址</span><input id="pixiv-api" type="url" spellcheck="false" placeholder="${DEFAULT_API}" /></label>
        <label><span>图片代理（可选）</span><input id="pixiv-imgproxy" type="text" spellcheck="false" placeholder="https://your-proxy/?url=" /></label>
      </div>
      <div class="remote-cfg-actions">
        <button class="btn sm accent" type="button" data-p="save">保存并登录</button>
        <span class="hint" id="pixiv-cfg-hint">浏览器直接访问 pixiv 会被跨域拦住；桌面版和手机 App 可以直连。</span>
      </div>
    </div>
    <div class="remote-tabs" id="pixiv-tabs">
      <button type="button" data-tab="recommend" class="is-on">推荐</button>
      <button type="button" data-tab="ranking">排行</button>
      <button type="button" data-tab="new">最新</button>
      <button type="button" data-tab="search">搜索</button>
      <button type="button" data-tab="bookmarks">收藏</button>
      <button type="button" data-tab="follow">关注</button>
    </div>
    <div class="remote-toolbar" id="pixiv-toolbar"></div>
    <div class="remote-body" id="pixiv-body"></div>
    <div class="remote-pager" id="pixiv-pager" hidden>
      <button class="btn sm" type="button" data-p="prev">上一页</button>
      <span id="pixiv-page">1</span>
      <button class="btn sm" type="button" data-p="next">下一页</button>
    </div>
    <div class="remote-detail" id="pixiv-detail" hidden></div>`;
  bindShell();
  fillConfig();
}

function bindShell() {
  const el = shell();
  el.addEventListener('click', (e) => {
    const act = e.target.closest('[data-p]');
    if (act) {
      const name = act.dataset.p;
      if (name === 'cfg') {
        const box = document.getElementById('pixiv-cfg');
        box.hidden = !box.hidden;
        if (!box.hidden) document.getElementById('pixiv-token').focus();
        return;
      }
      if (name === 'save') return saveConfig();
      if (name === 'reload') return reload(true);
      if (name === 'prev' && S.offset > 0) { S.offset = Math.max(0, S.offset - 30); return loadList(); }
      if (name === 'next') { S.offset += 30; return loadList(); }
      if (name === 'back') { S.scope = null; S.offset = 0; S.tab = 'recommend'; syncTabs(); renderToolbar(); return loadList(); }
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) {
      S.tab = tab.dataset.tab;
      S.scope = null;
      S.offset = 0;
      syncTabs();
      renderToolbar();
      loadList();
      return;
    }
    const card = e.target.closest('.pixiv-card[data-id]');
    if (card) return openDetail(card.dataset.id);
  });
  el.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.id === 'pixiv-search-form') {
      S.q = document.getElementById('pixiv-q').value.trim();
      S.offset = 0;
      loadList();
    }
  });
  el.addEventListener('change', (e) => {
    if (e.target.id === 'pixiv-ranking') { S.ranking = e.target.value; S.offset = 0; loadList(); }
    if (e.target.id === 'pixiv-kind') { S.contentType = e.target.value; S.offset = 0; loadList(); }
    if (e.target.id === 'pixiv-target') { S.searchTarget = e.target.value; }
    if (e.target.id === 'pixiv-sort') { S.sort = e.target.value; }
  });
}

function fillConfig() {
  const t = document.getElementById('pixiv-token');
  const a = document.getElementById('pixiv-api');
  const p = document.getElementById('pixiv-imgproxy');
  if (t) t.value = S.cfg.refreshToken || S.auth.refreshToken || '';
  if (a) a.value = S.cfg.apiBase || DEFAULT_API;
  if (p) p.value = S.cfg.imageProxy || '';
}

function status(text, bad = false) {
  const el = document.getElementById('pixiv-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', bad);
}

function syncTabs() {
  shell().querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === S.tab));
}

function renderToolbar() {
  const box = document.getElementById('pixiv-toolbar');
  if (!box) return;
  if (S.scope) {
    box.innerHTML = `<div class="remote-chips"><button type="button" class="remote-chip" data-p="back">← 返回</button><span class="remote-scope">${esc(S.scope.label || '')}</span></div>`;
    return;
  }
  if (S.tab === 'ranking') {
    box.innerHTML = `<div class="remote-search"><select id="pixiv-ranking">${
      [['day','日榜'],['week','周榜'],['month','月榜'],['day_male','男性向'],['day_female','女性向'],['week_original','原创'],['week_rookie','新人'],['day_ai','AI 日榜'],['day_r18','R-18 日榜'],['week_r18','R-18 周榜']]
        .map(([v, l]) => `<option value="${v}"${S.ranking === v ? ' selected' : ''}>${l}</option>`).join('')}
    </select></div>`;
    return;
  }
  if (S.tab === 'new') {
    box.innerHTML = `<div class="remote-search"><select id="pixiv-kind">
      <option value="illust"${S.contentType === 'illust' ? ' selected' : ''}>插画</option>
      <option value="manga"${S.contentType === 'manga' ? ' selected' : ''}>漫画</option>
    </select></div>`;
    return;
  }
  if (S.tab === 'search') {
    box.innerHTML = `<form class="remote-search" id="pixiv-search-form">
      <input id="pixiv-q" type="search" value="${esc(S.q)}" placeholder="搜索插画 / 漫画" autocomplete="off" />
      <select id="pixiv-target">
        <option value="partial_match_for_tags"${S.searchTarget === 'partial_match_for_tags' ? ' selected' : ''}>标签（部分匹配）</option>
        <option value="exact_match_for_tags"${S.searchTarget === 'exact_match_for_tags' ? ' selected' : ''}>标签（精确）</option>
        <option value="title_and_caption"${S.searchTarget === 'title_and_caption' ? ' selected' : ''}>标题与说明</option>
      </select>
      <select id="pixiv-sort">
        <option value="date_desc"${S.sort === 'date_desc' ? ' selected' : ''}>最新</option>
        <option value="date_asc"${S.sort === 'date_asc' ? ' selected' : ''}>最早</option>
        <option value="popular_desc"${S.sort === 'popular_desc' ? ' selected' : ''}>热门</option>
      </select>
      <button class="btn sm accent" type="submit">搜索</button>
    </form>`;
    return;
  }
  box.innerHTML = '';
}

/* ---------- 列表 ---------- */
async function reload(showHint = false) {
  if (!S.auth.accessToken && !S.auth.refreshToken && !S.cfg.refreshToken) {
    status('未登录');
    document.getElementById('pixiv-cfg').hidden = false;
    renderBody(remoteEmpty('填好 refresh_token 后就能浏览 Pixiv。'));
    return;
  }
  try {
    status('登录中…');
    await ensureToken();
    const user = S.auth.user;
    status(user ? `已登录 · ${user.name || user.account}` : '已连接');
    S.opened = true;
    renderToolbar();
    await loadList();
    if (showHint) toast('已刷新', 1400);
  } catch (err) {
    status('未登录', true);
    renderBody(remoteError(err));
    document.getElementById('pixiv-cfg').hidden = false;
    if (showHint) document.getElementById('pixiv-cfg-hint').textContent = err.message || String(err);
  }
}

async function saveConfig() {
  const next = {
    refreshToken: document.getElementById('pixiv-token').value.trim(),
    apiBase: document.getElementById('pixiv-api').value.trim() || DEFAULT_API,
    imageProxy: document.getElementById('pixiv-imgproxy').value.trim(),
  };
  if (!next.refreshToken && !S.auth.refreshToken) {
    toast('先填 refresh_token');
    return;
  }
  S.cfg = next;
  await setKV(CFG_KEY, next);
  if (next.refreshToken) {
    S.auth = { ...S.auth, refreshToken: next.refreshToken, accessToken: '', expiresAt: 0 };
    await setKV(AUTH_KEY, S.auth).catch(() => {});
  }
  document.getElementById('pixiv-cfg').hidden = true;
  S.offset = 0;
  S.scope = null;
  await reload(true);
}

async function loadList() {
  if (!S.opened) return reload();
  const body = document.getElementById('pixiv-body');
  body.innerHTML = '<div class="remote-loading"><i></i></div>';
  const pager = document.getElementById('pixiv-pager');
  pager.hidden = true;
  try {
    let data = null;
    if (S.scope) {
      if (S.scope.kind === 'user') {
        data = await apiGet('/v1/user/illusts', { user_id: S.scope.id, type: S.contentType, filter: 'for_android', offset: S.offset });
      } else if (S.scope.kind === 'related') {
        data = await apiGet('/v2/illust/related', { illust_id: S.scope.id, filter: 'for_android' });
      }
    } else if (S.tab === 'recommend') {
      data = await apiGet('/v1/illust/recommended', { filter: 'for_ios', include_ranking_label: 'true', offset: S.offset });
    } else if (S.tab === 'ranking') {
      data = await apiGet('/v1/illust/ranking', { filter: 'for_android', mode: S.ranking, offset: S.offset });
    } else if (S.tab === 'new') {
      data = await apiGet('/v1/illust/new', { content_type: S.contentType, filter: 'for_android' });
    } else if (S.tab === 'search') {
      if (!S.q) { renderBody(remoteEmpty('输入关键词后搜索。')); return; }
      data = await apiGet('/v1/search/illust', {
        word: S.q, filter: 'for_android', merge_plain_keyword_results: 'true',
        search_target: S.searchTarget, sort: S.sort, offset: S.offset,
      });
    } else if (S.tab === 'bookmarks') {
      const uid = S.auth.user && S.auth.user.id;
      if (!uid) throw new Error('登录信息里没有用户 ID，重新登录一次');
      data = await apiGet('/v1/user/bookmarks/illust', { user_id: uid, restrict: 'public', filter: 'for_android', offset: S.offset });
    } else if (S.tab === 'follow') {
      data = await apiGet('/v2/illust/follow', { restrict: 'public', filter: 'for_android', offset: S.offset });
    }
    const items = (data && (data.illusts || [])) || [];
    S.list = items;
    renderCards(items);
    pager.hidden = items.length < 10 || !!S.scope;
    document.getElementById('pixiv-page').textContent = String(Math.floor(S.offset / 30) + 1);
  } catch (err) {
    renderBody(remoteError(err));
  }
}

function renderCards(items) {
  const body = document.getElementById('pixiv-body');
  if (!items.length) { body.innerHTML = remoteEmpty('没有作品。'); return; }
  body.innerHTML = `<div class="remote-grid is-pixiv">${items.map((item) => `
    <article class="remote-card pixiv-card" data-id="${item.id}" tabindex="0">
      <div class="remote-cover"><img alt="" />
        <span class="remote-badge">${item.type === 'manga' ? 'MANGA' : 'ILLUST'}</span>
        ${item.x_restrict > 0 ? '<span class="remote-badge is-r18">R-18</span>' : ''}
        ${item.page_count > 1 ? `<span class="remote-badge is-count">${item.page_count}P</span>` : ''}
      </div>
      <b>${esc(item.title || '无题')}</b>
      <span>${esc((item.user && item.user.name) || '')}</span>
    </article>`).join('')}</div>`;
  body.querySelectorAll('.pixiv-card').forEach((card, i) => {
    remoteImage(card.querySelector('img'), imageOf(items[i]), imageHeaders(), 'p:' + items[i].id);
  });
}

function renderBody(html) {
  const body = document.getElementById('pixiv-body');
  if (body) body.innerHTML = html;
}

/* ---------- 详情 ---------- */
function pagesOf(illust) {
  if (illust.meta_pages && illust.meta_pages.length) {
    return illust.meta_pages.map((p) => proxied(p.image_urls && (p.image_urls.original || p.image_urls.large))).filter(Boolean);
  }
  const single = illust.meta_single_page && illust.meta_single_page.original_image_url;
  return single ? [proxied(single)] : [imageOf(illust)];
}

async function openDetail(id) {
  const box = document.getElementById('pixiv-detail');
  box.hidden = false;
  box.innerHTML = '<div class="remote-loading"><i></i></div>';
  try {
    const data = await apiGet('/v1/illust/detail', { illust_id: id });
    const item = (data && data.illust) || null;
    if (!item) throw new Error('作品不存在');
    const pages = pagesOf(item);
    const tags = (item.tags || []).map((x) => x.name).filter(Boolean);
    box.innerHTML = `
      <div class="remote-detail-head">
        <button class="rv-icon" type="button" data-close-detail aria-label="关闭">✕</button>
        <div class="remote-detail-title"><b>${esc(item.title || '无题')}</b><span>${esc((item.user && item.user.name) || '')} · ${esc(item.create_date || '')}</span></div>
      </div>
      <div class="remote-detail-body">
        <div class="pixiv-preview"><img alt="" /></div>
        <div class="remote-tags">${tags.slice(0, 14).map((x) => `<span>${esc(x)}</span>`).join('')}</div>
        <p class="remote-detail-desc">${esc((item.caption || '').replace(/<[^>]+>/g, '').slice(0, 500))}</p>
        <div class="remote-stats">
          <span>♥ ${fmtNum(item.total_bookmarks || 0)}</span>
          <span>👁 ${fmtNum(item.total_view || 0)}</span>
          <span>${pages.length} 页</span>
          ${item.x_restrict > 0 ? '<span class="is-r18">R-18</span>' : ''}
          ${item.illust_ai_type === 2 ? '<span>AI</span>' : ''}
        </div>
        <div class="remote-detail-actions">
          <button class="btn sm accent" type="button" data-act="read">阅读 ${pages.length} 页</button>
          <button class="btn sm" type="button" data-act="bookmark">${item.is_bookmarked ? '取消收藏' : '收藏'}</button>
          <button class="btn sm" type="button" data-act="related">相关作品</button>
          <button class="btn sm" type="button" data-act="user">作者作品</button>
          ${item.type === 'ugoira' ? '<button class="btn sm" type="button" data-act="ugoira">动图 ZIP</button>' : ''}
        </div>
      </div>`;
    remoteImage(box.querySelector('.pixiv-preview img'), imageOf(item), imageHeaders(), 'p:' + item.id);
    box.querySelector('[data-close-detail]').addEventListener('click', closeDetail);
    box.querySelector('[data-act="read"]').addEventListener('click', () => {
      openViewer({
        title: item.title || '',
        subtitle: (item.user && item.user.name) || '',
        images: pages,
        headers: imageHeaders(),
      });
    });
    box.querySelector('[data-act="bookmark"]').addEventListener('click', async (e) => {
      e.target.disabled = true;
      try {
        if (item.is_bookmarked) await apiPost('/v1/illust/bookmark/delete', { illust_id: item.id });
        else await apiPost('/v2/illust/bookmark/add', { illust_id: item.id, restrict: 'public' });
        toast(item.is_bookmarked ? '已取消收藏' : '已收藏', 1500);
        openDetail(id);
      } catch (err) { toast(err.message || String(err)); e.target.disabled = false; }
    });
    box.querySelector('[data-act="related"]').addEventListener('click', () => {
      closeDetail();
      S.scope = { kind: 'related', id: item.id, label: '相关作品 · ' + (item.title || '') };
      S.offset = 0;
      renderToolbar();
      loadList();
    });
    box.querySelector('[data-act="user"]').addEventListener('click', () => {
      closeDetail();
      S.scope = { kind: 'user', id: item.user.id, label: '作者 · ' + (item.user.name || item.user.account) };
      S.offset = 0;
      renderToolbar();
      loadList();
    });
    box.querySelector('[data-act="ugoira"]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try {
        const meta = await apiGet('/v1/ugoira/metadata', { illust_id: item.id });
        const zip = meta && meta.ugoira_metadata && meta.ugoira_metadata.zip_urls && meta.ugoira_metadata.zip_urls.medium;
        if (!zip) throw new Error('没有拿到动图地址');
        const res = await netRequest(proxied(zip), { headers: imageHeaders(), timeout: 60000 });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = new Blob([await res.arrayBuffer()], { type: 'application/zip' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `pixiv-${item.id}.zip`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      } catch (err) { toast(err.message || String(err)); e.target.disabled = false; }
    });
  } catch (err) {
    box.innerHTML = `<div class="remote-detail-head"><button class="rv-icon" type="button" data-close-detail>✕</button></div>` + remoteError(err);
    box.querySelector('[data-close-detail]').addEventListener('click', closeDetail);
  }
}

function closeDetail() {
  const box = document.getElementById('pixiv-detail');
  if (!box) return;
  box.hidden = true;
  box.innerHTML = '';
}

/* ---------- 入口 ---------- */
export async function initPixivView() {
  if (!shell()) return;
  S.cfg = (await getKV(CFG_KEY, S.cfg).catch(() => S.cfg)) || S.cfg;
  S.auth = (await getKV(AUTH_KEY, S.auth).catch(() => S.auth)) || S.auth;
  renderShell();
  const user = S.auth.user;
  if (S.auth.accessToken && S.auth.expiresAt > Date.now() && user) {
    status(`已登录 · ${user.name || user.account}`);
  } else if (S.cfg.refreshToken) {
    status('待登录');
  }
  window.addEventListener('manbox:view', (e) => {
    if (e.detail && e.detail.view === 'pixiv' && !S.opened) reload();
  });
}
