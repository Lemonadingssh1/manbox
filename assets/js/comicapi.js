/* Comic：橙色主视觉漫画页（发现 / 书库 / 下载 / 双图源收藏 / 图源登录 / 一键服务）
   数据来自自建 Comic API：桌面版走 Electron 主进程，手机走 CapacitorHttp，
   浏览器只能依赖对方 CORS，连不上时给友好提示而不是抛错。 */
import { esc, toast, debounce, download } from './ui.js';
import { getKV, setKV } from './db.js';
import { netJSON, netRequest, netImageURL } from './net.js';
import { remoteImage } from './remote-ui.js';
import { openRemoteReader } from './reader.js';
import { importRemoteComic, refresh } from './library.js';
import { bindSearchHistory } from './searchhistory.js';
import { prefs } from './prefs.js';

const CFG_KEY = 'comicapi.cfg';
const LOCAL_BASE = 'http://127.0.0.1:8699';
const LAN_BASE = 'http://192.168.3.9:8699'; // 仅作占位提示，实际地址用「搜索局域网服务」找

const TABS = [
  ['discover', '发现漫画'],
  ['library', '我的书库'],
  ['downloads', '下载任务'],
  ['fav-jm', 'JM 收藏'],
  ['fav-bika', '哔咔收藏'],
];
const MODES = [['keyword', '关键词'], ['tag', '标签'], ['author', '作者']];
/* 图源能力在抽屉里用中文短标签，避免一屏英文 id */
const CAP_LABEL = {
  search: '搜索', tag_search: '标签', multi_tag_search: '多标签', author_search: '作者',
  search_categories: '分类搜索', detail: '详情', pages: '阅读', latest: '最新',
  category: '分类', leaderboard: '榜单', random: '随机', login: '登录',
  favorites: '收藏', add_favorite: '收藏', remove_favorite: '取消收藏',
};
function capLabel(cap) {
  return CAP_LABEL[cap] || cap;
}
const QUICKS = [
  ['latest', '最新更新', '追更从这里开始', 'spark'],
  ['category', '分类浏览', '按题材慢慢翻', 'grid'],
  ['leaderboard', '排行榜', '最近谁最热', 'trophy'],
  ['random', '随机推荐', '手气不错来一本', 'shuffle'],
];

/* 图标统一 24 视窗 + 1.8 描边，跟界面其它地方保持一致 */
const ICO = {
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 8h6.4M14.4 8H20M4 16h5M13 16h7"/><circle cx="12.4" cy="8" r="2.1"/><circle cx="11" cy="16" r="2.1"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4.6V10h-5.4"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M12 3.6 13.9 9l5.5 2-5.5 2-1.9 5.4L10.1 13 4.6 11l5.5-2 1.9-5.4Z"/></svg>',
  grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/></svg>',
  trophy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4h8v5a4 4 0 0 1-8 0V4Z"/><path d="M8 5.6H5.6V7A2.6 2.6 0 0 0 8.2 9.6M16 5.6h2.4V7a2.6 2.6 0 0 1-2.6 2.6"/><path d="M12 13.6V17M9.4 20h5.2"/></svg>',
  shuffle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h2.6l3.6 4.6 3-3.8H17"/><path d="M4 17h2.6l9-10H17"/><path d="m17 4.6 2.8 2.4L17 9.4M17 14.6l2.8 2.4L17 19.4"/></svg>',
  skipStart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 5v14"/><path d="M19 5.4 9.4 12 19 18.6V5.4Z"/></svg>',
  skipEnd: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 5v14"/><path d="M5 5.4 14.6 12 5 18.6V5.4Z"/></svg>',
  book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M5 5.5A1.5 1.5 0 0 1 6.5 4H18v16H6.5A1.5 1.5 0 0 0 5 21.5V5.5Z"/><path d="M5 17.6h13"/></svg>',
};

/* 页面局部状态（embedded）：渲染层只读这里，避免状态散落成全局变量 */
const S = {
  cfg: { base: '', password: '' },
  sources: [],
  source: '',
  tab: 'discover',
  mode: 'keyword',
  sort: '',
  q: '',
  page: 1,
  items: [],
  total: 0,
  totalPages: 0,
  probingLast: false,
  library: [],
  libraryCats: [],
  downloads: [],
  favorites: { jm: [], bika: [] },
  detail: null,
  dl: null,
  quick: '',
  category: '',
  board: 'day',
  sheet: '',
  loginSource: '',
  service: null,
  inited: false,
  timers: { dl: 0, svc: 0 },
};

const shell = () => document.getElementById('comic-shell');

/* ---------- 基础工具 ---------- */
function base() {
  return String(S.cfg.base || '').replace(/\/+$/, '');
}
function nativePlatform() {
  const cap = window.Capacitor;
  return !!(window.manbox && (window.manbox.netFetch || window.manbox.comicService))
    || !!(cap && cap.isNativePlatform && cap.isNativePlatform());
}
function comicService() {
  return (window.manbox && window.manbox.comicService) || null;
}
function authHeaders(extra = {}) {
  return S.cfg.password ? { Authorization: 'Bearer ' + S.cfg.password, ...extra } : { ...extra };
}
function api(path, opts = {}) {
  if (!base()) return Promise.reject(new Error('还没填写服务地址'));
  return netJSON(base() + path, { ...opts, headers: authHeaders(opts.headers || {}) });
}
function coverSrc(source, url) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return base() + '/api/image/proxy?' + new URLSearchParams({ source: source || '', url }).toString();
  return base() + url;
}
function pickList(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.results)) return payload.results;
  if (Array.isArray(payload.list)) return payload.list;
  return [];
}
function tagsOf(item) {
  return (item && item.tags || [])
    .map((t) => (typeof t === 'string' ? t : (t.label || t.value || t.name || '')))
    .filter(Boolean);
}
function sourceOf(id) {
  return S.sources.find((s) => s.id === id) || null;
}
function sourceTitle(id) {
  const hit = sourceOf(id);
  return (hit && hit.name) || String(id || '').toUpperCase() || '图源';
}
function initialOf(name) {
  const s = String(name || '?').trim();
  return s ? s.slice(0, 1).toUpperCase() : '?';
}
function hueOf(id) {
  const s = String(id || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}
function favSource() {
  return S.tab === 'fav-bika' ? 'bika' : 'jm';
}
/* 浏览器拿不到本地服务时给一句人话，而不是 Failed to fetch */
function errText(err) {
  const raw = String((err && err.message) || err || '未知错误');
  if (/failed to fetch|network|load failed|networkerror|error sending request|aborted|timeout/i.test(raw)) {
    return nativePlatform()
      ? '请求超时，检查服务地址和网络后重试。'
      : '浏览器版无法直连本地服务，请用桌面版或手机 App。';
  }
  return raw;
}
function optHtml(pair, current) {
  const value = pair.value == null ? '' : String(pair.value);
  const label = pair.label == null ? value : String(pair.label);
  return '<option value="' + esc(value) + '"' + (value === String(current) ? ' selected' : '') + '>' + esc(label) + '</option>';
}

/* ---------- 骨架 ---------- */
function renderShell() {
  const el = shell();
  if (!el) return;
  el.innerHTML = `
    <div class="cx">
      <div class="cx-tabbar">
        <div class="cx-tabs" id="cx-tabs" role="tablist">
          ${TABS.map(([id, label]) => '<button class="cx-tab' + (id === S.tab ? ' is-on' : '') + '" type="button" role="tab" data-act="tab" data-tab="' + id + '">' + esc(label) + '</button>').join('')}
          <i class="cx-ink" id="cx-ink" aria-hidden="true"></i>
        </div>
      </div>

      <section class="cx-hero" id="cx-hero">
        <div class="cx-hero-grid" aria-hidden="true"></div>
        <div class="cx-hero-top">
          <span class="cx-hero-kicker">COMIC</span>
          <button class="cx-hero-gear" type="button" data-act="service" aria-label="服务设置">${ICO.gear}</button>
        </div>
        <h1 class="cx-hero-title">Comic<i class="cx-hero-dot" aria-hidden="true"></i></h1>
        <form class="cx-search" id="cx-search-form" autocomplete="off">
          ${ICO.search}
          <input id="cx-q" type="search" value="${esc(S.q)}" placeholder="搜漫画、作者或标签…" aria-label="搜索" />
          <button class="cx-search-btn" type="submit">搜索</button>
        </form>
        <div class="cx-modes" id="cx-modes">
          ${MODES.map(([id, label]) => '<button class="cx-mode' + (S.mode === id ? ' is-on' : '') + '" type="button" data-act="mode" data-mode="' + id + '">' + esc(label) + '</button>').join('')}
        </div>
      </section>

      <div class="cx-strip" id="cx-strip"></div>
      <div class="cx-page" id="cx-page"></div>
    </div>

    <div class="cx-sheet" id="cx-sheet" hidden>
      <div class="cx-sheet-mask" data-act="sheet-close"></div>
      <div class="cx-sheet-body" id="cx-sheet-body"></div>
    </div>

    <div class="cx-modal" id="cx-detail" hidden>
      <div class="cx-modal-mask" data-act="close-detail"></div>
      <div class="cx-modal-card" id="cx-detail-card"></div>
    </div>`;
  // 模板里 Hero 写在标签后面，这里把节点挪到最前，保证「Hero → 标签 → 图源条 → 内容」的顺序
  const wrap = el.querySelector('.cx');
  const hero = el.querySelector('#cx-hero');
  const tabbar = el.querySelector('.cx-tabbar');
  if (wrap && hero && tabbar) wrap.insertBefore(hero, tabbar);
}

function syncTabs() {
  const tabs = document.getElementById('cx-tabs');
  if (!tabs) return;
  tabs.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === S.tab));
  const on = tabs.querySelector('.cx-tab.is-on');
  if (on && tabs.scrollWidth > tabs.clientWidth + 4) {
    const target = on.offsetLeft - (tabs.clientWidth - on.offsetWidth) / 2;
    tabs.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
  }
  syncInk();
}

/* 底部指示条：跟着选中项走，长度也跟着文字变 */
function syncInk() {
  const tabs = document.getElementById('cx-tabs');
  const ink = document.getElementById('cx-ink');
  if (!tabs || !ink) return;
  const on = tabs.querySelector('.cx-tab.is-on');
  if (!on) { ink.style.opacity = '0'; return; }
  ink.style.opacity = '1';
  ink.style.left = on.offsetLeft + 'px';
  ink.style.width = on.offsetWidth + 'px';
}

function renderHeroState() {
  const hero = document.getElementById('cx-hero');
  const strip = document.getElementById('cx-strip');
  const onDiscover = S.tab === 'discover';
  if (hero) hero.hidden = !onDiscover;
  if (strip) strip.hidden = !onDiscover;
  const q = document.getElementById('cx-q');
  if (q && document.activeElement !== q) q.value = S.q;
  const modes = document.getElementById('cx-modes');
  if (modes) modes.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('is-on', b.dataset.mode === S.mode));
  syncTabs();
}

/* ---------- 图源条 ---------- */
function srcChip(src) {
  const authed = !!(src.account && src.account.authenticated);
  const hasLogin = Array.isArray(src.login_fields) && src.login_fields.length > 0;
  const action = !hasLogin ? ''
    : authed
      ? '<button class="cx-src-act is-quiet" type="button" data-act="strip-logout" data-src="' + esc(src.id) + '">退出</button>'
      : '<button class="cx-src-act" type="button" data-act="strip-login" data-src="' + esc(src.id) + '">登录</button>';
  return '<div class="cx-src' + (src.id === S.source ? ' is-on' : '') + '" role="button" tabindex="0" data-act="pick-source" data-src="' + esc(src.id) + '">'
    + '<span class="cx-ava" style="--cx-h:' + hueOf(src.id) + '">' + esc(initialOf(src.name || src.id)) + '</span>'
    + '<span class="cx-src-txt"><b>' + esc(src.name || src.id) + '</b><i>'
    + (authed ? '<em class="cx-ok-dot"></em>已登录' : hasLogin ? '未登录' : '免登录')
    + '</i></span>'
    + action
    + '</div>';
}

function renderStrip() {
  const box = document.getElementById('cx-strip');
  if (!box) return;
  const list = S.sources.filter((s) => s.enabled !== false);
  box.innerHTML = '<div class="cx-strip-row">'
    + '<div class="cx-src-list">'
    + (list.length ? list.map(srcChip).join('') : '<span class="cx-hint">还没有可用的图源，去「图源管理」看看。</span>')
    + '</div>'
    + '<button class="cx-src-gear" type="button" data-act="sources" aria-label="图源管理">' + ICO.gear + '</button>'
    + '</div>'
    + '<div class="cx-strip-login" id="cx-strip-login" hidden></div>';
  box.hidden = S.tab !== 'discover';
  paintStripLogin();
}

/* 条上点「登录」就地展开表单，不再要求先开齿轮抽屉 */
function paintStripLogin() {
  const box = document.getElementById('cx-strip-login');
  if (!box) return;
  const src = S.loginSource ? sourceOf(S.loginSource) : null;
  if (!src) {
    S.loginSource = '';
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = '<form class="cx-login-form cx-login-inline" data-src="' + esc(src.id) + '">'
    + '<div class="cx-login-head"><b>' + esc(src.name || src.id) + ' · 登录</b>'
    + '<button class="cx-sheet-close" type="button" data-act="strip-login-close" aria-label="收起">' + ICO.close + '</button></div>'
    + loginFields(src)
    + '<div class="cx-field-acts"><button class="cx-btn is-primary" type="submit">登录</button>'
    + '<button class="cx-btn" type="button" data-act="strip-login-close">取消</button></div>'
    + '<span class="cx-login-err"></span></form>';
  const first = box.querySelector('input');
  if (first) setTimeout(() => { try { first.focus({ preventScroll: true }); } catch (err) { first.focus(); } }, 40);
}

/* ---------- 每页框架 ---------- */
function headBar(title, sub, actions) {
  return '<header class="cx-head"><div><h2>' + esc(title) + '</h2><p>' + esc(sub) + '</p></div>'
    + '<div class="cx-head-act">' + (actions || '') + '</div></header>';
}
function refreshBtn() {
  return '<button class="cx-btn" type="button" data-act="refresh">' + ICO.refresh + '刷新</button>';
}

function renderPage() {
  const page = document.getElementById('cx-page');
  if (!page) return;
  // 重新触发一次淡入位移动画（元素复用时 CSS 动画不会自己重播）
  page.classList.remove('cx-page-in');
  void page.offsetWidth;
  page.classList.add('cx-page-in');
  if (S.tab === 'discover') {
    page.innerHTML = '<div class="cx-quick" id="cx-quick">' + QUICKS.map(quickCard).join('') + '</div>'
      + '<div class="cx-rhead" id="cx-rhead" hidden></div>'
      + '<div class="cx-filters" id="cx-filters" hidden></div>'
      + '<div class="cx-results" id="cx-results"></div>';
    paintHead();
    paintFilters();
    return;
  }
  if (S.tab === 'library') {
    page.innerHTML = headBar('我的书库', '收藏在这里的书都会保留阅读进度', refreshBtn())
      + '<div class="cx-chips" id="cx-chips" hidden></div>'
      + '<div class="cx-results" id="cx-results"></div>';
    return;
  }
  if (S.tab === 'downloads') {
    page.innerHTML = headBar('下载任务', '离线保存的整本 PDF', refreshBtn())
      + '<div class="cx-results" id="cx-results"></div>';
    return;
  }
  const src = favSource();
  page.innerHTML = headBar(src === 'jm' ? 'JM 收藏' : '哔咔收藏', '同步自图源账号的云端收藏', refreshBtn())
    + '<div class="cx-results" id="cx-results"></div>';
}

function quickCard([id, title, sub, icon]) {
  return '<button class="cx-qcard' + (S.quick === id ? ' is-on' : '') + '" type="button" data-act="quick" data-quick="' + id + '">'
    + '<span class="cx-qicon">' + (ICO[icon] || ICO.spark) + '</span>'
    + '<span><b>' + esc(title) + '</b><span>' + esc(sub) + '</span></span>'
    + '</button>';
}

/* ---------- 通用状态块 ---------- */
function emptyBox(title, text, actionHtml) {
  return '<div class="cx-empty"><span class="cx-empty-ico">' + ICO.spark + '</span>'
    + '<b>' + esc(title) + '</b>'
    + (text ? '<p>' + esc(text) + '</p>' : '')
    + (actionHtml || '') + '</div>';
}
function errorBox(err, act) {
  return emptyBox('加载失败', errText(err),
    '<button class="cx-btn" type="button" data-act="' + (act || 'refresh') + '">重试</button>');
}
function skeletonGrid(n = 6) {
  let html = '<div class="cx-skel-grid">';
  for (let i = 0; i < n; i++) html += '<div class="cx-skel"><div class="cx-skel-cover"></div><div class="cx-skel-line"></div><div class="cx-skel-line is-short"></div></div>';
  return html + '</div>';
}
function spinner() {
  return '<div class="cx-loading"><i class="cx-spin"></i></div>';
}
function skeletonOr(n) {
  return n > 0 ? skeletonGrid(n) : spinner();
}
function needBase() {
  const box = document.getElementById('cx-results');
  if (!box) return;
  box.innerHTML = emptyBox(
    '还没有连接服务',
    nativePlatform()
      ? '在服务设置里一键安装并启动本机 Comic 服务，或手动填一个已经在跑的地址。'
      : '浏览器版无法直连本地服务，请用桌面版或手机 App；也可以先手动填服务地址试试。',
    '<button class="cx-btn is-primary" type="button" data-act="service">打开服务设置</button>',
  );
}

/* ---------- 发现：筛选行 / 结果头 ---------- */
function sortOptions(kind) {
  const src = sourceOf(S.source);
  if (!src) return [];
  if (kind === 'search') {
    const list = S.mode === 'tag' ? src.tag_sorts : src.search_sorts;
    return (list && list.length ? list : src.sorts) || [];
  }
  if (kind === 'latest') {
    return (src.latest_sorts && src.latest_sorts.length ? src.latest_sorts : src.sorts) || [];
  }
  return src.sorts || [];
}

/* 图源能力不一样：默认分类 / 榜单档位要落在当前图源真的支持的取值上 */
function normalizeFilters() {
  const src = sourceOf(S.source);
  const cats = (src && src.categories) || [];
  if (!cats.length) S.category = '';
  else if (!cats.some((c) => String(c.value == null ? '' : c.value) === String(S.category))) {
    S.category = String(cats[0].value == null ? '' : cats[0].value);
  }
  const modes = (src && src.leaderboard_modes) || [];
  if (modes.length && !modes.some((m) => String(m.value) === String(S.board))) {
    S.board = String(modes[0].value == null ? '' : modes[0].value);
  }
}

function categoryLabel(value) {
  const src = sourceOf(S.source);
  const hit = ((src && src.categories) || []).find((c) => String(c.value) === String(value));
  return hit && hit.label ? hit.label : value;
}

function syncQuickCards() {
  const box = document.getElementById('cx-quick');
  if (!box) return;
  box.hidden = !!S.q;
  box.querySelectorAll('[data-quick]').forEach((b) => b.classList.toggle('is-on', b.dataset.quick === S.quick));
}

function paintFilters() {
  const box = document.getElementById('cx-filters');
  syncQuickCards();
  if (!box) return;
  if (S.q || !S.quick) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  const src = sourceOf(S.source);
  const cats = (src && src.categories) || [];
  const boards = (src && src.leaderboard_modes) || [];
  let html = '';
  if (S.quick === 'category' && cats.length) {
    html += '<select class="cx-select" data-role="disc-cat" aria-label="分类">' + cats.map((c) => optHtml(c, S.category)).join('') + '</select>';
  }
  if (S.quick === 'leaderboard' && boards.length) {
    html += '<select class="cx-select" data-role="disc-board" aria-label="榜单周期">' + boards.map((b) => optHtml(b, S.board)).join('') + '</select>';
  }
  if (S.quick === 'latest' || S.quick === 'category') {
    const sorts = sortOptions(S.quick);
    if (sorts.length) {
      html += '<select class="cx-select" data-role="disc-sort" aria-label="排序"><option value="">默认排序</option>'
        + sorts.map((s) => optHtml(s, S.sort)).join('') + '</select>';
    }
  }
  if (S.quick === 'random') {
    html += '<button class="cx-btn" type="button" data-act="shuffle">' + ICO.shuffle + '换一批</button>';
  }
  box.innerHTML = html;
}

function paintHead() {
  const head = document.getElementById('cx-rhead');
  if (!head) return;
  if (S.q) {
    const sorts = sortOptions('search');
    head.hidden = false;
    head.innerHTML = '<p>“' + esc(S.q) + '” 的搜索结果 <em>· 第 ' + S.page + ' 页'
      + (S.totalPages ? ' / 共 ' + S.totalPages + ' 页' : '')
      + ' · 本页 ' + S.items.length + ' 条</em></p>'
      + '<div class="cx-rhead-act">'
      + (sorts.length
        ? '<select class="cx-select" data-role="search-sort" aria-label="排序"><option value="">默认排序</option>'
          + sorts.map((s) => optHtml(s, S.sort)).join('') + '</select>'
        : '')
      + '<button class="cx-btn is-sm" type="button" data-act="clear-q">' + ICO.close + '清除</button>'
      + '</div>';
    return;
  }
  if (!S.quick) { head.hidden = true; head.innerHTML = ''; return; }
  const meta = QUICKS.find((q) => q[0] === S.quick) || ['', '浏览'];
  const label = S.quick === 'category' && S.category ? categoryLabel(S.category) : meta[1];
  head.hidden = false;
  head.innerHTML = '<p>' + esc(label) + ' <em>· ' + esc(sourceTitle(S.source)) + '</em></p>'
    + '<div class="cx-rhead-act">' + (S.quick === 'random' ? '<span class="cx-page-num">共 ' + S.items.length + ' 本</span>' : '') + '</div>';
}

/* ---------- 发现：取数 ---------- */
function discoverPage(page) {
  if (S.q) {
    const params = new URLSearchParams({ keyword: S.q, page: String(page), mode: S.mode });
    if (S.source) params.set('source', S.source);
    if (S.sort) params.set('sort', S.sort);
    if (S.mode === 'tag') params.set('tag_value', S.q);
    return api('/api/search?' + params.toString());
  }
  if (S.quick === 'random') return api('/api/' + encodeURIComponent(S.source) + '/random');
  const params = new URLSearchParams({ page: String(page) });
  if (S.quick === 'latest') {
    if (S.sort) params.set('sort', S.sort);
    return api('/api/' + encodeURIComponent(S.source) + '/latest?' + params.toString());
  }
  if (S.quick === 'category') {
    params.set('name', S.category);
    if (S.sort) params.set('sort', S.sort);
    return api('/api/' + encodeURIComponent(S.source) + '/category?' + params.toString());
  }
  params.set('mode', S.board);
  return api('/api/' + encodeURIComponent(S.source) + '/leaderboard?' + params.toString());
}

async function loadDiscover() {
  const box = document.getElementById('cx-results');
  if (!box) return;
  if (!base()) { needBase(); return; }
  if (!S.q && !S.quick) {
    S.items = [];
    paintHead();
    box.innerHTML = emptyBox('挑一个入口开始', '上面四张卡片任选一张，或者直接在搜索框里搜。');
    return;
  }
  if (!S.q && !S.source) {
    box.innerHTML = emptyBox('还没有选择图源', '先在「图源」那一行点一个图源。');
    return;
  }
  box.innerHTML = skeletonOr(S.items.length);
  try {
    const payload = await discoverPage(S.page);
    const items = pickList(payload);
    S.items = items;
    // 翻到空页说明上一页就是最后一页，顺手把总页数记下来
    if (!items.length && S.page > 1) S.totalPages = S.page - 1;
    // upstream_count 只是本页条数（JM 每页 80），不能当“总结果数”用
    S.total = items.length;
    paintCards(box, items, { pager: S.quick !== 'random' });
    paintHead();
  } catch (err) {
    S.items = [];
    box.innerHTML = errorBox(err);
    paintHead();
  }
}

/* ---------- 封面网格 ---------- */
const COVER_EAGER = 12;
let coverTimer = 0;

function cardHtml(item) {
  const src = item.source || S.source || (S.tab.indexOf('fav-') === 0 ? favSource() : '');
  const tags = tagsOf(item).slice(0, 3);
  return '<article class="cx-card" role="button" tabindex="0" data-act="open" data-id="' + esc(item.id) + '" data-src="' + esc(src) + '">'
    + '<div class="cx-cover"><img alt="" loading="lazy" /><span class="cx-cover-spin" aria-hidden="true"></span><span class="cx-badge">' + esc(sourceTitle(src)) + '</span></div>'
    + '<div class="cx-card-txt"><b>' + esc(item.title || '未命名') + '</b>'
    + (tags.length
      ? '<div class="cx-tagrow">' + tags.map((t) => '<span class="cx-tag">' + esc(t) + '</span>').join('') + '</div>'
      : (item.author ? '<span>' + esc(item.author) + '</span>' : ''))
    + '</div></article>';
}

/* 分页条：⏮ 首页 ｜ [页码] / 共 X 页 ｜ ⏭ 末页 ｜ 上一页 下一页 */
const PAGE_LIMIT = 300;

function pagerHtml(opts) {
  const total = S.totalPages || 0;
  const probing = !!S.probingLast;
  const atEnd = total ? S.page === total : false;
  const overEnd = total ? S.page > total : false;
  const top = !!(opts && opts.top);
  return '<div class="cx-pager' + (top ? ' is-top' : '') + '">'
    + '<button class="cx-btn is-sm is-ghost" type="button" data-act="first"' + (S.page <= 1 ? ' disabled' : '') + '>' + ICO.skipStart + '首页</button>'
    + '<span class="cx-page-box">'
    + '<input class="cx-page-input" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" aria-label="跳转到页码" value="' + S.page + '" />'
    + '<span class="cx-page-total">/ 共 ' + (total || '?') + ' 页</span>'
    + '</span>'
    + '<button class="cx-btn is-sm is-ghost" type="button" data-act="last"' + (probing || atEnd ? ' disabled' : '') + '>' + ICO.skipEnd + (probing ? '找末页…' : '末页') + '</button>'
    + '<button class="cx-btn is-sm" type="button" data-act="prev"' + (S.page <= 1 ? ' disabled' : '') + '>上一页</button>'
    + '<button class="cx-btn is-sm" type="button" data-act="next"' + (S.items.length && !atEnd && !overEnd && !probing ? '' : ' disabled') + '>下一页</button>'
    + '</div>';
}

/* 只换分页条，不重新取数（探测中按钮文案 / 总页数变化时用） */
function refreshPager() {
  const box = document.getElementById('cx-results');
  if (!box) return;
  box.querySelectorAll('.cx-pager').forEach((old) => {
    const tpl = document.createElement('div');
    tpl.innerHTML = pagerHtml({ top: old.classList.contains('is-top') });
    if (tpl.firstElementChild) old.replaceWith(tpl.firstElementChild);
  });
}

function jumpToPage(raw) {
  const max = S.totalPages || PAGE_LIMIT;
  let n = parseInt(String(raw == null ? '' : raw).replace(/[^\d]/g, ''), 10);
  if (!Number.isFinite(n) || n < 1) n = 1;
  if (n > max) n = max;
  document.querySelectorAll('.cx-page-input').forEach((el) => { el.value = String(n); });
  if (n === S.page) return;
  S.page = n;
  loadTab();
}

/* 列表滚动容器（桌面端是 .content，手机端可能是 body） */
function scrollHost(el) {
  let node = el && el.parentElement;
  while (node && node !== document.body) {
    const cs = getComputedStyle(node);
    if (/(auto|scroll|overlay)/.test(cs.overflowY) && node.scrollHeight > node.clientHeight + 4) return node;
    node = node.parentElement;
  }
  return null;
}

/* 翻页 / 重新搜索后回到列表顶部：一方面符合浏览习惯，另一方面让顶部封面进入观察器范围 */
function scrollToResults() {
  const box = document.getElementById('cx-results');
  if (!box) return;
  const rect = box.getBoundingClientRect();
  const host = scrollHost(box);
  if (host) {
    const delta = rect.top - host.getBoundingClientRect().top - 8;
    if (delta < -4) host.scrollTo({ top: Math.max(0, host.scrollTop + delta), behavior: 'smooth' });
    return;
  }
  const delta = rect.top - 72;
  if (delta < -4) window.scrollTo({ top: Math.max(0, window.scrollY + delta), behavior: 'smooth' });
}

/* 探测某一页有几条：复用当前上下文的取数分支，只关心返回条数 */
async function probePageCount(page) {
  if (S.tab === 'discover') return pickList(await discoverPage(page)).length;
  const src = favSource();
  if (!src) return 0;
  const params = new URLSearchParams({ page: String(page) });
  if (src === 'bika' && S.sort) params.set('sort', S.sort);
  return pickList(await api('/api/' + src + '/favorites?' + params.toString())).length;
}

/* 先按 2,4,8…256（封顶 300）指数探测找到第一个空页，再在 有数据页 与 空页 之间二分 */
async function detectLastPage() {
  /* 收藏类接口带 total / page_size 就直接算，别去探测——超出末页会重复返回最后一页 */
  if (S.tab !== 'discover') {
    const src = favSource();
    if (src) {
      try {
        const params = new URLSearchParams({ page: '1' });
        if (src === 'bika' && S.sort) params.set('sort', S.sort);
        const data = await api('/api/' + src + '/favorites?' + params.toString());
        const total = Number(data && data.total);
        const size = Number(data && data.page_size);
        if (total > 0 && size > 0) return Math.max(1, Math.ceil(total / size));
      } catch (err) { /* 拿不到就退回原探测 */ }
    }
  }
  let lo = 1;
  let hi = 0;
  const probes = [2, 4, 8, 16, 32, 64, 128, 256, PAGE_LIMIT];
  for (let i = 0; i < probes.length; i += 1) {
    const n = Math.min(probes[i], PAGE_LIMIT);
    if (n <= lo) continue;
    const count = await probePageCount(n);
    if (count > 0) {
      lo = n;
      if (n >= PAGE_LIMIT) return PAGE_LIMIT;
      continue;
    }
    hi = n;
    break;
  }
  if (!hi) return lo;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const count = await probePageCount(mid);
    if (count > 0) lo = mid;
    else hi = mid;
  }
  return lo;
}

async function goLastPage() {
  if (S.probingLast) return;
  if (S.totalPages) {
    if (S.page !== S.totalPages) { S.page = S.totalPages; loadTab(); }
    return;
  }
  S.probingLast = true;
  refreshPager();
  toast('正在探测最后一页…', 1800);
  let last = 0;
  try {
    last = await detectLastPage();
  } catch (err) {
    S.probingLast = false;
    refreshPager();
    toast(errText(err) || '探测末页失败，已停在当前页');
    return;
  }
  S.probingLast = false;
  if (!last) {
    refreshPager();
    toast('没有探测到最后页');
    return;
  }
  S.totalPages = last;
  if (S.page !== last) { S.page = last; loadTab(); }
  else refreshPager();
  toast('末页是第 ' + last + ' 页 · 共 ' + last + ' 页');
}

function paintCards(box, items, opts = {}) {
  const pager = opts.pager !== false;
  if (!items.length) {
    // 翻过头翻到空页时仍保留分页条，不然会被困在空页里
    box.innerHTML = emptyBox('这里还没有内容', S.q ? '换个关键词，或者切到标签 / 作者模式再试。' : '换个图源或筛选条件看看。')
      + (pager && S.page > 1 ? pagerHtml() : '');
    return;
  }
  box.innerHTML = (pager ? pagerHtml({ top: true }) : '')
    + '<div class="cx-grid">' + items.map(cardHtml).join('') + '</div>'
    + (pager ? pagerHtml() : '');
  box.querySelectorAll('.cx-cover img').forEach((img, i) => {
    const item = items[i];
    if (!item) return;
    const src = item.source || S.source || favSource();
    const url = coverSrc(src, item.cover);
    if (!url) return;
    const key = 'c:' + src + ':' + item.id;
    img.dataset.cxCover = url;
    img.dataset.cxKey = key;
    remoteImage(img, url, authHeaders(), key);
    // 首屏几张主动取：长列表里观察器有时半天不回调，顶上一片空白
    if (i < COVER_EAGER) loadCoverNow(img, url, key);
  });
  scheduleCoverRetry(box);
  scrollToResults();
}

/* 主动取封面（与观察器共用 netImageURL 缓存，不会重复下载） */
function loadCoverNow(img, url, key) {
  netImageURL(url, authHeaders(), key).then((u) => {
    if (!img.isConnected) return;
    img.classList.remove('is-failed');
    img.src = u;
    img.classList.add('is-loaded');
  }).catch(() => {
    if (img.isConnected && !img.classList.contains('is-loaded')) img.classList.add('is-failed');
  });
}

/* 渲染完兜底：把失败的封面重新挂回观察器再试一次 */
function scheduleCoverRetry(box) {
  clearTimeout(coverTimer);
  coverTimer = setTimeout(() => {
    if (!box.isConnected) return;
    box.querySelectorAll('.cx-cover img.is-failed').forEach((img) => {
      if (img.dataset.cxRetry === '1' || !img.dataset.cxCover) return;
      if (img.classList.contains('is-loaded')) { img.classList.remove('is-failed'); return; }
      img.dataset.cxRetry = '1';
      img.classList.remove('is-failed');
      remoteImage(img, img.dataset.cxCover, authHeaders(), (img.dataset.cxKey || '') + ':r');
    });
  }, 2000);
}

/* ---------- 书库 ---------- */
function paintLibraryChips(cats) {
  const box = document.getElementById('cx-chips');
  if (!box) return;
  if (!cats.length) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = '<button class="cx-chip' + (S.category ? '' : ' is-on') + '" type="button" data-act="lib-cat" data-cat="">全部</button>'
    + cats.map((c) => '<button class="cx-chip' + (String(c) === S.category ? ' is-on' : '') + '" type="button" data-act="lib-cat" data-cat="' + esc(c) + '">' + esc(c) + '</button>').join('');
}

async function loadLibrary() {
  const box = document.getElementById('cx-results');
  if (!box) return;
  if (!base()) { needBase(); return; }
  box.innerHTML = skeletonOr(S.library.length);
  try {
    const data = await api('/api/library');
    S.library = Array.isArray(data && data.items) ? data.items : [];
    S.libraryCats = Array.isArray(data && data.categories) ? data.categories : [];
    paintLibraryChips(S.libraryCats);
    const items = S.library.filter((x) => !S.category || (x.library_categories || []).includes(S.category));
    if (!items.length) {
      box.innerHTML = emptyBox('书库是空的', '在漫画详情里点「加入书库」，这里就会留着它。',
        '<button class="cx-btn is-primary" type="button" data-act="tab" data-tab="discover">去发现页</button>');
      return;
    }
    S.items = items;
    paintCards(box, items, { pager: false });
  } catch (err) {
    box.innerHTML = errorBox(err);
  }
}

/* ---------- 下载 ---------- */
function downloadRow(t) {
  const status = String(t.status || '');
  const done = status === 'completed';
  const failed = status === 'failed' || status === 'error';
  const pct = typeof t.progress === 'number' ? Math.max(0, Math.min(100, t.progress)) : 0;
  const label = done ? '已完成' : failed ? '失败' : status === 'running' ? '下载中' : '排队中';
  return '<div class="cx-row">'
    + '<span class="cx-row-txt"><b>' + esc(t.title || t.comic_id || '未命名') + '</b>'
    + '<i>' + esc(t.chapter || '') + ' · ' + esc(label) + (pct ? ' ' + Math.round(pct) + '%' : '') + (failed && t.error ? ' · ' + esc(t.error) : '') + '</i>'
    + (!done && !failed ? '<span class="cx-bar"><i style="width:' + pct + '%"></i></span>' : '')
    + '</span>'
    + '<span class="cx-row-acts">'
    + (done ? '<button class="cx-btn is-sm" type="button" data-act="dl" data-dl="open" data-id="' + esc(t.id) + '">保存</button>' : '')
    + (failed ? '<button class="cx-btn is-sm" type="button" data-act="dl" data-dl="retry" data-id="' + esc(t.id) + '">重试</button>' : '')
    + (!done && !failed ? '<button class="cx-btn is-sm" type="button" data-act="dl" data-dl="cancel" data-id="' + esc(t.id) + '">取消</button>' : '')
    + '<button class="cx-btn is-sm is-danger" type="button" data-act="dl" data-dl="delete" data-id="' + esc(t.id) + '">删除</button>'
    + '</span></div>';
}

async function loadDownloads() {
  const box = document.getElementById('cx-results');
  if (!box) return;
  clearTimeout(S.timers.dl);
  if (!base()) { needBase(); return; }
  if (!box.querySelector('.cx-rows')) box.innerHTML = spinner();
  try {
    const data = await api('/api/downloads');
    S.downloads = Array.isArray(data && data.tasks) ? data.tasks : [];
    if (!S.downloads.length) {
      box.innerHTML = emptyBox('没有下载任务', '下载任务在服务端排队，完成后可以在这里保存成 PDF。');
      return;
    }
    box.innerHTML = '<div class="cx-rows">' + S.downloads.map(downloadRow).join('') + '</div>';
    const running = S.downloads.some((t) => t.status !== 'completed' && t.status !== 'failed' && t.status !== 'error');
    if (running && S.tab === 'downloads') {
      S.timers.dl = setTimeout(() => { if (S.tab === 'downloads') loadDownloads(); }, 3000);
    }
  } catch (err) {
    box.innerHTML = errorBox(err);
  }
}

async function downloadAction(action, id) {
  if (action === 'open') {
    try {
      const res = await netRequest(base() + '/api/downloads/' + encodeURIComponent(id) + '/file', { headers: authHeaders() });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
      download('comic-' + id + '.pdf', blob);
    } catch (err) { toast(errText(err)); }
    return;
  }
  try {
    if (action === 'delete') await api('/api/downloads/' + encodeURIComponent(id), { method: 'DELETE' });
    else await api('/api/downloads/' + encodeURIComponent(id) + '/' + action, { method: 'POST', body: {} });
    toast(action === 'delete' ? '已删除任务' : '已提交', 1500);
    loadDownloads();
  } catch (err) { toast(errText(err)); }
}

/* ---------- 双图源收藏 ---------- */
async function loadFavorites(src) {
  const box = document.getElementById('cx-results');
  if (!box) return;
  if (!base()) { needBase(); return; }
  const title = src === 'jm' ? 'JM 收藏' : '哔咔收藏';
  const manifest = sourceOf(src);
  if (!manifest) {
    box.innerHTML = emptyBox(title + '暂不可用', '服务里没有找到这个图源，先去「图源管理」确认一下。',
      '<button class="cx-btn" type="button" data-act="sources">打开图源管理</button>');
    return;
  }
  if (manifest.enabled === false) {
    box.innerHTML = emptyBox(title + '已停用', '在「图源管理」里重新启用它，就能看到收藏。',
      '<button class="cx-btn" type="button" data-act="sources">打开图源管理</button>');
    return;
  }
  if ((manifest.capabilities || []).indexOf('favorites') < 0) {
    box.innerHTML = emptyBox(title + '不支持收藏', '这个图源没有提供收藏接口，换成 JM 或哔咔试试。');
    return;
  }
  box.innerHTML = skeletonOr((S.favorites[src] || []).length);
  try {
    const params = new URLSearchParams({ page: String(S.page) });
    if (src === 'bika' && S.sort) params.set('sort', S.sort);
    const data = await api('/api/' + src + '/favorites?' + params.toString());
    const items = pickList(data);
    /* JM 的收藏接口会在超出末页后一直重复返回最后一页：
       优先用服务端给的 total / page_size 算总页数，别让「末页」探测跑到 300 页 */
    const total = Number(data && data.total);
    const pageSize = Number(data && data.page_size);
    if (total > 0 && pageSize > 0) S.totalPages = Math.max(1, Math.ceil(total / pageSize));
    if (S.totalPages && S.page > S.totalPages) {
      S.page = S.totalPages;
      loadFavorites(src);
      return;
    }
    S.favorites[src] = items;
    S.items = items;
    if (!items.length && S.page > 1) S.totalPages = S.page - 1;
    if (!items.length) {
      box.innerHTML = emptyBox('还没有收藏', '在漫画详情里点「收藏」，这里就会出现。');
      return;
    }
    paintCards(box, items, { pager: true });
  } catch (err) {
    // 没登录、被图源挡了都算正常情况：给空状态，不弹 toast
    box.innerHTML = emptyBox('暂时看不到收藏', errText(err),
      '<button class="cx-btn" type="button" data-act="sources">去图源管理登录</button>');
  }
}

/* ---------- 详情 ---------- */
function detailCtx() {
  const card = document.getElementById('cx-detail-card');
  return card ? card._ctx : null;
}

function chapterBtn(ch, readMap) {
  const pos = readMap[ch.id];
  const label = pos ? '读至 ' + ((Number(pos.page) || 0) + 1) + ' 页' : '未读';
  return '<button class="cx-chapter" type="button" data-act="chapter" data-chapter="' + esc(ch.id) + '">'
    + '<b>' + esc(ch.name || ('第 ' + (ch.order || '') + ' 话')) + '</b><span>' + esc(label) + '</span></button>';
}

async function openDetail(source, id) {
  if (!source || !id) return;
  const modal = document.getElementById('cx-detail');
  const card = document.getElementById('cx-detail-card');
  if (!modal || !card) return;
  S.detail = { source: source, id: String(id) };
  modal.hidden = false;
  card.innerHTML = '<div class="cx-modal-scroll">' + spinner() + '</div>';
  const manifest = sourceOf(source);
  const caps = (manifest && manifest.capabilities) || [];
  const canFavorite = caps.indexOf('add_favorite') >= 0 || caps.indexOf('favorites') >= 0;
  try {
    const tasks = [
      api('/api/comic/' + encodeURIComponent(source) + '/' + encodeURIComponent(id)),
      api('/api/reading/' + encodeURIComponent(source) + '/' + encodeURIComponent(id)).catch(() => null),
      api('/api/library').catch(() => null),
    ];
    if (canFavorite) tasks.push(api('/api/' + source + '/favorite-ids?ids=' + encodeURIComponent(id)).catch(() => null));
    else tasks.push(Promise.resolve(null));
    const [comic, progress, lib, favData] = await Promise.all(tasks);
    if (!comic) throw new Error('详情返回为空');
    const chapters = Array.isArray(comic.chapters) ? comic.chapters : [];
    const readMap = (progress && progress.chapters) || {};
    const lastRead = progress && progress.comic;
    const isLib = !!(lib && Array.isArray(lib.items)
      && lib.items.some((b) => b.source === source && String(b.id) === String(id)));
    const fav = !!(favData && Array.isArray(favData.ids) && favData.ids.map(String).indexOf(String(id)) >= 0);
    const tags = tagsOf(comic);
    const desc = String(comic.description || '').trim();
    const longDesc = desc.length > 96;
    const readLabel = lastRead && lastRead.chapter_name ? lastRead.chapter_name : '';
    card._ctx = { source: source, id: String(id), comic: comic, chapters: chapters, readMap: readMap, lastRead: lastRead, isLib: isLib, fav: fav };
    card.innerHTML = `
      <div class="cx-modal-bg"><img alt="" /></div>
      <button class="cx-modal-close" type="button" data-act="close-detail" aria-label="关闭">${ICO.close}</button>
      <div class="cx-modal-scroll">
        <div class="cx-dhead">
          <div class="cx-dcover"><img alt="" /></div>
          <div class="cx-dmeta">
            <h2>${esc(comic.title || '未命名')}</h2>
            <p class="cx-dsub">${esc(comic.author || '佚名')} · ${esc(sourceTitle(source))}${comic.page_count ? ' · ' + esc(comic.page_count) + 'P' : ''}</p>
            ${tags.length ? '<div class="cx-dtags">' + tags.slice(0, 12).map((t) => '<span class="cx-tag">' + esc(t) + '</span>').join('') + '</div>' : ''}
            <p class="cx-ddesc${longDesc ? ' is-clamp' : ''}" id="cx-ddesc">${esc(desc || '这一本还没有简介。')}</p>
            ${longDesc ? '<button class="cx-link" type="button" data-act="desc">展开简介</button>' : ''}
          </div>
        </div>
        <div class="cx-dacts">
          ${chapters.length ? '<button class="cx-btn is-primary" type="button" data-act="read-first">开始阅读</button>' : ''}
          ${lastRead ? '<button class="cx-btn" type="button" data-act="read-last">继续阅读' + (readLabel ? ' · ' + esc(readLabel) : '') + '</button>' : ''}
          ${chapters.length ? '<span class="cx-save"><button class="cx-btn" type="button" data-act="save-private">保存到隐私书架</button><span class="cx-save-bar" hidden><span class="cx-save-track"><i></i></span><em class="cx-save-txt"></em></span></span>' : ''}
          <button class="cx-btn${isLib ? ' is-on' : ''}" type="button" data-act="library">${isLib ? '移出书库' : '加入书库'}</button>
          ${canFavorite ? '<button class="cx-btn' + (fav ? ' is-on' : '') + '" type="button" data-act="favorite">' + (fav ? '已收藏' : '收藏') + '</button>' : ''}
        </div>
        <div class="cx-dchapters">
          <h3>章节 <em>${chapters.length}</em></h3>
          ${chapters.length
            ? '<div class="cx-chapter-list">' + chapters.map((ch) => chapterBtn(ch, readMap)).join('') + '</div>'
            : emptyBox('这一本没有章节', '接口没返回章节列表。')}
        </div>
      </div>`;
    const cover = coverSrc(source, comic.cover);
    remoteImage(card.querySelector('.cx-dcover img'), cover, authHeaders(), 'c:' + source + ':' + id);
    remoteImage(card.querySelector('.cx-modal-bg img'), cover, authHeaders(), 'c:' + source + ':' + id);
    paintShelfTask();
  } catch (err) {
    card._ctx = null;
    card.innerHTML = '<button class="cx-modal-close" type="button" data-act="close-detail" aria-label="关闭">' + ICO.close + '</button>'
      + '<div class="cx-modal-scroll">' + errorBox(err, 'retry-detail') + '</div>';
  }
}

function closeDetail() {
  const modal = document.getElementById('cx-detail');
  const card = document.getElementById('cx-detail-card');
  if (modal) modal.hidden = true;
  if (card) { card._ctx = null; card.innerHTML = ''; }
  S.detail = null;
  paintShelfTask();
}

function toggleDesc(btn) {
  const desc = document.getElementById('cx-ddesc');
  if (!desc) return;
  const clamped = desc.classList.toggle('is-clamp');
  btn.textContent = clamped ? '展开简介' : '收起简介';
}

async function toggleLibrary(btn) {
  const ctx = detailCtx();
  if (!ctx) return;
  const next = !ctx.isLib;
  btn.disabled = true;
  try {
    const path = '/api/library/' + encodeURIComponent(ctx.source) + '/' + encodeURIComponent(ctx.id);
    if (next) await api(path, { method: 'PUT', body: { category: '' } });
    else await api(path, { method: 'DELETE' });
    // 只改这一个按钮的状态，不再整块重拉详情
    ctx.isLib = next;
    btn.classList.toggle('is-on', next);
    btn.textContent = next ? '移出书库' : '加入书库';
    toast(next ? '已加入书库' : '已移出书库', 1600);
  } catch (err) {
    toast(errText(err));
  } finally {
    btn.disabled = false;
  }
}

async function toggleFavorite(btn) {
  const ctx = detailCtx();
  if (!ctx) return;
  const next = !ctx.fav;
  btn.disabled = true;
  try {
    await api('/api/' + encodeURIComponent(ctx.source) + '/favorites/' + encodeURIComponent(ctx.id), {
      method: next ? 'POST' : 'DELETE',
      body: {},
    });
    // 同样原地更新，不刷新整个二级菜单
    ctx.fav = next;
    btn.classList.toggle('is-on', next);
    btn.textContent = next ? '已收藏' : '收藏';
    toast(next ? '已收藏' : '已取消收藏', 1600);
  } catch (err) {
    toast(errText(err));
  } finally {
    btn.disabled = false;
  }
}

/* ---------- 保存到隐私书架（模块级任务：关弹窗 / 切标签都不中断） ---------- */
const SAVE_PAGE_LIMIT = 200;
const DL_CANCELED = { canceled: true };

/* 各图源的时间字段叫法不一样，取到哪个用哪个 */
function publishedAtOf(comic) {
  const raw = comic.publishedAt || comic.published_at || comic.updated_at || comic.updatedAt
    || comic.date || comic.pubdate || '';
  return raw ? String(raw).slice(0, 32) : '';
}

/* 任务视图：详情按钮、行内细进度条、浮条共用这一份计算 */
function shelfView(task) {
  if (!task) return { btn: '保存到隐私书架', disabled: false, bar: false, pct: 0, floatText: '' };
  const total = task.total || 0;
  const done = task.done || 0;
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  if (task.state === 'done') return { btn: '已存到隐私书架', disabled: true, bar: true, done: true, pct: 100, floatText: '已完成' };
  if (task.state === 'error') return { btn: '保存到隐私书架', disabled: false, bar: false, pct: 0, floatText: '失败：' + (task.error || '') };
  if (task.state === 'canceled') return { btn: '保存到隐私书架', disabled: false, bar: false, pct: 0, floatText: '已取消' };
  if (task.state === 'preparing') return { btn: '准备中…', disabled: true, bar: true, prep: true, pct: 0, floatText: '正在读取章节…' };
  if (task.state === 'writing') return { btn: '写入书架…', disabled: true, bar: true, pct: 100, floatText: '写入书架…' };
  return { btn: '下载中 ' + done + '/' + total, disabled: true, bar: true, pct: pct, floatText: done + '/' + total + ' · ' + pct + '%' };
}

function taskRunning(task) {
  return !!task && (task.state === 'preparing' || task.state === 'running' || task.state === 'writing');
}

/* 详情里的按钮 + 细进度条：只改文案和宽度，结构不动 */
function paintShelfInline() {
  const btn = document.querySelector('#cx-detail [data-act="save-private"]');
  if (!btn) return;
  const ctx = detailCtx();
  const key = ctx ? ctx.source + ':' + String(ctx.id) : '';
  const task = S.dl && S.dl.key === key ? S.dl : null;
  const view = shelfView(task);
  const bar = btn.parentNode ? btn.parentNode.querySelector('.cx-save-bar') : null;
  btn.disabled = !!view.disabled;
  btn.textContent = view.btn;
  btn.classList.toggle('is-on', !!view.done);
  if (!bar) return;
  bar.hidden = !view.bar;
  bar.classList.toggle('is-done', !!view.done);
  bar.classList.toggle('is-prep', !!view.prep);
  const fill = bar.querySelector('i');
  const txt = bar.querySelector('.cx-save-txt');
  if (fill) fill.style.width = (view.pct || 0) + '%';
  if (txt) txt.textContent = view.done ? '✓ 已保存' : (view.prep ? '准备中…' : view.floatText);
}

/* 全局浮条：挂在 body 上，切标签 / 关弹窗都还在 */
function ensureDlFloat() {
  let el = document.getElementById('cx-dl-float');
  if (el) return el;
  el = document.createElement('div');
  el.id = 'cx-dl-float';
  el.className = 'cx-dl-float';
  el.hidden = true;
  el.addEventListener('click', (e) => {
    const hit = e.target.closest('[data-cx-dl]');
    if (!hit) return;
    if (hit.dataset.cxDl === 'cancel') cancelShelfTask();
    else if (hit.dataset.cxDl === 'close') {
      if (S.dl) S.dl.dismissed = true;
      paintDlFloat();
    }
  });
  document.body.appendChild(el);
  return el;
}

let dlLeaveTimer = 0;
let dlHideTimer = 0;

/* 存完先停一下，再整条向右滑出去 */
function scheduleDlLeave() {
  clearTimeout(dlLeaveTimer);
  clearTimeout(dlHideTimer);
  dlLeaveTimer = setTimeout(() => {
    const node = document.getElementById('cx-dl-float');
    if (!node || node.hidden) return;
    node.classList.add('is-leaving');
    dlHideTimer = setTimeout(() => {
      const el = document.getElementById('cx-dl-float');
      if (el) el.classList.remove('is-leaving');
      if (S.dl && S.dl.state === 'done') { S.dl.dismissed = true; paintDlFloat(); }
    }, 460);
  }, 1500);
}

function paintDlFloat() {
  const task = S.dl;
  const existing = document.getElementById('cx-dl-float');
  const modal = document.getElementById('cx-detail');
  // 详情开着时用弹窗里的行内进度条，浮条让位，免得压在弹窗上
  if (!task || task.dismissed || (modal && !modal.hidden)) {
    if (existing) existing.hidden = true;
    return;
  }
  const el = existing || ensureDlFloat();
  const view = shelfView(task);
  const running = taskRunning(task);
  if (task.state === 'done') scheduleDlLeave();
  else {
    clearTimeout(dlLeaveTimer);
    clearTimeout(dlHideTimer);
    el.classList.remove('is-leaving');
  }
  const mode = running ? 'run' : 'end';
  el.hidden = false;
  if (el.dataset.mode !== mode || !el.firstChild) {
    el.dataset.mode = mode;
    el.innerHTML = '<div class="cx-dl-head"><b></b></div>'
      + '<div class="cx-dl-track"><i></i></div>'
      + '<div class="cx-dl-foot"><em></em>'
      + (running
        ? '<button class="cx-dl-btn" type="button" data-cx-dl="cancel">取消</button>'
        : '<button class="cx-dl-btn is-quiet" type="button" data-cx-dl="close" aria-label="关闭"></button>')
      + '</div>';
    const closeBtn = el.querySelector('[data-cx-dl="close"]');
    if (closeBtn) closeBtn.innerHTML = ICO.close;
  }
  el.querySelector('.cx-dl-head b').textContent = task.title || '未命名漫画';
  const track = el.querySelector('.cx-dl-track');
  track.classList.toggle('is-done', !!view.done);
  track.querySelector('i').style.width = (view.pct || 0) + '%';
  el.querySelector('.cx-dl-foot em').textContent = view.floatText;
}

function paintShelfTask() {
  paintShelfInline();
  paintDlFloat();
}

function cancelShelfTask() {
  const task = S.dl;
  if (!task || !taskRunning(task)) return;
  task.aborted = true;
  task.state = 'canceled';
  task.done = 0;
  paintShelfTask();
  toast('已取消保存', 2000);
}

function handleSaveClick() {
  const ctx = detailCtx();
  if (!ctx) return;
  const key = ctx.source + ':' + String(ctx.id);
  const task = S.dl;
  if (task && task.key === key && taskRunning(task)) { paintShelfTask(); return; }
  if (task && taskRunning(task)) { toast('已有保存任务在进行，先等它完成或取消', 2400); return; }
  if (!ctx.chapters || !ctx.chapters.length) { toast('这一本还没有章节'); return; }
  startShelfSave(ctx.source, ctx.comic, ctx.chapters);
}

function startShelfSave(source, comic, chapters) {
  S.dl = {
    key: source + ':' + String(comic.id),
    title: comic.title || '',
    done: 0,
    total: 0,
    state: 'preparing',
    aborted: false,
    failed: 0,
    dismissed: false,
    source: source,
    comic: comic,
    chapters: chapters,
  };
  paintShelfTask();
  runShelfSave(S.dl);
}

async function runShelfSave(task) {
  try {
    /* 1) 先收齐各章图片地址，顺便算出总页数（200 页上限） */
    const urls = [];
    let limitHit = false;
    for (let i = 0; i < task.chapters.length; i++) {
      if (task.aborted) throw DL_CANCELED;
      const data = await api('/api/chapter/' + encodeURIComponent(task.source) + '/' + encodeURIComponent(task.comic.id)
        + '/' + encodeURIComponent(task.chapters[i].id));
      const paths = Array.isArray(data && data.images) ? data.images : [];
      for (let j = 0; j < paths.length; j++) {
        if (urls.length >= SAVE_PAGE_LIMIT) { limitHit = true; break; }
        urls.push(/^https?:/i.test(paths[j]) ? paths[j] : base() + paths[j]);
      }
      if (limitHit) break;
    }
    if (!urls.length) throw new Error('没有拿到章节图片');
    task.total = urls.length;
    task.state = 'running';
    paintShelfTask();
    /* 2) 逐张下载；单页失败跳过，取消就立刻中断 */
    const blobs = [];
    for (let i = 0; i < urls.length; i++) {
      if (task.aborted) throw DL_CANCELED;
      try {
        const res = await netRequest(urls[i], { headers: authHeaders(), timeout: 45000 });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const type = (res.headers && res.headers['content-type']) || 'image/jpeg';
        blobs.push(new Blob([await res.arrayBuffer()], { type: type }));
      } catch (err) {
        if (task.aborted) throw DL_CANCELED;
        task.failed += 1;
      }
      task.done = i + 1;
      paintShelfTask();
    }
    if (task.aborted) throw DL_CANCELED;
    if (!blobs.length) throw new Error('没有下载到图片');
    /* 3) 交给 library.js 清洗元数据并写进隐私空间 */
    task.state = 'writing';
    paintShelfTask();
    await importRemoteComic({
      title: task.comic.title || '',
      author: task.comic.author || '',
      tags: tagsOf(task.comic),
      desc: task.comic.description || '',
      publishedAt: publishedAtOf(task.comic),
      images: blobs,
      cover: blobs[0],
      onProgress: (i, n) => { task.total = n; task.done = i; paintShelfTask(); },
    });
    await refresh();
    task.state = 'done';
    task.done = task.total;
    paintShelfTask();
    let msg = '已保存到隐私书架';
    if (limitHit) msg += '（超过 ' + SAVE_PAGE_LIMIT + ' 页，只存了前 ' + SAVE_PAGE_LIMIT + ' 页）';
    else if (task.failed) msg += '（' + task.failed + ' 页下载失败已跳过）';
    toast(msg, 3200);
    if (!document.body.classList.contains('privacy-space')) {
      setTimeout(() => toast('已放进隐私空间书架，退出后去隐私空间查看', 3600), 1600);
    }
  } catch (err) {
    if (err === DL_CANCELED || task.state === 'canceled') {
      task.state = 'canceled';
      task.done = 0;
      paintShelfTask();
      return;
    }
    task.state = 'error';
    task.error = errText(err);
    paintShelfTask();
    toast(task.error, 3000);
  }
}

/* ---------- 阅读 ---------- */
/* 服务端进度：连续开关章节时合并成一次 PUT */
const saveReading = debounce((source, comicId, payload) => {
  api('/api/reading/' + encodeURIComponent(source) + '/' + encodeURIComponent(comicId), {
    method: 'PUT',
    body: payload,
  }).catch(() => {});
}, 700);

async function readChapter(source, comic, chapter, page) {
  if (!chapter) return;
  try {
    const data = await api('/api/chapter/' + encodeURIComponent(source) + '/' + encodeURIComponent(comic.id)
      + '/' + encodeURIComponent(chapter.id));
    const paths = Array.isArray(data && data.images) ? data.images : [];
    if (!paths.length) { toast('这一话没有图片'); return; }
    const images = paths.map((p) => (/^https?:/i.test(p) ? p : base() + p));
    const start = Math.max(0, Math.min(Number(page) || 0, images.length - 1));
    // 章节阅读直接交给程序原版阅读器：翻页手感、缩放、进度、全屏都沿用它的
    await openRemoteReader({
      id: 'comic:' + source + ':' + comic.id + ':' + chapter.id,
      title: comic.title || '',
      author: comic.author || '',
      images: images,
      headers: authHeaders(),
      start: start,
      onClose: () => {},
    });
    saveReading(source, comic.id, {
      title: comic.title || '',
      cover: comic.cover || '',
      author: comic.author || '',
      chapter_id: String(chapter.id),
      chapter_name: chapter.name || '',
      page: start,
      total: images.length,
    });
  } catch (err) {
    toast(errText(err));
  }
}

/* ---------- 抽屉 ---------- */
function openSheet(kind) {
  const sheet = document.getElementById('cx-sheet');
  if (!sheet) return;
  S.sheet = kind;
  sheet.hidden = false;
  renderSheet();
  if (kind === 'service') startServicePoll();
  else stopServicePoll();
}

function closeSheet() {
  S.sheet = '';
  stopServicePoll();
  const sheet = document.getElementById('cx-sheet');
  const body = document.getElementById('cx-sheet-body');
  if (sheet) sheet.hidden = true;
  if (body) body.innerHTML = '';
}

function renderSheet() {
  const body = document.getElementById('cx-sheet-body');
  if (!body) return;
  if (S.sheet === 'sources') renderSourcesSheet(body);
  else if (S.sheet === 'service') renderServiceSheet(body);
}

function sourceRow(src) {
  const authed = !!(src.account && src.account.authenticated);
  const configured = !!(src.account && src.account.configured);
  const enabled = src.enabled !== false;
  const fields = Array.isArray(src.login_fields) ? src.login_fields : [];
  const caps = (src.capabilities || []).slice(0, 8);
  const state = authed ? '账号已登录' : configured ? '已填写账号，未验证' : fields.length ? '支持账号登录' : '无需登录';
  return '<div class="cx-srow" data-src="' + esc(src.id) + '">'
    + '<div class="cx-srow-top">'
    + '<span class="cx-ava" style="--cx-h:' + hueOf(src.id) + '">' + esc(initialOf(src.name || src.id)) + '</span>'
    + '<span class="cx-srow-name"><b>' + esc(src.name || src.id) + '</b><span>' + esc(state) + '</span></span>'
    + '<span class="cx-pill' + (authed ? ' is-on' : '') + '">' + (authed ? '已登录' : '未登录') + '</span>'
    + '</div>'
    + '<div class="cx-caps">' + caps.map((c) => '<span class="cx-cap">' + esc(capLabel(c)) + '</span>').join('') + '</div>'
    + '<div class="cx-srow-acts">'
    + (fields.length ? '<button class="cx-btn is-sm' + (authed ? '' : ' is-primary') + '" type="button" data-act="login-open" data-src="' + esc(src.id) + '">' + (authed ? '重新登录' : '登录') + '</button>' : '')
    + (authed ? '<button class="cx-btn is-sm" type="button" data-act="logout" data-src="' + esc(src.id) + '">退出登录</button>' : '')
    + '<label class="cx-toggle"><input type="checkbox" data-role="src-enabled" data-src="' + esc(src.id) + '"' + (enabled ? ' checked' : '') + ' /><i></i><span>' + (enabled ? '已启用' : '已停用') + '</span></label>'
    + '</div>'
    + (fields.length ? loginForm(src) : '')
    + '</div>';
}

/* 登录表单字段：图源条上的行内表单和抽屉里的表单共用 */
function loginFields(src) {
  const fields = (src.login_fields || []).map((f) => {
    const type = f.type === 'password' ? 'password' : (f.type === 'email' ? 'email' : 'text');
    return '<label class="cx-field"><span>' + esc(f.label || f.name) + '</span>'
      + '<input name="' + esc(f.name) + '" type="' + type + '" autocomplete="off" spellcheck="false" placeholder="' + esc(f.label || f.name) + '" /></label>';
  }).join('');
  return fields + (src.login_hint ? '<p class="cx-note">' + esc(src.login_hint) + '</p>' : '');
}

function loginForm(src) {
  return '<form class="cx-login-form" data-src="' + esc(src.id) + '" hidden>'
    + loginFields(src)
    + '<div class="cx-field-acts"><button class="cx-btn is-primary" type="submit">登录</button>'
    + '<button class="cx-btn" type="button" data-act="login-cancel" data-src="' + esc(src.id) + '">取消</button></div>'
    + '<span class="cx-login-err"></span></form>';
}

function renderSourcesSheet(body) {
  const rows = S.sources.length
    ? S.sources.map(sourceRow).join('')
    : '<p class="cx-note">服务还没有返回图源，先检查服务地址是否正确。</p>';
  body.innerHTML = '<header class="cx-sheet-head"><div><b>图源管理</b><span>登录账号、启用或停用图源</span></div>'
    + '<button class="cx-sheet-close" type="button" data-act="sheet-close" aria-label="关闭">' + ICO.close + '</button></header>'
    + '<div class="cx-sheet-scroll">' + rows + '<p class="cx-note">账号信息保存在服务端，退出登录会清掉对应图源的凭据。</p></div>';
}

function serviceCard(st) {
  const installed = !!(st && st.installed);
  const running = !!(st && st.running);
  const logs = st && Array.isArray(st.logs) && st.logs.length ? st.logs.join('\n') : '还没有日志。';
  return '<section class="cx-box" id="cx-svc-box"><h4>本机服务</h4>'
    + '<div class="cx-svc-top"><i class="cx-svc-dot" id="cx-svc-dot"></i><span class="cx-svc-state" id="cx-svc-state">检查中…</span></div>'
    + '<div class="cx-field-acts">'
    + '<button class="cx-btn is-primary" type="button" id="cx-svc-install" data-act="svc-install"' + (installed ? ' hidden' : '') + '>一键安装并启动服务</button>'
    + '<button class="cx-btn is-primary" type="button" id="cx-svc-start" data-act="svc-start"' + (installed && !running ? '' : ' hidden') + '>启动</button>'
    + '<button class="cx-btn" type="button" id="cx-svc-stop" data-act="svc-stop"' + (running ? '' : ' hidden') + '>停止</button>'
    + '<button class="cx-btn is-sm" type="button" data-act="svc-refresh">刷新状态</button>'
    + '</div>'
    + '<label class="cx-field is-gap" id="cx-svc-proxy-field"' + (installed ? ' hidden' : '') + '><span>安装代理（可选，例如 https://ghproxy.net/）</span>'
    + '<input id="cx-svc-proxy" type="text" spellcheck="false" autocomplete="off" placeholder="留空则直连" /></label>'
    + '<pre class="cx-logs" id="cx-svc-logs">' + esc(logs) + '</pre>'
    + (st && st.pythonMissing ? '<p class="cx-note">没有找到可用的 Python，安装前请先装好 Python 3.10 以上版本。</p>' : '')
    + '</section>';
}

function renderServiceSheet(body) {
  const svc = comicService();
  const st = S.service || {};
  body.innerHTML = '<header class="cx-sheet-head"><div><b>服务设置</b><span>' + esc(base() || '还没连接服务') + '</span></div>'
    + '<button class="cx-sheet-close" type="button" data-act="sheet-close" aria-label="关闭">' + ICO.close + '</button></header>'
    + '<div class="cx-sheet-scroll">'
    + (svc ? serviceCard(st) : '')
    + '<section class="cx-box"><h4>手动连接</h4>'
    + '<label class="cx-field"><span>服务地址</span><input id="cx-cfg-base" type="url" spellcheck="false" autocomplete="off" value="' + esc(S.cfg.base || '') + '" placeholder="' + LOCAL_BASE + '" /></label>'
    + '<label class="cx-field"><span>访问密码（服务没开鉴权就留空）</span><input id="cx-cfg-pass" type="password" spellcheck="false" autocomplete="off" value="' + esc(S.cfg.password || '') + '" /></label>'
    + '<div class="cx-field-acts"><button class="cx-btn is-primary" type="button" data-act="cfg-save">保存</button>'
    + '<button class="cx-btn" type="button" data-act="cfg-test">测试连接</button>'
    + '<span class="cx-hint" id="cx-cfg-hint"></span></div>'
    + '<h4>一键搜索</h4>'
    + '<label class="cx-field"><span>网段（留空就按已知地址猜）</span><input id="cx-cfg-scan-prefix" type="text" spellcheck="false" autocomplete="off" placeholder="例如 192.168.1" /></label>'
    + '<div class="cx-field-acts"><button class="cx-btn" type="button" data-act="cfg-scan">搜索局域网服务</button>'
    + '<span class="cx-hint" id="cx-cfg-scan-hint"></span></div>'
    + '<div class="cx-scan-result" id="cx-cfg-scan"></div>'
    + '<p class="cx-note">本机：' + LOCAL_BASE + ' · 端口 8699。'
    + (svc ? '桌面版可以一键安装并启动服务，启动后地址会自动填好。' : '手机版用「搜索局域网服务」找到电脑后点一下即可连接；电脑防火墙需要放行 8699 端口。')
    + '</p></section></div>';
  if (svc) paintService(st);
}

function paintService(st) {
  const dot = document.getElementById('cx-svc-dot');
  const state = document.getElementById('cx-svc-state');
  if (!dot || !state) return;
  const running = !!(st && st.running);
  const installed = !!(st && st.installed);
  dot.className = 'cx-svc-dot' + (running ? ' is-on' : '');
  state.textContent = running
    ? '运行中 · ' + (st.base || LOCAL_BASE)
    : installed ? '已安装，未运行' : '未安装';
  const logs = document.getElementById('cx-svc-logs');
  if (logs) {
    const text = st && Array.isArray(st.logs) && st.logs.length ? st.logs.join('\n') : '还没有日志。';
    const atBottom = logs.scrollTop + logs.clientHeight >= logs.scrollHeight - 24;
    logs.textContent = text;
    if (atBottom) logs.scrollTop = logs.scrollHeight;
  }
  const bi = document.getElementById('cx-svc-install');
  const bs = document.getElementById('cx-svc-start');
  const bp = document.getElementById('cx-svc-stop');
  const pf = document.getElementById('cx-svc-proxy-field');
  if (bi) bi.hidden = installed;
  if (bs) bs.hidden = !(installed && !running);
  if (bp) bp.hidden = !running;
  if (pf) pf.hidden = installed;
}

function maybeApplyBase(st) {
  if (!st || !st.running) return;
  const target = String(st.base || LOCAL_BASE).replace(/\/+$/, '');
  if (!target || S.cfg.base === target) return;
  S.cfg.base = target;
  setKV(CFG_KEY, S.cfg).catch(() => {});
  const hint = document.getElementById('cx-cfg-hint');
  if (hint) { hint.className = 'cx-hint is-good'; hint.textContent = '已自动填好本机服务地址'; }
  boot();
}

function stopServicePoll() {
  clearTimeout(S.timers.svc);
  S.timers.svc = 0;
}

function startServicePoll() {
  const svc = comicService();
  if (!svc) return;
  stopServicePoll();
  const tick = async () => {
    if (S.sheet !== 'service') return;
    try {
      const st = await svc.status();
      S.service = st;
      paintService(st);
      maybeApplyBase(st);
    } catch (err) { /* 原生状态取不到就静默，别打断用户 */ }
    if (S.sheet === 'service') S.timers.svc = setTimeout(tick, 1000);
  };
  tick();
}

async function svcAction(kind, btn) {
  const svc = comicService();
  if (!svc) return;
  const label = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; if (kind === 'install') btn.textContent = '安装中…（看下面的日志）'; }
  try {
    let out = null;
    if (kind === 'install') {
      const proxyEl = document.getElementById('cx-svc-proxy');
      out = await svc.install({ proxy: proxyEl ? proxyEl.value.trim() : '' });
    } else if (kind === 'start') {
      out = await svc.start();
    } else {
      out = await svc.stop();
    }
    if (out && out.ok === false) toast(out.error || '操作没有成功');
    else toast(kind === 'install' ? '安装完成' : kind === 'start' ? '服务已启动' : '服务已停止', 1800);
  } catch (err) {
    toast(errText(err));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
    if (kind !== 'install') startServicePoll();
    else if (S.sheet === 'service') startServicePoll();
  }
}

/* ---------- 配置 ---------- */
async function autoDetectBase() {
  try {
    const data = await netJSON(LOCAL_BASE + '/health', { timeout: 4000 });
    if (data && (data.status === 'ok' || data.status)) {
      S.cfg = { base: LOCAL_BASE, password: S.cfg.password || '' };
      await setKV(CFG_KEY, S.cfg).catch(() => {});
      return true;
    }
  } catch (err) { /* 探测不到就当没配 */ }
  return false;
}

/* ---------- 局域网一键搜索：扫网段找 8699 端口的服务 ---------- */
function scanPrefixes() {
  const out = [];
  const add = (host) => {
    const m = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(String(host || '').trim());
    if (!m || out.includes(m[1])) return;
    /* 回环网段整段都是本机，扫它只会得到一堆假结果 */
    if (m[1] === '127.0.0') return;
    out.push(m[1]);
  };
  try { add(new URL(S.cfg.base || '').hostname); } catch (e) { /* 没配就跳过 */ }
  try {
    const host = location.hostname || '';
    if (host && !/^(localhost|127\.|capacitor|file)/i.test(host)) add(host);
  } catch (e) { /* 忽略 */ }
  try { add(prefs().lanHost || ''); } catch (e) { /* 没配局域网同步就跳过 */ }
  return out;
}

async function probeService(host, timeout = 1200) {
  const started = performance.now();
  try {
    const health = await netJSON('http://' + host + ':8699/health', { timeout: timeout });
    if (!health || health.status !== 'ok') return null;
    /* 再确认一次确实是图源服务，免得把别的 HTTP 服务当成它 */
    const src = await netJSON('http://' + host + ':8699/api/sources', { timeout: 3000 }).catch(() => null);
    if (!src || !Array.isArray(src.sources)) return null;
    return { host: host, ms: Math.round(performance.now() - started), sources: src.sources.length };
  } catch (e) {
    return null;
  }
}

async function discoverServices() {
  const box = document.getElementById('cx-cfg-scan');
  const hint = document.getElementById('cx-cfg-scan-hint');
  if (!box) return;
  const prefixes = scanPrefixes();
  const manual = ((document.getElementById('cx-cfg-scan-prefix') || {}).value || '').trim();
  if (/^\d{1,3}(\.\d{1,3}){2}$/.test(manual) && manual !== '127.0.0' && !prefixes.includes(manual)) prefixes.unshift(manual);
  if (!prefixes.length) {
    if (hint) { hint.className = 'cx-hint is-bad'; hint.textContent = '先填一个网段，例如 192.168.1'; }
    return;
  }
  if (hint) { hint.className = 'cx-hint'; hint.textContent = '正在搜索 ' + prefixes.join(' / ') + '.x …'; }
  box.innerHTML = '';
  const found = [];
  for (const prefix of prefixes) {
    const hosts = [];
    for (let i = 1; i <= 254; i++) hosts.push(prefix + '.' + i);
    let cursor = 0;
    const worker = async () => {
      while (cursor < hosts.length) {
        const host = hosts[cursor++];
        const hit = await probeService(host);
        if (hit) found.push(hit);
      }
    };
    await Promise.all(Array.from({ length: 40 }, worker));
  }
  if (!found.length) {
    if (hint) { hint.className = 'cx-hint is-bad'; hint.textContent = '没找到服务：确认电脑上的服务已启动，并放行了 8699 端口'; }
    return;
  }
  found.sort((a, b) => a.ms - b.ms);
  if (hint) { hint.className = 'cx-hint is-good'; hint.textContent = '找到 ' + found.length + ' 个服务，点一下连接'; }
  box.innerHTML = found.map((f) => '<button type="button" class="cx-btn" data-act="cfg-pick" data-base="http://' + f.host + ':8699">'
    + esc(f.host) + ' · ' + f.ms + ' ms · ' + f.sources + ' 个图源</button>').join('');
}

async function saveConfig() {
  const baseEl = document.getElementById('cx-cfg-base');
  const passEl = document.getElementById('cx-cfg-pass');
  const hint = document.getElementById('cx-cfg-hint');
  if (!baseEl) return;
  const next = {
    base: baseEl.value.trim().replace(/\/+$/, ''),
    password: passEl ? passEl.value : '',
  };
  if (!/^https?:\/\//i.test(next.base)) {
    if (hint) { hint.className = 'cx-hint is-bad'; hint.textContent = '请填写 http(s) 开头的地址'; }
    return;
  }
  S.cfg = next;
  await setKV(CFG_KEY, next).catch(() => {});
  if (hint) { hint.className = 'cx-hint'; hint.textContent = '已保存，正在连接…'; }
  await boot();
  if (hint) { hint.className = 'cx-hint is-good'; hint.textContent = '已保存'; }
}

async function testConfig() {
  const baseEl = document.getElementById('cx-cfg-base');
  const passEl = document.getElementById('cx-cfg-pass');
  const hint = document.getElementById('cx-cfg-hint');
  const target = (baseEl ? baseEl.value.trim().replace(/\/+$/, '') : '') || base();
  if (!/^https?:\/\//i.test(target)) {
    if (hint) { hint.className = 'cx-hint is-bad'; hint.textContent = '先填一个 http(s) 地址'; }
    return;
  }
  const headers = passEl && passEl.value ? { Authorization: 'Bearer ' + passEl.value } : {};
  if (hint) { hint.className = 'cx-hint'; hint.textContent = '正在连接…'; }
  try {
    await netJSON(target + '/health', { headers: headers, timeout: 6000 });
    const data = await netJSON(target + '/api/sources', { headers: headers, timeout: 12000 });
    const n = data && Array.isArray(data.sources) ? data.sources.length : 0;
    if (hint) { hint.className = 'cx-hint is-good'; hint.textContent = '连接成功，服务端有 ' + n + ' 个图源'; }
  } catch (err) {
    if (hint) { hint.className = 'cx-hint is-bad'; hint.textContent = '连接失败：' + errText(err); }
  }
}

/* ---------- 图源登录 / 启停 ---------- */
/* 默认图源优先挑已经登录的那个，免得一进来就是「请先绑定图源账号」 */
function defaultSourceId() {
  const enabled = S.sources.filter((s) => s.enabled !== false);
  const authed = enabled.find((s) => s.account && s.account.authenticated);
  return (authed || enabled[0] || {}).id || '';
}

async function refreshSources() {
  const data = await api('/api/sources');
  S.sources = Array.isArray(data && data.sources) ? data.sources : [];
  const enabled = S.sources.filter((s) => s.enabled !== false);
  if (!S.source || !enabled.some((s) => s.id === S.source)) S.source = defaultSourceId();
  normalizeFilters();
}

async function submitLogin(form) {
  const src = form.dataset.src;
  const btn = form.querySelector('button[type="submit"]');
  const errEl = form.querySelector('.cx-login-err');
  const payload = {};
  new FormData(form).forEach((v, k) => { payload[k] = String(v); });
  if (btn) { btn.disabled = true; btn.textContent = '登录中…'; }
  if (errEl) errEl.textContent = '';
  try {
    await api('/api/sources/' + encodeURIComponent(src) + '/login', { method: 'POST', body: payload });
    toast('登录成功', 1600);
    S.loginSource = '';
    await refreshSources();
    renderStrip();
    if (S.sheet === 'sources') renderSheet();
    if (S.tab.indexOf('fav-') === 0) loadTab();
  } catch (err) {
    if (errEl) errEl.textContent = errText(err);
    if (btn) { btn.disabled = false; btn.textContent = '登录'; }
  }
}

async function logoutSource(src) {
  try {
    await api('/api/sources/' + encodeURIComponent(src) + '/account', { method: 'DELETE' });
    toast('已退出登录', 1600);
    S.loginSource = '';
    await refreshSources();
    renderStrip();
    if (S.sheet === 'sources') renderSheet();
  } catch (err) { toast(errText(err)); }
}

async function toggleSource(src, enabled) {
  try {
    await api('/api/sources/' + encodeURIComponent(src) + '/state', { method: 'PUT', body: { enabled: !!enabled } });
    toast(enabled ? '图源已启用' : '图源已停用', 1500);
    await refreshSources();
    renderStrip();
    if (S.sheet === 'sources') renderSheet();
    if (S.tab === 'discover' || S.tab.indexOf('fav-') === 0) loadTab();
  } catch (err) {
    toast(errText(err));
    if (S.sheet === 'sources') renderSheet();
  }
}

/* ---------- 交互 ---------- */
function switchTab(tab) {
  if (!tab || tab === S.tab) return;
  S.tab = tab;
  S.page = 1;
  S.totalPages = 0;
  S.probingLast = false;
  S.sort = '';
  S.category = '';
  S.loginSource = '';
  clearTimeout(S.timers.dl);
  renderHeroState();
  renderStrip();
  renderPage();
  loadTab();
}

function pickSource(id) {
  if (!id || id === S.source) return;
  S.source = id;
  S.page = 1;
  S.totalPages = 0;
  S.sort = '';
  normalizeFilters();
  renderStrip();
  paintFilters();
  paintHead();
  if (S.q || S.quick) loadDiscover();
}

function pickQuick(id) {
  S.quick = S.quick === id ? '' : id;
  S.page = 1;
  S.totalPages = 0;
  S.sort = '';
  if (S.quick === 'category') normalizeFilters();
  paintFilters();
  paintHead();
  loadDiscover();
}

function doSearch() {
  const input = document.getElementById('cx-q');
  S.q = input ? input.value.trim() : '';
  S.page = 1;
  S.totalPages = 0;
  S.quick = '';
  S.sort = '';
  paintFilters();
  paintHead();
  loadDiscover();
}

function clearSearch() {
  const input = document.getElementById('cx-q');
  if (input) input.value = '';
  S.q = '';
  S.page = 1;
  S.totalPages = 0;
  paintFilters();
  paintHead();
  loadDiscover();
}

function onClick(e) {
  const hit = e.target.closest('[data-act]');
  if (!hit) return;
  const act = hit.dataset.act;
  if (act === 'tab') return switchTab(hit.dataset.tab);
  if (act === 'mode') {
    S.mode = hit.dataset.mode || 'keyword';
    S.totalPages = 0;
    S.sort = '';
    renderHeroState();
    paintFilters();
    paintHead();
    if (S.q) { S.page = 1; loadDiscover(); }
    return;
  }
  if (act === 'pick-source') return pickSource(hit.dataset.src);
  if (act === 'strip-login') {
    S.loginSource = S.loginSource === hit.dataset.src ? '' : hit.dataset.src;
    paintStripLogin();
    return;
  }
  if (act === 'strip-logout') return logoutSource(hit.dataset.src);
  if (act === 'strip-login-close') { S.loginSource = ''; paintStripLogin(); return; }
  if (act === 'quick') return pickQuick(hit.dataset.quick);
  if (act === 'shuffle') { S.page = 1; loadDiscover(); return; }
  if (act === 'clear-q') return clearSearch();
  if (act === 'retry-boot') return boot();
  if (act === 'refresh') return loadTab();
  if (act === 'prev') { if (S.page > 1) { S.page -= 1; loadTab(); } return; }
  if (act === 'next') { S.page += 1; loadTab(); return; }
  if (act === 'first') { if (S.page > 1) { S.page = 1; loadTab(); } return; }
  if (act === 'last') { goLastPage(); return; }
  if (act === 'lib-cat') {
    S.category = hit.dataset.cat || '';
    paintLibraryChips(S.libraryCats);
    loadLibrary();
    return;
  }
  if (act === 'open') return openDetail(hit.dataset.src, hit.dataset.id);
  if (act === 'close-detail') return closeDetail();
  if (act === 'retry-detail') { const ctx = S.detail; if (ctx) openDetail(ctx.source, ctx.id); return; }
  if (act === 'desc') return toggleDesc(hit);
  if (act === 'library') return toggleLibrary(hit);
  if (act === 'favorite') return toggleFavorite(hit);
  if (act === 'save-private') return handleSaveClick(hit);
  if (act === 'read-first') {
    const ctx = detailCtx();
    if (!ctx || !ctx.chapters.length) return;
    closeDetail();
    return readChapter(ctx.source, ctx.comic, ctx.chapters[0], 0);
  }
  if (act === 'read-last') {
    const ctx = detailCtx();
    if (!ctx) return;
    const lastId = ctx.lastRead && ctx.lastRead.chapter_id;
    const ch = ctx.chapters.find((c) => String(c.id) === String(lastId)) || ctx.chapters[0];
    const pos = ch && ctx.readMap[ch.id] ? ctx.readMap[ch.id].page : 0;
    closeDetail();
    return readChapter(ctx.source, ctx.comic, ch, pos || 0);
  }
  if (act === 'chapter') {
    const ctx = detailCtx();
    if (!ctx) return;
    const ch = ctx.chapters.find((c) => String(c.id) === String(hit.dataset.chapter));
    if (!ch) return;
    const pos = ctx.readMap[ch.id] ? ctx.readMap[ch.id].page : 0;
    closeDetail();
    return readChapter(ctx.source, ctx.comic, ch, pos || 0);
  }
  if (act === 'dl') {
    if (hit.tagName === 'BUTTON') hit.disabled = true;
    return downloadAction(hit.dataset.dl, hit.dataset.id).finally(() => { if (hit.isConnected) hit.disabled = false; });
  }
  if (act === 'sources') return openSheet('sources');
  if (act === 'service') return openSheet('service');
  if (act === 'sheet-close') return closeSheet();
  if (act === 'login-open') {
    const row = hit.closest('.cx-srow');
    const form = row && row.querySelector('.cx-login-form');
    if (!form) return;
    form.hidden = !form.hidden;
    const authed = !!(row.querySelector('.cx-pill.is-on'));
    hit.textContent = form.hidden ? (authed ? '重新登录' : '登录') : '收起';
    if (!form.hidden) {
      const first = form.querySelector('input');
      if (first) setTimeout(() => first.focus(), 30);
    }
    return;
  }
  if (act === 'login-cancel') {
    const row = hit.closest('.cx-srow');
    const form = row && row.querySelector('.cx-login-form');
    if (form) form.hidden = true;
    const openBtn = row && row.querySelector('[data-act="login-open"]');
    if (openBtn) openBtn.textContent = row.querySelector('.cx-pill.is-on') ? '重新登录' : '登录';
    return;
  }
  if (act === 'logout') return logoutSource(hit.dataset.src);
  if (act === 'cfg-save') return saveConfig();
  if (act === 'cfg-test') return testConfig();
  if (act === 'cfg-scan') return discoverServices();
  if (act === 'cfg-pick') {
    const baseEl = document.getElementById('cx-cfg-base');
    if (baseEl && hit.dataset.base) {
      baseEl.value = hit.dataset.base;
      return saveConfig();
    }
    return;
  }
  if (act === 'svc-install') return svcAction('install', hit);
  if (act === 'svc-start') return svcAction('start', hit);
  if (act === 'svc-stop') return svcAction('stop', hit);
  if (act === 'svc-refresh') { startServicePoll(); return; }
}

function onSubmit(e) {
  const form = e.target;
  if (!form || !form.classList) return;
  if (form.id === 'cx-search-form') {
    e.preventDefault();
    doSearch();
    return;
  }
  if (form.classList.contains('cx-login-form')) {
    e.preventDefault();
    submitLogin(form);
  }
}

function onChange(e) {
  const el = e.target;
  if (el && el.classList && el.classList.contains('cx-page-input')) {
    // 失焦时把没提交的页码还原成当前页
    el.value = String(S.page);
    return;
  }
  const role = el && el.dataset ? el.dataset.role : '';
  if (!role) return;
  if (role === 'search-sort' || role === 'disc-sort') {
    S.sort = el.value;
    S.page = 1;
    S.totalPages = 0;
    loadDiscover();
  } else if (role === 'disc-cat') {
    S.category = el.value;
    S.page = 1;
    S.totalPages = 0;
    loadDiscover();
  } else if (role === 'disc-board') {
    S.board = el.value;
    S.page = 1;
    S.totalPages = 0;
    loadDiscover();
  } else if (role === 'src-enabled') {
    toggleSource(el.dataset.src, el.checked);
  }
}

function onKeyDown(e) {
  const tgt = e.target;
  if (tgt && tgt.classList && tgt.classList.contains('cx-page-input')) {
    if (e.key === 'Enter') { e.preventDefault(); jumpToPage(tgt.value); return; }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      tgt.value = String(S.page);
      tgt.blur();
      return;
    }
    return;
  }
  if (e.key === 'Escape') {
    const modal = document.getElementById('cx-detail');
    if (modal && !modal.hidden) { closeDetail(); return; }
    if (S.sheet) { closeSheet(); return; }
    return;
  }
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest && e.target.closest('.cx-card');
  if (!card) return;
  e.preventDefault();
  openDetail(card.dataset.src, card.dataset.id);
}

function onInput(e) {
  const el = e.target;
  if (!el || !el.classList || !el.classList.contains('cx-page-input')) return;
  const v = String(el.value).replace(/[^\d]/g, '').slice(0, 3);
  if (v !== el.value) el.value = v;
}

function bindShell() {
  const el = shell();
  if (!el || el.dataset.cxBound === '1') return;
  el.dataset.cxBound = '1';
  el.addEventListener('click', onClick);
  el.addEventListener('submit', onSubmit);
  el.addEventListener('change', onChange);
  el.addEventListener('input', onInput);
  el.addEventListener('keydown', onKeyDown);
  document.addEventListener('keydown', onKeyDown);
  // 页面隐藏时量不到标签宽度：可见性恢复后自动重新定位指示条
  const tabs = document.getElementById('cx-tabs');
  if (tabs && window.ResizeObserver) new ResizeObserver(() => syncInk()).observe(tabs);
}

/* ---------- 取数 / 启动 ---------- */
async function loadSources() {
  try {
    const data = await api('/api/sources');
    S.sources = Array.isArray(data && data.sources) ? data.sources : [];
    const enabled = S.sources.filter((s) => s.enabled !== false);
    if (!S.source || !enabled.some((s) => s.id === S.source)) S.source = defaultSourceId();
    normalizeFilters();
    return true;
  } catch (err) {
    S.sources = [];
    const box = document.getElementById('cx-results');
    if (box) box.innerHTML = errorBox(err, 'retry-boot');
    return false;
  }
}

function loadTab() {
  clearTimeout(S.timers.dl);
  if (!base()) { needBase(); return; }
  if (S.tab === 'discover') return loadDiscover();
  if (S.tab === 'library') return loadLibrary();
  if (S.tab === 'downloads') return loadDownloads();
  return loadFavorites(favSource());
}

async function boot() {
  renderHeroState();
  renderStrip();
  renderPage();
  if (!base()) { needBase(); return; }
  const ok = await loadSources();
  renderStrip();
  if (!ok) return;
  await loadTab();
}

async function onViewChange(e) {
  if (!e.detail || e.detail.view !== 'comic') return;
  // 视图刚变可见时才能量到标签宽度，指示条要等一帧再定位
  requestAnimationFrame(syncInk);
  setTimeout(syncInk, 140);
  if (!base()) {
    if (await autoDetectBase()) await boot();
    return;
  }
  try {
    await refreshSources();
    renderStrip();
    if (S.tab.indexOf('fav-') === 0) loadTab();
  } catch (err) { /* 切页刷新失败静默处理 */ }
}

/* ---------- 入口 ---------- */
export async function initComicView() {
  const el = shell();
  if (!el || S.inited) return;
  S.inited = true;
  S.cfg = (await getKV(CFG_KEY, null).catch(() => null)) || { base: '', password: '' };
  /* 先把界面搭出来再去探测服务：服务没开或一直卡着，页面也不该是空白 */
  renderShell();
  bindShell();
  bindSearchHistory(document.getElementById('cx-q'), 'comic', () => {
    const f = document.getElementById('cx-search-form');
    if (f) f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  window.addEventListener('manbox:view', onViewChange);
  window.addEventListener('resize', debounce(syncInk, 140));
  if (!S.cfg.base) await autoDetectBase();
  await boot();
}


