/* Pixiv：App API 客户端（OAuth 刷新令牌 + App API）。
   页面结构：搜索属于最上级 hero，永远压在最上面；四个主标签（推荐 / 排行 / 最新 / 收藏）
   排在搜索下面；「关注」做成独立药丸按钮放在标签右侧，进入后整块搜索区隐藏。
   入口默认隐藏，设置页解锁后由 main.js 调用 initPixivView()。 */
import { esc, toast, fmtNum } from './ui.js';
import { getKV, setKV, deleteKV } from './db.js';
import { netRequest, netImageURL, streamDownload } from './net.js';
import { remoteImage, remoteError } from './remote-ui.js';
import { openRemoteReader, updateRemoteWorks } from './reader.js';
import { bindSearchHistory } from './searchhistory.js';
import { importRemoteComic, refresh, invalidateLibraryCache, setLibrarySpace } from './library.js';

const CFG_KEY = 'pixiv.cfg';
const AUTH_KEY = 'pixiv.auth';
const HINT_KEY = 'pixiv.hint'; // 新手提示只自动弹一次
const CLIENT_ID = 'MOBrBDS8blbauoSck0ZfDbtuzpyT';
const CLIENT_SECRET = 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj';
const HASH_SALT = '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c';
const UA = 'PixivAndroidApp/5.0.155 (Android 10.0; Pixel C)';
const DEFAULT_API = 'https://app-api.pixiv.net';
const OAUTH_URL = 'https://oauth.secure.pixiv.net/auth/token';
const PAGE = 30;

/* 四个主标签：搜索不是标签，它属于最上面的 hero */
const MAIN_TABS = [
  ['recommend', '推荐'],
  ['ranking', '排行'],
  ['new', '最新'],
  ['bookmarks', '收藏'],
];

/* 排行模式：日 / 周 / 月 / 新人为主，其余保留 App API 支持的模式 */
const RANK_MODES = [
  ['day', '日榜'],
  ['week', '周榜'],
  ['month', '月榜'],
  ['week_rookie', '新人'],
  ['week_original', '原创'],
  ['day_male', '男性向'],
  ['day_female', '女性向'],
];

const S = {
  cfg: { apiBase: DEFAULT_API, refreshToken: '', imageProxy: '' },
  auth: { accessToken: '', refreshToken: '', expiresAt: 0, user: null },
  tab: 'recommend', // recommend | ranking | new | bookmarks | search | follow
  followMode: 'works', // works 关注的人的最新作品 | users 画师列表
  followRestrict: 'public', // public | private
  bookmarkRestrict: 'public',
  age: 'all', // all 全部 | safe 全年龄 | r18 只看 R18
  ranking: 'day',
  contentType: 'illust',
  searchTarget: 'partial_match_for_tags',
  sort: 'date_desc',
  q: '',
  searchFrom: 'recommend',
  offset: 0,
  list: [],
  scope: null, // { kind: 'user' | 'related', id, name }
  detail: null,
  opened: false,
  loading: false,
  settingsOpen: false,
  tokenBusy: false,
  hint: false, // 抽屉的新手自动弹出是否已经用过
  selfId: '', // 只在本地存过 refresh_token 时，用 /v1/user/me/state 补回来的 uid
  detailList: [], // 从画师页 / 个人空间进入详情时，作者的作品顺序
  detailListUid: 0, // 这份列表属于哪个作者；对不上就重新按作者拉
  artistType: 'illust', // 个人空间：illust 插画 | manga 漫画 | novel 小说
  usersCache: {}, // key = restrict:offset，公开 / 私密切换不重复拉取
  artistCache: {}, // user_id -> /v1/user/detail，个人空间头部只拉一次
  dl: { key: '', title: '', done: 0, total: 0, state: 'idle', error: '' }, // 保存到隐私书架的全局任务
  totalPages: 0, // 0 = 还没探测
  pageKey: '', // 当前列表指纹，变了就清空 totalPages
  pageProbing: false,
  pagerVisible: false,
  pageMore: false,
  hasItems: false, // 列表里真的有内容，顶部条才显示
  fallbackNoted: false, // 「读不到 uid，用关注动态兜底」只提示一次
};

let reqSeq = 0;
let detailSeq = 0;

const shell = () => document.getElementById('pixiv-shell');
const qs = (sel) => {
  const el = shell();
  return el ? el.querySelector(sel) : null;
};
const qsAll = (sel) => {
  const el = shell();
  return el ? Array.from(el.querySelectorAll(sel)) : [];
};

/* 分页控件生成两份：顶部（is-top，更紧凑）+ 底部，靠 data-pg 找控件 */
function pagerHtml() {
  return `<div class="px-pager-scroll">
            <button class="px-page-btn" type="button" data-p="first" data-pg="first">⏮ 首页</button>
            <span class="px-page-jump">
              <input class="px-page-input" data-pg="input" type="text" inputmode="numeric" value="1" aria-label="页码" />
              <span class="px-page-total" data-pg="totalbox">/ 共 <em data-pg="total">?</em> 页</span>
            </span>
            <button class="px-page-btn" type="button" data-p="last" data-pg="last" hidden>⏭ 末页</button>
            <button class="px-page-btn" type="button" data-p="prev" data-pg="prev">上一页</button>
            <button class="px-page-btn" type="button" data-p="next" data-pg="next">下一页</button>
          </div>`;
}
const apiBase = () => String(S.cfg.apiBase || DEFAULT_API).replace(/\/+$/, '');
const myId = () => (S.auth.user && S.auth.user.id) || 0;

/* 在 /v1/user/me/state 这种结构未知的返回里递归找 uid */
function deepUserId(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 5) return '';
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = deepUserId(v, depth + 1);
      if (hit) return hit;
    }
    return '';
  }
  if (node.user && node.user.id) return String(node.user.id);
  if (node.user_id) return String(node.user_id);
  if (node.userId) return String(node.userId);
  if (node.id) return String(node.id);
  for (const v of Object.values(node)) {
    const hit = deepUserId(v, depth + 1);
    if (hit) return hit;
  }
  return '';
}

/* 只存过 refresh_token 时 S.auth.user 可能没 id：
   1) 令牌响应里的 user（已在 S.auth.user） 2) /v1/user/me/state 里递归找；都没有就返回空串，不抛错 */
async function ensureMyId() {
  const known = myId();
  if (known) return String(known);
  if (S.selfId) return S.selfId;
  let uid = '';
  try {
    const d = await apiGet('/v1/user/me/state');
    uid = deepUserId(d);
  } catch (err) {
    uid = '';
  }
  if (!uid) return '';
  S.selfId = uid;
  S.auth = { ...S.auth, user: { ...(S.auth.user || {}), id: uid } };
  await setKV(AUTH_KEY, S.auth).catch(() => {});
  paintAccount();
  return uid;
}

const hasCredential = () => !!(S.auth.refreshToken || S.cfg.refreshToken);
const tokenTool = () => (window.manbox && window.manbox.pixivToken) || null;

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
function avatarOf(user) {
  const urls = (user && user.profile_image_urls) || {};
  return proxied(urls.px_170x170 || urls.medium || urls.px_16x16 || '');
}

/* ---------- 骨架 ---------- */
function renderShell() {
  const el = shell();
  if (!el) return;
  el.innerHTML = `
    <div class="px">
      <section class="px-hero" id="px-hero">
        <div class="px-hero-top">
          <div class="px-brand">
            <span class="px-mark" aria-hidden="true">P</span>
            <div class="px-brand-txt">
              <b>Pixiv</b>
              <i id="px-account-sub">未登录</i>
            </div>
          </div>
          <div class="px-hero-side">
            <span class="px-account">
              <span class="px-avatar"><img id="px-account-img" alt="" hidden /><i id="px-account-letter">P</i></span>
              <span class="px-account-name" id="px-account-name">未登录</span>
            </span>
            <button class="px-icon-btn" type="button" data-p="settings" aria-label="接口设置" title="接口设置">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.1 14.6a1.5 1.5 0 0 0 .3 1.65l.05.06a1.8 1.8 0 1 1-2.55 2.55l-.06-.05a1.5 1.5 0 0 0-1.65-.3 1.5 1.5 0 0 0-.9 1.37V20a1.8 1.8 0 1 1-3.6 0v-.1a1.5 1.5 0 0 0-.98-1.37 1.5 1.5 0 0 0-1.65.3l-.06.05A1.8 1.8 0 1 1 4.5 16.3l.05-.06a1.5 1.5 0 0 0 .3-1.65 1.5 1.5 0 0 0-1.37-.9H3.4a1.8 1.8 0 1 1 0-3.6h.1a1.5 1.5 0 0 0 1.37-.98 1.5 1.5 0 0 0-.3-1.65L4.5 7.4A1.8 1.8 0 1 1 7.06 4.85l.05.05a1.5 1.5 0 0 0 1.65.3h.07a1.5 1.5 0 0 0 .9-1.37V3.7a1.8 1.8 0 1 1 3.6 0v.1a1.5 1.5 0 0 0 .9 1.37 1.5 1.5 0 0 0 1.65-.3l.06-.05a1.8 1.8 0 1 1 2.55 2.55l-.05.06a1.5 1.5 0 0 0-.3 1.65v.07a1.5 1.5 0 0 0 1.37.9h.1a1.8 1.8 0 1 1 0 3.6h-.1a1.5 1.5 0 0 0-1.37.9z" />
              </svg>
            </button>
          </div>
        </div>
        <form class="px-search" id="px-search-form" autocomplete="off" role="search">
          <svg class="px-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
            <circle cx="11" cy="11" r="6.4" /><path d="m15.8 15.8 4.2 4.2" stroke-linecap="round" />
          </svg>
          <input id="px-q" type="search" placeholder="搜索作品、标签或画师" spellcheck="false" autocomplete="off" />
          <button class="px-search-btn" type="submit">搜索</button>
        </form>
        <div class="px-filters">
          <div class="px-seg" data-seg="age">
            <button type="button" data-age="all" class="is-on">全部</button>
            <button type="button" data-age="safe">全年龄</button>
            <button type="button" data-age="r18">R18</button>
          </div>
          <span class="px-filters-sep" aria-hidden="true"></span>
          <div class="px-seg" data-seg="kind">
            <button type="button" data-kind="illust" class="is-on">插画</button>
            <button type="button" data-kind="manga">漫画</button>
          </div>
        </div>
      </section>

      <div class="px-drawer" id="px-drawer" hidden>
        <div class="px-veil" data-p="settings-close" aria-hidden="true"></div>
        <aside class="px-panel" id="pixiv-cfg" role="dialog" aria-modal="true" aria-label="接口设置">
        <div class="px-panel-head">
          <div>
            <b>接口设置</b>
            <span>App API 直连，桌面版与手机 App 可用</span>
          </div>
          <button class="px-icon-btn" type="button" data-p="settings-close" aria-label="收起设置">✕</button>
        </div>

        <div class="px-acct-card">
          <span class="px-avatar is-lg"><img id="px-cfg-img" alt="" hidden /><i id="px-cfg-letter">P</i></span>
          <div class="px-acct-txt">
            <b id="px-cfg-name">未登录</b>
            <i id="px-cfg-uid">填入 refresh_token 后开始</i>
          </div>
          <button class="btn sm ghost" type="button" data-p="logout">退出登录</button>
        </div>

        <div class="px-field">
          <label for="pixiv-token">Refresh Token</label>
          <div class="px-input">
            <input id="pixiv-token" type="password" spellcheck="false" autocomplete="off" placeholder="Pixiv 登录后的 refresh_token" />
            <button class="px-eye" type="button" data-p="toggle-token">显示</button>
          </div>
        </div>

        <div class="px-field-row">
          <div class="px-field">
            <label for="pixiv-api">API 地址</label>
            <input id="pixiv-api" type="url" spellcheck="false" placeholder="${DEFAULT_API}" />
          </div>
          <div class="px-field">
            <label for="pixiv-imgproxy">图片代理（可选）</label>
            <input id="pixiv-imgproxy" type="text" spellcheck="false" placeholder="https://your-proxy/?url=" />
          </div>
        </div>

        <div class="px-tool">
          <div class="px-tool-head">
            <b>获取 Refresh Token</b>
            <span class="px-tag is-off" id="px-tool-badge">检测中</span>
          </div>
          <ol class="px-tool-steps" id="px-tool-steps">
            <li><b>在电脑上运行</b> pixiv-token-tool（本项目集成的本地工具）</li>
            <li><b>浏览器登录</b> 你的 Pixiv 账号，等工具把 token 取回来</li>
            <li><b>复制 refresh_token</b>，粘贴到上面的输入框</li>
          </ol>
          <div class="px-tool-actions">
            <button class="btn sm accent" type="button" data-p="token-run" id="px-token-run" hidden>一键获取</button>
            <span class="px-tool-state" id="px-tool-state">检测本地工具…</span>
          </div>
          <pre class="px-tool-log" id="px-tool-log" hidden></pre>
        </div>

        <div class="px-panel-actions">
          <button class="btn accent" type="button" data-p="save">保存并登录</button>
          <p class="px-hint">浏览器直接访问 pixiv 会被跨域拦住；桌面版和手机 App 可以直连。</p>
        </div>
        </aside>
      </div>

      <div class="px-tabs">
        <div class="px-tabs-main" role="tablist">
          ${MAIN_TABS.map(([k, l]) => `<button type="button" data-tab="${k}">${l}</button>`).join('')}
        </div>
        <span class="px-tabs-sep" aria-hidden="true"></span>
        <button class="px-follow-pill" type="button" data-p="follow" id="px-follow-pill">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
            <path d="M15 19.5v-1.7a3.5 3.5 0 0 0-3.5-3.5H6.5A3.5 3.5 0 0 0 3 17.8v1.7" /><circle cx="9" cy="7.6" r="3.4" /><path d="M18 7.6v6M21 10.6h-6" />
          </svg>
          <span>关注</span>
        </button>
      </div>

      <div class="px-sub" id="px-sub" hidden></div>
      <div class="px-pager is-top" id="px-pager-top" data-pager hidden>${pagerHtml()}</div>
      <div class="px-body" id="px-body"></div>
      <div class="px-pager" id="px-pager" data-pager hidden>${pagerHtml()}</div>
      <div class="px-modal" id="pixiv-detail" hidden>
        <div class="px-modal-mask" data-p="detail-close" aria-hidden="true"></div>
        <div class="px-modal-card" id="pixiv-detail-card"></div>
      </div>
    </div>`;
  bindShell();
  fillConfig();
  paintAccount();
  paintTokenTool();
}

/* 事件全部委托到 #pixiv-shell，列表 / 详情重绘后不用重新绑事件 */
function bindShell() {
  const el = shell();
  if (!el) return;
  el.addEventListener('click', (e) => {
    const actEl = e.target.closest('[data-p]');
    if (actEl) { onAction(actEl.dataset.p, actEl); return; }
    const tabEl = e.target.closest('[data-tab]');
    if (tabEl) { switchTab(tabEl.dataset.tab); return; }
    const ageEl = e.target.closest('[data-age]');
    if (ageEl) { setAge(ageEl.dataset.age); return; }
    const kindEl = e.target.closest('[data-kind]');
    if (kindEl) { S.contentType = kindEl.dataset.kind; S.offset = 0; paintSeg(); loadList(); return; }
    const rankEl = e.target.closest('[data-rank]');
    if (rankEl) { S.ranking = rankEl.dataset.rank; S.offset = 0; renderSub(); loadList(); return; }
    const fmodeEl = e.target.closest('[data-fmode]');
    if (fmodeEl) { S.followMode = fmodeEl.dataset.fmode; S.offset = 0; renderSub(); loadList(); return; }
    const frEl = e.target.closest('[data-frestrict]');
    if (frEl) {
      S.followRestrict = frEl.dataset.frestrict;
      S.usersCache = {};
      S.artistCache = {};
      S.offset = 0;
      renderSub();
      loadList();
      return;
    }
    const brEl = e.target.closest('[data-brestrict]');
    if (brEl) { S.bookmarkRestrict = brEl.dataset.brestrict; S.offset = 0; renderSub(); loadList(); return; }
    const workEl = e.target.closest('[data-work]');
    if (workEl) {
      const row = workEl.closest('.px-urow');
      const works = (row && userWorksCache[row.dataset.uid]) || [];
      S.detailList = works;
      S.detailListUid = Number(row && row.dataset.uid) || 0;
      openDetail(workEl.dataset.work);
      return;
    }
    const atypeEl = e.target.closest('[data-atype]');
    if (atypeEl) {
      S.artistType = atypeEl.dataset.atype;
      S.offset = 0;
      loadList();
      return;
    }
    const userEl = e.target.closest('[data-uid]');
    if (userEl) {
      const modal = qs('#pixiv-detail');
      if (modal && !modal.hidden) closeDetail(); // 从详情里点画师：先收起弹窗再进画师页
      openArtist(userEl.dataset.uid, userEl.dataset.uname || '');
      return;
    }
    const novelEl = e.target.closest('[data-novel]');
    if (novelEl) {
      window.open('https://www.pixiv.net/novel/show.php?id=' + encodeURIComponent(novelEl.dataset.novel), '_blank', 'noopener');
      return;
    }
    const cardEl = e.target.closest('.px-card[data-id]');
    if (cardEl) {
      if (S.scope && S.list && S.list.length) {
        S.detailList = S.list;
        S.detailListUid = Number(S.scope.id) || 0;
      } else {
        S.detailListUid = 0;
      }
      openDetail(cardEl.dataset.id);
      return;
    }
  });
  el.addEventListener('submit', (e) => {
    if (e.target.id !== 'px-search-form') return;
    e.preventDefault();
    submitSearch();
  });
  el.addEventListener('change', (e) => {
    if (e.target.id === 'px-target') { S.searchTarget = e.target.value; S.offset = 0; loadList(); }
    if (e.target.id === 'px-sort') { S.sort = e.target.value; S.offset = 0; loadList(); }
  });
  el.addEventListener('input', (e) => {
    if (!e.target.dataset || e.target.dataset.pg !== 'input') return;
    const digits = e.target.value.replace(/[^\d]/g, '');
    if (digits !== e.target.value) e.target.value = digits;
  });
  el.addEventListener('keydown', (e) => {
    if (e.target.dataset && e.target.dataset.pg === 'input') {
      if (e.key === 'Enter') { e.preventDefault(); jumpToPage(e.target.value); return; }
      if (e.key === 'Escape') {
        e.stopPropagation(); // 只还原页码，不要再顺带关掉设置抽屉
        e.target.value = String(currentPage());
        e.target.blur();
        return;
      }
      return;
    }
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('.px-card[data-id]');
    if (card) {
      e.preventDefault();
      openDetail(card.dataset.id);
      return;
    }
  });
}

function onAction(name, el) {
  switch (name) {
    case 'settings': toggleSettings(); break;
    case 'settings-close': toggleSettings(false); break;
    case 'save': saveConfig(); break;
    case 'logout': logout(); break;
    case 'toggle-token': toggleTokenVisible(el); break;
    case 'token-run': runTokenTool(el); break;
    case 'follow': openFollow(); break;
    case 'back': goBack(); break;
    case 'retry': loadList(); break;
    case 'first': if (S.offset > 0) { S.offset = 0; loadList(); } break;
    case 'prev': if (S.offset > 0) { S.offset = Math.max(0, S.offset - PAGE); loadList(); } break;
    case 'next':
      if (S.totalPages && currentPage() >= S.totalPages) break;
      S.offset += PAGE;
      loadList();
      break;
    case 'last': probeTotalPages(); break;
    case 'detail-close': closeDetail(); break;
    case 'read': readDetail(0); break;
    case 'thumb': readDetail(el.dataset.idx); break;
    case 'desc': toggleDesc(el); break;
    case 'bookmark': toggleBookmark(el); break;
    case 'save-work': saveToLibrary(el); break;
    case 'related': openRelated(); break;
    case 'prev-work': stepWork(-1); break;
    case 'next-work': stepWork(1); break;
    case 'ugoira': downloadUgoira(el); break;
    default: break;
  }
}

/* ---------- 头部 / 设置 ---------- */
function fillConfig() {
  const t = qs('#pixiv-token');
  const a = qs('#pixiv-api');
  const p = qs('#pixiv-imgproxy');
  if (t) t.value = S.cfg.refreshToken || S.auth.refreshToken || '';
  if (a) a.value = S.cfg.apiBase || DEFAULT_API;
  if (p) p.value = S.cfg.imageProxy || '';
}

function paintAccount() {
  const user = S.auth.user;
  const name = user ? (user.name || user.account || `uid ${user.id}`) : '';
  const letter = (name || 'P').slice(0, 1).toUpperCase();
  const url = user ? avatarOf(user) : '';

  const img = qs('#px-account-img');
  const letterEl = qs('#px-account-letter');
  const nameEl = qs('#px-account-name');
  if (nameEl) nameEl.textContent = name || '未登录';
  if (letterEl) letterEl.textContent = letter;
  if (img) {
    img.hidden = !url;
    if (url) remoteImage(img, url, imageHeaders(), 'u:' + user.id);
  }

  const cimg = qs('#px-cfg-img');
  const cletter = qs('#px-cfg-letter');
  const cname = qs('#px-cfg-name');
  const cuid = qs('#px-cfg-uid');
  if (cletter) cletter.textContent = letter;
  if (cname) cname.textContent = name || '未登录';
  if (cuid) cuid.textContent = user ? `uid ${user.id}` : (hasCredential() ? '有刷新令牌，还没验证' : '填入 refresh_token 后开始');
  if (cimg) {
    cimg.hidden = !url;
    if (url) remoteImage(cimg, url, imageHeaders(), 'u:' + user.id);
  }
  paintStatus();
}

function paintStatus(text, bad = false) {
  const el = qs('#px-account-sub');
  if (!el) return;
  const user = S.auth.user;
  const fallback = user
    ? `已登录 · ${user.name || user.account || 'uid ' + user.id}`
    : (hasCredential() ? '待登录' : '未登录');
  el.textContent = text || fallback;
  el.classList.toggle('is-error', !!bad);
  el.classList.toggle('is-on', !!user && !bad);
}

function toggleSettings(force) {
  const drawer = qs('#px-drawer');
  if (!drawer) return;
  const open = typeof force === 'boolean' ? force : drawer.hidden;
  drawer.hidden = !open;
  S.settingsOpen = open;
  const btn = qs('[data-p="settings"]');
  if (btn) {
    btn.classList.toggle('is-on', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  if (!open) return;
  fillConfig();
  paintTokenTool();
}

function toggleTokenVisible(btn) {
  const input = qs('#pixiv-token');
  if (!input) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.textContent = show ? '隐藏' : '显示';
}

function paintSeg() {
  const age = qs('[data-seg="age"]');
  if (age) age.querySelectorAll('[data-age]').forEach((b) => b.classList.toggle('is-on', b.dataset.age === S.age));
  const kind = qs('[data-seg="kind"]');
  if (kind) kind.querySelectorAll('[data-kind]').forEach((b) => b.classList.toggle('is-on', b.dataset.kind === S.contentType));
}

function setAge(v) {
  const next = v === 'safe' || v === 'r18' ? v : 'all';
  if (S.age === next) return;
  S.age = next;
  S.offset = 0;
  paintSeg();
  renderSub();
  loadList();
}

/* ---------- 标签 / 二级栏 ---------- */
function syncUI() {
  const hero = qs('#px-hero');
  if (hero) hero.hidden = S.tab === 'follow';
  const tabs = qs('.px-tabs-main');
  if (tabs) tabs.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === S.tab));
  const pill = qs('#px-follow-pill');
  if (pill) pill.classList.toggle('is-on', S.tab === 'follow');
  const input = qs('#px-q');
  if (input && document.activeElement !== input) input.value = S.q;
  paintSeg();
  renderSub();
}

function renderSub() {
  const sub = qs('#px-sub');
  if (!sub) return;
  const rows = [];
  if (S.scope) {
    const label = S.scope.name || (S.scope.kind === 'related' ? '相关作品' : '画师');
    const tag = S.scope.kind === 'related' ? '相关作品' : '个人空间';
    rows.push(`<div class="px-sub-row">
      <button class="px-back" type="button" data-p="back">← 返回</button>
      <span class="px-sub-title">${esc(label)}</span>
      <span class="px-sub-tag">${tag}</span>
    </div>`);
  } else if (S.tab === 'follow') {
    rows.push(`<div class="px-sub-row">
      <div class="px-seg" data-seg="fmode">
        <button type="button" data-fmode="works" class="${S.followMode === 'works' ? 'is-on' : ''}">最新作品</button>
        <button type="button" data-fmode="users" class="${S.followMode === 'users' ? 'is-on' : ''}">画师</button>
      </div>
      <span class="px-filters-sep" aria-hidden="true"></span>
      <div class="px-seg" data-seg="frestrict">
        <button type="button" data-frestrict="public" class="${S.followRestrict === 'public' ? 'is-on' : ''}">公开</button>
        <button type="button" data-frestrict="private" class="${S.followRestrict === 'private' ? 'is-on' : ''}">私密</button>
      </div>
      <span class="px-sub-tag">${S.followMode === 'works' ? '关注的人最近发的作品' : '关注中的画师'}</span>
    </div>`);
  } else if (S.tab === 'ranking') {
    rows.push(`<div class="px-sub-row"><div class="px-chips">${
      RANK_MODES.map(([k, l]) => `<button type="button" data-rank="${k}" class="${S.ranking === k ? 'is-on' : ''}">${l}</button>`).join('')
    }</div></div>`);
  } else if (S.tab === 'bookmarks') {
    rows.push(`<div class="px-sub-row">
      <div class="px-seg" data-seg="brestrict">
        <button type="button" data-brestrict="public" class="${S.bookmarkRestrict === 'public' ? 'is-on' : ''}">公开</button>
        <button type="button" data-brestrict="private" class="${S.bookmarkRestrict === 'private' ? 'is-on' : ''}">私密</button>
      </div>
      <span class="px-sub-tag">我的收藏夹</span>
    </div>`);
  } else if (S.tab === 'search') {
    rows.push(`<div class="px-sub-row">
      <button class="px-back" type="button" data-p="back">← 返回</button>
      <span class="px-sub-title">搜索「${esc(S.q)}」</span>
    </div>
    <div class="px-sub-row">
      <label class="px-select"><select id="px-target">${
        [['partial_match_for_tags', '标签（部分匹配）'], ['exact_match_for_tags', '标签（精确）'], ['title_and_caption', '标题与说明']]
          .map(([v, l]) => `<option value="${v}"${S.searchTarget === v ? ' selected' : ''}>${l}</option>`).join('')
      }</select></label>
      <label class="px-select"><select id="px-sort">${
        [['date_desc', '最新发布'], ['date_asc', '最早发布'], ['popular_desc', '热门优先']]
          .map(([v, l]) => `<option value="${v}"${S.sort === v ? ' selected' : ''}>${l}</option>`).join('')
      }</select></label>
    </div>`);
  }
  sub.innerHTML = rows.join('');
  sub.hidden = rows.length === 0;
}

function switchTab(tab) {
  if (S.tab === tab && !S.scope) return;
  if (S.tab !== 'search' && S.tab !== 'follow') S.searchFrom = S.tab;
  S.tab = tab;
  S.scope = null;
  S.offset = 0;
  syncUI();
  loadList();
}

function openFollow() {
  if (S.tab === 'follow' && !S.scope) return;
  if (S.tab !== 'search' && S.tab !== 'follow') S.searchFrom = S.tab;
  S.tab = 'follow';
  S.scope = null;
  S.offset = 0;
  syncUI();
  loadList();
}

function submitSearch() {
  const input = qs('#px-q');
  const word = ((input && input.value) || '').trim();
  if (!word) {
    toast('输入关键词再搜索');
    if (input) input.focus();
    return;
  }
  if (S.tab !== 'search' && S.tab !== 'follow') S.searchFrom = S.tab;
  S.q = word;
  S.tab = 'search';
  S.scope = null;
  S.offset = 0;
  syncUI();
  loadList();
}

function goBack() {
  if (S.scope) {
    S.scope = null;
    S.offset = 0;
    syncUI();
    loadList();
    return;
  }
  if (S.tab === 'search') {
    S.tab = S.searchFrom || 'recommend';
    S.offset = 0;
    syncUI();
    loadList();
  }
}

function openArtist(id, name) {
  if (!id) return;
  S.scope = { kind: 'user', id: String(id), name: name || '' };
  S.artistType = 'illust';
  S.offset = 0;
  syncUI();
  loadList();
}

/* 个人空间头部：作品、关注、粉丝数这些都在 /v1/user/detail 里 */
async function loadArtistProfile(id) {
  const hit = S.artistCache[id];
  if (hit) return hit;
  try {
    const d = await apiGet('/v1/user/detail', { user_id: id, filter: 'for_ios' });
    if (d) S.artistCache[id] = d;
    return d || null;
  } catch (err) {
    return null;
  }
}

/* ---------- 数据 ---------- */
/* 不同端点字段不一致：有的包在 illust 里，有的用 is_r18 / illust_content_type.sexual，
   统一抹平成 isR18，列表 / 筛选 / 角标都只看这个结果 */
const R18_TAGS = ['r-18', 'r18', 'r-18g', 'r18g'];

function normalizeIllust(raw) {
  const item = (raw && raw.illust) || raw || {};
  const ct = item.illust_content_type || {};
  const tags = (item.tags || []).map((t) => String((t && t.name) || t || '').toLowerCase().replace(/\s+/g, ''));
  const isR18 = Number(item.x_restrict) > 0
    || item.is_r18 === true
    || Number(ct.sexual) > 0
    || tags.some((t) => R18_TAGS.indexOf(t) >= 0);
  return { ...item, isR18 };
}

/* 全部不过滤；全年龄只要 isR18 为假；R18 只要 isR18 为真 */
function applyAge(items) {
  if (S.age === 'all') return items;
  if (S.age === 'safe') return items.filter((it) => !it.isR18);
  return items.filter((it) => it.isR18);
}

function pageInfo(data, items) {
  if (data && Object.prototype.hasOwnProperty.call(data, 'next_url')) return !!data.next_url;
  return items.length >= PAGE;
}

/* offset 可显式传入，探测末页时直接指定页码偏移，不动 S.offset */
async function fetchIllustPage(offset = S.offset) {
  if (S.scope) {
    if (S.scope.kind === 'related') {
      const d = await apiGet('/v2/illust/related', { illust_id: S.scope.id, filter: 'for_ios' });
      return { items: (d && d.illusts) || [], more: false };
    }
    if (S.artistType === 'novel') {
      const d = await apiGet('/v1/user/novels', { user_id: S.scope.id, offset });
      const items = (d && d.novels) || [];
      return { items, more: pageInfo(d, items) };
    }
    const d = await apiGet('/v1/user/illusts', { user_id: S.scope.id, type: S.artistType, filter: 'for_ios', offset });
    const items = (d && d.illusts) || [];
    return { items, more: pageInfo(d, items) };
  }
  if (S.tab === 'recommend') {
    const d = await apiGet('/v1/illust/recommended', { content_type: S.contentType, include_ranking_label: 'true', filter: 'for_ios', offset });
    const items = (d && d.illusts) || [];
    return { items, more: pageInfo(d, items) };
  }
  if (S.tab === 'ranking') {
    const d = await apiGet('/v1/illust/ranking', { mode: S.ranking, filter: 'for_ios', offset });
    const items = (d && d.illusts) || [];
    return { items, more: pageInfo(d, items) };
  }
  if (S.tab === 'new') {
    // 最新接口不支持 offset：翻页直接停在第一页，不再发请求
    if (offset > 0) return { items: [], more: false };
    const d = await apiGet('/v1/illust/new', { content_type: S.contentType, filter: 'for_ios' });
    return { items: (d && d.illusts) || [], more: false };
  }
  if (S.tab === 'bookmarks') {
    const uid = await ensureMyId();
    if (!uid) throw new Error('读不到账号 ID，请重新保存一次令牌以读取账号信息');
    const d = await apiGet('/v1/user/bookmarks/illust', { user_id: uid, restrict: S.bookmarkRestrict, filter: 'for_ios', offset });
    const items = (d && d.illusts) || [];
    return { items, more: pageInfo(d, items) };
  }
  if (S.tab === 'search') return searchPage(offset);
  if (S.tab === 'follow') return followWorksPage(offset);
  return { items: [], more: false };
}

async function searchPage(offset = S.offset) {
  const base = {
    word: S.q,
    search_target: S.searchTarget,
    sort: S.sort,
    filter: 'for_ios',
    merge_plain_keyword_results: 'true',
    offset,
  };
  let d = null;
  try {
    d = await apiGet('/v1/search/illust', { ...base, mode: S.age });
  } catch (err) {
    // 有的版本不认 mode（例如 all），退回不带 mode 的请求，年龄分级交给本地过滤
    d = await apiGet('/v1/search/illust', base);
  }
  const items = (d && d.illusts) || [];
  return { items, more: pageInfo(d, items) };
}

/* 关注动态：v1 在部分账号 / 区域已经下线，统一按 v1 → v2 依次尝试 */
async function followFeed(restrict, offset) {
  const params = { restrict, filter: 'for_ios', offset };
  try {
    return await apiGet('/v1/illust/follow', params);
  } catch (err) {
    return await apiGet('/v2/illust/follow', params);
  }
}

async function followWorksPage(offset = S.offset) {
  const d = await followFeed(S.followRestrict, offset);
  const items = (d && d.illusts) || [];
  return { items, more: pageInfo(d, items) };
}

function pickUsers(d) {
  const raw = (d && (d.users || d.preview || d.list)) || [];
  const items = [];
  const seen = new Set();
  for (const row of raw) {
    const user = (row && row.user) || row; // 每项可能是 { is_followed, user }，也可能直接是画师对象
    if (!user || !user.id) continue;
    const id = String(user.id);
    if (seen.has(id)) continue;
    seen.add(id);
    items.push({ user, is_followed: true });
  }
  return items;
}

async function usersFromFollowFeed(seenIds) {
  // 关注列表接口在某些账号 / 区域会 403 或空，退一步从关注动态里收集作者
  const seen = new Set(seenIds || []);
  const out = [];
  for (let round = 0; round < 3; round++) {
    let feed = null;
    try {
      feed = await followFeed(S.followRestrict, round * PAGE);
    } catch (err) {
      // 私密关注受限时，第一轮先用公开动态兜一次
      if (round > 0 || S.followRestrict === 'public') throw err;
      feed = await followFeed('public', 0);
    }
    const rows = (feed && feed.illusts) || [];
    for (const ill of rows) {
      const item = normalizeIllust(ill);
      const u = item.user;
      if (!u || !u.id || seen.has(String(u.id))) continue;
      seen.add(String(u.id));
      out.push({ user: u, is_followed: true, fromFeed: true });
    }
    if (!feed || !feed.next_url) break;
  }
  return out;
}

async function followUsersPage() {
  const key = S.followRestrict + ':' + S.offset;
  const hit = S.usersCache[key];
  if (hit) return hit;

  const uid = await ensureMyId();
  let items = [];
  let d = null;
  let fromFeed = false;

  if (uid) {
    const params = { user_id: uid, restrict: S.followRestrict, offset: S.offset };
    for (const path of ['/v1/user/following', '/v2/user/following']) {
      try {
        d = await apiGet(path, params);
        items = pickUsers(d);
        if (items.length) break;
      } catch (err) {
        d = null;
        // 私密关注被拒（没开私密关注 / 权限不足）时，退回公开关注再试一次
        if (S.followRestrict === 'private') {
          try {
            d = await apiGet(path, { ...params, restrict: 'public' });
            items = pickUsers(d);
            if (items.length) { toast('私密关注取不到，已按公开关注显示', 2400); break; }
          } catch (err2) {
            d = null;
          }
        }
      }
    }
  }

  if (!items.length) {
    // 没有 uid / 接口失败：从关注动态里收集作者兜底，别把「端点不存在」丢给用户
    if (!S.fallbackNoted) {
      S.fallbackNoted = true;
      toast(uid ? '关注列表接口没返回，先用关注动态里的画师代替' : '读不到账号 ID，先用关注动态里的画师代替', 2600);
    }
    try {
      const extra = await usersFromFollowFeed([]);
      if (extra.length) { items = extra; fromFeed = true; }
    } catch (err) {
      items = [];
    }
  }

  if (!items.length) throw new Error('关注列表暂时取不到，点重试或切到公开关注');

  const page = { items, more: fromFeed ? false : pageInfo(d, items), fromFeed };
  if (!fromFeed) S.usersCache[key] = page;
  return page;
}

/* ---------- 列表渲染 ---------- */
function renderSkeleton(n = 12) {
  const body = qs('#px-body');
  if (!body) return;
  const one = '<div class="px-card is-skeleton"><div class="px-cover"></div><span class="px-skel-line"></span><span class="px-skel-line is-short"></span></div>';
  body.innerHTML = `<div class="px-grid">${Array.from({ length: n }, () => one).join('')}</div>`;
}

function renderCards(items) {
  const body = qs('#px-body');
  if (!body) return;
  body.innerHTML = `<div class="px-grid">${items.map(cardHtml).join('')}</div>`;
  const imgs = body.querySelectorAll('.px-card img');
  items.forEach((item, i) => remoteImage(imgs[i], imageOf(item), imageHeaders(), 'p:' + item.id));
}

function cardHtml(item) {
  const r18 = !!item.isR18;
  const ugoira = item.type === 'ugoira' || Number(item.illust_type) === 2;
  return `<article class="px-card" data-id="${item.id}" tabindex="0" role="button" aria-label="${esc(item.title || '无题')}">
    <div class="px-cover">
      <img alt="" />
      ${r18 ? '<span class="px-badge is-r18">R-18</span>' : ''}
      ${ugoira ? '<span class="px-badge is-ugoira">动图</span>' : ''}
      ${Number(item.page_count) > 1 ? `<span class="px-badge is-count">${item.page_count}P</span>` : ''}
    </div>
    <b class="px-card-title">${esc(item.title || '无题')}</b>
    <div class="px-card-meta">
      <span class="px-card-user">${esc((item.user && item.user.name) || '')}</span>
      <span class="px-card-like">♥ ${fmtNum(item.total_bookmarks || 0)}</span>
    </div>
  </article>`;
}

/* 画师列表：左边账号信息，右边四张近期作品，按 Pixiv 用户页的排法 */
const userWorksCache = {};
async function loadUserWorks(uid) {
  if (userWorksCache[uid]) return userWorksCache[uid];
  let d = null;
  try {
    d = await apiGet('/v1/user/illusts', { user_id: uid, type: 'illust', filter: 'for_ios', offset: 0 });
  } catch (err) {
    d = await apiGet('/v2/user/illusts', { user_id: uid, type: 'illust', filter: 'for_ios', offset: 0 });
  }
  const items = ((d && d.illusts) || []).map(normalizeIllust).slice(0, 4);
  userWorksCache[uid] = items;
  return items;
}

function workTile(item) {
  const r18 = !!item.isR18;
  const count = Number(item.page_count) > 1 ? item.page_count + 'P' : '';
  const likes = Number(item.total_bookmarks) || 0;
  return '<span class="px-uwork" data-work="' + item.id + '">'
    + '<span class="px-uwork-img"><img alt="" />'
    + (r18 ? '<span class="px-ubadge is-r18">R-18</span>' : '')
    + (count ? '<span class="px-ubadge is-count">' + count + '</span>' : '')
    + '<span class="px-uheart" aria-hidden="true">♡</span></span>'
    + '<em>' + esc(item.title || '无题') + '</em>'
    + (likes ? '<i>♥ ' + fmtNum(likes) + '</i>' : '')
    + '</span>';
}

function renderUsers(items) {
  const body = qs('#px-body');
  if (!body) return;
  S.userWorks = S.userWorks || {};
  body.innerHTML =
    '<div class="px-users-head"><b>用户</b><span class="px-users-count">' + items.length + '</span>'
    + '<label class="px-users-toggle"><input type="checkbox" id="px-posting-only" /><i></i>仅显示正在投稿的用户</label></div>'
    + '<div class="px-ulist">' + items.map((row) => {
      const user = (row && row.user) || row || {};
      const name = user.name || user.account || ('uid ' + user.id);
      const comment = String(user.comment || '').trim();
      const works = S.userWorks[user.id];
      const list = works && works.length
        ? works.map(workTile).join('')
        : '<span class="px-uwork is-skeleton"></span>'.repeat(4);
      return '<article class="px-urow" data-uid="' + user.id + '" data-uname="' + esc(name) + '" tabindex="0" role="button">'
        + '<div class="px-uleft">'
        + '<span class="px-avatar is-xl"><img alt="" /><i>' + esc((name || 'P').slice(0, 1).toUpperCase()) + '</i></span>'
        + '<div class="px-uinfo"><b>' + esc(name) + '</b>'
        + '<p>' + esc(comment || ('@' + (user.account || ''))) + '</p>'
        + '<div class="px-uacts"><span class="px-upill">已关注</span><button class="px-udots" type="button" aria-label="更多">···</button></div>'
        + '</div></div>'
        + '<div class="px-uworks" data-works="' + user.id + '">' + list + '</div>'
        + '</article>';
    }).join('') + '</div>';

  const rows = Array.prototype.slice.call(body.querySelectorAll('.px-urow'));
  const avatarImgs = rows.map((r) => r.querySelector('.px-avatar img'));
  rows.forEach((row, i) => {
    const user = (items[i] && items[i].user) || items[i] || {};
    const url = avatarOf(user);
    if (url && avatarImgs[i]) remoteImage(avatarImgs[i], url, imageHeaders(), 'u:' + user.id);
  });

  const fill = async (row) => {
    const uid = row.dataset.works || row.dataset.uid;
    const host = row.querySelector('[data-works]');
    if (!host || host.dataset.loaded) return;
    host.dataset.loaded = '1';
    try {
      const works = await loadUserWorks(uid);
      if (!works.length) { host.innerHTML = '<span class="px-uempty">最近没有公开作品</span>'; return; }
      host.innerHTML = works.map(workTile).join('');
      const imgs = host.querySelectorAll('.px-uwork-img img');
      works.forEach((it, i) => { if (imgs[i]) remoteImage(imgs[i], imageOf(it), imageHeaders(), 'p:' + it.id); });
    } catch (err) {
      host.innerHTML = '<span class="px-uempty">作品读取失败</span>';
    }
  };

  // 首屏直接拉，剩下的滚动到再拉；避免某些 WebView 里观察器不触发导致整行空白
  rows.slice(0, 8).forEach(fill);
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => { if (en.isIntersecting) { fill(en.target); io.unobserve(en.target); } });
    }, { rootMargin: '240px' });
    rows.forEach((row) => io.observe(row));
  } else {
    rows.forEach(fill);
  }

  const toggle = body.querySelector('#px-posting-only');
  if (toggle) {
    toggle.checked = !!S.artistsPostingOnly;
    toggle.addEventListener('change', () => {
      S.artistsPostingOnly = toggle.checked;
      rows.forEach((row) => {
        const uid = row.dataset.uid;
        const works = userWorksCache[uid];
        const has = !works || works.length > 0;
        row.hidden = S.artistsPostingOnly && works && !works.length ? true : (!S.artistsPostingOnly ? false : !has);
      });
    });
  }
}

/* 个人空间：顶部资料卡（头像 / 名字 / 简介 / 数据）+ 作品网格 */
function renderArtist(profile, items, fallbackName) {
  const body = qs('#px-body');
  if (!body) return;
  S.detailList = items;
  const user = (profile && profile.user) || {};
  S.detailListUid = Number(user.id) || 0;
  const prof = (profile && profile.profile) || {};
  const name = user.name || fallbackName || '画师';
  const account = user.account || '';
  const comment = String(user.comment || prof.introduction || '').trim();
  const num = (v) => Number(v) || 0;
  const stats = [];
  if (num(prof.total_illusts)) stats.push([fmtNum(num(prof.total_illusts)), '作品']);
  if (num(prof.total_manga)) stats.push([fmtNum(num(prof.total_manga)), '漫画']);
  if (num(prof.total_follow_users)) stats.push([fmtNum(num(prof.total_follow_users)), '关注']);
  const cover = prof.background_image_url || '';
  body.innerHTML = `
    <section class="px-artist">
      <div class="px-artist-cover${cover ? '' : ' is-plain'}">${cover ? '<img alt="" />' : ''}</div>
      <div class="px-artist-main">
        <span class="px-artist-avatar"><img alt="" /><i>${esc((name || 'P').slice(0, 1).toUpperCase())}</i></span>
        <div class="px-artist-txt">
          <h3>${esc(name)}${user.is_followed ? '<em>已关注</em>' : ''}</h3>
          ${account ? `<span class="px-artist-account">@${esc(account)}</span>` : ''}
          ${comment ? `<p>${esc(comment)}</p>` : ''}
        </div>
        ${stats.length ? `<div class="px-artist-stats">${stats.map(([v, l]) => `<div><b>${v}</b><span>${l}</span></div>`).join('')}</div>` : ''}
      </div>
    </section>
    <div class="px-atabs">
      ${[['illust', '插画'], ['manga', '漫画'], ['novel', '小说']].map(([k, l]) => `<button type="button" data-atype="${k}" class="${S.artistType === k ? 'is-on' : ''}">${l}</button>`).join('')}
    </div>
    <div class="px-artist-works"><b>${S.artistType === 'novel' ? '小说' : (S.artistType === 'manga' ? '漫画' : '作品')}</b><span>${items.length ? '按最新发布' : ''}</span></div>
    ${items.length
      ? (S.artistType === 'novel'
        ? `<div class="px-novels">${items.map((n) => `<article class="px-novel" data-novel="${n.id}" tabindex="0"><span class="px-novel-cover"><img alt="" /></span><b>${esc(n.title || '无题')}</b><p>${esc(n.caption || '')}</p></article>`).join('')}</div>`
        : `<div class="px-grid">${items.map(cardHtml).join('')}</div>`)
      : '<div class="px-artist-empty">这个画师的空间里还没有能显示的内容。</div>'}`;
  const av = body.querySelector('.px-artist-avatar img');
  const au = avatarOf(user);
  if (av && au) remoteImage(av, au, imageHeaders(), 'u:' + (user.id || fallbackName || ''));
  const coverImg = body.querySelector('.px-artist-cover img');
  if (coverImg) remoteImage(coverImg, cover, imageHeaders(), 'uc:' + (user.id || fallbackName || ''));
  if (S.artistType === 'novel') {
    body.querySelectorAll('.px-novel').forEach((card, i) => {
      const n = items[i];
      const img = card.querySelector('img');
      const src = n && ((n.image_urls && (n.image_urls.medium || n.image_urls.square_medium)) || '');
      if (img && src) remoteImage(img, src, imageHeaders(), 'n:' + n.id);
    });
  } else {
    /* 个人空间的作品网格也要补图：之前只画了骨架，封面一直是空的 */
    const imgs = body.querySelectorAll('.px-grid .px-card img');
    items.forEach((it, i) => {
      if (imgs[i]) remoteImage(imgs[i], imageOf(it), imageHeaders(), 'p:' + it.id);
    });
  }
}

function renderEmpty(title, hint) {
  const body = qs('#px-body');
  if (!body) return;
  body.innerHTML = `<div class="px-state">
    <span class="px-state-mark" aria-hidden="true">P</span>
    <b>${esc(title)}</b>
    ${hint ? `<p>${esc(hint)}</p>` : ''}
  </div>`;
}

function renderError(err) {
  const body = qs('#px-body');
  if (!body) return;
  body.innerHTML = `<div class="px-state is-error">
    <span class="px-state-mark" aria-hidden="true">!</span>
    <b>没能拿到数据</b>
    <p>${esc(err && err.message ? err.message : String(err))}</p>
    <button class="px-btn" type="button" data-p="retry">重试</button>
  </div>`;
}

/* ---------- 分页条 ---------- */
const currentPage = () => Math.floor(S.offset / PAGE) + 1;

/* 当前列表指纹：标签 / 年龄 / 内容类型 / 排序 / 搜索词 / 关注模式 / 收藏夹变了就重新算总页数 */
function pageKey() {
  if (S.scope) return 'scope:' + S.scope.kind + ':' + S.scope.id;
  const parts = [S.tab, S.age, S.contentType];
  if (S.tab === 'ranking') parts.push(S.ranking);
  if (S.tab === 'bookmarks') parts.push(S.bookmarkRestrict);
  if (S.tab === 'follow') parts.push(S.followMode, S.followRestrict);
  if (S.tab === 'search') parts.push(S.q, S.searchTarget, S.sort);
  return parts.join('|');
}

function syncPageKey() {
  const key = pageKey();
  if (S.pageKey === key) return;
  S.pageKey = key;
  S.totalPages = 0;
}

/* 能探测末页的分支：最新不吃 offset，相关作品只有一页，关注「画师」是用户列表 */
function canProbePages() {
  if (S.scope) return S.scope.kind === 'user';
  if (S.tab === 'new') return false;
  if (S.tab === 'follow' && S.followMode === 'users') return false;
  return true;
}

function setPager(visible, more) {
  S.pagerVisible = !!visible;
  S.pageMore = !!more;
  syncPageKey();
  paintPager();
}

/* 顶部 / 底部两份分页条状态完全同步：页码、总页数、找末页中的禁用态 */
function paintPager() {
  const bottom = qs('#px-pager');
  const top = qs('#px-pager-top');
  const showTop = S.pagerVisible && S.hasItems; // 顶部只在有列表内容时出现
  if (bottom) bottom.hidden = !S.pagerVisible;
  if (top) top.hidden = !showTop;
  if (!bottom && !top) return;
  const page = currentPage();
  const total = S.totalPages;
  const probe = canProbePages();
  for (const box of [top, bottom]) {
    if (!box || box.hidden) continue;
    const input = box.querySelector('[data-pg="input"]');
    if (input && document.activeElement !== input) input.value = String(page);
    const totalBox = box.querySelector('[data-pg="totalbox"]');
    if (totalBox) totalBox.hidden = !probe;
    const totalEl = box.querySelector('[data-pg="total"]');
    if (totalEl) totalEl.textContent = total ? String(total) : '?';
    const first = box.querySelector('[data-pg="first"]');
    const prev = box.querySelector('[data-pg="prev"]');
    const next = box.querySelector('[data-pg="next"]');
    const last = box.querySelector('[data-pg="last"]');
    if (first) first.disabled = page <= 1;
    if (prev) prev.disabled = page <= 1;
    if (next) next.disabled = total ? page >= total : !S.pageMore;
    if (last) {
      last.hidden = !probe;
      last.disabled = S.pageProbing || (!!total && page >= total);
      last.textContent = S.pageProbing ? '找末页…' : '⏭ 末页';
    }
  }
}

function jumpToPage(value) {
  const limit = S.totalPages || 300; // 总页数未知时先按 300 页封顶
  let n = parseInt(String(value == null ? '' : value).replace(/[^\d]/g, ''), 10);
  if (!Number.isFinite(n) || n < 1) n = 1;
  if (n > limit) n = limit;
  qsAll('[data-pg="input"]').forEach((el) => { el.value = String(n); });
  const offset = (n - 1) * PAGE;
  if (offset === S.offset) { paintPager(); return; }
  S.offset = offset;
  loadList();
}

/* 末页：按 30 一页指数探测 2/4/8/.../256，找到第一个空页后二分，结果缓存在 S.totalPages */
async function probeTotalPages() {
  if (S.pageProbing) return;
  if (!canProbePages()) return;
  if (S.totalPages) { jumpToPage(S.totalPages); return; }
  S.pageProbing = true;
  paintPager();
  toast('正在找末页…', 1600);
  const countAt = async (p) => {
    const page = await fetchIllustPage((p - 1) * PAGE);
    return (page.items || []).length;
  };
  try {
    let last = 1;
    let empty = 0;
    for (const p of [2, 4, 8, 16, 32, 64, 128, 256]) {
      const n = await countAt(p);
      if (n > 0) { last = p; continue; }
      empty = p;
      break;
    }
    if (!empty) {
      S.totalPages = 256; // 256 页还有内容，先按 256 页封顶
    } else {
      let low = last + 1;
      let high = empty - 1;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const n = await countAt(mid);
        if (n > 0) low = mid + 1;
        else high = mid - 1;
      }
      S.totalPages = Math.max(1, low - 1);
    }
    toast(`一共 ${S.totalPages} 页`, 1800);
  } catch (err) {
    toast('找末页失败：' + ((err && err.message) || String(err)), 2600);
  } finally {
    S.pageProbing = false;
    paintPager();
  }
}

function emptyText() {
  if (S.offset > 0) return '这一页没有内容';
  if (S.scope) return S.scope.kind === 'related' ? '没有相关作品' : '这位画师这里没有作品';
  if (S.tab === 'search') {
    if (S.age === 'safe') return '没有匹配的全年龄作品';
    if (S.age === 'r18') return '没有匹配的 R-18 作品';
    return `没有搜到「${S.q}」`;
  }
  if (S.tab === 'follow') {
    if (S.followMode === 'users') return S.followRestrict === 'private' ? '还没有私密关注的画师' : '还没有关注的画师';
    return S.followRestrict === 'private' ? '私密关注的人最近没有更新' : '关注的人最近没有更新';
  }
  if (S.age === 'safe') return '这里没有全年龄作品';
  if (S.age === 'r18') return '这里没有 R18 作品';
  if (S.tab === 'bookmarks') return S.bookmarkRestrict === 'private' ? '私密收藏夹是空的' : '公开收藏夹是空的';
  return '暂时没有内容';
}

function emptyHint() {
  if (S.age !== 'all') return '切到「全部」看看，或者换个关键词。';
  if (S.tab === 'follow' && S.followRestrict === 'private') return '私密关注的画师不会出现在公开列表里，切到「公开」再试。';
  return '';
}

async function loadList() {
  if (!S.opened) return reload();
  const seq = ++reqSeq;
  S.loading = true;
  renderSub();
  const userMode = !S.scope && S.tab === 'follow' && S.followMode === 'users';
  S.hasItems = false;
  renderSkeleton(userMode ? 6 : 12);
  setPager(false, false);
  try {
    if (userMode) {
      const page = await followUsersPage();
      if (seq !== reqSeq) return;
      S.loading = false;
      S.list = page.items;
      if (!page.items.length) renderEmpty(emptyText(), emptyHint());
      else { renderUsers(page.items); S.hasItems = true; }
      if (page.fromFeed) toast('关注列表接口受限，已从关注动态里整理出画师', 2600);
      setPager(page.more || S.offset > 0, page.more);
      return;
    }
    const artistMode = !!(S.scope && S.scope.kind === 'user');
    const page = await fetchIllustPage();
    if (seq !== reqSeq) return;
    S.loading = false;
    const artistIsNovel = !!(S.scope && S.scope.kind === 'user' && S.artistType === 'novel');
    const items = artistIsNovel ? (page.items || []) : applyAge((page.items || []).map(normalizeIllust));
    S.list = items;
    if (artistMode) {
      const profile = await loadArtistProfile(S.scope.id);
      if (seq !== reqSeq) return;
      renderArtist(profile, items, S.scope.name);
      S.hasItems = items.length > 0;
      setPager(page.more || S.offset > 0, page.more);
      return;
    }
    if (!items.length) renderEmpty(emptyText(), emptyHint());
    else { renderCards(items); S.hasItems = true; }
    const paged = S.tab !== 'new';
    setPager(paged && (page.more || S.offset > 0), page.more);
  } catch (err) {
    if (seq !== reqSeq) return;
    S.loading = false;
    S.hasItems = false;
    renderError(err);
    setPager(false, false);
  }
}

async function reload(showHint = false) {
  if (!hasCredential()) {
    paintAccount();
    // 第一次完全没有令牌：自动把抽屉推出来给新手看，之后默认收起
    if (!S.hint) {
      S.hint = true;
      setKV(HINT_KEY, true).catch(() => {});
      toggleSettings(true);
    }
    renderEmpty('还没有登录 Pixiv', '点右上角齿轮打开「接口设置」，填入 refresh_token，或用本地工具一键获取。');
    return;
  }
  try {
    paintStatus('登录中…');
    await ensureToken();
    S.opened = true;
    S.usersCache = {};
    S.artistCache = {};
    paintAccount();
    if (showHint) toast('已刷新', 1400);
    await loadList();
  } catch (err) {
    S.opened = false;
    paintAccount();
    paintStatus(err && err.message ? err.message : '登录失败', true);
    toggleSettings(true);
    S.hasItems = false;
    setPager(false, false);
    renderEmpty('登录失败', (err && err.message) || String(err));
  }
}

async function saveConfig(silent) {
  const tokenEl = qs('#pixiv-token');
  const apiEl = qs('#pixiv-api');
  const proxyEl = qs('#pixiv-imgproxy');
  const token = tokenEl ? tokenEl.value.trim() : '';
  const next = {
    refreshToken: token || S.auth.refreshToken || S.cfg.refreshToken || '',
    apiBase: (apiEl && apiEl.value.trim()) || DEFAULT_API,
    imageProxy: proxyEl ? proxyEl.value.trim() : '',
  };
  if (!next.refreshToken) {
    toast('先填 refresh_token');
    if (tokenEl) tokenEl.focus();
    return;
  }
  S.cfg = next;
  await setKV(CFG_KEY, next).catch(() => {});
  if (next.refreshToken !== S.auth.refreshToken) {
    S.auth = { ...S.auth, refreshToken: next.refreshToken, accessToken: '', expiresAt: 0, user: null };
    await setKV(AUTH_KEY, S.auth).catch(() => {});
  }
  S.offset = 0;
  S.scope = null;
  toggleSettings(false);
  if (!silent) toast('正在登录…', 1400);
  await reload(true);
}

async function logout() {
  S.auth = { accessToken: '', refreshToken: '', expiresAt: 0, user: null };
  S.cfg = { ...S.cfg, refreshToken: '' };
  await setKV(AUTH_KEY, S.auth).catch(() => {});
  await setKV(CFG_KEY, S.cfg).catch(() => {});
  S.opened = false;
  S.list = [];
  S.selfId = '';
  S.usersCache = {};
  S.artistCache = {};
  S.offset = 0;
  S.scope = null;
  S.tab = 'recommend';
  const input = qs('#pixiv-token');
  if (input) input.value = '';
  syncUI();
  paintAccount();
  paintStatus('已退出登录');
  toggleSettings(true);
  renderEmpty('已退出登录', '填入 refresh_token 后重新登录。');
  toast('已退出登录', 1500);
}

/* ---------- 本地 token 工具 ---------- */
async function paintTokenTool() {
  const tool = tokenTool();
  const supported = !!(tool && tool.status && tool.run);
  const badge = qs('#px-tool-badge');
  const runBtn = qs('#px-token-run');
  const stateEl = qs('#px-tool-state');
  const stepsEl = qs('#px-tool-steps');
  if (badge) {
    badge.textContent = supported ? '内置' : '需手动';
    badge.classList.toggle('is-off', !supported);
  }
  if (runBtn) runBtn.hidden = !supported;
  if (!supported) {
    if (stepsEl) stepsEl.hidden = false;
    if (stateEl) stateEl.textContent = '当前环境没有本地工具，按上面三步手动获取，再粘贴到输入框。';
    return;
  }
  const st = await tool.status().catch(() => null);
  if (!st) {
    if (stateEl) stateEl.textContent = '读不到本地工具状态，可以先手动粘贴 token。';
    return;
  }
  const ready = !!(st.available && st.installed);
  if (badge) {
    badge.textContent = ready ? '可用' : (st.pythonMissing ? '缺 Python' : '未安装');
    badge.classList.toggle('is-off', !ready);
  }
  if (runBtn && !S.tokenBusy) runBtn.disabled = !ready;
  // 本地工具能跑就收掉手动三步，跑不了（未安装 / 缺 Python）再显示
  if (stepsEl) stepsEl.hidden = ready;
  if (stateEl && !S.tokenBusy) {
    if (st.error) stateEl.textContent = st.error;
    else if (st.token) stateEl.textContent = '已经取回 token，点「保存并登录」即可使用。';
    else if (ready) stateEl.textContent = '已内置登录窗口：点「一键获取」，登录完会自动填好 token。';
    else stateEl.textContent = '本地工具还没装好，可以先手动粘贴 token。';
  }
  if (!S.tokenBusy && st.token) {
    const input = qs('#pixiv-token');
    if (input && !input.value) input.value = st.token;
  }
}

async function runTokenTool(btn) {
  const tool = tokenTool();
  if (!tool || !tool.run) {
    toast('当前环境没有本地工具');
    return;
  }
  if (S.tokenBusy) return;
  S.tokenBusy = true;
  btn.disabled = true;
  btn.textContent = '等待浏览器登录…';
  const stateEl = qs('#px-tool-state');
  const logEl = qs('#px-tool-log');
  if (logEl) { logEl.hidden = false; logEl.textContent = ''; }
  if (stateEl) stateEl.textContent = '正在启动本地工具…';
  const poll = async () => {
    const st = await tool.status().catch(() => null);
    if (!st) return;
    if (logEl && Array.isArray(st.logs)) {
      logEl.textContent = st.logs.slice(-60).join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    }
    if (stateEl && st.error) stateEl.textContent = st.error;
  };
  const timer = setInterval(poll, 1000);
  await poll();
  let out = null;
  try {
    out = await tool.run();
  } catch (err) {
    out = { ok: false, error: (err && err.message) || String(err) };
  }
  clearInterval(timer);
  await poll();
  S.tokenBusy = false;
  btn.disabled = false;
  btn.textContent = '一键获取';
  if (out && out.ok && out.token) {
    const input = qs('#pixiv-token');
    if (input) input.value = out.token;
    if (stateEl) stateEl.textContent = '已取回 token，正在登录…';
    toast('已取回 token', 1600);
    await saveConfig(true);
  } else {
    const msg = (out && out.error) || '没有拿到 token';
    if (stateEl) stateEl.textContent = msg;
    toast(msg);
  }
}

/* ---------- 详情 ---------- */
function pagesOf(illust) {
  if (illust.meta_pages && illust.meta_pages.length) {
    return illust.meta_pages.map((p) => proxied(p.image_urls && (p.image_urls.original || p.image_urls.large))).filter(Boolean);
  }
  const single = illust.meta_single_page && illust.meta_single_page.original_image_url;
  return single ? [proxied(single)] : [imageOf(illust)];
}

/* 缩略图用 medium：比 original 小得多，横向条不会把内存吃满 */
function thumbsOf(illust) {
  const list = illust.meta_pages && illust.meta_pages.length
    ? illust.meta_pages.map((p) => p.image_urls && (p.image_urls.medium || p.image_urls.large || p.image_urls.original))
    : [imageOf(illust)];
  return list.filter(Boolean).map((u) => proxied(u));
}

/* 标签优先用翻译名，保存到书架时也走这份数据 */
function tagNames(item) {
  return (item.tags || []).map((t) => t.translated_name || t.name).filter(Boolean);
}

const savedIds = new Set(); // 这次会话里已经存过的作品，避免重复下载

function detailHtml(item) {
  const pages = pagesOf(item);
  const thumbs = thumbsOf(item);
  const tags = tagNames(item);
  const author = (item.user && (item.user.name || item.user.account)) || '';
  const authorAttr = item.user ? ` data-uid="${item.user.id}" data-uname="${esc(author)}"` : '';
  const desc = (item.caption || '').replace(/<[^>]+>/g, '').trim();
  const longDesc = desc.length > 120;
  return `
    <div class="px-modal-bg"><img alt="" /></div>
    <button class="px-modal-close" type="button" data-p="detail-close" aria-label="关闭">✕</button>
    <div class="px-modal-scroll">
      <div class="px-dhead">
        <div class="px-dcover"><img alt="" /></div>
        <div class="px-dmeta">
          <h2>${esc(item.title || '无题')}</h2>
          <button class="px-dauthor" type="button"${authorAttr} aria-label="查看画师作品">
            <span class="px-avatar is-sm"><img alt="" /><i>${esc((author || 'P').slice(0, 1).toUpperCase())}</i></span>
            <span class="px-dauthor-txt"><b>${esc(author || '佚名')}</b><i>查看全部作品</i></span>
          </button>
          <div class="px-stats">
            <span>♥ ${fmtNum(item.total_bookmarks || 0)}</span>
            <span>👁 ${fmtNum(item.total_view || 0)}</span>
            <span>${pages.length} 页</span>
            ${item.isR18 ? '<span class="is-r18">R-18</span>' : ''}
            ${item.illust_ai_type === 2 ? '<span>AI</span>' : ''}
            <span>${esc((item.create_date || '').slice(0, 10))}</span>
          </div>
          ${tags.length ? `<div class="px-dtags">${tags.slice(0, 12).map((t) => `<span class="px-tag">${esc(t)}</span>`).join('')}</div>` : ''}
          <p class="px-ddesc${longDesc ? ' is-clamp' : ''}" id="px-ddesc">${esc(desc || '这个作品没有简介。')}</p>
          ${longDesc ? '<button class="px-link" type="button" data-p="desc">展开简介</button>' : ''}
        </div>
      </div>
      <div class="px-dacts">
        <button class="px-btn is-primary" type="button" data-p="read">开始阅读</button>
        <button class="px-btn${item.is_bookmarked ? ' is-on' : ''}" type="button" data-p="bookmark">${item.is_bookmarked ? '已收藏' : '收藏'}</button>
        <div class="px-dsave" id="px-dsave">
          <button class="px-btn" type="button" data-p="save-work">保存到隐私书架</button>
          <div class="px-dsave-bar" hidden>
            <span class="px-dsave-track"><i></i></span>
            <em class="px-dsave-num"></em>
          </div>
        </div>
        <button class="px-btn" type="button" data-p="related">相关作品</button>
        ${item.type === 'ugoira' ? '<button class="px-btn" type="button" data-p="ugoira">动图 ZIP</button>' : ''}
      </div>
      ${thumbs.length > 1 ? `<div class="px-dpages">
        <h3>全部页面 <em>${thumbs.length}</em></h3>
        <div class="px-thumbs">${thumbs.map((_, i) => `<button class="px-thumb" type="button" data-p="thumb" data-idx="${i}" aria-label="第 ${i + 1} 页"><img alt="" /></button>`).join('')}</div>
      </div>` : ''}
    </div>`;
}

/* ---------- 动图（ugoira）：下载 ZIP，按帧延迟循环播放 ---------- */
let detailUgoiraStop = null;
/* 相邻作品详情 / 首图预取：阅读器里换作品时不用再等接口 */
const workDetailCache = new Map();
const workPrefetching = new Set();
function cacheWorkDetail(item) {
  if (!item || item.id == null) return;
  workDetailCache.set(String(item.id), item);
  if (workDetailCache.size > 16) {
    const first = workDetailCache.keys().next().value;
    workDetailCache.delete(first);
  }
}
function prefetchWorkDetail(id) {
  const key = String(id);
  if (workDetailCache.has(key) || workPrefetching.has(key)) return;
  workPrefetching.add(key);
  apiGet('/v1/illust/detail', { illust_id: id })
    .then((data) => {
      const item = data && data.illust ? normalizeIllust(data.illust) : null;
      if (!item) return;
      cacheWorkDetail(item);
      const first = pagesOf(item)[0];
      if (first) netImageURL(first, imageHeaders(), 'p:' + item.id).catch(() => {});
    })
    .catch(() => { /* 预取失败不影响当前 */ })
    .finally(() => workPrefetching.delete(key));
}

function zipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP');
  const count = view.getUint16(eocd + 10, true);
  let off = view.getUint32(eocd + 16, true);
  const out = {};
  for (let i = 0; i < count; i++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const method = view.getUint16(off + 10, true);
    const size = view.getUint32(off + 20, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const local = view.getUint32(off + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));
    const lName = view.getUint16(local + 26, true);
    const lExtra = view.getUint16(local + 28, true);
    const start = local + 30 + lName + lExtra;
    out[name] = { data: bytes.subarray(start, start + size), method };
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function unzipEntries(bytes) {
  const raw = zipEntries(bytes);
  const out = {};
  for (const name of Object.keys(raw)) {
    const entry = raw[name];
    if (entry.method === 0) { out[name] = entry.data; continue; }
    if (typeof DecompressionStream !== 'function') throw new Error('系统不支持解压动图');
    const stream = new Blob([entry.data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    out[name] = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return out;
}

/* 动图帧缓存：预览拆过一次，阅读器直接复用，不再重新下载几十 MB 的 ZIP */
const ugoiraCache = new Map();
function revokeFrames(frames) {
  (frames || []).forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ } });
}
function cachedUgoira(id) {
  const key = String(id);
  const hit = ugoiraCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > 15 * 60 * 1000) {
    revokeFrames(hit.frames);
    ugoiraCache.delete(key);
    return null;
  }
  return hit;
}

/* ---------- 边下边播：按 ZIP 本地头顺序读取，第一帧到就开播 ---------- */
async function fetchZipRange(url, start, end) {
  const res = await netRequest(url, {
    headers: Object.assign({ Range: 'bytes=' + start + '-' + end }, imageHeaders()),
    timeout: 45000,
  });
  if (res.status === 206) return new Uint8Array(await res.arrayBuffer());
  if (res.status === 200) {
    const all = new Uint8Array(await res.arrayBuffer());
    return all.slice(start, end + 1);
  }
  throw new Error('HTTP ' + res.status);
}

async function inflateRawBytes(bytes) {
  if (typeof DecompressionStream !== 'function') throw new Error('no deflate');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function framesFromEntries(entries, wanted, onProgress, onFrame) {
  const urls = [];
  const delays = [];
  wanted.forEach((meta, name) => {
    const data = entries[name];
    if (!data) return;
    const url = URL.createObjectURL(new Blob([data], { type: 'image/jpeg' }));
    urls.push(url);
    delays.push(meta.delay);
    if (onFrame) onFrame(url, meta.delay);
    if (onProgress) onProgress(urls.length, wanted.size);
  });
  return { frames: urls, delays: delays };
}

async function extractZipStream(url, wanted, onProgress, onFrame) {
  const probe = await netRequest(url, {
    headers: Object.assign({ Range: 'bytes=0-0' }, imageHeaders()),
    timeout: 30000,
  });
  if (probe.status !== 206) {
    /* 服务器不认 Range 就退回整包（这里已经拿到完整内容，不浪费） */
    const entries = await unzipEntries(new Uint8Array(await probe.arrayBuffer()));
    return framesFromEntries(entries, wanted, onProgress, onFrame);
  }
  const range = String(probe.headers['content-range'] || '');
  const m = /\/(\d+)\s*$/.exec(range);
  const total = m ? Number(m[1]) : 0;
  if (!total) return null;
  let buf = new Uint8Array(0);
  let base = 0;
  const ensure = async (end) => {
    const have = base + buf.length;
    if (have >= end) return;
    const chunk = Math.max(1 << 20, end - have);
    const to = Math.min(total, have + chunk);
    const bytes = await fetchZipRange(url, have, to - 1);
    const merged = new Uint8Array(buf.length + bytes.length);
    merged.set(buf, 0);
    merged.set(bytes, buf.length);
    buf = merged;
  };
  const consume = (n) => {
    const part = buf.subarray(0, n);
    buf = buf.subarray(n);
    base += n;
    return part;
  };
  const urls = [];
  const delays = [];
  while (base + 30 <= total) {
    await ensure(base + 30);
    const head = buf.subarray(0, 30);
    const dv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (dv.getUint32(0, true) !== 0x04034b50) break;
    const flags = dv.getUint16(6, true);
    const method = dv.getUint16(8, true);
    const compSize = dv.getUint32(18, true);
    const nameLen = dv.getUint16(26, true);
    const extraLen = dv.getUint16(28, true);
    if (flags & 0x08) return null;
    const headLen = 30 + nameLen + extraLen;
    await ensure(base + headLen + compSize);
    const name = new TextDecoder().decode(buf.subarray(30, 30 + nameLen));
    consume(headLen);
    const data = consume(compSize).slice();
    if (!wanted.has(name)) continue;
    let raw = data;
    if (method === 8) raw = await inflateRawBytes(data);
    else if (method !== 0) continue;
    const url = URL.createObjectURL(new Blob([raw], { type: 'image/jpeg' }));
    urls.push(url);
    delays.push(wanted.get(name).delay);
    if (onFrame) onFrame(url, wanted.get(name).delay);
    if (onProgress) onProgress(urls.length, wanted.size);
    if (urls.length >= wanted.size) break;
  }
  return { frames: urls, delays: delays };
}

/* 边下边拆：一条连接顺序读取 ZIP，第一帧到就交给播放器 */
function streamUgoiraFrames(target, wanted, onProgress, onFrame) {
  return new Promise((resolve, reject) => {
    let buf = new Uint8Array(0);
    let ended = false;
    let closed = false;
    let chain = Promise.resolve();
    const urls = [];
    const delays = [];
    const buffers = [];
    const finish = (err) => {
      if (closed) return;
      closed = true;
      if (err) reject(new Error(err));
      else resolve({ frames: urls, delays: delays, buffers: buffers });
    };
    const consume = (n) => {
      const part = buf.subarray(0, n);
      buf = buf.subarray(n);
      return part;
    };
    const pump = async () => {
      while (!closed) {
        if (buf.length < 30) break;
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        if (dv.getUint32(0, true) !== 0x04034b50) { finish('bad zip'); return; }
        const flags = dv.getUint16(6, true);
        const method = dv.getUint16(8, true);
        const compSize = dv.getUint32(18, true);
        const nameLen = dv.getUint16(26, true);
        const extraLen = dv.getUint16(28, true);
        if (flags & 0x08) { finish('zip descriptor'); return; }
        const headLen = 30 + nameLen + extraLen;
        if (buf.length < headLen + compSize) break;
        const name = new TextDecoder().decode(buf.subarray(30, 30 + nameLen));
        consume(headLen);
        const data = consume(compSize).slice();
        if (wanted.has(name)) {
          let raw = data;
          if (method === 8) raw = await inflateRawBytes(data);
          else if (method !== 0) continue;
          const url = URL.createObjectURL(new Blob([raw], { type: 'image/jpeg' }));
          urls.push(url);
          delays.push(wanted.get(name).delay);
          buffers.push(raw);
          if (onFrame) onFrame(url, wanted.get(name).delay);
          if (onProgress) onProgress(urls.length, wanted.size);
          if (urls.length >= wanted.size) { finish(''); return; }
        }
      }
      if (ended && !closed) {
        if (urls.length >= wanted.size) finish('');
        else finish('incomplete zip');
      }
    };
    const schedule = () => { chain = chain.then(pump).catch((e) => finish(String((e && e.message) || e))); };
    const stream = streamDownload(target, {
      headers: Object.assign({ Accept: 'application/zip' }, imageHeaders()),
      timeout: 300000,
    }, {
      onHead: (head) => { if (!(head && head.status >= 200 && head.status < 300)) finish('HTTP ' + (head && head.status)); },
      onData: (chunk) => {
        const merged = new Uint8Array(buf.length + chunk.length);
        merged.set(buf, 0);
        merged.set(chunk, buf.length);
        buf = merged;
        schedule();
      },
      onEnd: () => { ended = true; schedule(); },
      onError: (msg) => finish(msg || 'stream error'),
    });
    if (!stream) finish('no stream');
  });
}

/* 真正下载并拆帧 */
async function buildUgoiraFrames(item, onProgress, onFrame) {
  const meta = await apiGet('/v1/ugoira/metadata', { illust_id: item.id });
  const md = (meta && meta.ugoira_metadata) || {};
  /* 走用户配置的图片代理（如果配了）：代理服务器通常比直连 pximg 快得多。
     优先用最小的 600×600 包，ZIP 能小一半以上 */
  const target = proxied(String(
    (md.zip_urls && (md.zip_urls.medium || md.zip_urls.large))
    || md.src
    || md.originalSrc
    || ''
  ));
  if (!target) throw new Error('没有动图地址');
  const wanted = new Map();
  (md.frames || []).forEach((f) => {
    wanted.set(f.file, { delay: Math.max(20, Number(f.delay) || 100) });
  });
  if (!wanted.size) throw new Error('动图没有帧');
  /* 桌面端：一条连接边下边拆，第一帧到手就能播 */
  try {
    const streamed = await streamUgoiraFrames(target, wanted, onProgress, onFrame);
    if (streamed && streamed.frames.length === wanted.size) {
      ugoiraCache.set(String(item.id), { frames: streamed.frames, delays: streamed.delays, at: Date.now() });
      trimUgoiraCache(item.id);
      saveUgoiraToDB(item.id, streamed.buffers, streamed.delays).catch(() => {});
      return { frames: streamed.frames, delays: streamed.delays, keep: true };
    }
  } catch (e) { /* 流式失败就退回整包 */ }
  const res = await netRequest(target, { headers: imageHeaders(), timeout: 300000 });
  if (!res.ok) throw new Error('动图下载失败 HTTP ' + res.status);
  const entries = await unzipEntries(new Uint8Array(await res.arrayBuffer()));
  const frames = (md.frames || [])
    .map((f) => ({ name: f.file, delay: Math.max(20, Number(f.delay) || 100) }))
    .filter((f) => entries[f.name]);
  if (!frames.length) throw new Error('动图没有帧');
  const urls = [];
  const delays = [];
  const buffers = [];
  for (let i = 0; i < frames.length; i++) {
    const data = entries[frames[i].name];
    buffers.push(data);
    urls.push(URL.createObjectURL(new Blob([data], { type: 'image/jpeg' })));
    delays.push(frames[i].delay);
    if (onProgress) onProgress(i + 1, frames.length);
  }
  ugoiraCache.set(String(item.id), { frames: urls, delays: delays, at: Date.now() });
  trimUgoiraCache(item.id);
  saveUgoiraToDB(item.id, buffers, delays).catch(() => {});
  return { frames: urls, delays: delays, keep: true };
}

/* ---------- 动图帧持久缓存：第二次打开不用再下整包 ---------- */
const UGOIRA_IDS_KEY = 'pixiv.ugoira.ids';
async function saveUgoiraToDB(id, buffers, delays) {
  try {
    await setKV('pixiv.ugoira.' + id, { at: Date.now(), delays: delays, bufs: buffers });
    const old = (await getKV(UGOIRA_IDS_KEY, [])) || [];
    const ids = [String(id)].concat((Array.isArray(old) ? old : []).map(String).filter((x) => x !== String(id))).slice(0, 2);
    await setKV(UGOIRA_IDS_KEY, ids);
    (Array.isArray(old) ? old : []).map(String).forEach((x) => {
      if (ids.indexOf(x) < 0) deleteKV('pixiv.ugoira.' + x).catch(() => {});
    });
  } catch (e) { /* 存不下就算了 */ }
}

async function loadUgoiraFromDB(id) {
  try {
    const row = await getKV('pixiv.ugoira.' + id, null);
    if (!row || !Array.isArray(row.bufs) || !row.bufs.length) return null;
    if (Date.now() - (Number(row.at) || 0) > 7 * 24 * 3600 * 1000) return null;
    const frames = row.bufs.map((b) => URL.createObjectURL(new Blob([b], { type: 'image/jpeg' })));
    return { frames: frames, delays: row.delays || [], at: Number(row.at) || Date.now() };
  } catch (e) {
    return null;
  }
}

/* 只留两份缓存，避免动图把内存吃满 */
function trimUgoiraCache(activeId) {
  while (ugoiraCache.size > 2) {
    const first = ugoiraCache.keys().next().value;
    if (String(first) === String(activeId)) break;
    const old = ugoiraCache.get(first);
    revokeFrames(old && old.frames);
    ugoiraCache.delete(first);
  }
}

/* 预览和阅读器共用：命中缓存直接返回，正在下载就等同一份结果 */
const ugoiraPending = new Map();
async function loadUgoiraFrames(item, onProgress, onFrame) {
  const hit = cachedUgoira(item.id);
  if (hit) {
    if (onProgress) onProgress(hit.frames.length, hit.frames.length);
    return { frames: hit.frames, delays: hit.delays, keep: true };
  }
  const stored = await loadUgoiraFromDB(item.id);
  if (stored) {
    ugoiraCache.set(String(item.id), { frames: stored.frames, delays: stored.delays, at: stored.at });
    trimUgoiraCache(item.id);
    if (onProgress) onProgress(stored.frames.length, stored.frames.length);
    return { frames: stored.frames, delays: stored.delays, keep: true };
  }
  const key = String(item.id);
  if (ugoiraPending.has(key)) return ugoiraPending.get(key);
  const task = buildUgoiraFrames(item, onProgress, onFrame);
  ugoiraPending.set(key, task);
  try {
    return await task;
  } finally {
    ugoiraPending.delete(key);
  }
}

async function startUgoira(img, item) {
  const out = await loadUgoiraFrames(item);
  const urls = out.frames;
  const delays = out.delays;
  let i = 0;
  let stopped = false;
  let timer = 0;
  const tick = () => {
    if (stopped || !img.isConnected) return;
    img.src = urls[i];
    timer = setTimeout(() => { i = (i + 1) % urls.length; tick(); }, delays[i]);
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
    /* 帧现在由缓存持有，预览关闭时不要回收，否则阅读器会重新下载 */
    if (!out.keep) urls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ } });
  };
}

/* 在作者的作品列表里左右切换 */
function stepWork(dir) {
  const list = S.detailList || [];
  if (!S.detail || !list.length) return;
  const idx = list.findIndex((it) => String(it.id) === String(S.detail.id));
  const next = list[idx + dir];
  if (next) { openDetail(next.id); return; }
  if (dir > 0 && !wsState.done) {
    appendMoreWorks().then(() => {
      const l = S.detailList || [];
      const i = l.findIndex((it) => String(it.id) === String(S.detail.id));
      if (l[i + 1]) openDetail(l[i + 1].id);
    });
  }
}

/* ---------- 作品胶片条：当前作品左右两边的所有作品，滚到头继续加载 ---------- */
let wsState = { uid: 0, next: 0, loading: false, done: false };

async function fetchUserWorksPage(uid, offset) {
  try {
    const d = await apiGet('/v1/user/illusts', { user_id: uid, type: 'illust', filter: 'for_ios', offset: offset });
    return (d && d.illusts) || [];
  } catch (e) {
    return [];
  }
}

/* 打开详情时补齐作者作品：当前作品不在已知列表里就往前翻几页把它找出来 */
async function ensureDetailWorks(item) {
  const uid = item && item.user && item.user.id;
  if (!uid) return;
  if (S.detailListUid !== uid) {
    S.detailList = (S.detailList || []).filter((it) => String(it.id) === String(item.id));
    S.detailListUid = uid;
  }
  if (wsState.uid !== uid) wsState = { uid: uid, next: 0, loading: false, done: false };
  const has = (S.detailList || []).some((it) => String(it.id) === String(item.id));
  if (has) {
    if (!wsState.next) wsState.next = (S.detailList || []).length;
    return;
  }
  let list = [];
  let offset = 0;
  for (let i = 0; i < 4; i++) {
    const page = await fetchUserWorksPage(uid, offset);
    if (!page.length) { wsState.done = true; break; }
    list = list.concat(page);
    offset += page.length;
    if (page.some((it) => String(it.id) === String(item.id))) break;
    if (page.length < 30) { wsState.done = true; break; }
  }
  const seen = new Set();
  const merged = [];
  list.concat((S.detailList || []).filter((it) => String(it.id) === String(item.id))).forEach((it) => {
    const k = String(it.id);
    if (!seen.has(k)) { seen.add(k); merged.push(it); }
  });
  S.detailList = merged;
  wsState.next = list.length;
}

async function appendMoreWorks() {
  if (wsState.loading || wsState.done || !wsState.uid) return;
  wsState.loading = true;
  const page = await fetchUserWorksPage(wsState.uid, wsState.next);
  if (!page.length) wsState.done = true;
  else {
    const seen = new Set((S.detailList || []).map((it) => String(it.id)));
    page.forEach((it) => { if (!seen.has(String(it.id))) S.detailList.push(it); });
    wsState.next += page.length;
  }
  wsState.loading = false;
  paintDetailNav(qs('#pixiv-detail-card'));
}

function paintDetailNav(card) {
  card.querySelectorAll('.px-dnav').forEach((n) => n.remove());
  const list = S.detailList || [];
  if (!S.detail || list.length < 2) return;
  const idx = list.findIndex((it) => String(it.id) === String(S.detail.id));
  if (idx > 0) card.insertAdjacentHTML('beforeend', '<button class="px-dnav is-prev" type="button" data-p="prev-work" aria-label="上一件">‹</button>');
  if (idx >= 0 && idx < list.length - 1) card.insertAdjacentHTML('beforeend', '<button class="px-dnav is-next" type="button" data-p="next-work" aria-label="下一件">›</button>');
}

async function openDetail(id) {
  const modal = qs('#pixiv-detail');
  const card = qs('#pixiv-detail-card');
  if (!modal || !card) return;
  if (!(S.detailList || []).some((it) => String(it.id) === String(id))) S.detailList = [];
  const seq = ++detailSeq;
  modal.hidden = false;
  card.innerHTML = '<button class="px-modal-close" type="button" data-p="detail-close" aria-label="关闭">✕</button>'
    + '<div class="px-modal-scroll"><div class="px-detail-loading"><i></i></div></div>';
  try {
    const data = await apiGet('/v1/illust/detail', { illust_id: id });
    if (seq !== detailSeq) return;
    const item = data && data.illust ? normalizeIllust(data.illust) : null;
    if (!item) throw new Error('作品不存在');
    S.detail = item;
    card.innerHTML = detailHtml(item);
    paintDetailNav(card);
    ensureDetailWorks(item).then(() => { paintDetailNav(card); }).catch(() => { /* 画师作品拿不到就只留当前 */ });
    syncSaveUI(); // 同一作品的任务还在跑时，直接接着显示进度
    const cover = imageOf(item);
    remoteImage(card.querySelector('.px-modal-bg img'), cover, imageHeaders(), 'p:' + item.id);
    remoteImage(card.querySelector('.px-dcover img'), cover, imageHeaders(), 'p:' + item.id);
    const avatar = card.querySelector('.px-dauthor .px-avatar img');
    const avatarUrl = avatarOf(item.user);
    if (avatar && avatarUrl) remoteImage(avatar, avatarUrl, imageHeaders(), 'u:' + item.user.id);
    const thumbs = thumbsOf(item);
    card.querySelectorAll('.px-thumb img').forEach((img, i) => {
      if (thumbs[i]) remoteImage(img, thumbs[i], imageHeaders(), 'p:' + item.id + ':' + i);
    });
    cacheWorkDetail(item);
    /* 动图在后台预热：不挡弹窗、不显示转圈，进阅读器时多半已经下好 */
    if (item.type === 'ugoira' || Number(item.illust_type) === 2) {
      setTimeout(() => { loadUgoiraFrames(item).catch(() => { /* 失败就等阅读器里再下 */ }); }, 500);
    }
  } catch (err) {
    if (seq !== detailSeq) return;
    S.detail = null;
    card.innerHTML = '<button class="px-modal-close" type="button" data-p="detail-close" aria-label="关闭">✕</button>'
      + '<div class="px-modal-scroll">' + remoteError(err) + '</div>';
  }
}

function closeDetail() {
  const modal = qs('#pixiv-detail');
  const card = qs('#pixiv-detail-card');
  if (detailUgoiraStop) { detailUgoiraStop(); detailUgoiraStop = null; }
  if (modal) modal.hidden = true;
  if (card) card.innerHTML = '';
  S.detail = null;
}

function toggleDesc(btn) {
  const el = qs('#px-ddesc');
  if (!el) return;
  const clamped = el.classList.toggle('is-clamp');
  btn.textContent = clamped ? '展开简介' : '收起简介';
}

/* 阅读器底部胶片条的数据：当前作者的作品 + 当前序号 */
function workStripData() {
  const list = (S.detailList || []).filter((it) => it && it.id != null);
  if (list.length < 2 || !S.detail || !worksBelongTo(S.detail)) return null;
  const items = list.map((it) => ({
    id: it.id,
    title: it.title || '',
    thumb: proxied((it.image_urls && (it.image_urls.square_medium || it.image_urls.medium || it.image_urls.large)) || ''),
  }));
  const at = items.findIndex((w) => String(w.id) === String(S.detail.id));
  return { items: items, index: at < 0 ? 0 : at, onPick: (id) => openWorkInReader(id) };
}

/* 列表是不是这个作者的作品：不是就先补齐，免得胶片条串成别人的作品 */
function worksBelongTo(item) {
  return !!(item && item.user && Number(S.detailListUid) === Number(item.user.id));
}

/* 在阅读器里点胶片条：换作品但不退出阅读器 */
async function openWorkInReader(id) {
  const cached = workDetailCache.get(String(id));
  if (cached) {
    S.detail = cached;
    readDetail(0);
    return;
  }
  try {
    const data = await apiGet('/v1/illust/detail', { illust_id: id });
    const item = data && data.illust ? normalizeIllust(data.illust) : null;
    if (!item) throw new Error('作品不存在');
    cacheWorkDetail(item);
    S.detail = item;
    readDetail(0);
  } catch (e) {
    toast('这个作品暂时打不开');
  }
}

async function readDetail(start = 0) {
  const item = S.detail;
  if (!item) return;
  const ugoira = item.type === 'ugoira' || Number(item.illust_type) === 2;
  // 动图在阅读器里也按帧播放：先把 ZIP 拆帧，播放器自己循环
  const anim = ugoira ? { load: (onProgress) => loadUgoiraFrames(item, onProgress) } : null;
  const works = workStripData();
  if (works) {
    prefetchWorkDetail((works.items[works.index + 1] || {}).id);
    prefetchWorkDetail((works.items[works.index - 1] || {}).id);
  }
  // 收起详情弹窗，避免左右切换按钮压在阅读器上
  closeDetail();
  // 用程序原版阅读器：翻页手感、缩放、滑条、进度记忆都跟本地漫画一致
  openRemoteReader({
    id: 'pixiv:' + item.id,
    title: item.title || '',
    author: (item.user && item.user.name) || '',
    images: pagesOf(item),
    headers: imageHeaders(),
    start: Math.max(0, Number(start) || 0),
    anim: anim,
    works: works,
  });
  /* 列表不是这位作者的作品时，后台补齐后再把胶片条补到阅读器底部 */
  if (!worksBelongTo(item)) {
    ensureDetailWorks(item).then(() => {
      if (S.detail && String(S.detail.id) === String(item.id)) updateRemoteWorks(workStripData());
    }).catch(() => { /* 拿不到就只留当前 */ });
  }
}

/* ---------- 保存到隐私书架：模块级任务，关弹窗 / 切页都不丢进度 ---------- */
const MAX_SAVE_PAGES = 120;
let dlSeq = 0; // 取消时自增，下载循环对不上就直接退出

const dlKeyOf = (item) => (item ? 'pixiv:' + item.id : '');
const dlRunning = () => S.dl.state === 'running' || S.dl.state === 'saving';

function dlPercent() {
  if (!S.dl.total) return 0;
  return Math.max(0, Math.min(100, Math.round((S.dl.done / S.dl.total) * 100)));
}

/* 右下角浮条：只建一次挂在 body 上，切标签、关弹窗都看得到 */
function ensureFloat() {
  let el = document.getElementById('px-dl-float');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'px-dl-float';
  el.className = 'px-dl-float';
  el.hidden = true;
  el.addEventListener('click', (e) => {
    const act = e.target.closest('[data-dl]');
    if (!act) return;
    if (act.dataset.dl === 'cancel') cancelDownload();
    else if (act.dataset.dl === 'close') dismissFloat();
  });
  document.body.appendChild(el);
  return el;
}

function dlStateText() {
  if (S.dl.state === 'done') return '已保存到隐私书架';
  if (S.dl.state === 'error') return S.dl.error || '保存失败';
  const prefix = S.dl.state === 'saving' ? '写入书架 ' : '下载中 ';
  return prefix + S.dl.done + '/' + S.dl.total + ' · ' + dlPercent() + '%';
}

function renderFloat() {
  const el = ensureFloat();
  if (S.dl.state === 'idle') { el.hidden = true; return; }
  const pct = dlPercent();
  const icon = S.dl.state === 'done' ? '✓' : (S.dl.state === 'error' ? '!' : '↓');
  el.hidden = false;
  el.dataset.state = S.dl.state;
  el.innerHTML =
    '<div class="px-dl-head">'
    + '<span class="px-dl-ico">' + icon + '</span>'
    + '<span class="px-dl-title">' + esc(S.dl.title || 'Pixiv 作品') + '</span>'
    + (S.dl.state === 'running'
      ? '<button class="px-dl-x" type="button" data-dl="cancel">取消</button>'
      : '<button class="px-dl-x" type="button" data-dl="close" aria-label="关闭">✕</button>')
    + '</div>'
    + '<div class="px-dl-state">' + esc(dlStateText()) + '</div>'
    + (S.dl.state === 'done' ? '' : '<div class="px-dl-bar"><i style="width:' + pct + '%"></i></div>');
}

/* 详情里的按钮 + 细进度条 */
function syncSaveUI() {
  const box = qs('#px-dsave');
  if (!box) return;
  const btn = box.querySelector('[data-p="save-work"]');
  const bar = box.querySelector('.px-dsave-bar');
  if (!btn) return;
  const item = S.detail;
  const same = !!item && S.dl.key === dlKeyOf(item);
  const running = same && dlRunning();
  const done = !!item && (savedIds.has(String(item.id)) || (same && S.dl.state === 'done'));
  btn.classList.toggle('is-done', done);
  btn.classList.toggle('is-loading', running);
  btn.disabled = done || running;
  if (done) btn.textContent = '✓ 已存到隐私书架';
  else if (running) btn.textContent = S.dl.state === 'saving' ? '写入书架…' : '保存中…';
  else btn.textContent = '保存到隐私书架';
  if (bar) {
    bar.hidden = !running;
    if (running) {
      const pct = dlPercent();
      const fill = bar.querySelector('i');
      const num = bar.querySelector('.px-dsave-num');
      if (fill) fill.style.width = pct + '%';
      if (num) num.textContent = S.dl.done + '/' + S.dl.total + ' · ' + pct + '%';
    }
  }
}

function renderDl() {
  renderFloat();
  syncSaveUI();
}

function dismissFloat() {
  S.dl.state = 'idle';
  S.dl.key = '';
  S.dl.done = 0;
  S.dl.total = 0;
  renderDl();
}

/* 只有浮条上的取消会中止任务，已下载的页直接丢弃 */
function cancelDownload() {
  if (S.dl.state !== 'running') return;
  dlSeq++;
  dismissFloat();
  toast('已取消保存，本次下载的内容已丢弃', 1800);
}

async function startDownload(item) {
  if (!item) return;
  const key = dlKeyOf(item);
  if (dlRunning()) {
    if (S.dl.key === key) return; // 同一作品：沿用当前进度，不重开
    toast('还有一个作品在保存，先等它完成或取消');
    return;
  }
  const urls = pagesOf(item);
  if (!urls.length) { toast('这个作品没有可下载的页面'); return; }
  const total = Math.min(urls.length, MAX_SAVE_PAGES);
  S.dl = { key, title: item.title || 'Pixiv 作品', done: 0, total, state: 'running', error: '' };
  const seq = ++dlSeq;
  renderDl();
  if (urls.length > MAX_SAVE_PAGES) toast(`最多保存 ${MAX_SAVE_PAGES} 页，本次只存前 ${MAX_SAVE_PAGES} 页`, 2600);
  try {
    const blobs = [];
    for (let i = 0; i < total; i++) {
      if (seq !== dlSeq) return;
      const res = await netRequest(urls[i], { headers: imageHeaders(), timeout: 60000 });
      if (seq !== dlSeq) return;
      if (!res.ok) throw new Error('第 ' + (i + 1) + ' 页下载失败：HTTP ' + res.status);
      const type = res.headers['content-type'] || 'image/jpeg';
      blobs.push(new Blob([await res.arrayBuffer()], { type }));
      S.dl.done = i + 1;
      renderDl();
    }
    S.dl.state = 'saving';
    renderDl();
    await importRemoteComic({
      title: item.title || '',
      author: (item.user && item.user.name) || '',
      tags: tagNames(item),
      desc: (item.caption || '').replace(/<[^>]+>/g, '').trim(),
      publishedAt: (item.create_date || '').slice(0, 10),
      images: blobs,
      cover: blobs[0],
      onProgress: (i, n) => {
        if (seq !== dlSeq) return;
        S.dl.done = i;
        S.dl.total = n;
        renderDl();
      },
    });
    /* 存完把书架切到隐私空间并强制刷新，避免「提示已保存但书架看不到」 */
    setLibrarySpace('private');
    invalidateLibraryCache();
    await refresh();
    savedIds.add(String(item.id));
    S.dl.state = 'done';
    S.dl.done = S.dl.total;
    renderDl();
    toast('已保存到隐私书架', 2000);
  } catch (err) {
    if (seq !== dlSeq) return;
    S.dl.state = 'error';
    S.dl.error = (err && err.message) || String(err);
    renderDl();
    toast(S.dl.error);
  }
}

function saveToLibrary(btn) {
  const item = S.detail;
  if (!item) return;
  if (dlRunning() && S.dl.key === dlKeyOf(item)) return;
  if (btn) btn.disabled = true;
  startDownload(item);
}

async function toggleBookmark(btn) {
  const item = S.detail;
  if (!item) return;
  btn.disabled = true;
  try {
    if (item.is_bookmarked) await apiPost('/v1/illust/bookmark/delete', { illust_id: item.id });
    else await apiPost('/v2/illust/bookmark/add', { illust_id: item.id, restrict: 'public' });
    toast(item.is_bookmarked ? '已取消收藏' : '已收藏', 1500);
    await openDetail(item.id);
  } catch (err) {
    toast((err && err.message) || String(err));
    btn.disabled = false;
  }
}

function openRelated() {
  const item = S.detail;
  if (!item) return;
  closeDetail();
  S.scope = { kind: 'related', id: String(item.id), name: item.title || '相关作品' };
  S.offset = 0;
  syncUI();
  loadList();
}

async function downloadUgoira(btn) {
  const item = S.detail;
  if (!item) return;
  btn.disabled = true;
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
  } catch (err) {
    toast((err && err.message) || String(err));
    btn.disabled = false;
  }
}

/* ---------- 入口 ---------- */
export async function initPixivView() {
  if (!shell()) return;
  S.cfg = (await getKV(CFG_KEY, S.cfg).catch(() => S.cfg)) || S.cfg;
  S.auth = (await getKV(AUTH_KEY, S.auth).catch(() => S.auth)) || S.auth;
  S.hint = !!(await getKV(HINT_KEY, false).catch(() => false));
  renderShell();
  paintAccount();
  bindSearchHistory(qs('#px-q'), 'pixiv', () => submitSearch());
  // 抽屉打开时按 Esc 收起（全屏看图器优先处理 Esc）
  document.addEventListener('keydown', (e) => {
    if (document.querySelector('.rv')) return; // 阅读器自己处理 Esc
    const detail = document.getElementById('pixiv-detail');
    if (detail && !detail.hidden) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepWork(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); stepWork(1); return; }
      if (e.key !== 'Escape') return;
      closeDetail();
      return;
    }
    if (e.key !== 'Escape') return;
    if (S.settingsOpen) toggleSettings(false);
  });
  window.addEventListener('manbox:view', (e) => {
    if (!e.detail || e.detail.view !== 'pixiv') { closeDetail(); return; }
    // 首次进入：已登录就刷一次账号信息并加载推荐
    if (!S.opened) reload();
  });
}