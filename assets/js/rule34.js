/* Rule：蓝色主题的 booru 浏览页（隐藏入口，只在隐私空间解锁后出现）
   数据来自自建聚合 API，或直接连 booru 的 dapi；
   网络统一走 netRequest：桌面版走 Electron 主进程、手机走 CapacitorHttp，
   浏览器只能靠对方 CORS，连不上时给一句人话而不是 Failed to fetch。 */
import { esc, toast } from './ui.js';
import { getKV, setKV } from './db.js';
import { netRequest } from './net.js';
import { remoteImage } from './remote-ui.js';
import { importRemoteComic, refresh } from './library.js';

const CFG_KEY = 'rule34.cfg';
const DEFAULT_BASE = 'https://api.rule34.xxx';
const PAGE_SIZE = 42;
const PAGE_LIMIT = 300;
const CHANGED = { changed: true }; // 探测途中搜索条件变了，直接作废

/* 标签接口不通时的兜底，够点开就用 */
const FALLBACK_TAGS = [
  '1girl', 'solo', 'long_hair', 'blue_eyes', 'original', 'dress', 'glasses',
  'swimsuit', 'monochrome', 'cat_ears', 'landscape', 'short_hair', 'smile',
  'armor', 'weapon', 'cosplay', 'no_humans', 'chibi',
];

/* 图标统一 24 视窗，和 Comic / Pixiv 两页一个手感 */
const ICO = {
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m16.5 16.5 4 4"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 8h6.4M14.4 8H20M4 16h5M13 16h7"/><circle cx="12.4" cy="8" r="2.1"/><circle cx="11" cy="16" r="2.1"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  skipStart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 5v14"/><path d="M19 5.4 9.4 12 19 18.6V5.4Z"/></svg>',
  skipEnd: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 5v14"/><path d="M5 5.4 14.6 12 5 18.6V5.4Z"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 3.6 14.4 8.7l5.6.7-4.1 3.9 1 5.5-4.9-2.7-4.9 2.7 1-5.5L4 9.4l5.6-.7L12 3.6Z"/></svg>',
  frame: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="3.6" y="4.6" width="16.8" height="14.8" rx="3"/><path d="m6.6 16.4 3.6-3.9 2.5 2.6 2.2-2.3 2.5 3.6"/><circle cx="9.1" cy="9.4" r="1.2"/></svg>',
};

/* 页面局部状态：渲染层只读这里，事件处理只改这里 */
const S = {
  cfg: { base: DEFAULT_BASE, mode: 'auto' },
  q: '',
  page: 1,
  items: [],
  totalPages: 0,
  probing: false,
  loading: false,
  ready: false,
  tags: [],
  detail: null,
  detailId: '',
  detailSeq: 0,
  save: { key: '', state: '' },
  seq: 0,
  booting: false,
  loaded: false,
  inited: false,
};

const shell = () => document.getElementById('rule-shell');
const el = (id) => document.getElementById(id);

/* ---------- 基础工具 ---------- */
function nativePlatform() {
  const cap = window.Capacitor;
  return !!(window.manbox && window.manbox.netFetch)
    || !!(cap && cap.isNativePlatform && cap.isNativePlatform());
}

function base() {
  return String(S.cfg.base || '').replace(/\/+$/, '');
}

/* 自建 API 的根：允许用户把 /booru 或 /booru/rule34 一起填进来 */
function apiRoot() {
  return base()
    .replace(/\/+booru(\/rule34)?\/?$/i, '')
    .replace(/\/+$/, '');
}

function detectWrapper(url, mode) {
  if (mode === 'wrapper') return true;
  if (mode === 'booru') return false;
  return /\/booru(\/|$)/i.test(String(url || '').toLowerCase());
}

/* 官方 booru 只有 /index.php 的 dapi；/booru/rule34/posts 是自建 Rule-34/API 的路由，
   填 api.rule34.xxx 时即使选了「自建 API」也按直连走，免得拿到 404。 */
const OFFICIAL_HOST = /(^|\.)(api\.)?rule34\.xxx$/i;
function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
}
function isOfficial(url) {
  return OFFICIAL_HOST.test(hostOf(url));
}

function isWrapper() {
  const url = base();
  if (isOfficial(url)) return false;
  return detectWrapper(url, S.cfg.mode);
}

/* 搜索上下文指纹：探测末页 / 翻页时用它判断条件有没有变 */
function ctxKey() {
  return (isWrapper() ? 'w' : 'b') + '|' + base() + '|' + S.q;
}

function errText(err) {
  const raw = String((err && err.message) || err || '未知错误');
  if (/\b(401|403)\b/.test(raw) || /forbidden|unauthor/i.test(raw)) {
    return '接口被拒绝（401/403）：rule34.xxx 的 API 需要成对的 API Key 与 User ID，去「接口设置」里填好再试；用自建 API 则不需要这两项。';
  }
  if (/\b404\b/.test(raw) || /not found/i.test(raw)) {
    return isWrapper()
      ? '接口返回 404：/booru/rule34/posts 只有部署了 Rule-34/API 的地址才有，确认这个地址不是官方 api.rule34.xxx。'
      : '接口返回 404：这个地址没有 booru 数据接口，确认接口地址有没有写错。';
  }
  if (/^(network|networkerror|failed to fetch|load failed|network request failed|aborterror)$/i.test(raw)
    || /timed?\s?out|timeout|aborted/i.test(raw)) {
    return nativePlatform()
      ? '请求超时或连接失败，检查接口地址和网络后重试。'
      : '浏览器版拿不到数据：对方没有开放跨域。请用桌面版 / 手机 App，或换一个允许跨域的自建接口。';
  }
  return raw;
}

/* ---------- 接口地址 ---------- */
function listUrl(page, tags) {
  const keyword = tags == null ? S.q : tags;
  const index = Math.max(0, Math.min(Number(page) || 1, PAGE_LIMIT) - 1);
  if (isWrapper()) {
    const p = new URLSearchParams({
      tags: keyword || '',
      pageID: String(index),
      limit: String(PAGE_SIZE),
    });
    return apiRoot() + '/booru/rule34/posts?' + p.toString();
  }
  const p = new URLSearchParams({
    page: 'dapi',
    s: 'post',
    q: 'index',
    json: '1',
    limit: String(PAGE_SIZE),
    pid: String(index),
  });
  if (keyword) p.set('tags', keyword);
  return base() + '/index.php?' + withApiAuth(p).toString();
}

function tagsUrl() {
  if (isWrapper()) return apiRoot() + '/booru/rule34/tags?limit=48';
  const p = new URLSearchParams({
    page: 'dapi', s: 'tag', q: 'index', json: '1', limit: '48', orderby: 'count',
  });
  return base() + '/index.php?' + withApiAuth(p).toString();
}

function postUrl(id) {
  if (isWrapper()) return apiRoot() + '/booru/rule34/posts/' + encodeURIComponent(id);
  const p = new URLSearchParams({ page: 'dapi', s: 'post', q: 'index', json: '1', id: String(id) });
  return base() + '/index.php?' + withApiAuth(p).toString();
}

/* ---------- 网络 ---------- */
function decodeXml(s) {
  return String(s)
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/* 少数 booru 不认 json=1，会回 XML；能认出 <post /> 就当场转成对象 */
function parseXmlPosts(text) {
  if (text.indexOf('<post') < 0) return null;
  const out = [];
  const re = /<post\b([^>]*)\/?>/gi;
  let m = re.exec(text);
  while (m) {
    const attrs = {};
    m[1].replace(/([a-zA-Z_][\w:-]*)="([^"]*)"/g, (all, k, v) => {
      attrs[k] = decodeXml(v);
      return all;
    });
    if (attrs.id) out.push(attrs);
    m = re.exec(text);
  }
  return out.length ? out : null;
}

async function requestJSON(url) {
  let res;
  try {
    res = await netRequest(url, { timeout: 30000 });
  } catch (err) {
    throw new Error(nativePlatform() ? 'network' : 'failed to fetch');
  }
  const text = await res.text();
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) throw new Error('接口拒绝访问（HTTP ' + res.status + '），检查接口地址或权限。');
    if (res.status === 404) throw new Error('接口地址不存在（HTTP 404），到「接口设置」里确认地址。');
    if (res.status === 429) throw new Error('请求太频繁（HTTP 429），歇一会儿再试。');
    if (res.status >= 500) throw new Error('接口服务出错（HTTP ' + res.status + '），稍后重试。');
    throw new Error('请求失败：HTTP ' + res.status);
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    const posts = parseXmlPosts(text);
    if (posts) return posts;
    throw new Error('接口返回的不是 JSON，检查「接口地址」是否填对。');
  }
}

/* ---------- 数据整形 ---------- */
function unwrapList(payload) {
  if (!payload) return [];
  if (Array.isArray(payload)) return payload;
  const keys = ['posts', 'post', 'data', 'items', 'results', 'list', 'tags', 'response'];
  for (let i = 0; i < keys.length; i += 1) {
    const val = payload[keys[i]];
    if (Array.isArray(val)) return val;
    if (val && Array.isArray(val.posts)) return val.posts;
    if (val && Array.isArray(val.items)) return val.items;
  }
  return [];
}

function unwrapOne(payload) {
  if (!payload) return null;
  if (Array.isArray(payload)) return payload[0] || null;
  if (payload.post && Array.isArray(payload.post)) return payload.post[0] || null;
  if (payload.data && !Array.isArray(payload.data) && typeof payload.data === 'object') return payload.data;
  if (payload.id != null) return payload;
  return null;
}

function tagsOf(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((t) => (typeof t === 'string' ? t : (t && (t.name || t.tag || t.value)) || ''))
      .filter(Boolean);
  }
  return String(raw == null ? '' : raw).trim().split(/\s+/).filter(Boolean);
}

function firstString(obj, keys) {
  for (let i = 0; i < keys.length; i += 1) {
    const v = obj[keys[i]];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/* wrapper 与直连的字段名不一样，这里统一成一份 */
function normalizeItem(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const full = firstString(src, ['file_url', 'fileUrl', 'image', 'image_url', 'jpeg_url', 'url']);
  const sample = firstString(src, ['sample_url', 'sampleUrl', 'sample']);
  const preview = firstString(src, ['preview_url', 'previewUrl', 'preview']);
  return {
    id: String(src.id == null ? '' : src.id),
    full: full || sample || preview,
    sample: sample || full || preview,
    preview: preview || sample || full,
    score: Number(src.score || src.total_score || 0) || 0,
    tags: tagsOf(src.tags),
    width: Number(src.width || src.image_width || 0) || 0,
    height: Number(src.height || src.image_height || 0) || 0,
    source: firstString(src, ['source', 'source_url', 'sourceUrl']),
    createdAt: firstString(src, ['created_at', 'createdAt', 'change', 'date']),
  };
}

function tagNames(payload) {
  const list = unwrapList(payload);
  const out = [];
  const seen = {};
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const name = typeof raw === 'string'
      ? raw.trim()
      : String((raw && (raw.name || raw.tag || raw.value)) || '').trim();
    if (!name || seen[name]) continue;
    seen[name] = true;
    out.push(name);
  }
  return out;
}

function fileExt(url) {
  const m = /\.([a-z0-9]{2,5})(?:$|[?#])/i.exec(String(url || ''));
  return m ? m[1].toUpperCase() : '';
}

function dateLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{9,}$/.test(s)) {
    const d = new Date(Number(s) * 1000);
    if (!Number.isNaN(d.getTime())) {
      return d.getFullYear() + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0');
    }
  }
  return s.slice(0, 10);
}

/* ---------- 取数 ---------- */
async function fetchPage(page) {
  const data = await requestJSON(listUrl(page));
  return unwrapList(data)
    .map(normalizeItem)
    .filter((item) => item.id && item.preview);
}

async function fetchPost(id) {
  const cached = S.items.find((item) => item.id === String(id)) || null;
  try {
    if (isWrapper()) {
      const raw = unwrapOne(await requestJSON(postUrl(id)));
      if (raw) return normalizeItem(raw);
    } else if (cached) {
      // 直连模式下列表已带全字段，不再多打一次接口
      return cached;
    }
    const list = unwrapList(await requestJSON(postUrl(id))).map(normalizeItem);
    const hit = list.find((item) => item.id === String(id)) || list[0];
    if (hit) return hit;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
  return cached;
}

/* ---------- 骨架 ---------- */
function renderShell() {
  const root = shell();
  if (!root) return;
  root.innerHTML = ''
    + '<div class="rl">'
    + '  <section class="rl-hero" id="rl-hero">'
    + '    <div class="rl-hero-grid" aria-hidden="true"></div>'
    + '    <div class="rl-hero-top">'
    + '      <span class="rl-kicker">RULE</span>'
    + '      <button class="rl-hero-gear" type="button" data-act="settings" aria-label="接口设置" title="接口设置">' + ICO.gear + '</button>'
    + '    </div>'
    + '    <h1 class="rl-hero-title">Rule<i class="rl-hero-dot" aria-hidden="true"></i></h1>'
    + '    <form class="rl-search" id="rl-search-form" autocomplete="off" role="search">'
    + ICO.search
    + '      <input id="rl-q" type="search" value="' + esc(S.q) + '" placeholder="输入标签，多个用空格分隔" aria-label="标签搜索" spellcheck="false" />'
    + '      <button class="rl-search-btn" type="submit">搜索</button>'
    + '    </form>'
    + '  </section>'
    + '  <div class="rl-hotbar">'
    + '    <span class="rl-hot-label">热门标签</span>'
    + '    <div class="rl-hot-list" id="rl-hot"></div>'
    + '  </div>'
    + '  <div class="rl-pager is-compact" id="rl-pager-top" hidden></div>'
    + '  <div class="rl-results" id="rl-results"></div>'
    + '  <div class="rl-pager" id="rl-pager-bottom" hidden></div>'
    + '</div>'
    + '<div class="rl-modal" id="rl-detail" hidden>'
    + '  <div class="rl-modal-mask" data-act="detail-close" aria-hidden="true"></div>'
    + '  <div class="rl-modal-card" id="rl-detail-card" role="dialog" aria-modal="true" aria-label="作品详情"></div>'
    + '</div>'
    + '<div class="rl-sheet" id="rl-sheet" hidden>'
    + '  <div class="rl-sheet-mask" data-act="sheet-close" aria-hidden="true"></div>'
    + '  <div class="rl-sheet-body" role="dialog" aria-modal="true" aria-label="接口设置">'
    + '    <div class="rl-sheet-head">'
    + '      <div><b>接口设置</b><span>自建 API 或直接连 booru</span></div>'
    + '      <button class="rl-sheet-close" type="button" data-act="sheet-close" aria-label="收起">' + ICO.close + '</button>'
    + '    </div>'
    + '    <div class="rl-sheet-scroll">'
    + '      <label class="rl-field"><span>接口地址</span>'
    + '        <input id="rl-base" type="url" spellcheck="false" autocomplete="off" placeholder="' + DEFAULT_BASE + '" />'
    + '      </label>'
    + '      <label class="rl-field"><span>接口类型</span>'
    + '        <select id="rl-mode">'
    + '          <option value="auto">自动识别</option>'
    + '          <option value="wrapper">自建 API</option>'
    + '          <option value="booru">booru 直连</option>'
    + '        </select>'
    + '      </label>'
    + '      <label class="rl-field"><span>API Key（booru 直连时必填）</span>'
    + '        <input id="rl-key" type="password" spellcheck="false" autocomplete="off" placeholder="rule34.xxx 账号设置页生成的 api_key" />'
    + '      </label>'
    + '      <label class="rl-field"><span>User ID</span>'
    + '        <input id="rl-uid" type="text" spellcheck="false" autocomplete="off" placeholder="与 API Key 配对的一组 user_id" />'
    + '      </label>'
    + '      <p class="rl-note" id="rl-mode-hint"></p>'
    + '      <p class="rl-note">直连 booru 需要在 rule34.xxx 的「账号设置 → API Access」里生成 API Key 与 User ID，两者要成对填写；自建 Rule-34/API 不需要这两项。</p>'
    + '      <div class="rl-field-acts">'
    + '        <button class="rl-btn is-primary" type="button" data-act="cfg-save">保存并刷新</button>'
    + '        <button class="rl-btn" type="button" data-act="sheet-close">取消</button>'
    + '      </div>'
    + '    </div>'
    + '  </div>'
    + '</div>';
  paintTags();
  fillConfig();
  paintPagers();
}

function skeletonGrid(n) {
  const count = n || 9;
  let html = '<div class="rl-grid is-skeleton">';
  for (let i = 0; i < count; i += 1) {
    html += '<div class="rl-skel"><i></i><span class="rl-skel-line"></span><span class="rl-skel-line is-short"></span></div>';
  }
  return html + '</div>';
}

function spinner() {
  return '<div class="rl-loading"><i class="rl-spin"></i></div>';
}

function emptyBox(title, text, actionHtml) {
  return '<div class="rl-empty">'
    + '<span class="rl-empty-ico">' + ICO.frame + '</span>'
    + '<b>' + esc(title) + '</b>'
    + (text ? '<p>' + esc(text) + '</p>' : '')
    + (actionHtml || '')
    + '</div>';
}

function errorBox(err, act) {
  return emptyBox('加载失败', errText(err),
    '<div class="rl-empty-acts">'
    + '<button class="rl-btn is-primary" type="button" data-act="' + (act || 'retry') + '">重试</button>'
    + '<button class="rl-btn" type="button" data-act="settings">接口设置</button>'
    + '</div>');
}

function needBase() {
  const box = el('rl-results');
  if (!box) return;
  box.innerHTML = emptyBox('还没填接口地址',
    '在「接口设置」里填一个 booru 地址或自建 API 地址，默认是 ' + DEFAULT_BASE + '。',
    '<div class="rl-empty-acts"><button class="rl-btn is-primary" type="button" data-act="settings">打开接口设置</button></div>');
}

function emptyHint() {
  if (S.q) return '换个标签，或者少填几个标签再试。';
  if (S.page > 1) return '这一页没有内容，回上一页看看。';
  return '接口没有返回内容，可能被限制了，去「接口设置」换个地址再试。';
}

/* ---------- 热门标签 ---------- */
function paintTags() {
  const box = el('rl-hot');
  if (!box) return;
  const tags = S.tags.length ? S.tags : FALLBACK_TAGS;
  const clear = S.q
    ? '<button class="rl-chip is-clear" type="button" data-act="tag" data-tag="">清除</button>'
    : '';
  box.innerHTML = clear + tags.map((tag) => ''
    + '<button class="rl-chip' + (S.q === tag ? ' is-on' : '') + '" type="button" data-act="tag" data-tag="' + esc(tag) + '">' + esc(tag) + '</button>').join('');
}

async function loadTags() {
  if (!base()) return;
  try {
    const names = tagNames(await requestJSON(tagsUrl())).slice(0, 48);
    if (!names.length) return;
    S.tags = names;
    paintTags();
  } catch (err) {
    // 标签接口不通就继续用静态标签，不挡浏览
  }
}

/* ---------- 列表 ---------- */
function ratioStyle(item) {
  if (!item.width || !item.height) return '';
  const raw = item.width / item.height;
  const safe = Math.max(0.55, Math.min(1.7, raw));
  return ' style="--rl-ar:' + safe.toFixed(3) + '"';
}

function cardHtml(item) {
  const tags = item.tags.slice(0, 3);
  return '<article class="rl-card" role="button" tabindex="0" data-act="open" data-id="' + esc(item.id) + '">'
    + '<div class="rl-thumb"' + ratioStyle(item) + '>'
    + '<img alt="" loading="lazy" />'
    + '<span class="rl-score">' + ICO.star + esc(item.score) + '</span>'
    + '</div>'
    + (tags.length
      ? '<div class="rl-card-tags">' + tags.map((tag) => '<span class="rl-tag">' + esc(tag) + '</span>').join('') + '</div>'
      : '')
    + '</article>';
}

function paintCards(items) {
  const box = el('rl-results');
  if (!box) return;
  if (!items.length) {
    box.innerHTML = emptyBox('这里没有内容', emptyHint());
    return;
  }
  box.innerHTML = '<div class="rl-grid">' + items.map(cardHtml).join('') + '</div>';
  const imgs = box.querySelectorAll('.rl-card img');
  items.forEach((item, i) => remoteImage(imgs[i], item.preview, {}, 'rule:' + item.id));
}

function paintError(err) {
  const box = el('rl-results');
  if (!box) return;
  box.innerHTML = errorBox(err);
}

async function loadList() {
  const box = el('rl-results');
  if (!box) return;
  if (!base()) {
    S.seq += 1;
    S.items = [];
    S.loading = false;
    S.ready = false;
    needBase();
    paintPagers();
    return;
  }
  const seq = (S.seq += 1);
  S.loading = true;
  S.ready = true;
  box.innerHTML = skeletonGrid(9);
  paintPagers();
  try {
    const items = await fetchPage(S.page);
    if (seq !== S.seq) return;
    S.items = items;
    // 翻到空页基本可以认定上一页就是末页
    if (!items.length && S.page > 1 && !S.totalPages) S.totalPages = S.page - 1;
    paintCards(items);
  } catch (err) {
    if (seq !== S.seq) return;
    S.items = [];
    paintError(err);
  } finally {
    if (seq === S.seq) {
      S.loading = false;
      paintPagers();
    }
  }
}

/* ---------- 分页 ---------- */
function pagerHtml() {
  const total = S.totalPages || 0;
  const atEnd = total ? S.page >= total : false;
  const probing = !!S.probing;
  return '<button class="rl-btn is-sm is-ghost" type="button" data-act="first"' + (S.page <= 1 ? ' disabled' : '') + '>' + ICO.skipStart + '首页</button>'
    + '<span class="rl-page-box">'
    + '<input class="rl-page-input" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" aria-label="跳转到页码" value="' + S.page + '" />'
    + '<span class="rl-page-total">/ 共 ' + (total || '?') + ' 页</span>'
    + '</span>'
    + '<button class="rl-btn is-sm is-ghost" type="button" data-act="last"' + (probing || atEnd || S.loading ? ' disabled' : '') + '>' + ICO.skipEnd + (probing ? '找末页…' : '末页') + '</button>'
    + '<button class="rl-btn is-sm" type="button" data-act="prev"' + (S.page <= 1 ? ' disabled' : '') + '>上一页</button>'
    + '<button class="rl-btn is-sm" type="button" data-act="next"' + (S.loading || atEnd || !S.items.length ? ' disabled' : '') + '>下一页</button>';
}

/* 上下两条分页器内容一致，页码同步 */
function paintPagers() {
  const html = pagerHtml();
  const ids = ['rl-pager-top', 'rl-pager-bottom'];
  for (let i = 0; i < ids.length; i += 1) {
    const box = el(ids[i]);
    if (!box) continue;
    box.hidden = !S.ready;
    box.innerHTML = S.ready ? html : '';
  }
}

function jumpToPage(raw) {
  const max = S.totalPages || PAGE_LIMIT;
  let n = parseInt(String(raw == null ? '' : raw).replace(/[^\d]/g, ''), 10);
  if (!Number.isFinite(n) || n < 1) n = 1;
  if (n > max) n = max;
  if (n === S.page) { paintPagers(); return; }
  S.page = n;
  loadList();
}

/* 探测某页有几条：只数返回条数，不碰页面状态 */
async function probeLastPage() {
  const ctx = ctxKey();
  const countAt = async (page) => {
    if (ctxKey() !== ctx) throw CHANGED;
    const items = await fetchPage(page);
    return items.length;
  };
  const probes = [2, 4, 8, 16, 32, 64, 128, 256, PAGE_LIMIT];
  let low = 1;
  let empty = 0;
  for (let i = 0; i < probes.length; i += 1) {
    const n = Math.min(probes[i], PAGE_LIMIT);
    if (n <= low) continue;
    const count = await countAt(n);
    if (count > 0) {
      low = n;
      if (n >= PAGE_LIMIT) return PAGE_LIMIT;
      continue;
    }
    empty = n;
    break;
  }
  if (!empty) return low;
  let hi = empty;
  while (hi - low > 1) {
    const mid = Math.floor((low + hi) / 2);
    const count = await countAt(mid);
    if (count > 0) low = mid;
    else hi = mid;
  }
  return low;
}

async function goLastPage() {
  if (S.probing || S.loading) return;
  if (S.totalPages) {
    if (S.page !== S.totalPages) {
      S.page = S.totalPages;
      loadList();
    }
    return;
  }
  S.probing = true;
  paintPagers();
  toast('正在探测最后一页…', 1800);
  let last = 0;
  try {
    last = await probeLastPage();
  } catch (err) {
    S.probing = false;
    paintPagers();
    if (err !== CHANGED) toast(errText(err));
    return;
  }
  S.probing = false;
  if (!last) {
    paintPagers();
    toast('没有探测到末页');
    return;
  }
  S.totalPages = last;
  if (S.page !== last) {
    S.page = last;
    loadList();
  } else {
    paintPagers();
  }
  toast('末页是第 ' + last + ' 页 · 共 ' + last + ' 页', 2200);
}

/* ---------- 详情 ---------- */
function closeBtn() {
  return '<button class="rl-modal-close" type="button" data-act="detail-close" aria-label="关闭">' + ICO.close + '</button>';
}

function saveView(item) {
  const key = item ? 'rule34:' + item.id : '';
  if (S.save.key !== key) return { label: '保存到隐私书架', disabled: false };
  if (S.save.state === 'saving') return { label: '保存中…', disabled: true };
  if (S.save.state === 'done') return { label: '已存到隐私书架', disabled: true };
  return { label: '保存到隐私书架', disabled: false };
}

function sourceUrl(item) {
  if (item.source) return item.source;
  if (isWrapper()) return apiRoot() + '/booru/rule34/posts/' + encodeURIComponent(item.id);
  return base() + '/index.php?page=post&s=view&id=' + encodeURIComponent(item.id);
}

function detailHtml(item) {
  const tags = item.tags.slice(0, 24);
  const save = saveView(item);
  const size = item.width && item.height ? item.width + ' × ' + item.height : '';
  const when = dateLabel(item.createdAt);
  return closeBtn()
    + '<div class="rl-modal-scroll">'
    + '<div class="rl-dimg"><img alt="" /></div>'
    + '<div class="rl-dhead"><h2>rule34 #' + esc(item.id) + '</h2>'
    + '<div class="rl-dstats">'
    + '<span class="rl-score">' + ICO.star + esc(item.score) + '</span>'
    + (size ? '<span>' + esc(size) + '</span>' : '')
    + (when ? '<span>' + esc(when) + '</span>' : '')
    + (fileExt(item.full) ? '<span>' + esc(fileExt(item.full)) + '</span>' : '')
    + '</div></div>'
    + (tags.length
      ? '<div class="rl-dtags">' + tags.map((tag) => '<button class="rl-chip is-sm" type="button" data-act="tag" data-tag="' + esc(tag) + '">' + esc(tag) + '</button>').join('') + '</div>'
      : '')
    + '<div class="rl-dacts">'
    + '<button class="rl-btn is-primary" type="button" data-act="raw">打开原图</button>'
    + '<button class="rl-btn" type="button" data-act="save"' + (save.disabled ? ' disabled' : '') + '>' + esc(save.label) + '</button>'
    + '<a class="rl-btn is-ghost" href="' + esc(sourceUrl(item)) + '" target="_blank" rel="noopener noreferrer">来源链接</a>'
    + '</div>'
    + '</div>';
}

function openDetail(id) {
  const modal = el('rl-detail');
  const card = el('rl-detail-card');
  if (!modal || !card) return;
  const seq = (S.detailSeq += 1);
  S.detailId = String(id || '');
  modal.hidden = false;
  card.innerHTML = closeBtn() + '<div class="rl-modal-scroll">' + spinner() + '</div>';
  fetchPost(id).then((item) => {
    if (seq !== S.detailSeq) return;
    if (!item) {
      S.detail = null;
      card.innerHTML = closeBtn() + '<div class="rl-modal-scroll">' + errorBox(new Error('这个作品不存在，或已经被删除。'), 'detail-retry') + '</div>';
      return;
    }
    S.detail = item;
    card.innerHTML = detailHtml(item);
    remoteImage(card.querySelector('.rl-dimg img'), item.sample, {}, 'rule:' + item.id + ':d');
  }).catch((err) => {
    if (seq !== S.detailSeq) return;
    S.detail = null;
    card.innerHTML = closeBtn() + '<div class="rl-modal-scroll">' + errorBox(err, 'detail-retry') + '</div>';
  });
}

function closeDetail() {
  const modal = el('rl-detail');
  const card = el('rl-detail-card');
  S.detailSeq += 1; // 还在飞的那次详情请求作废
  if (modal) modal.hidden = true;
  if (card) card.innerHTML = '';
  S.detail = null;
}

function openRaw(url) {
  if (!url) {
    toast('这个作品没有可打开的图片');
    return;
  }
  try {
    window.open(url, '_blank', 'noopener');
  } catch (err) {
    toast('打开失败，先试试保存到隐私书架');
  }
}

/* ---------- 保存到隐私书架 ---------- */
async function fetchImage(url) {
  if (!url) return null;
  try {
    const res = await netRequest(url, { timeout: 60000 });
    if (!res.ok) return null;
    const type = String((res.headers && res.headers['content-type']) || '');
    const buf = await res.arrayBuffer();
    if (!buf || !buf.byteLength) return null;
    return new Blob([buf], { type: type.indexOf('image/') === 0 ? type : 'image/jpeg' });
  } catch (err) {
    return null;
  }
}

function setSaveBtn(mode) {
  const card = el('rl-detail-card');
  const btn = card && card.querySelector('[data-act="save"]');
  if (!btn) return;
  if (mode === 'saving') {
    btn.disabled = true;
    btn.textContent = '保存中…';
  } else if (mode === 'done') {
    btn.disabled = true;
    btn.textContent = '已存到隐私书架';
  } else {
    btn.disabled = false;
    btn.textContent = '保存到隐私书架';
  }
}

async function saveCurrent() {
  const item = S.detail;
  if (!item) return;
  const key = 'rule34:' + item.id;
  if (S.save.key === key && S.save.state === 'saving') return;
  S.save = { key: key, state: 'saving' };
  setSaveBtn('saving');
  let blob = null;
  let fallback = false;
  try {
    blob = await fetchImage(item.full);
    if (!blob && item.sample && item.sample !== item.full) {
      blob = await fetchImage(item.sample);
      fallback = !!blob;
    }
    if (!blob) throw new Error('原图和样图都没下载下来，换个作品或稍后再试。');
    const title = 'rule34 #' + item.id + (item.tags.length >= 2 ? ' · ' + item.tags.slice(0, 2).join(' ') : '');
    await importRemoteComic({
      title: title.slice(0, 120),
      author: '',
      tags: item.tags.slice(0, 8),
      desc: '',
      publishedAt: '',
      images: [blob],
      cover: blob,
    });
    await refresh();
    S.save = { key: key, state: 'done' };
    setSaveBtn('done');
    toast(fallback ? '原图打不开，已用样图存进隐私书架' : '已保存到隐私书架', 3000);
  } catch (err) {
    S.save = { key: key, state: '' };
    setSaveBtn('');
    toast(errText(err), 3000);
  }
}

/* ---------- 接口设置 ---------- */
function fillConfig() {
  const urlEl = el('rl-base');
  const modeEl = el('rl-mode');
  const keyEl = el('rl-key');
  const uidEl = el('rl-uid');
  if (urlEl) urlEl.value = S.cfg.base || DEFAULT_BASE;
  if (modeEl) modeEl.value = S.cfg.mode || 'auto';
  if (keyEl) keyEl.value = S.cfg.apiKey || '';
  if (uidEl) uidEl.value = S.cfg.userId || '';
  paintModeHint();
}

function paintModeHint() {
  const hint = el('rl-mode-hint');
  if (!hint) return;
  const urlEl = el('rl-base');
  const modeEl = el('rl-mode');
  const url = ((urlEl && urlEl.value) || base() || DEFAULT_BASE).trim();
  const mode = (modeEl && modeEl.value) || S.cfg.mode;
  const clean = url.replace(/\/+$/, '');
  if (isOfficial(clean)) {
    const root = clean.replace(/\/+booru(\/rule34)?\/?$/i, '').replace(/\/+$/, '');
    hint.textContent = (mode === 'wrapper' || /\/booru(\/|$)/i.test(clean))
      ? 'api.rule34.xxx 是官方 booru，没有 /booru 路由（浏览器直连也会 404）。保存后会自动按 booru 直连访问：' + root + '/index.php?page=dapi&s=post'
      : '按 booru 直连访问：' + root + '/index.php?page=dapi&s=post';
    return;
  }
  if (detectWrapper(clean, mode)) {
    const root = clean.replace(/\/+booru(\/rule34)?\/?$/i, '').replace(/\/+$/, '');
    hint.textContent = '按自建 API 访问：' + root + '/booru/rule34/posts';
  } else {
    hint.textContent = '按 booru 直连访问：' + clean + '/index.php?page=dapi&s=post';
  }
}

function openSheet() {
  const sheet = el('rl-sheet');
  if (!sheet) return;
  fillConfig();
  sheet.hidden = false;
}

function closeSheet() {
  const sheet = el('rl-sheet');
  if (sheet) sheet.hidden = true;
}

async function saveConfig() {
  const urlEl = el('rl-base');
  const modeEl = el('rl-mode');
  const raw = ((urlEl && urlEl.value) || '').trim();
  if (raw && !/^https?:\/\//i.test(raw)) {
    toast('接口地址要以 http:// 或 https:// 开头');
    return;
  }
  const mode = modeEl ? modeEl.value : 'auto';
  const keyEl = el('rl-key');
  const uidEl = el('rl-uid');
  // 官方域名后面不会挂 /booru，保存时去掉，防止拼出 404 的地址
  let clean = raw.replace(/\/+$/, '');
  if (isOfficial(clean)) clean = clean.replace(/\/+booru(\/rule34)?\/?$/i, '').replace(/\/+$/, '');
  S.cfg = {
    base: clean,
    mode: mode === 'wrapper' || mode === 'booru' ? mode : 'auto',
    apiKey: keyEl ? keyEl.value.trim() : '',
    userId: uidEl ? uidEl.value.trim() : '',
  };
  try {
    await setKV(CFG_KEY, S.cfg);
  } catch (err) {
    // 存不下也不挡这次使用
  }
  toast('接口已保存', 1600);
  closeSheet();
  S.page = 1;
  S.totalPages = 0;
  S.items = [];
  S.loaded = true;
  paintTags();
  loadTags();
  loadList();
}

/* ---------- 交互 ---------- */
function applyTag(tag) {
  const input = el('rl-q');
  S.q = String(tag || '').trim();
  if (input) input.value = S.q;
  S.page = 1;
  S.totalPages = 0;
  paintTags();
  const modal = el('rl-detail');
  if (modal && !modal.hidden) closeDetail();
  loadList();
}

function doSearch() {
  const input = el('rl-q');
  S.q = input ? input.value.trim().replace(/\s+/g, ' ') : '';
  S.page = 1;
  S.totalPages = 0;
  paintTags();
  loadList();
}

function onClick(e) {
  const hit = e.target.closest('[data-act]');
  if (!hit) return;
  const act = hit.dataset.act;
  if (act === 'settings') { openSheet(); return; }
  if (act === 'sheet-close') { closeSheet(); return; }
  if (act === 'cfg-save') { saveConfig(); return; }
  if (act === 'tag') { applyTag(hit.dataset.tag || ''); return; }
  if (act === 'open') { openDetail(hit.dataset.id); return; }
  if (act === 'detail-close') { closeDetail(); return; }
  if (act === 'detail-retry') { openDetail(S.detailId); return; }
  if (act === 'raw') { openRaw(S.detail && S.detail.full); return; }
  if (act === 'save') { saveCurrent(); return; }
  if (act === 'retry') { loadList(); return; }
  if (act === 'first') { if (S.page > 1) { S.page = 1; loadList(); } return; }
  if (act === 'prev') { if (S.page > 1) { S.page -= 1; loadList(); } return; }
  if (act === 'next') {
    if (S.loading) return;
    if (S.totalPages && S.page >= S.totalPages) return;
    if (!S.items.length) return;
    S.page += 1;
    loadList();
    return;
  }
  if (act === 'last') { goLastPage(); }
}

function onSubmit(e) {
  const form = e.target;
  if (!form || form.id !== 'rl-search-form') return;
  e.preventDefault();
  doSearch();
}

function onChange(e) {
  const target = e.target;
  if (!target) return;
  if (target.id === 'rl-mode' || target.id === 'rl-base') paintModeHint();
}

function onInput(e) {
  const target = e.target;
  if (!target || !target.classList) return;
  if (target.classList.contains('rl-page-input')) {
    const digits = String(target.value).replace(/[^\d]/g, '').slice(0, 3);
    if (digits !== target.value) target.value = digits;
    return;
  }
  if (target.id === 'rl-base') paintModeHint();
}

function onKeyDown(e) {
  const target = e.target;
  if (target && target.classList && target.classList.contains('rl-page-input')) {
    if (e.key === 'Enter') {
      e.preventDefault();
      jumpToPage(target.value);
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      target.value = String(S.page);
      target.blur();
      return;
    }
    return;
  }
  if (e.key === 'Escape') {
    const modal = el('rl-detail');
    if (modal && !modal.hidden) { closeDetail(); return; }
    const sheet = el('rl-sheet');
    if (sheet && !sheet.hidden) closeSheet();
    return;
  }
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const card = e.target.closest ? e.target.closest('.rl-card') : null;
  if (!card) return;
  e.preventDefault();
  openDetail(card.dataset.id);
}

function bindShell() {
  const root = shell();
  if (!root || root.dataset.rlBound === '1') return;
  root.dataset.rlBound = '1';
  root.addEventListener('click', onClick);
  root.addEventListener('submit', onSubmit);
  root.addEventListener('change', onChange);
  root.addEventListener('input', onInput);
  root.addEventListener('keydown', onKeyDown);
  // 弹层打开后焦点可能跑到别处，Esc 再补一道（只在自家弹层打开时生效）
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const modal = el('rl-detail');
    if (modal && !modal.hidden) { closeDetail(); return; }
    const sheet = el('rl-sheet');
    if (sheet && !sheet.hidden) closeSheet();
  });
}

/* ---------- 启动 ---------- */
function viewActive() {
  const view = document.getElementById('view-rule');
  return !!(view && view.classList.contains('is-active'));
}

function normalizeCfg(raw) {
  if (!raw || typeof raw !== 'object') return { base: DEFAULT_BASE, mode: 'auto', apiKey: '', userId: '' };
  const url = String(raw.base == null ? DEFAULT_BASE : raw.base).trim();
  const mode = raw.mode === 'wrapper' || raw.mode === 'booru' ? raw.mode : 'auto';
  return {
    base: url.replace(/\/+$/, ''),
    mode,
    apiKey: String(raw.apiKey || ''),
    userId: String(raw.userId || ''),
  };
}

/* booru 直连现在要成对的 API Key / User ID，缺了就会被 401/403 挡住 */
function withApiAuth(params) {
  const key = String(S.cfg.apiKey || '').trim();
  const uid = String(S.cfg.userId || '').trim();
  if (key && uid) {
    params.set('api_key', key);
    params.set('user_id', uid);
  }
  return params;
}

async function boot() {
  if (S.booting) return;
  S.booting = true;
  try {
    await loadTags();
    await loadList();
    S.loaded = true;
  } finally {
    S.booting = false;
  }
}

function onViewChange(e) {
  if (!e.detail || e.detail.view !== 'rule') return;
  if (!S.loaded && !S.booting) boot();
}

/* ---------- 入口：只初始化一次 ---------- */
export async function initRuleView() {
  const root = shell();
  if (!root || S.inited) return;
  S.inited = true;
  S.cfg = normalizeCfg(await getKV(CFG_KEY, null).catch(() => null));
  S.tags = FALLBACK_TAGS.slice();
  renderShell();
  bindShell();
  window.addEventListener('manbox:view', onViewChange);
  // 页面隐藏时没必要先打一轮接口，第一次切过来再加载
  if (viewActive()) boot();
}
