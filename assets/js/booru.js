/* Booru：多站点聚合浏览（隐藏入口，只在隐私空间解锁后出现）
   站点与接口参考 StreamBooru：gelbooru / danbooru / moebooru / e621 / derpibooru。
   网络统一走 netRequest，桌面走 Electron、手机走 CapacitorHttp。 */
import { esc, toast, fmtNum } from './ui.js';
import { getKV, setKV } from './db.js';
import { netRequest, streamDownload } from './net.js';
import { importRemoteComic, refresh, invalidateLibraryCache, setLibrarySpace } from './library.js';
import { openRemoteReader } from './reader.js';
import { createVideoPlayer, sniffVideoMime } from './vplayer.js';
import { bindSearchHistory } from './searchhistory.js';

const CFG_KEY = 'booru.cfg';
const PAGE_SIZE = 42;
const UA = 'Manbox/1.6 (booru reader)';

/* fields：这个站点真正用得到的字段，设置面板只显示这些 */
const SITES = [
  { key: 'rule34', name: 'Rule34', type: 'gelbooru', base: 'https://api.rule34.xxx' },
  { key: 'gelbooru', name: 'Gelbooru', type: 'gelbooru', base: 'https://gelbooru.com' },
  { key: 'safebooru', name: 'Safebooru', type: 'gelbooru', base: 'https://safebooru.org' },
  { key: 'xbooru', name: 'Xbooru', type: 'gelbooru', base: 'https://xbooru.com' },
  { key: 'realbooru', name: 'Realbooru', type: 'gelbooru', base: 'https://realbooru.com' },
  { key: 'tbib', name: 'TBIB', type: 'gelbooru', base: 'https://tbib.org' },
  { key: 'hypnohub', name: 'HypnoHub', type: 'gelbooru', base: 'https://hypnohub.net' },
  { key: 'danbooru', name: 'Danbooru', type: 'danbooru', base: 'https://danbooru.donmai.us' },
  { key: 'safebooru_don', name: 'Safebooru (donmai)', type: 'danbooru', base: 'https://safebooru.donmai.us' },
  { key: 'aibooru', name: 'Aibooru', type: 'danbooru', base: 'https://aibooru.online' },
  { key: 'yandere', name: 'Yande.re', type: 'moebooru', base: 'https://yande.re' },
  { key: 'konachan', name: 'Konachan', type: 'moebooru', base: 'https://konachan.com' },
  { key: 'e621', name: 'e621', type: 'e621', base: 'https://e621.net' },
  { key: 'e926', name: 'e926', type: 'e621', base: 'https://e926.net' },
  { key: 'floofgens', name: 'Floofgens', type: 'e621', base: 'https://floofgens.net' },
  { key: 'sakugabooru', name: 'Sakugabooru', type: 'danbooru', base: 'https://www.sakugabooru.com', apiPath: '/post.json' },
  { key: 'zerochan', name: 'Zerochan', type: 'zerochan', base: 'https://www.zerochan.net' },
  { key: 'eshuushuu', name: 'E-Shuushuu', type: 'eshuushuu', base: 'https://e-shuushuu.net' },
  { key: 'derpibooru', name: 'Derpibooru', type: 'derpibooru', base: 'https://derpibooru.org' },
];

/* 每个接口类型只显示自己需要的字段，避免 TBIB 里冒出 e621 登录名这种错位 */
const TYPE_FIELDS = {
  gelbooru: ['apiKey', 'userId'],
  danbooru: ['login', 'apiKey'],
  moebooru: [],
  e621: ['login', 'apiKey'],
  zerochan: [],
  eshuushuu: [],
  derpibooru: ['apiKey'],
};

const FIELD_META = {
  apiKey: { label: 'API Key', type: 'password', ph: '例如 17af243f...' },
  userId: { label: 'User ID', type: 'text', ph: '例如 7248018' },
  login: { label: '登录名（用户名，不是邮箱或 User ID）', type: 'text', ph: '站点账号名' },
};

const FALLBACK_TAGS = {
  gelbooru: ['1girl', 'solo', 'long_hair', 'blue_eyes', 'dress', 'swimsuit', 'monochrome', 'landscape', 'cat_ears', 'smile'],
  danbooru: ['1girl', 'solo', 'long_hair', 'blue_eyes', 'original', 'landscape', 'monochrome', 'cat_ears', 'school_uniform', 'smile'],
  moebooru: ['1girl', 'solo', 'long_hair', 'blue_eyes', 'landscape', 'scan', 'monochrome', 'swimsuit', 'animal_ears', 'thighhighs'],
  e621: ['solo', 'canine', 'anthro', 'male', 'female', 'clothing', 'landscape', 'digital_media_(artwork)'],
  zerochan: ['1girl', 'solo', 'long_hair', 'landscape', 'uniform', 'kimono', 'blue_eyes', 'smile'],
  eshuushuu: ['1girl', 'solo', 'long hair', 'blue eyes', 'school uniform', 'landscape', 'smile'],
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
  detailId: '',
  inited: false,
};

const CUSTOM_TYPES = ['gelbooru', 'danbooru', 'moebooru', 'e621', 'derpibooru'];
const customSites = () => (S.cfg.custom || []).map((s) => Object.assign({ custom: true }, s));
const allSites = () => SITES.concat(customSites());
const site = () => allSites().find((s) => s.key === S.cfg.site) || SITES[0];

/* 自定义站点只认这几种接口，地址必须是 http(s) */
function sanitizeCustom(raw) {
  const name = String((raw && raw.name) || '').trim().slice(0, 24);
  const base = String((raw && raw.base) || '').trim().replace(/\/+$/, '');
  if (!name || !/^https?:\/\//i.test(base)) return null;
  const type = CUSTOM_TYPES.indexOf(raw && raw.type) >= 0 ? raw.type : 'gelbooru';
  let key = String((raw && raw.key) || '').trim();
  if (key.indexOf('custom:') !== 0) key = 'custom:' + (key || base.replace(/^https?:\/\//i, '').replace(/[^a-z0-9]+/gi, '-').slice(0, 24));
  return { key: key, name: name, type: type, base: base };
}
/* 每个站点一套独立设置：base / apiKey / userId / login */
const siteCfg = (key) => (S.cfg.sites && S.cfg.sites[key || S.cfg.site]) || {};
const base = () => String(siteCfg().base || site().base || '').replace(/\/+$/, '');
const el = (id) => document.getElementById(id);
const shell = () => document.getElementById('booru-shell');

function joinUrl(root, path) {
  return String(root || '').replace(/\/+$/, '') + '/' + String(path || '').replace(/^\/+/, '');
}

function normalizeCfg(raw) {
  const src = raw || {};
  const next = { site: src.site || 'rule34', rating: src.rating || 'all', sites: Object.assign({}, src.sites || {}), custom: [] };
  const seen = new Set();
  (Array.isArray(src.custom) ? src.custom : []).forEach((one) => {
    const clean = sanitizeCustom(one);
    if (!clean || seen.has(clean.key)) return;
    seen.add(clean.key);
    next.custom.push(clean);
  });
  const known = SITES.concat(next.custom);
  if (!known.some((s) => s.key === next.site)) next.site = 'rule34';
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
  const login = /login=([^&\s]+)/i.exec(text);
  return {
    apiKey: api ? api[1] : (text.indexOf('=') < 0 ? text : ''),
    userId: uid ? uid[1] : '',
    login: login ? login[1] : '',
  };
}

function ratingTag(rating) {
  if (!rating || rating === 'all') return '';
  const type = site().type;
  if (type === 'derpibooru' || type === 'zerochan' || type === 'eshuushuu') return '';
  if (type === 'e621') return 'rating:' + ({ safe: 's', questionable: 'q', explicit: 'e' }[rating] || rating);
  return 'rating:' + rating;
}

function withAuth(params) {
  const type = site().type;
  const key = parseCred(siteCfg().apiKey).apiKey;
  const uid = parseCred(siteCfg().userId).userId || String(siteCfg().userId || '').trim();
  const login = String(siteCfg().login || '').trim();
  if (type === 'gelbooru') {
    if (key) params.set('api_key', key);
    if (uid) params.set('user_id', uid);
  } else if (type === 'danbooru') {
    /* Danbooru 只认 login + api_key，单给 api_key 会被判 401 */
    if (login && key) { params.set('login', login); params.set('api_key', key); }
  } else if (type === 'e621') {
    /* e621 只认成对的 login + api_key；只填登录名不带 key 会被判 401 */
    if (login && key) { params.set('login', login); params.set('api_key', key); }
  } else if (type === 'derpibooru') {
    if (key) params.set('key', key);
  }
  return params;
}

function listUrl(page, tags) {
  const type = site().type;
  const keyword = (tags == null ? S.q : tags) || '';
  const allTags = [ratingTag(S.cfg.rating), keyword].filter(Boolean).join(' ').trim();
  if (type === 'gelbooru') {
    const p = new URLSearchParams({ page: 'dapi', s: 'post', q: 'index', json: '1', limit: String(PAGE_SIZE) });
    if (page > 1) p.set('pid', String(page - 1));
    if (allTags) p.set('tags', allTags);
    return base() + '/index.php?' + withAuth(p).toString();
  }
  if (type === 'danbooru' || type === 'moebooru' || type === 'e621') {
    const p = new URLSearchParams({ limit: String(PAGE_SIZE), page: String(page) });
    if (allTags) p.set('tags', allTags);
    if (type === 'danbooru') return base() + (site().apiPath || '/posts.json') + '?' + withAuth(p).toString();
    if (type === 'moebooru') return base() + '/post.json?' + withAuth(p).toString();
    return base() + '/posts.json?' + withAuth(p).toString();
  }
  if (type === 'zerochan') {
    const tagPath = allTags ? allTags.split(/s+/).map(encodeURIComponent).join('+') : 'all';
    return base() + '/' + tagPath + '?p=' + page;
  }
  if (type === 'eshuushuu') {
    const p = new URLSearchParams({ page: String(page), per_page: String(PAGE_SIZE) });
    if (allTags) p.set('q', allTags);
    return base() + '/api/v1/images?' + p.toString();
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
  let id, file, sample, preview, width, height, tags, rating, score, favorites, created, postUrl;
  if (type === 'gelbooru') {
    id = raw.id || raw.post_id || '';
    /* 新版 Gelbooru 直接给绝对地址；老版（Safebooru / TBIB / HypnoHub）只给 directory + image */
    const dir = String(raw.directory || '').replace(/^\/+|\/+$/g, '');
    const image = String(raw.image || '');
    const hash = String(raw.hash || raw.md5 || '');
    file = raw.file_url || (dir && image ? joinUrl(b, 'images/' + dir + '/' + image) : '');
    const isSample = raw.sample === true || raw.sample === 'true';
    if (raw.sample_url) sample = raw.sample_url;
    else if (isSample && dir && image) sample = joinUrl(b, 'samples/' + dir + '/sample_' + image.replace(/\.[^.]+$/, '.jpg'));
    else sample = file;
    preview = raw.preview_url || (dir && hash ? joinUrl(b, 'thumbnails/' + dir + '/thumbnail_' + hash + '.jpg') : sample);
    width = Number(raw.width) || 0;
    height = Number(raw.height) || 0;
    tags = splitTags(raw.tags);
    rating = raw.rating || '';
    /* 老接口不一定带收藏数：缺字段就记 null，不要一律显示成 0 */
    score = raw.score == null || raw.score === '' ? null : Number(raw.score) || 0;
    favorites = raw.favorite_count == null && raw.fav_count == null
      ? null
      : Number(raw.favorite_count != null ? raw.favorite_count : raw.fav_count) || 0;
    created = raw.created_at || '';
    postUrl = b + '/index.php?page=post&s=view&id=' + encodeURIComponent(id);
  } else if (type === 'danbooru') {
    id = raw.id;
    file = raw.file_url || raw.large_file_url || '';
    sample = raw.large_file_url || raw.sample_url || file;
    preview = raw.preview_file_url || raw.preview_url || '';
    width = Number(raw.image_width || raw.width) || 0;
    height = Number(raw.image_height || raw.height) || 0;
    tags = splitTags(raw.tag_string);
    rating = raw.rating || '';
    score = raw.score == null ? null : Number(raw.score) || 0;
    favorites = raw.fav_count == null ? null : Number(raw.fav_count) || 0;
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
    score = raw.score == null ? null : Number(raw.score) || 0;
    favorites = raw.fav_count == null ? null : Number(raw.fav_count) || 0;
    created = raw.created_at || '';
    postUrl = b + '/post/show/' + id;
  } else if (type === 'e621') {
    /* 2023 之后 e621 系把 file 换成了 files.original / files.preview.jpg，两种都要认 */
    const f = (raw.files && raw.files.original) || raw.file || {};
    const sm = (raw.files && raw.files.sample) || raw.sample || {};
    const pv = (raw.files && raw.files.preview) || raw.preview || {};
    id = raw.id;
    file = f.url || '';
    sample = sm.url || file;
    preview = pv.url || pv.jpg || pv.webp || '';
    width = Number(f.width) || 0;
    height = Number(f.height) || 0;
    const t = raw.tags || {};
    tags = typeof t === 'string' ? splitTags(t) : Object.keys(t).reduce((acc, k) => acc.concat(t[k] || []), []);
    rating = raw.rating || '';
    const scoreVal = raw.score && raw.score.total != null ? raw.score.total : raw.score;
    score = scoreVal == null ? null : Number(scoreVal) || 0;
    favorites = raw.fav_count == null ? null : Number(raw.fav_count) || 0;
    created = raw.created_at || '';
    postUrl = b + '/posts/' + id;
  } else if (type === 'zerochan') {
    id = raw.id;
    file = raw._full || raw._sample || raw._thumb || '';
    sample = raw._sample || raw._thumb || file;
    preview = raw._thumb || sample;
    width = Number(raw.width) || 0;
    height = Number(raw.height) || 0;
    tags = splitTags(raw.tags);
    rating = '';
    score = null;
    favorites = raw.favorite_count == null ? null : Number(raw.favorite_count) || 0;
    created = '';
    postUrl = b + '/' + id;
  } else if (type === 'eshuushuu') {
    id = raw.image_id || raw.id;
    file = raw.url || raw.large_url || raw.medium_url || '';
    sample = raw.medium_url || raw.large_url || raw.url || '';
    preview = raw.thumbnail_url || sample;
    width = Number(raw.width) || 0;
    height = Number(raw.height) || 0;
    tags = (raw.tags || []).map((t) => t.title || t.name || '').filter(Boolean);
    rating = '';
    score = null;
    favorites = raw.favorites == null ? null : Number(raw.favorites) || 0;
    created = raw.date_added || '';
    postUrl = b + '/image/' + id;
  } else {
    id = raw.id;
    file = raw.view_url || raw.image || '';
    sample = raw.view_url || raw.image || '';
    preview = (raw.representations && raw.representations.thumb) || raw.thumb || '';
    width = Number(raw.width) || 0;
    height = Number(raw.height) || 0;
    tags = (raw.tags || []).map((t) => t.name || t);
    rating = raw.safety || '';
    score = raw.score == null ? null : Number(raw.score) || 0;
    favorites = raw.favorites == null ? null : Number(raw.favorites) || 0;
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

/* ---------- Zerochan：HTML 列表 + 浏览器校验 cookie ---------- */
function cookiesFrom(res) {
  const raw = res && res.headers ? res.headers['set-cookie'] : '';
  if (!raw) return '';
  const list = Array.isArray(raw) ? raw : String(raw).split(/,(?=[^;]+=[^;]+)/);
  return list.map((c) => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
}

async function zerochanGet(url) {
  const headers = { Accept: 'text/html,application/xhtml+xml', 'User-Agent': UA, Referer: base() + '/' };
  let jar = '';
  const first = await netRequest(url, { headers: headers, timeout: 30000 });
  let text = await first.text();
  jar = cookiesFrom(first);
  if (/totally-innocent-logo-image|Checking browser/.test(text)) {
    const m = /totally-innocent-logo-image\.svg\?([A-Za-z0-9_-]+)/.exec(text);
    if (m) {
      const ping = await netRequest(base() + '/totally-innocent-logo-image.svg?' + m[1], {
        headers: Object.assign({ Cookie: jar }, headers), timeout: 20000,
      }).catch(() => null);
      const more = cookiesFrom(ping);
      if (more) jar = jar ? jar + '; ' + more : more;
      await new Promise((r) => setTimeout(r, 650));
      const retry = await netRequest(url, { headers: Object.assign({ Cookie: jar }, headers), timeout: 30000 });
      text = await retry.text();
    }
  }
  return text;
}

function parseZerochan(html) {
  const out = [];
  const blocks = html.split(/<li[^>]*data-id="/i).slice(1);
  blocks.forEach((chunk) => {
    const idm = /^(\d+)/.exec(chunk);
    if (!idm) return;
    const id = idm[1];
    const thumbM = /data-src="([^"]+)"/i.exec(chunk);
    if (!thumbM) return;
    const thumb = thumbM[1];
    const fullM = /https:\/\/static\.zerochan\.net\/[^"'\s]+\.full\.\d+\.(?:jpg|jpeg|png|webp)/i.exec(chunk);
    const dim = /title="(\d+)&#10005;(\d+)/i.exec(chunk);
    const fav = /class="fav"[\s\S]{0,120}?<b[^>]*>(\d+)<\/b>/i.exec(chunk);
    const alt = /alt="([^"]*)"/i.exec(chunk);
    out.push({
      id: id,
      width: dim ? Number(dim[1]) : 0,
      height: dim ? Number(dim[2]) : 0,
      tags: alt ? alt[1].replace(/&#?\w+;/g, ' ') : '',
      favorite_count: fav ? Number(fav[1]) : null,
      _thumb: thumb,
      _sample: thumb.replace('/240/', '/600/'),
      _full: fullM ? fullM[0] : '',
    });
  });
  return out;
}

async function fetchZerochanPosts() {
  const html = await zerochanGet(listUrl(S.page));
  if (/totally-innocent-logo-image|Checking browser/.test(html)) {
    const err = new Error('zerochan challenge');
    err.status = 403;
    throw err;
  }
  const rows = parseZerochan(html);
  S.hasMore = rows.length >= 10;
  return rows.map(normalize).filter((it) => it.id && (it.preview || it.file));
}

async function fetchPosts() {
  if (site().type === 'zerochan') return fetchZerochanPosts();
  const res = await netRequest(listUrl(S.page), {
    headers: { Accept: 'application/json', 'User-Agent': UA, Referer: base() + '/' },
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
    else if (typeof data === 'string') { const e = new Error(data); e.status = /auth/i.test(data) ? 401 : 400; throw e; }
    else if (Array.isArray(data.post)) rows = data.post;
    else if (Array.isArray(data.posts)) rows = data.posts;
    else if (Array.isArray(data.images)) rows = data.images;
  } catch (e) {
    if (e && e.status) throw e;
    const xml = parseXmlPosts(text);
    if (xml) rows = xml;
    else throw new Error('接口没有返回可用数据');
  }
  const items = rows.map(normalize).filter((it) => it.id && (it.preview || it.sample || it.file));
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
    + '<label class="bo-field"><span>站点</span><select id="bo-site">' + allSites().map((s) => '<option value="' + s.key + '">' + esc(s.name) + '</option>').join('') + '</select></label>'
    + '<p class="bo-note" id="bo-mode-hint"></p>'
    + '<div id="bo-fields"></div>'
    + '<label class="bo-field"><span>接口地址（留空用默认）</span><input id="bo-base" type="url" spellcheck="false" placeholder="https://" /></label>'
    + '<div class="bo-custom">'
    + '<div class="bo-custom-head"><span>自定义 Booru</span><button type="button" data-act="custom-add">＋ 添加</button></div>'
    + '<div id="bo-custom-list"></div>'
    + '<div id="bo-custom-form" hidden>'
    + '<label class="bo-field"><span>名称</span><input id="bo-c-name" type="text" spellcheck="false" placeholder="例如 My Booru" /></label>'
    + '<label class="bo-field"><span>接口类型</span><select id="bo-c-type">' + CUSTOM_TYPES.map((t) => '<option value="' + t + '">' + t + '</option>').join('') + '</select></label>'
    + '<label class="bo-field"><span>接口地址</span><input id="bo-c-base" type="url" spellcheck="false" placeholder="https://" /></label>'
    + '<div class="bo-sheet-acts"><button class="bo-btn is-primary" type="button" data-act="custom-save">保存并切换</button><button class="bo-btn" type="button" data-act="custom-cancel">取消</button></div>'
    + '</div></div>'
    + '<p class="bo-note">每个站点的设置彼此独立，切换站点会立刻换成它自己的填写内容。</p>'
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
  box.innerHTML = allSites().map((s) => '<button type="button" data-site="' + s.key + '" class="' + (s.key === S.cfg.site ? 'is-on' : '') + '">' + esc(s.name) + '</button>').join('');
}

function paintRating() {
  const box = el('bo-rating');
  if (!box) return;
  box.querySelectorAll('[data-rating]').forEach((b) => b.classList.toggle('is-on', b.dataset.rating === S.cfg.rating));
}

function paintTags() {
  const box = el('bo-hot');
  if (!box) return;
  const tags = FALLBACK_TAGS[site().type] || [];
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

/* ---------- 图片：带 Referer，Gelbooru 的图床再换备用域名重试 ---------- */
function imgHeaders() {
  return {
    'User-Agent': UA,
    'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Referer': base() + '/',
  };
}

/* 视频条目：别用图片的 Accept，有些图床会按 Accept 回错东西 */
function videoHeaders() {
  return {
    'User-Agent': UA,
    'Accept': 'video/mp4,video/webm,video/*;q=0.9,*/*;q=0.8',
    'Referer': base() + '/',
  };
}

function imgCandidates(url) {
  const src = String(url || '');
  if (!/^https?:\/\/img\d*\.gelbooru\.com\//i.test(src)) return [src];
  const out = [src];
  ['img4', 'img2', 'img1', 'img3'].forEach((h) => {
    const v = src.replace(/^https?:\/\/img\d*\.gelbooru\.com\//i, 'https://' + h + '.gelbooru.com/');
    if (out.indexOf(v) < 0) out.push(v);
  });
  return out;
}

/* Booru 自己的图片地址生命周期：
   还在画面上用的地址一律不回收——之前每次重载列表都整批 revoke，
   详情 / 阅读器里回来后封面就全变成损坏图片。 */
const liveUrls = new Set();
function usedImgUrls() {
  const used = new Set();
  document.querySelectorAll('img[src^="blob:"]').forEach((img) => used.add(img.src));
  return used;
}
function releaseImgURLs() {
  const used = usedImgUrls();
  liveUrls.forEach((u) => {
    if (used.has(u)) return;
    try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ }
    liveUrls.delete(u);
  });
}

async function fetchBlobURL(url) {
  const res = await netRequest(url, { headers: imgHeaders(), timeout: 45000 });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const type = String((res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '').toLowerCase();
  /* 站点限流 / 防盗链时会回一个 200 的错误页，直接当图用就会变成「损坏图片」 */
  if (type && !type.startsWith('image/')) throw new Error('not an image: ' + type);
  const obj = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: type || 'image/jpeg' }));
  liveUrls.add(obj);
  return obj;
}

/* 真能解出来才算数：内容不对就不要挂到 <img> 上 */
function decodes(url) {
  return new Promise((resolve) => {
    const probe = new Image();
    probe.onload = () => resolve(probe.naturalWidth > 0);
    probe.onerror = () => resolve(false);
    probe.src = url;
  });
}

async function usableBlobURL(url) {
  const obj = await fetchBlobURL(url);
  if (await decodes(obj)) return obj;
  try { URL.revokeObjectURL(obj); } catch (e) { /* 忽略 */ }
  liveUrls.delete(obj);
  throw new Error('图片解不出来');
}

const imgJobs = new WeakMap();
const imgIO = (typeof IntersectionObserver === 'function')
  ? new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      imgIO.unobserve(entry.target);
      runImgJob(entry.target);
    });
  }, { rootMargin: '900px 0px' })
  : null;

async function runImgJob(img) {
  const job = imgJobs.get(img);
  if (!job) return;
  let shown = false;
  /* 地址被回收过就自动重取一次，别让封面一直坏着 */
  img.onerror = () => {
    const tries = Number(img.dataset.retried) || 0;
    if (tries >= 2 || !img.isConnected) return;
    img.dataset.retried = String(tries + 1);
    img.classList.remove('is-loaded', 'is-failed');
    runImgJob(img);
  };
  const list = imgCandidates(job.src);
  for (let i = 0; i < list.length; i += 1) {
    try {
      const url = await usableBlobURL(list[i]);
      if (!img.isConnected) return;
      img.src = url;
      img.classList.add('is-loaded');
      shown = true;
      break;
    } catch (e) { /* 换下一个域名 */ }
  }
  if (!shown) { img.removeAttribute('src'); img.classList.add('is-failed'); return; }
  /* 缩略图先出来，再把 sample 换上：网格不再糊成一片 */
  if (!job.hi || job.hi === job.src) return;
  const his = imgCandidates(job.hi);
  for (let i = 0; i < his.length; i += 1) {
    try {
      const hiUrl = await usableBlobURL(his[i]);
      if (img.isConnected) img.src = hiUrl;
      return;
    } catch (e) { /* 忽略，保留缩略图 */ }
  }
}

function lazyImg(img, src, key, hi) {
  if (!img || !src) return;
  imgJobs.set(img, { src: src, key: key, hi: hi || '' });
  if (imgIO) imgIO.observe(img);
  else runImgJob(img);
}

/* 接口没给的数字不硬凑成 0：有收藏才显示爱心，有分数才显示星星 */
function metaLine(item) {
  const parts = [];
  if (item.favorites != null) parts.push('♥ ' + fmtNum(item.favorites));
  if (item.score != null) parts.push('★ ' + fmtNum(item.score));
  if (!parts.length) return esc(item.rating || '');
  return parts.join(' · ');
}

function cardHtml(item) {
  const r18 = item.rating === 'e' || item.rating === 'explicit';
  return '<article class="bo-card" data-id="' + item.id + '" tabindex="0">'
    + '<span class="bo-thumb"><img alt="" />'
    + '<span class="bo-badge' + (r18 ? ' is-r18' : '') + '">' + (item.video ? 'VIDEO' : (r18 ? 'R-18' : esc(item.rating || 'ALL'))) + '</span>'
    + '</span>'
    + '<div class="bo-meta"><b>' + esc((item.tags[0] || '#') + (item.tags[1] ? ' ' + item.tags[1] : '')) + '</b>'
    + '<span>' + metaLine(item) + '</span></div>'
    + '</article>';
}

async function loadList() {
  const box = el('bo-results');
  if (!box) return;
  releaseImgURLs();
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
    const imgs = box.querySelectorAll('.bo-card img');
    S.items.forEach((item, i) => {
      /* 先用缩略图占位，随后自动升级到 sample；长图更是需要 sample 才不糊 */
      lazyImg(imgs[i], item.preview || item.sample || item.file, 'b:' + item.site + ':' + item.id, item.sample || item.file);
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
  const s = site();
  const what = s.type === 'gelbooru'
    ? '这个站点需要成对的 API Key 与 User ID（Gelbooru / Rule34 必填；Safebooru、TBIB、HypnoHub 一般可匿名）'
    : (s.type === 'danbooru' ? 'Danbooru 系需要登录名 + API Key（User ID 不参与鉴权）'
      : (s.type === 'e621' ? 'e621 系需要登录名 + API Key 才能看受限内容，匿名只能看公开内容'
        : '这个站点一般无需凭据，可能是临时抽风或被限流'));
  if (s.type === 'zerochan' && /challenge|403/i.test(raw)) {
    return 'Zerochan 的浏览器校验没通过：稍后再点一次，或换一个站点。';
  }
  if (/\b(401|403)\b/.test(raw) || /forbidden|unauthor|missing authentication/i.test(raw)) {
    return s.name + ' 拒绝访问：' + what + '。';
  }
  if (/\b404\b/.test(raw)) return s.name + ' 的接口地址不对（404）：检查站点设置里的接口地址，或换个站点。';
  if (/timeout|aborted|network|failed to fetch/i.test(raw)) return '请求超时或连接失败：检查网络与站点可达性。';
  return raw || '加载失败';
}

function openReaderFor(item) {
  const src = [item.file || item.sample].filter(Boolean);
  if (!src.length) { toast('这张没有可读的原图'); return; }
  /* 世纪长图：直接进纵向滚动 + 适宽，按宽度铺满，一路往下看 */
  const tall = !!(item.width && item.height && item.height / item.width > 2.2);
  openRemoteReader({
    id: 'booru:' + item.site + ':' + item.id,
    title: site().name + ' #' + item.id,
    author: site().name,
    images: src,
    headers: imgHeaders(),
    start: 0,
    mode: tall ? 'vertical' : '',
    fit: tall ? 'width' : '',
    lockMode: tall,
  });
}

/* 桌面端走流式通道，边下边报进度；手机端整包下载，只在拿到后报一次 */
function fetchBlob(url, headers, onProgress, onAbort) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let got = 0;
    let total = 0;
    let ctype = '';
    const handle = streamDownload(url, { headers: headers, timeout: 180000 }, {
      onHead: (head) => {
        const h = head || {};
        ctype = h['content-type'] || h['Content-Type'] || '';
        total = Number(h['content-length'] || h['Content-Length'] || 0);
        onProgress(0, total);
      },
      onData: (chunk) => { parts.push(chunk); got += chunk.length; onProgress(got, total); },
      onEnd: () => resolve(new Blob(parts, { type: ctype || 'application/octet-stream' })),
      onError: (msg) => reject(new Error(String(msg || '下载失败'))),
    });
    if (handle) { onAbort(() => handle.abort()); return; }
    netRequest(url, { headers: headers, timeout: 180000 }).then(async (res) => {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const type = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || 'application/octet-stream';
      const buf = await res.arrayBuffer();
      onProgress(buf.byteLength, buf.byteLength);
      resolve(new Blob([buf], { type: type }));
    }).catch(reject);
  });
}

async function openDetail(id) {
  const item = S.items.find((it) => it.id === String(id));
  if (!item) return;
  const modal = el('bo-detail');
  const card = el('bo-detail-card');
  if (!modal || !card) return;
  S.detailId = item.id;
  const tall = !!(item.width && item.height && item.height / item.width > 2.0);
  modal.hidden = false;
  card.innerHTML = '<button class="bo-modal-close" type="button" data-act="detail-close">' + ICO.close + '</button>'
    + '<div class="bo-detail"><div class="bo-detail-media" data-act="read" title="点击用阅读器阅读">' + spinner() + '</div>'
    + '<div class="bo-detail-side"><h3>#' + esc(item.id) + '</h3>'
    + '<div class="bo-detail-tags">' + item.tags.slice(0, 40).map((t) => '<span>' + esc(t) + '</span>').join('') + '</div>'
    + (tall ? '<p class="bo-note">这是一张长图，预览只显示缩略图；点「用阅读器阅读」可整幅滚动查看。</p>' : '')
    + '<div class="bo-detail-acts"><button class="bo-btn is-primary" type="button" data-act="read">用阅读器阅读</button>'
    + '<button class="bo-btn" type="button" data-act="save">保存到隐私书架</button></div>'
    + '</div></div>';
  const media = card.querySelector('.bo-detail-media');
  try {
    if (item.video) {
      const blob = await fetchBlob(item.file, videoHeaders(), () => {}, () => {});
      const url = URL.createObjectURL(blob);
      media.innerHTML = '';
      /* 弹窗里的预览也用自制播放器：原生控件的缓冲转圈和样式各端都不一样 */
      media.appendChild(createVideoPlayer({ src: url, autoplay: true, loop: true, muted: true }).el);
    } else {
      media.innerHTML = '<img alt="" />';
      /* 弹窗里只用缩略图 / sample，原图交给阅读器：世纪长图不会把弹窗拉成几万像素 */
      await new Promise((resolve) => {
        const img = media.querySelector('img');
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
        lazyImg(img, item.sample || item.preview || item.file, 'b:d:' + item.site + ':' + item.id);
      });
    }
  } catch (err) {
    media.innerHTML = '<div class="bo-empty"><b>图片加载失败</b></div>';
  }
}

/* ---------- 保存到隐私书架：模块级任务 + 右下角浮条（关弹窗 / 切页都还在） ---------- */
const saveTask = { state: 'idle', title: '', got: 0, total: 0, error: '', seq: 0, abort: null };
let saveLeaveTimer = 0;
let saveHideTimer = 0;

const saveRunning = () => saveTask.state === 'downloading' || saveTask.state === 'writing';

function saveFloat() {
  let box = document.getElementById('bo-dl-float');
  if (box) return box;
  box = document.createElement('div');
  box.id = 'bo-dl-float';
  box.className = 'bo-dl-float';
  box.hidden = true;
  box.addEventListener('click', (e) => {
    const hit = e.target.closest('[data-bo-dl]');
    if (!hit) return;
    if (hit.dataset.boDl === 'cancel') cancelSave();
    else if (hit.dataset.boDl === 'close') resetSave();
  });
  document.body.appendChild(box);
  return box;
}

function saveStateText() {
  if (saveTask.state === 'done') return '已保存到隐私书架';
  if (saveTask.state === 'error') return saveTask.error || '保存失败';
  if (saveTask.state === 'writing') return '写入书架…';
  if (saveTask.total > 0) {
    const pct = Math.min(100, Math.round((saveTask.got / saveTask.total) * 100));
    return '下载中 ' + (saveTask.got / 1048576).toFixed(1) + ' / ' + (saveTask.total / 1048576).toFixed(1) + ' MB · ' + pct + '%';
  }
  return saveTask.got > 0 ? '下载中 ' + (saveTask.got / 1048576).toFixed(1) + ' MB' : '正在下载…';
}

function paintSave() {
  const box = saveFloat();
  const btn = document.querySelector('#bo-detail [data-act="save"]');
  if (btn) {
    btn.disabled = saveRunning() || saveTask.state === 'done';
    btn.textContent = saveTask.state === 'done' ? '✓ 已存到隐私书架' : (saveRunning() ? '保存中…' : '保存到隐私书架');
  }
  if (saveTask.state === 'idle') { box.hidden = true; return; }
  box.hidden = false;
  box.dataset.state = saveTask.state;
  const pct = saveTask.total > 0 ? Math.min(100, Math.round((saveTask.got / saveTask.total) * 100)) : 0;
  box.innerHTML =
    '<div class="bo-dl-head"><b>' + esc(saveTask.title || 'Booru') + '</b>'
    + (saveRunning()
      ? '<button class="bo-dl-x" type="button" data-bo-dl="cancel">取消</button>'
      : '<button class="bo-dl-x" type="button" data-bo-dl="close" aria-label="关闭">✕</button>')
    + '</div>'
    + '<div class="bo-dl-state">' + esc(saveStateText()) + '</div>'
    + (saveTask.state === 'done' ? ''
      : '<div class="bo-dl-bar' + (saveTask.total > 0 ? '' : ' is-indeterminate') + '"><i style="width:' + pct + '%"></i></div>');
}

/* 存完先停一下，再整条向右滑出去 */
function leaveSave() {
  const box = saveFloat();
  clearTimeout(saveLeaveTimer);
  clearTimeout(saveHideTimer);
  saveLeaveTimer = setTimeout(() => {
    box.classList.add('is-leaving');
    saveHideTimer = setTimeout(resetSave, 460);
  }, 1500);
}

function resetSave() {
  clearTimeout(saveLeaveTimer);
  clearTimeout(saveHideTimer);
  saveTask.state = 'idle';
  saveTask.got = 0;
  saveTask.total = 0;
  saveTask.error = '';
  saveTask.abort = null;
  const box = document.getElementById('bo-dl-float');
  if (box) box.classList.remove('is-leaving');
  paintSave();
}

function cancelSave() {
  if (!saveRunning()) return;
  saveTask.seq += 1;
  if (saveTask.abort) { try { saveTask.abort(); } catch (e) { /* 忽略 */ } }
  saveTask.state = 'error';
  saveTask.error = '已取消';
  paintSave();
  toast('已取消保存', 1800);
}

function saveItem() {
  const item = S.items.find((it) => it.id === String(S.detailId));
  if (!item) return;
  if (saveRunning()) { toast('还有一个内容在保存，先等它完成或取消', 2200); return; }
  const seq = (saveTask.seq += 1);
  const alive = () => saveTask.seq === seq;
  saveTask.state = 'downloading';
  saveTask.title = site().name + ' #' + item.id;
  saveTask.got = 0;
  saveTask.total = 0;
  saveTask.error = '';
  saveTask.abort = null;
  paintSave();
  toast('正在保存到隐私书架…', 1600);
  const isVideo = !!item.video || /\.(mp4|webm|m4v|mov)(\?|$)/i.test(String(item.file || ''));
  (async () => {
    try {
      /* 书架只收 Blob：先把原文件取回来，再写进隐私书架 */
      const main = await fetchBlob(item.file || item.sample, isVideo ? videoHeaders() : imgHeaders(),
        (got, total) => { if (!alive()) return; saveTask.got = got; saveTask.total = total; paintSave(); },
        (fn) => { if (alive()) saveTask.abort = fn; });
      if (!alive()) return;
      saveTask.state = 'writing';
      paintSave();
      /* 视频条目：封面得用缩略图，直接拿视频当封面书架里会是一片空白 */
      let cover = main;
      let stored = main;
      if (isVideo) {
        const mime = await sniffVideoMime(main);
        if (mime && !/^video\//i.test(String(main.type || ''))) stored = new Blob([main], { type: mime });
        const thumb = item.preview || item.sample;
        cover = thumb ? await fetchBlob(thumb, imgHeaders(), () => {}, () => {}).catch(() => null) : null;
      }
      if (!alive()) return;
      await importRemoteComic({
        title: 'Booru #' + item.id,
        author: site().name,
        tags: item.tags.slice(0, 12),
        desc: '来源：' + site().name,
        images: [stored],
        cover: cover || null,
      });
      if (!alive()) return;
      setLibrarySpace('private');
      invalidateLibraryCache();
      await refresh();
      if (!alive()) return;
      saveTask.state = 'done';
      paintSave();
      leaveSave();
      toast('已保存到隐私书架', 2200);
    } catch (err) {
      if (!alive()) return;
      saveTask.state = 'error';
      saveTask.error = errText(err);
      paintSave();
      toast(errText(err), 2600);
    }
  })();
}

/* ---------- 站点设置：字段随站点类型走，每个站点各存一份 ---------- */
function siteNote(s) {
  if (s.type === 'gelbooru') return 'Gelbooru 系接口：填 API Key 与 User ID。Gelbooru / Rule34 必填，Safebooru / TBIB / HypnoHub 可匿名。';
  if (s.type === 'danbooru') return 'Danbooru 系接口：登录名 + API Key（User ID 不参与鉴权）。不填也能匿名看公开内容。';
  if (s.type === 'moebooru') return 'Moebooru 接口（/post.json），无需任何凭据，直接浏览。';
  if (s.type === 'zerochan') return 'Zerochan：直接抓列表页，首次会遇到浏览器校验，会自动重试一次；仍失败就稍后再试。';
  if (s.type === 'eshuushuu') return 'E-Shuushuu：公开 JSON 接口，无需凭据，直接浏览。';
  if (s.type === 'e621') return 'e621 系接口：匿名可看公开内容；登录名 + API Key 用于受限内容。';
  return 'Derpibooru 接口：可匿名浏览，API Key 可选。';
}

function fieldsOf(s) {
  return s.fields || TYPE_FIELDS[s.type] || [];
}

function fillConfig(key) {
  const target = key || S.cfg.site;
  const s = allSites().find((x) => x.key === target) || SITES[0];
  const own = S.cfg.sites[target] || {};
  const siteEl = el('bo-site');
  if (siteEl) {
    siteEl.innerHTML = allSites().map((x) => '<option value="' + x.key + '">' + esc(x.name) + '</option>').join('');
    siteEl.value = s.key;
  }
  const box = el('bo-fields');
  if (box) {
    box.innerHTML = fieldsOf(s).map((k) => {
      const m = FIELD_META[k] || { label: k, type: 'text', ph: '' };
      return '<label class="bo-field"><span>' + esc(m.label) + '</span><input id="bo-f-' + k + '" type="' + m.type + '" spellcheck="false" autocomplete="off" placeholder="' + esc(m.ph || '') + '" /></label>';
    }).join('');
    fieldsOf(s).forEach((k) => {
      const input = el('bo-f-' + k);
      if (input) input.value = own[k] || '';
    });
  }
  const baseEl = el('bo-base');
  if (baseEl) baseEl.value = own.base || '';
  const hint = el('bo-mode-hint');
  if (hint) hint.textContent = s.name + ' · ' + siteNote(s);
}

async function saveConfig() {
  const siteEl = el('bo-site');
  const baseEl = el('bo-base');
  const nextSite = siteEl ? siteEl.value : S.cfg.site;
  const s = allSites().find((x) => x.key === nextSite) || SITES[0];
  const rawBase = ((baseEl && baseEl.value) || '').trim().replace(/\/+$/, '');
  if (rawBase && !/^https?:\/\//i.test(rawBase)) { toast('接口地址要以 http:// 或 https:// 开头'); return; }
  const keyInput = el('bo-f-apiKey');
  const uidInput = el('bo-f-userId');
  const loginInput = el('bo-f-login');
  const cred = parseCred(keyInput ? keyInput.value : '');
  const uidRaw = String((uidInput && uidInput.value) || '').trim();
  const uidFromField = /user_id=([^&\s]+)/i.exec(uidRaw);
  const sites = Object.assign({}, S.cfg.sites);
  sites[nextSite] = {
    base: rawBase,
    apiKey: cred.apiKey,
    userId: cred.userId || (uidFromField ? uidFromField[1] : uidRaw),
    login: (loginInput ? loginInput.value : '').trim() || cred.login,
  };
  S.cfg = normalizeCfg({ site: nextSite, rating: S.cfg.rating, sites: sites });
  try { await setKV(CFG_KEY, S.cfg); } catch (e) { /* 存不下也继续 */ }
  closeSheet();
  S.page = 1;
  S.q = '';
  const qEl = el('bo-q');
  if (qEl) qEl.value = '';
  paintSites();
  paintRating();
  paintTags();
  const sub = el('bo-sub');
  if (sub) sub.textContent = s.name + ' · 多站点图片库';
  toast('已切换到 ' + s.name, 1600);
  loadList();
}

/* ---------- 自定义 Booru ---------- */
function paintCustom() {
  const box = el('bo-custom-list');
  if (!box) return;
  const list = customSites();
  box.innerHTML = list.length
    ? list.map((s) => '<div class="bo-custom-item' + (s.key === S.cfg.site ? ' is-on' : '') + '">'
      + '<button class="bo-custom-pick" type="button" data-act="custom-pick" data-key="' + esc(s.key) + '"><b>' + esc(s.name) + '</b><i>' + esc(s.type) + ' · ' + esc(s.base) + '</i></button>'
      + '<button class="bo-custom-del" type="button" data-act="custom-del" data-key="' + esc(s.key) + '" aria-label="删除">' + ICO.close + '</button>'
      + '</div>').join('')
    : '<p class="bo-note">还没有自定义站点。填名称、接口类型和地址就能加一个。</p>';
}

function saveCustomSite() {
  const nameEl = el('bo-c-name');
  const typeEl = el('bo-c-type');
  const baseEl = el('bo-c-base');
  const name = ((nameEl && nameEl.value) || '').trim();
  let base = ((baseEl && baseEl.value) || '').trim();
  while (base.endsWith('/')) base = base.slice(0, -1);
  if (!name) { toast('先给站点起个名字'); return; }
  if (base.indexOf('http://') !== 0 && base.indexOf('https://') !== 0) { toast('接口地址要以 http:// 或 https:// 开头'); return; }
  let key = 'custom:' + base.replace('https://', '').replace('http://', '').replace(/[^a-z0-9]+/gi, '-').replace(/-+$/, '').toLowerCase().slice(0, 28);
  if (customSites().some((s) => s.key === key)) key += '-' + Date.now().toString(36).slice(-4);
  const type = CUSTOM_TYPES.indexOf(typeEl && typeEl.value) >= 0 ? typeEl.value : 'gelbooru';
  S.cfg.custom = (S.cfg.custom || []).concat([{ key: key, name: name, type: type, base: base }]);
  S.cfg.site = key;
  setKV(CFG_KEY, S.cfg).catch(() => {});
  const form = el('bo-custom-form');
  if (form) form.hidden = true;
  paintSites();
  paintCustom();
  fillConfig(key);
  toast('已添加 ' + name, 1800);
}

function removeCustomSite(key) {
  S.cfg.custom = (S.cfg.custom || []).filter((s) => s.key !== key);
  const sites = Object.assign({}, S.cfg.sites);
  delete sites[key];
  S.cfg.sites = sites;
  if (S.cfg.site === key) S.cfg.site = 'rule34';
  setKV(CFG_KEY, S.cfg).catch(() => {});
  paintSites();
  paintCustom();
  fillConfig(S.cfg.site);
  S.page = 1;
  toast('已删除自定义站点', 1600);
  loadList();
}

function openSheet() {
  fillConfig(S.cfg.site);
  paintCustom();
  const form = el('bo-custom-form');
  if (form) form.hidden = true;
  const s = el('bo-sheet');
  if (s) s.hidden = false;
}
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
      const sub = el('bo-sub'); if (sub) sub.textContent = site().name + ' · 多站点图片库';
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
    if (card) { openDetail(card.dataset.id); return; }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const name = act.dataset.act;
    if (name === 'settings') openSheet();
    else if (name === 'sheet-close') closeSheet();
    else if (name === 'cfg-save') saveConfig();
    else if (name === 'custom-add') {
      const form = el('bo-custom-form');
      if (form) form.hidden = false;
      const n = el('bo-c-name'); if (n) { n.value = ''; n.focus(); }
      const b = el('bo-c-base'); if (b) b.value = '';
      const t = el('bo-c-type'); if (t) t.value = 'gelbooru';
    }
    else if (name === 'custom-cancel') { const form = el('bo-custom-form'); if (form) form.hidden = true; }
    else if (name === 'custom-save') saveCustomSite();
    else if (name === 'custom-pick') { fillConfig(act.dataset.key); paintCustom(); }
    else if (name === 'custom-del') removeCustomSite(act.dataset.key);
    else if (name === 'retry') loadList();
    else if (name === 'detail-close') { const m = el('bo-detail'); if (m) m.hidden = true; }
    else if (name === 'save') saveItem(act);
    else if (name === 'read') {
      const item = S.items.find((it) => it.id === String(S.detailId));
      if (item) {
        /* 进阅读器前把书籍弹窗收起来，读的时候不再压着一层 */
        const m = el('bo-detail');
        if (m) m.hidden = true;
        openReaderFor(item);
      }
    }
  });
  const siteSel = el('bo-site');
  if (siteSel) siteSel.addEventListener('change', () => fillConfig(siteSel.value));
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
  renderShell();
  bindShell();
  bindSearchHistory(el('bo-q'), 'booru', (q) => {
    S.q = String(q || '').trim();
    S.page = 1;
    loadList();
  });
  const sub = el('bo-sub');
  if (sub) sub.textContent = site().name + ' · 多站点图片库';
  /* 从详情 / 阅读器回来时，把已经坏掉的封面重取一遍 */
  window.addEventListener('manbox:view', (e) => {
    if (!e.detail || e.detail.view !== 'booru') return;
    const box = el('bo-results');
    if (!box) return;
    box.querySelectorAll('.bo-card img').forEach((img) => {
      if (img.complete && img.naturalWidth === 0 && imgJobs.has(img)) {
        img.dataset.retried = '';
        runImgJob(img);
      }
    });
  });
  loadList();
}
