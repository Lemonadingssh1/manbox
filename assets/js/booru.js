/* Booru：多站点聚合浏览（隐藏入口，只在隐私空间解锁后出现）
   站点与接口类型参考 StreamBooru：gelbooru / danbooru / moebooru / e621 / derpibooru。
   网络统一走 netRequest，桌面走 Electron、手机走 CapacitorHttp。 */
import { esc, toast, fmtNum } from './ui.js';
import { getKV, setKV } from './db.js';
import { netRequest } from './net.js';
import { remoteImage } from './remote-ui.js';
import { importRemoteComic, refresh } from './library.js';

const CFG_KEY = 'booru.cfg';
const PAGE_SIZE = 42;

const SITES = [
  { key: 'rule34', name: 'Rule34', type: 'gelbooru', base: 'https://api.rule34.xxx' },
  { key: 'gelbooru', name: 'Gelbooru', type: 'gelbooru', base: 'https://gelbooru.com' },
  { key: 'safebooru', name: 'Safebooru', type: 'gelbooru', base: 'https://safebooru.org' },
  { key: 'xbooru', name: 'Xbooru', type: 'gelbooru', base: 'https://xbooru.com' },
  { key: 'realbooru', name: 'Realbooru', type: 'gelbooru', base: 'https://realbooru.com' },
  { key: 'danbooru', name: 'Danbooru', type: 'danbooru', base: 'https://danbooru.donmai.us' },
  { key: 'safebooru_don', name: 'Safebooru (donmai)', type: 'danbooru', base: 'https://safebooru.donmai.us' },
  { key: 'yandere', name: 'Yande.re', type: 'moebooru', base: 'https://yande.re' },
  { key: 'konachan', name: 'Konachan', type: 'moebooru', base: 'https://konachan.com' },
  { key: 'hypnohub', name: 'Hypnohub', type: 'moebooru', base: 'https://hypnohub.net' },
  { key: 'tbib', name: 'TBIB', type: 'moebooru', base: 'https://tbib.org' },
  { key: 'e621', name: 'e621', type: 'e621', base: 'https://e621.net' },
  { key: 'e926', name: 'e926', type: 'e621', base: 'https://e926.net' },
  { key: 'derpibooru', name: 'Derpibooru', type: 'derpibooru', base: 'https://derpibooru.org' },
];

const FALLBACK_TAGS = {
  gelbooru: ['1girl', 'solo', 'long_hair', 'blue_eyes', 'dress', 'swimsuit', 'monochrome', 'landscape', 'cat_ears', 'smile'],
  danbooru: ['1girl', 'solo', 'long_hair', 'blue_eyes', 'original', 'landscape', 'monochrome', 'cat_ears', 'school_uniform', 'smile'],
  moebooru: ['1girl', 'solo', 'long_hair', 'blue_eyes', 'landscape', 'scan', 'monochrome', 'swimsuit', 'animal_ears', 'thighhighs'],
  e621: ['solo', 'canine', 'anthro', 'male', 'female', 'clothing', 'landscape', 'digital_media_(artwork)'],
  derpibooru: ['princess_celestia', 'twilight_sparkle', 'fluttershy', 'rainbow_dash', 'applejack', 'rarity', 'pinkie_pie', 'safe'],
};

const S = {
  cfg: { site: 'rule34', rating: 'all', sites: {} },
  q: '',
  page: 1,
  items: [],
  hasMore: false,
  loading: false,
  tags: [],
  detail: null,
  inited: false,
  save: { key: '', state: '' },
};

const site = () => SITES.find((s) => s.key === S.cfg.site) || SITES[0];
/* 每个站点一套独立设置：base / apiKey / userId / login */
const siteCfg = (key) => (S.cfg.sites && S.cfg.sites[key || S.cfg.site]) || {};
const base = () => String(siteCfg().base || site().base || '').replace(/\/+$/, '');
const nativePlatform = () => !!(window.manbox && window.manbox.netFetch);
const el = (id) => document.getElementById(id);
const shell = () => document.getElementById('booru-shell');

function normalizeCfg(raw) {
  const src = raw || {};
  const next = { site: src.site || 'rule34', rating: src.rating || 'all', sites: Object.assign({}, src.sites || {}) };
  if (!SITES.some((s) => s.key === next.site)) next.site = 'rule34';
  if (['all', 'safe', 'questionable', 'explicit'].indexOf(next.rating) < 0) next.rating = 'all';
  // 兼容旧版平铺字段
  if ((src.apiKey || src.userId || src.login || src.base) && !next.sites[next.site]) {
    next.sites[next.site] = { apiKey: src.apiKey || '', userId: src.userId || '', login: src.login || '', base: src.base || '' };
  }
  Object.keys(next.sites).forEach((k) => {
    const one = next.sites[k] || {};
    next.sites[k] = {
      apiKey: String(one.apiKey || '').trim(),
      userId: String(one.userId || '').trim(),
      login: String(one.login || '').trim(),
      base: String(one.base || '').trim(),
    };
  });
  return next;
}

/* 用户经常把整段 "&api_key=...&user_id=..." 粘进来，这里拆开 */
function parseCred(raw) {
  const text = String(raw || '').trim();
  const api = /api_key=([^&\s]+)/i.exec(text);
  const uid = /user_id=([^&\s]+)/i.exec(text);
  return {
    apiKey: api ? api[1] : (text.indexOf('=') < 0 ? text : ''),
    userId: uid ? uid[1] : '',
  };
}

function ratingTag(rating) {
  if (!rating || rating === 'all') return '';
  return 'rating:' + rating;
}

function withAuth(params) {
  const type = site().type;
  const own = siteCfg();
  /* 用户可能把整段 &api_key=...&user_id=... 一起粘进来，这里统一拆一次 */
  const key = parseCred(own.apiKey).apiKey || (own.userId ? parseCred(own.userId).apiKey : '');
  const uid = parseCred(own.userId).userId || own.userId || '';
  if (type === 'gelbooru') {
    if (key) params.set('api_key', key);
    if (uid) params.set('user_id', uid);
  } else if (type === 'e621') {
    if (own.login) params.set('login', own.login);
    if (key) params.set('api_key', key);
  }
  return params;
}

function listUrl(page, tags) {
  const type = site().type;
  const keyword = (tags == null ? S.q : tags) || '';
  const allTags = [ratingTag(S.cfg.rating), keyword].filter(Boolean).join(' ').trim();
  if (type === 'gelbooru') {
    const p = new URLSearchParams({ page: 'dapi', s: 'post', q: 'index', json: '1', limit: String(PAGE_SIZE), pid: String(Math.max(0, page - 1)) });
    if (allTags) p.set('tags', allTags);
    return base() + '/index.php?' + withAuth(p).toString();
  }
  if (type === 'danbooru' || type === 'moebooru' || type === 'e621') {
    const p = new URLSearchParams({ limit: String(PAGE_SIZE), page: String(page) });
    if (allTags) p.set('tags', allTags);
    if (type === 'danbooru') return base() + '/posts.json?' + withAuth(p).toString();
    if (type === 'moebooru') return base() + '/post.json?' + withAuth(p).toString();
    return base() + '/posts.json?' + withAuth(p).toString();
  }
  const p = new URLSearchParams({ q: allTags || '*', per_page: String(PAGE_SIZE), page: String(page) });
  return base() + '/api/v1/json/search/images?' + p.toString();
}

function parseXmlPosts(text) {
  if (text.indexOf('<post') < 0) return null;
  const out = [];
  const re = /<post\b([^>]*)\/?>/gi;
  let m = re.exec(text);
  while (m) {
    const attrs = {};
    const ar = /(\w+)="([^"]*)"/g;
    let a = ar.exec(m[1]);
    while (a) { attrs[a[1]] = a[2]; a = ar.exec(m[1]); }
    out.push(attrs);
    m = re.exec(text);
  }
  return out;
}

function splitTags(value) {
  return String(value || '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
}

function normalize(raw) {
  const type = site().type;
  const b = base();
  const pick = (o, keys) => keys.reduce((acc, k) => (acc || o[k]), '');
  let id, file, sample, preview, width, height, tags, rating, score, favorites, created, postUrl;
  if (type === 'gelbooru') {
    id = raw.id || raw.post_id || '';
    file = raw.file_url || '';
    sample = raw.sample_url || file;
    preview = raw.preview_url || sample;
    width = Number(raw.width) || 0;
    height = Number(raw.height) || 0;
    tags = splitTags(raw.tags);
    rating = raw.rating || '';
    score = Number(raw.score) || 0;
    favorites = Number(raw.favorite_count || raw.fav_count) || 0;
    created = raw.created_at || '';
    postUrl = b + '/index.php?page=post&s=view&id=' + encodeURIComponent(id);
  } else if (type === 'danbooru') {
    id = raw.id;
    file = raw.file_url || '';
    sample = raw.large_file_url || file;
    preview = raw.preview_file_url || '';
    width = Number(raw.image_width) || 0;
    height = Number(raw.image_height) || 0;
    tags = splitTags(raw.tag_string);
    rating = raw.rating || '';
    score = Number(raw.score) || 0;
    favorites = Number(raw.fav_count) || 0;
    created = raw.created_at || '';
    postUrl = b + '/posts/' + id;
  } else if (type === 'moebooru') {
    id = raw.id;
    file = raw.file_url || '';
    sample = raw.sample_url || file;
    preview = raw.preview_url || '';
    width = Number(raw.width) || 0;
    height = Number(raw.height) || 0;
    tags = splitTags(raw.tags);
    rating = raw.rating || '';
    score = Number(raw.score) || 0;
    favorites = Number(raw.fav_count) || 0;
    created = raw.created_at || '';
    postUrl = b + '/post/show/' + id;
  } else if (type === 'e621') {
    const f = raw.file || {};
    const sm = raw.sample || {};
    const pv = raw.preview || {};
    id = raw.id;
    file = f.url || '';
    sample = sm.url || file;
    preview = pv.url || '';
    width = Number(f.width) || 0;
    height = Number(f.height) || 0;
    const t = raw.tags || {};
    tags = Object.keys(t).reduce((acc, k) => acc.concat(t[k] || []), []);
    rating = raw.rating || '';
    score = Number((raw.score && raw.score.total) || raw.score) || 0;
    favorites = Number(raw.fav_count) || 0;
    created = raw.created_at || '';
    postUrl = b + '/posts/' + id;
  } else {
    id = raw.id;
    file = raw.view_url || raw.image || '';
    sample = raw.view_url || raw.image || '';
    preview = (raw.representations && raw.representations.thumb) || raw.thumb || '';
    width = Number(raw.width) || 0;
    height = Number(raw.height) || 0;
    tags = (raw.tags || []).map((t) => t.name || t);
    rating = raw.safety || '';
    score = Number(raw.score) || 0;
    favorites = Number(raw.favorites) || 0;
    created = raw.created_at || '';
    postUrl = b + '/images/' + id;
  }
  const ext = String(file).split('?')[0].split('.').pop().toLowerCase();
  const video = ['webm', 'mp4', 'm4v', 'mov'].indexOf(ext) >= 0;
  return {
    id: String(id || ''), file: file, sample: sample, preview: preview, width: width, height: height,
    tags: tags, rating: String(rating || '').toLowerCase(), score: score, favorites: favorites,
    created: created, postUrl: postUrl, video: video, site: site().key,
  };
}

async function fetchPosts() {
  const res = await netRequest(listUrl(S.page), {
    headers: { Accept: 'application/json', Referer: base() + '/' },
    timeout: 30000,
  });
  const text = await res.text();
  let rows = [];
  if (!res.ok) {
    const err = new Error('HTTP ' + res.status);
    err.status = res.status;
    throw err;
  }
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data)) rows = data;
    else if (Array.isArray(data.post)) rows = data.post;
    else if (Array.isArray(data.posts)) rows = data.posts;
    else if (Array.isArray(data.images)) rows = data.images;
    else if (data.images) rows = data.images;
  } catch (e) {
    const xml = parseXmlPosts(text);
    if (xml) rows = xml;
    else throw new Error('接口没有返回可用数据');
  }
  const items = rows.map(normalize).filter((it) => it.id && (it.sample || it.file));
  S.hasMore = items.length >= PAGE_SIZE - 6;
  return items;
}

/* ---------- 图标 ---------- */
const ICO = {
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="6.4"/><path d="m15.8 15.8 4.2 4.2" stroke-linecap="round"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="3"/><path d="M12 3.6v2.1M12 18.3v2.1M3.6 12h2.1M18.3 12h2.1M6.1 6.1l1.5 1.5M16.4 16.4l1.5 1.5M17.9 6.1l-1.5 1.5M7.6 16.4l-1.5 1.5" stroke-linecap="round"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m6 6 12 12M18 6 6 18" stroke-linecap="round"/></svg>',
};

function renderShell() {
  const root = shell();
  if (!root) return;
  root.innerHTML =
    '<div class="bo">'
    + '<header class="bo-head">'
    + '  <div class="bo-head-txt"><h1>Booru</h1><p class="sub" id="bo-sub">多站点图片库，选站点直接搜</p></div>'
    + '  <div class="bo-head-acts">'
    + '    <button class="bo-btn" type="button" data-act="settings">' + ICO.gear + '站点设置</button>'
    + '  </div>'
    + '</header>'
    + '<div class="bo-sites" id="bo-sites"></div>'
    + '<form class="bo-search" id="bo-search" autocomplete="off" role="search">'
    + ICO.search
    + '<input id="bo-q" type="search" value="' + esc(S.q) + '" placeholder="输入标签，多个用空格分隔" spellcheck="false" />'
    + '<button type="submit">搜索</button>'
    + '</form>'
    + '<div class="bo-filters">'
    + '  <div class="bo-seg" id="bo-rating">'
    + '    <button type="button" data-rating="all">全部</button>'
    + '    <button type="button" data-rating="safe">全年龄</button>'
    + '    <button type="button" data-rating="questionable">敏感</button>'
    + '    <button type="button" data-rating="explicit">限制</button>'
    + '  </div>'
    + '  <span class="bo-count" id="bo-count"></span>'
    + '</div>'
    + '<div class="bo-hotbar"><span>热门标签</span><div class="bo-hot" id="bo-hot"></div></div>'
    + '<div class="bo-pager is-top" id="bo-pager-top"></div>'
    + '<div class="bo-results" id="bo-results"></div>'
    + '<div class="bo-pager" id="bo-pager-bottom"></div>'
    + '</div>'
    + '<div class="bo-sheet" id="bo-sheet" hidden>'
    + '<div class="bo-sheet-mask" data-act="sheet-close"></div>'
    + '<div class="bo-sheet-card" role="dialog" aria-modal="true" aria-label="站点设置">'
    + '<div class="bo-sheet-head"><b>站点设置</b><button type="button" data-act="sheet-close" aria-label="收起">' + ICO.close + '</button></div>'
    + '<label class="bo-field"><span>站点</span><select id="bo-site">' + SITES.map((s) => '<option value="' + s.key + '">' + esc(s.name) + '</option>').join('') + '</select></label>'
    + '<label class="bo-field"><span>接口地址（留空用默认）</span><input id="bo-base" type="url" spellcheck="false" placeholder="https://" /></label>'
    + '<label class="bo-field"><span>API Key（部分站点需要）</span><input id="bo-key" type="password" autocomplete="off" /></label>'
    + '<label class="bo-field"><span>User ID</span><input id="bo-uid" type="text" autocomplete="off" /></label>'
    + '<label class="bo-field"><span>e621 登录名（可选）</span><input id="bo-login" type="text" autocomplete="off" /></label>'
    + '<p class="bo-note" id="bo-mode-hint"></p>'
    + '<p class="bo-note">Gelbooru 系（含 Rule34）多数需要成对的 API Key 与 User ID；Danbooru / Yande.re / e621 之类可匿名浏览。</p>'
    + '<div class="bo-sheet-acts"><button class="bo-btn is-primary" type="button" data-act="cfg-save">保存并刷新</button><button class="bo-btn" type="button" data-act="sheet-close">取消</button></div>'
    + '</div></div>'
    + '<div class="bo-modal" id="bo-detail" hidden>'
    + '<div class="bo-modal-mask" data-act="detail-close"></div>'
    + '<div class="bo-modal-card" id="bo-detail-card"></div>'
    + '</div>';
  paintSites();
  paintRating();
  paintTags();
  paintPagers();
}

function paintSites() {
  const box = el('bo-sites');
  if (!box) return;
  box.innerHTML = SITES.map((s) => '<button type="button" data-site="' + s.key + '" class="' + (s.key === S.cfg.site ? 'is-on' : '') + '">' + esc(s.name) + '</button>').join('');
}

function paintRating() {
  const box = el('bo-rating');
  if (!box) return;
  box.querySelectorAll('[data-rating]').forEach((b) => b.classList.toggle('is-on', b.dataset.rating === S.cfg.rating));
}

function paintTags() {
  const box = el('bo-hot');
  if (!box) return;
  const tags = S.tags.length ? S.tags : FALLBACK_TAGS[site().type] || [];
  box.innerHTML = tags.map((t) => '<button type="button" data-tag="' + esc(t) + '">' + esc(t) + '</button>').join('');
}

function paintPagers() {
  ['bo-pager-top', 'bo-pager-bottom'].forEach((id) => {
    const box = el(id);
    if (!box) return;
    box.innerHTML = '<button type="button" data-page="prev"' + (S.page <= 1 ? ' disabled' : '') + '>上一页</button>'
      + '<span class="bo-page">第 <b>' + S.page + '</b> 页</span>'
      + '<button type="button" data-page="next"' + (S.hasMore ? '' : ' disabled') + '>下一页</button>';
  });
}

function spinner() {
  return '<div class="bo-loading"><i></i></div>';
}

function emptyBox(title, text) {
  return '<div class="bo-empty"><b>' + esc(title) + '</b>' + (text ? '<p>' + esc(text) + '</p>' : '')
    + '<div><button type="button" data-act="retry">重试</button><button type="button" data-act="settings">站点设置</button></div></div>';
}

function cardHtml(item) {
  const r18 = item.rating === 'e' || item.rating === 'explicit';
  const ratio = item.width && item.height ? 'aspect-ratio:' + item.width + '/' + item.height + ';' : '';
  return '<article class="bo-card" data-id="' + item.id + '" tabindex="0">'
    + '<span class="bo-thumb" style="' + ratio + '"><img alt="" loading="lazy" />'
    + '<span class="bo-badge' + (r18 ? ' is-r18' : '') + '">' + (item.video ? 'VIDEO' : (r18 ? 'R-18' : esc(item.rating || 'ALL'))) + '</span>'
    + '</span>'
    + '<div class="bo-meta"><b>' + esc((item.tags[0] || '#') + (item.tags[1] ? ' ' + item.tags[1] : '')) + '</b>'
    + '<span>♥ ' + fmtNum(item.favorites) + ' · ★ ' + fmtNum(item.score) + '</span></div>'
    + '</article>';
}

async function loadList() {
  const box = el('bo-results');
  if (!box) return;
  S.loading = true;
  paintPagers();
  box.innerHTML = '<div class="bo-grid">' + new Array(12).fill('<div class="bo-skel"></div>').join('') + '</div>';
  try {
    S.items = await fetchPosts();
    S.loading = false;
    if (!S.items.length) {
      box.innerHTML = emptyBox('没有找到内容', '换个标签或站点再试；有些站点需要 API Key。');
      paintPagers();
      return;
    }
    box.innerHTML = '<div class="bo-grid">' + S.items.map(cardHtml).join('') + '</div>';
    S.items.forEach((item, i) => {
      const img = box.querySelectorAll('.bo-card img')[i];
      if (img) remoteImage(img, item.preview || item.sample || item.file, {}, 'b:' + item.id);
    });
    const count = el('bo-count');
    if (count) count.textContent = '第 ' + S.page + ' 页 · ' + S.items.length + ' 张';
    paintPagers();
  } catch (err) {
    S.loading = false;
    box.innerHTML = emptyBox(errText(err), '');
    paintPagers();
  }
}

function errText(err) {
  const raw = String((err && err.message) || err || '');
  if (/\b(401|403)\b/.test(raw) || /forbidden|unauthor/i.test(raw)) return '站点拒绝访问（401/403）：去站点设置填好 API Key 与 User ID，或换个站点。';
  if (/\b404\b/.test(raw)) return '接口返回 404：这个站点没有开放读取接口，换一个站点试试。';
  if (/timeout|aborted|network|failed to fetch/i.test(raw)) return '请求超时或连接失败：检查网络，浏览器版还可能被跨域拦住。';
  return raw || '加载失败';
}

async function openDetail(id) {
  const item = S.items.find((it) => it.id === String(id));
  if (!item) return;
  const modal = el('bo-detail');
  const card = el('bo-detail-card');
  if (!modal || !card) return;
  modal.hidden = false;
  card.innerHTML = '<button class="bo-modal-close" type="button" data-act="detail-close">' + ICO.close + '</button>'
    + '<div class="bo-detail"><div class="bo-detail-media">' + spinner() + '</div>'
    + '<div class="bo-detail-side"><h3>#' + esc(item.id) + '</h3>'
    + '<div class="bo-detail-tags">' + item.tags.slice(0, 40).map((t) => '<span>' + esc(t) + '</span>').join('') + '</div>'
    + '<div class="bo-detail-acts"><button class="bo-btn is-primary" type="button" data-act="save">保存到隐私书架</button>'
    + '<button class="bo-btn" type="button" data-act="open">打开原页</button></div>'
    + '</div></div>';
  const media = card.querySelector('.bo-detail-media');
  try {
    if (item.video) {
      const res = await netRequest(item.file, { timeout: 60000 });
      const url = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: 'video/mp4' }));
      media.innerHTML = '<video controls autoplay loop playsinline></video>';
      media.querySelector('video').src = url;
    } else {
      media.innerHTML = '<img alt="" />';
      await remoteImage(media.querySelector('img'), item.file || item.sample, {}, 'b:d:' + item.id);
    }
  } catch (err) {
    media.innerHTML = '<div class="bo-empty"><b>图片加载失败</b></div>';
  }
}

async function saveItem(btn) {
  const item = S.items.find((it) => it.id === String(S.detailId));
  if (!item) return;
  btn.disabled = true;
  try {
    await importRemoteComic({
      title: 'Booru #' + item.id,
      author: site().name,
      tags: item.tags.slice(0, 12),
      desc: '来源：' + site().name,
      images: [item.file || item.sample],
      cover: item.sample || item.preview || item.file,
    });
    await refresh();
    toast('已保存到隐私书架', 2200);
  } catch (err) {
    toast(errText(err), 2600);
  } finally {
    btn.disabled = false;
  }
}

function fillConfig() {
  const siteEl = el('bo-site');
  const baseEl = el('bo-base');
  const keyEl = el('bo-key');
  const uidEl = el('bo-uid');
  const loginEl = el('bo-login');
  const own = siteCfg();
  if (siteEl) siteEl.value = S.cfg.site;
  if (baseEl) baseEl.value = own.base || '';
  if (keyEl) keyEl.value = own.apiKey || '';
  if (uidEl) uidEl.value = own.userId || '';
  if (loginEl) loginEl.value = own.login || '';
  const hint = el('bo-mode-hint');
  const hasKey = !!(siteCfg().apiKey && siteCfg().userId);
  if (hint) hint.textContent = '当前站点：' + site().name + ' · 接口类型 ' + site().type + ' · ' + base()
    + (site().type === 'gelbooru' ? (hasKey ? ' · 已填写凭据' : ' · 缺少凭据') : '');
}

async function saveConfig() {
  const siteEl = el('bo-site');
  const baseEl = el('bo-base');
  const keyEl = el('bo-key');
  const uidEl = el('bo-uid');
  const loginEl = el('bo-login');
  const rawBase = ((baseEl && baseEl.value) || '').trim().replace(/\/+$/, '');
  if (rawBase && !/^https?:\/\//i.test(rawBase)) { toast('接口地址要以 http:// 或 https:// 开头'); return; }
  const nextSite = siteEl ? siteEl.value : S.cfg.site;
  const cred = parseCred(keyEl ? keyEl.value : '');
  const uidRaw = String((uidEl && uidEl.value) || '').trim();
  const uidFromField = /user_id=([^&\s]+)/i.exec(uidRaw);
  const sites = Object.assign({}, S.cfg.sites);
  sites[nextSite] = {
    base: rawBase,
    apiKey: cred.apiKey,
    userId: cred.userId || (uidFromField ? uidFromField[1] : uidRaw),
    login: loginEl ? loginEl.value.trim() : '',
  };
  S.cfg = normalizeCfg({ site: nextSite, rating: S.cfg.rating, sites });
  try { await setKV(CFG_KEY, S.cfg); } catch (e) { /* 存不下也继续 */ }
  closeSheet();
  S.page = 1;
  S.q = '';
  const qEl = el('bo-q');
  if (qEl) qEl.value = '';
  paintSites();
  paintTags();
  toast('站点已切换', 1600);
  loadList();
}

function openSheet() { fillConfig(); const s = el('bo-sheet'); if (s) s.hidden = false; }
function closeSheet() { const s = el('bo-sheet'); if (s) s.hidden = true; }

function bindShell() {
  const root = shell();
  if (!root) return;
  root.addEventListener('click', (e) => {
    const siteBtn = e.target.closest('[data-site]');
    if (siteBtn) {
      S.cfg.site = siteBtn.dataset.site;
      setKV(CFG_KEY, S.cfg).catch(() => {});
      S.page = 1; S.q = '';
      paintSites(); paintTags(); paintPagers();
      const qEl = el('bo-q'); if (qEl) qEl.value = '';
      loadList();
      return;
    }
    const ratingBtn = e.target.closest('[data-rating]');
    if (ratingBtn) {
      S.cfg.rating = ratingBtn.dataset.rating;
      setKV(CFG_KEY, S.cfg).catch(() => {});
      S.page = 1; paintRating(); loadList();
      return;
    }
    const tagBtn = e.target.closest('[data-tag]');
    if (tagBtn) {
      S.q = tagBtn.dataset.tag;
      const qEl = el('bo-q'); if (qEl) qEl.value = S.q;
      S.page = 1; loadList();
      return;
    }
    const pageBtn = e.target.closest('[data-page]');
    if (pageBtn) {
      if (pageBtn.dataset.page === 'prev' && S.page > 1) { S.page -= 1; loadList(); }
      if (pageBtn.dataset.page === 'next' && S.hasMore) { S.page += 1; loadList(); }
      return;
    }
    const card = e.target.closest('.bo-card');
    if (card) { S.detailId = card.dataset.id; openDetail(card.dataset.id); return; }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const name = act.dataset.act;
    if (name === 'settings') openSheet();
    else if (name === 'sheet-close') closeSheet();
    else if (name === 'cfg-save') saveConfig();
    else if (name === 'retry') loadList();
    else if (name === 'detail-close') { const m = el('bo-detail'); if (m) m.hidden = true; }
    else if (name === 'save') saveItem(act);
    else if (name === 'open') {
      const item = S.items.find((it) => it.id === String(S.detailId));
      if (item) window.open(item.postUrl, '_blank', 'noopener');
    }
  });
  const form = el('bo-search');
  if (form) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const qEl = el('bo-q');
      S.q = ((qEl && qEl.value) || '').trim();
      S.page = 1;
      loadList();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const m = el('bo-detail');
    if (m && !m.hidden) { m.hidden = true; return; }
    closeSheet();
  });
}

export async function initBooruView() {
  if (!shell() || S.inited) return;
  S.inited = true;
  S.cfg = normalizeCfg(await getKV(CFG_KEY, null).catch(() => null));
  S.tags = (FALLBACK_TAGS[site().type] || []).slice();
  renderShell();
  bindShell();
  const sub = el('bo-sub');
  if (sub) sub.textContent = site().name + ' · 多站点图片库';
  loadList();
}
