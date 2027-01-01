/* 书架：导入、书封/书脊视图、详情与元数据编辑 */
import {
  $, $$, esc, toast, busyStart, busyProgress, busyEnd,
  fmtNum, fmtDate, fmtBytes, debounce, setSelector, selectorValue, clamp, naturalCompare,
  confirmDialog, blobToDataURL,
} from './ui.js';
import {
  listComics, listPrivateComics, listAllComics, getComic, putComic, deleteComic, putPage, getPage,
  usage, getKV, setKV,
} from './db.js';
import { readZipImages } from './zip.js';
import { demoComics } from './demo.js';
import { openReader, isReaderOpen } from './reader.js';
import { prefs, savePrefs } from './prefs.js';
import { parseAlbumFile } from './album.js';
import { makeCover, rebuildCover } from './cover.js';
import { sniffVideoMime } from './vplayer.js';
import { t, tf } from './i18n.js';
import { displayTitle, ensureTitles, loadTitleCache, isTitlePending } from './titles.js';

let comics = [];
let filtered = [];
let groups = [];
let view = 'grid';
// 书封 / 书脊各自的当前页，切换浏览设置或重新筛选时回到第一页
let coverPage = 1;
let spinePage = 1;
let librarySpace = 'main';
let selectMode = false;
let privatePicker = false;
const selectedGroups = new Set();

export function setLibrarySpace(space) {
  librarySpace = space === 'private' ? 'private' : 'main';
  selectMode = false;
  privatePicker = false;
  selectedGroups.clear();
  document.body.classList.toggle('privacy-space', librarySpace === 'private');
}

export function getLibrarySpace() {
  return librarySpace;
}

/* 两个书架各自留一份内存快照。隐私空间来回切换时不再把两百多本漫画
   （连同封面 Blob）重新从 IndexedDB 读一遍，切换是即时的。 */
const spaceCache = new Map();

async function loadSpaceComics() {
  const space = librarySpace;
  const list = space === 'private' ? await listPrivateComics() : await listComics();
  spaceCache.set(space, list);
  return list;
}

export function invalidateLibraryCache() {
  spaceCache.clear();
}
/* 封面 URL 缓存：同一本书只要封面没变就一直复用。
   以前每次重排都先 revoke 再新建，iOS 的 WKWebView 会把正在显示的图直接清空，
   于是从阅读器退回书架时封面会变成空白。 */
const coverCache = new Map();
let liveCovers = new Set();
let detailCoverURL = null;
let currentDetailId = null;
let closeTimer = 0;
let dragDepth = 0;

function resetDragState() {
  dragDepth = 0;
  document.body.classList.remove('is-dragging');
}
let editTags = [];

/* 封面 data URL 还没转好时先放一张透明像素，避免 <img> 没有 src 而闪一下破图 */
export const BLANK_IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const continueLimit = 8;
const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

function isWebPage(file) {
  return /\.(html?|xhtml)$/i.test(file.name || '') || /text\/html/i.test(file.type || '');
}

/* ---------- 工具 ---------- */
/* 站点编号：标题里的 (C-97) / （C-97） / [C-97]，标题或标签里单独出现的 C-97，都直接过滤掉 */
const SITE_ID_IN_TITLE = /[（(\[【]\s*[cC]\s*[-_ ]?\s*\d+\s*[）)\]】]/g;
const SITE_ID_TAIL = /\s*[cC]\s*-\s*\d+\s*$/;
const SITE_ID_TAG = /^[cC]\s*[-_ ]?\s*\d+$/;
const SITE_ID_STANDALONE = /(^|[\s()[\]（）【】,，/|·_+])[cC]\s*-\s*\d+(?=$|[\s()[\]（）【】,，/|·_+])/g;
/* 书名括号里带「汉化 / 翻译 / 机翻」的整段去掉，例如（某某汉化）、【机翻】 */
const VOLUNTEER_BRACKET = /[（(【[][^）)】\]]{0,60}?(?:汉化|翻译|机翻)[^）)】\]]{0,60}?[）)】\]]/g;

function stripSiteId(text) {
  return String(text || '')
    .replace(SITE_ID_IN_TITLE, ' ')
    .replace(SITE_ID_TAIL, '')
    .replace(SITE_ID_STANDALONE, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* 书名清洗：先去掉汉化 / 机翻括号，再处理站点编号 */
function stripTitleNoise(text) {
  return stripSiteId(String(text || '').replace(VOLUNTEER_BRACKET, ' '));
}

function isSiteIdTag(tag) {
  return SITE_ID_TAG.test(String(tag || '').trim());
}

function cleanTags(list) {
  const out = [];
  (list || []).forEach((raw) => {
    const tag = stripSiteId(String(raw || '')).trim();
    if (!tag || isSiteIdTag(tag) || out.includes(tag)) return;
    out.push(tag);
  });
  return out;
}

/* 旧数据里可能带着站点编号或汉化组括号，读到就顺手清掉并写回 */
function sanitizeComic(c) {
  if (!c) return false;
  let changed = false;
  const title = stripTitleNoise(c.title || '');
  if (title && title !== c.title) { c.title = title; changed = true; }
  const tags = cleanTags(c.tags);
  if (tags.length !== (c.tags || []).length || tags.some((tag, i) => tag !== c.tags[i])) {
    c.tags = tags;
    changed = true;
  }
  return changed;
}

function cleanTitle(name) {
  const raw = String(name)
    .replace(/\.(zip|cbz)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s*-\s*副本$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  // 文件名里的 [汉化组] / [作者] 自动去掉，【】保持不变
  const stripped = raw.replace(/\[[^\]]*\]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return stripTitleNoise(stripped || raw) || stripped || raw;
}

/* 书架上显示的名字：隐私模式可以换成序列号 */
function bookTitle(c, index = 0) {
  if (prefs().serialAsTitle) {
    const s = String(c.serial || '').trim();
    return s || String(index + 1).padStart(2, '0');
  }
  return displayTitle(c.title, t('common.untitled'));
}

/* ---------- 多卷漫画 ---------- */
function volumeNoOf(c) {
  return Number(c.volumeNo) || 1;
}

function seriesTitleOf(rep) {
  return displayTitle(rep.seriesTitle || rep.title, t('common.untitled'));
}

/* 书架上按系列分组：同一 seriesId 只出现一张卡 */
function groupComics(list) {
  const map = new Map();
  const out = [];
  list.forEach((c) => {
    if (!c.seriesId) {
      out.push({ key: c.id, rep: c, volumes: [c] });
      return;
    }
    let g = map.get(c.seriesId);
    if (!g) {
      g = { key: c.seriesId, rep: c, volumes: [] };
      map.set(c.seriesId, g);
      out.push(g);
    }
    g.volumes.push(c);
  });
  out.forEach((g) => {
    if (g.volumes.length > 1) g.volumes.sort((a, b) => volumeNoOf(a) - volumeNoOf(b));
    // 默认打开第一卷，而不是最近添加的那卷
    g.rep = g.volumes[0];
  });
  return out;
}

function groupTitle(g) {
  if (prefs().serialAsTitle) {
    const s = String(g.rep.serial || '').trim();
    return s || String(volumeNoOf(g.rep)).padStart(2, '0');
  }
  return seriesTitleOf(g.rep);
}

/* 组里最近读的一卷，用来决定「继续」按钮和进度条 */
function groupReading(g) {
  return g.volumes.reduce((best, v) => ((v.readAt || 0) > (best.readAt || 0) ? v : best), g.rep);
}

function volumeLabel(c) {
  if (!c.seriesId) return bookTitle(c);
  if (prefs().serialAsTitle) return bookTitle(c);
  return `${seriesTitleOf(c)} · ${tf('series.volumeNo', { n: volumeNoOf(c) })}`;
}

function sortKey(c, key) {
  if (key === 'serial') return String(c.serial || '').trim();
  if (key === 'published') return String(c.publishedAt || '').trim();
  if (key === 'title') return String(c.title || '').trim();
  if (key === 'author') return String(c.author || '').trim();
  return '';
}

function compareComics(a, b) {
  const key = prefs().sortBy || 'created';
  const dir = prefs().sortDir === 'asc' ? 1 : -1;
  if (key === 'created') return ((a.createdAt || 0) - (b.createdAt || 0)) * dir;
  if (key === 'pages') {
    const diff = (Number(a.pageCount) || 0) - (Number(b.pageCount) || 0);
    if (diff) return diff * dir;
    return (b.createdAt || 0) - (a.createdAt || 0);
  }
  if (key === 'rating') {
    const diff = (Number(a.rating) || 0) - (Number(b.rating) || 0);
    if (diff) return diff * dir;
    return (b.createdAt || 0) - (a.createdAt || 0);
  }
  if (key === 'volumes') {
    const diff = (Number(a.volumeNo) || 0) - (Number(b.volumeNo) || 0);
    if (diff) return diff * dir;
    return (b.createdAt || 0) - (a.createdAt || 0);
  }
  const av = sortKey(a, key);
  const bv = sortKey(b, key);
  if (!av && !bv) return (b.createdAt || 0) - (a.createdAt || 0);
  if (!av) return 1;
  if (!bv) return -1;
  if (key === 'serial') {
    const na = Number(av.replace(/[^\d.]/g, ''));
    const nb = Number(bv.replace(/[^\d.]/g, ''));
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return (na - nb) * dir;
  }
  return collator.compare(av, bv) * dir;
}

/* 书架按「系列」排序：页数取整组总页数，卷数取本组卷数，评分取组内最高分 */
function groupSortValue(g, key) {
  if (key === 'pages') return g.volumes.reduce((sum, v) => sum + (Number(v.pageCount) || 0), 0);
  if (key === 'volumes') return g.volumes.length;
  if (key === 'rating') return g.volumes.reduce((best, v) => Math.max(best, Number(v.rating) || 0), 0);
  return 0;
}

function compareGroups(a, b) {
  const key = prefs().sortBy || 'created';
  const dir = prefs().sortDir === 'asc' ? 1 : -1;
  if (key === 'pages' || key === 'volumes' || key === 'rating') {
    const diff = groupSortValue(a, key) - groupSortValue(b, key);
    if (diff) return diff * dir;
    return compareComics(a.rep, b.rep);
  }
  return compareComics(a.rep, b.rep);
}

function orderComics(list) {
  return list.sort(compareComics);
}

/* 云同步等别处也按书架的排序来展示 */
export function shelfOrder(list) {
  return orderComics([...list]);
}

function coverKey(comic) {
  const cover = comic && comic.cover;
  return `${comic.id}:${comic.updatedAt || 0}:${cover ? cover.size : 0}`;
}

/* 封面统一转成 data URL 缓存。
   iOS 的 WKWebView 在重排书架后重新挂同一个 blob: URL 时偶尔显示空白，
   data URL 不依赖 object URL 生命周期，退出阅读器再回来也一定还在。 */
const coverLoading = new Set();
// iOS 的 WKWebView 对重复挂载的 blob URL 不稳定，只有它继续用 data URL；
// 桌面和 Android 用 blob URL，书架 HTML 从几十 MB 降到几百 KB。
const IOS_COVER = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function paintCoverNodes(key, src) {
  const sel = `[data-cover-key="${key}"]`;
  document.querySelectorAll(sel).forEach((node) => {
    if (node.tagName === 'IMG') node.src = src;
    else node.style.backgroundImage = `url("${src}")`;
  });
}

function coverURL(comic) {
  if (!comic || !comic.cover) return '';
  const key = coverKey(comic);
  const cached = coverCache.get(key);
  if (cached) return cached;
  if (!IOS_COVER) {
    // Chromium 系直接给 object URL，同步就能显示，不用 base64 转码
    const src = URL.createObjectURL(comic.cover);
    coverCache.set(key, src);
    return src;
  }
  if (!coverLoading.has(key)) {
    coverLoading.add(key);
    blobToDataURL(comic.cover).then((src) => {
      coverLoading.delete(key);
      if (!src) return;
      coverCache.set(key, src);
      paintCoverNodes(key, src);
    }).catch(() => { coverLoading.delete(key); });
  }
  return '';
}

/* 只保留最近用到的封面；blob URL 释放，data URL 交给 GC */
function pruneCovers(used) {
  if (coverCache.size <= 160) return;
  const keys = [...coverCache.keys()];
  for (const key of keys) {
    if (coverCache.size <= 120) break;
    if (used.has(key)) continue;
    // 详情大图、弹层里正在显示的封面也不能被清掉
    if (document.querySelector(`[data-cover-key="${key}"]`)) continue;
    const src = coverCache.get(key);
    if (src && src.startsWith('blob:')) {
      try { URL.revokeObjectURL(src); } catch (e) { /* 忽略 */ }
    }
    coverCache.delete(key);
  }
}

/* ---------- 渲染 ---------- */
export async function refresh({ useCache = false } = {}) {
  const cached = useCache ? spaceCache.get(librarySpace) : null;
  comics = cached || await loadSpaceComics();
  if (!cached) {
    // 旧数据里的站点编号（C-xxx）读到就清掉，避免继续出现在书架与筛选里
    const dirty = comics.filter((c) => sanitizeComic(c));
    if (dirty.length) dirty.forEach((c) => { putComic(c).catch(() => {}); });
    ensureTitles(titleTexts());
    await pruneMissingFilters();
  }
  applyFilter();
  renderNavCount();
  // 设置页没打开时不去扫整库统计，切换书架 / 退出阅读器都更快
  if ($('#view-settings')?.classList.contains('is-active')) renderSettingsData();
  if (!cached) scheduleRepair();
}

let repairTimer = 0;
function scheduleRepair() {
  clearTimeout(repairTimer);
  const run = () => {
    repairTimer = 0;
    repairBooks().then((fixed) => {
      if (!fixed) return;
      applyFilter();
      renderNavCount();
    }).catch(() => {});
  };
  // 等第一屏画完再补封面 / 体积，不和打开书架的渲染抢主线程
  repairTimer = setTimeout(() => {
    if (window.requestIdleCallback) requestIdleCallback(run, { timeout: 2500 });
    else run();
  }, 500);
}

/* 选中的标签 / 作者被删掉后自动清理，避免筛选项失效后书架一直空着 */
async function pruneMissingFilters() {
  const keys = ['tagFilter', 'tagRequire', 'tagExclude', 'authorFilter', 'authorRequire', 'authorExclude'];
  const active = keys.some((key) => (prefs()[key] || []).length);
  if (!active) return;
  // 两个书架共用筛选条件，必须按全部漫画判断，否则在隐私空间里会误删主书架的筛选
  const all = await listAllComics();
  const tags = new Set();
  const authors = new Set();
  all.forEach((c) => {
    (c.tags || []).forEach((tag) => { if (String(tag || '').trim()) tags.add(String(tag).trim()); });
    const author = String(c.author || '').trim();
    if (author) authors.add(author);
  });
  const patch = {};
  const clean = (kind, names) => names.filter((name) => {
    const set = kind === 'tag' ? tags : authors;
    return set.has(String(name || '').trim());
  });
  ['tagFilter', 'tagRequire', 'tagExclude'].forEach((key) => {
    const now = clean('tag', prefs()[key] || []);
    if (now.length !== (prefs()[key] || []).length) patch[key] = now;
  });
  ['authorFilter', 'authorRequire', 'authorExclude'].forEach((key) => {
    const now = clean('author', prefs()[key] || []);
    if (now.length !== (prefs()[key] || []).length) patch[key] = now;
  });
  if (Object.keys(patch).length) await savePrefs(patch);
}

/* 退出阅读器时只更新这一本，避免整排封面重绘（iOS 上重绘容易闪白） */
export function applyReadingProgress(id, lastPage, progress) {
  const c = comics.find((x) => x.id === id);
  if (!c) return;
  c.lastPage = Math.max(0, Number(lastPage) || 0);
  c.progress = clamp(Number(progress) || 0, 0, 1);
  c.readAt = Date.now();
  const card = document.querySelector(`.book[data-id="${id}"]`);
  if (card) {
    const pct = Math.min(100, c.progress * 100);
    let bar = card.querySelector('.book-progress');
    if (c.progress > 0.001) {
      card.classList.add('has-progress');
      if (!bar) {
        bar = document.createElement('span');
        bar.className = 'book-progress';
        bar.innerHTML = '<i></i>';
        const cover = card.querySelector('.book-cover');
        if (cover) cover.appendChild(bar);
      }
      const fill = bar.querySelector('i');
      if (fill) fill.style.width = `${pct}%`;
    } else if (bar) {
      card.classList.remove('has-progress');
      bar.remove();
    }
  }
  renderContinue();
}

/* 改分卷后只补这一张书架卡片，避免整排藏书重绘 */
async function syncLibraryData() {
  comics = await loadSpaceComics();
  comics.forEach((c) => { if (sanitizeComic(c)) putComic(c).catch(() => {}); });
  filtered = comics;
  groups = groupComics(comics);
  groups.sort(compareGroups);
}

async function patchSeriesCard(repId) {
  await syncLibraryData();
  renderNavCount();
  const g = groups.find((x) => x.rep.id === repId || x.volumes.some((v) => v.id === repId));
  if (!g) return;
  const card = document.querySelector(`.book[data-id="${g.rep.id}"]`);
  if (!card) return;
  const shown = groupTitle(g);
  const h3 = card.querySelector('.book-meta h3');
  if (h3) { h3.textContent = shown; h3.title = shown; }
  const count = g.volumes.length;
  const pages = g.volumes.reduce((sum, v) => sum + (v.pageCount || 0), 0);
  const author = card.querySelector('.book-meta .author');
  if (author) {
    author.textContent = `${g.rep.author || t('common.anonymous')}${count > 1
      ? ` · ${tf('series.count', { n: count })} · ${tf('common.pages', { n: pages })}`
      : (g.rep.pageCount ? ` · ${tf('common.pages', { n: g.rep.pageCount })}` : '')}`;
  }
  // 刚用网页文件补的资料也要立刻出现在卡片上：序列号角标可能原本不存在，标签也要跟着换
  const coverBox = card.querySelector('.book-cover');
  const badgeText = count > 1 ? tf('series.badge', { n: count }) : (g.rep.serial ? `VOL ${g.rep.serial}` : '');
  let badge = card.querySelector('.vol');
  if (badgeText && coverBox) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'vol';
      coverBox.insertBefore(badge, coverBox.querySelector('.book-progress') || coverBox.querySelector('.book-read'));
    }
    badge.textContent = badgeText;
  } else if (badge) {
    badge.remove();
  }
  const meta = card.querySelector('.book-meta');
  let tagBox = meta ? meta.querySelector('.tags') : null;
  const cardTags = [...new Set(g.volumes.flatMap((v) => v.tags || []))].slice(0, 2);
  if (cardTags.length && meta) {
    if (!tagBox) {
      tagBox = document.createElement('div');
      tagBox.className = 'tags';
      meta.appendChild(tagBox);
    }
    tagBox.innerHTML = cardTags.map((tag, idx) => `<span class="tag ${idx ? 'neutral' : ''}">${esc(tag)}</span>`).join('');
  } else if (tagBox) {
    tagBox.remove();
  }
  const spine = document.querySelector(`.spine[data-id="${g.rep.id}"] .spine-title`);
  if (spine) spine.textContent = shown;
  const img = card.querySelector('img[data-cover-key]');
  if (img) {
    const key = coverKey(g.rep);
    if (key !== img.dataset.coverKey) img.dataset.coverKey = key;
    const src = coverURL(g.rep);
    if (src) img.src = src;
  }
  renderEmpty();
  renderContinue();
}

/* 从别的设备同步过来的书可能缺封面与体积，这里补齐（只跑一次） */
let repairing = false;
async function repairBooks() {
  if (repairing) return 0;
  const need = comics.filter((c) => !c.cover || !c.bytes || c.coverFit !== 2 || (!(c.pageCount > 0) && !!c.cover));
  if (!need.length) return 0;
  repairing = true;
  let fixed = 0;
  try {
    for (const c of need) {
      let changed = false;
      // 页面已经删光，却还留着旧封面：直接清掉，避免书架显示一本“空书”
      if (!(c.pageCount > 0) && c.cover) {
        c.cover = null;
        c.coverFit = 0;
        c.updatedAt = Date.now();
        changed = true;
      }
      if (!c.bytes) {
        let bytes = 0;
        for (let i = 0; i < (c.pageCount || 0); i++) {
          const blob = await getPage(c.id, i).catch(() => null);
          if (blob) bytes += blob.size;
        }
        if (bytes) { c.bytes = bytes; changed = true; }
      }
      if (!c.cover || c.coverFit !== 2) {
        const first = await getPage(c.id, 0).catch(() => null);
        if (first) {
          c.cover = await makeCover(first);
          c.coverFit = 2;
          c.updatedAt = Date.now();
          changed = true;
        }
      }
      if (changed) {
        await putComic(c);
        fixed++;
      }
    }
  } finally {
    repairing = false;
  }
  return fixed;
}

function renderNavCount() {
  const navCount = $('#nav-count');
  if (navCount) navCount.textContent = groups.length || '';
  const stats = $('#stats');
  if (stats) {
    const pages = comics.reduce((s, c) => s + (c.pageCount || 0), 0);
    const read = comics.reduce((s, c) => s + (c.readAt ? Math.min((c.lastPage || 0) + 1, c.pageCount || 0) : 0), 0);
    stats.textContent = comics.length
      ? tf('library.stats', { n: groups.length, p: fmtNum(pages), r: pages ? Math.round((read / pages) * 100) : 0 })
      : t('library.statsEmpty');
  }
  const note = $('#shelf-note');
  if (note) note.textContent = tf('common.books', { n: groups.length });
}

function filterLists(kind) {
  const read = (suffix) => (prefs()[`${kind}${suffix}`] || []).filter(Boolean);
  return { include: read('Filter'), require: read('Require'), exclude: read('Exclude') };
}

function filterMode(kind, name) {
  const lists = filterLists(kind);
  if (lists.include.includes(name)) return 'include';
  if (lists.require.includes(name)) return 'require';
  if (lists.exclude.includes(name)) return 'exclude';
  return '';
}

function filterCount(lists) {
  return lists.include.length + lists.require.length + lists.exclude.length;
}

/* 模糊匹配：标签 / 作者本身，以及标题、系列名里出现这几个字都算；
   关掉模糊后回到精确匹配，也不再检查标题 */
function filterTermMatch(c, term, kind) {
  const raw = String(term || '').trim();
  const q = raw.toLowerCase();
  if (!q) return false;
  if (!prefs().filterFuzzy) {
    if (kind === 'tag') return (c && c.tags || []).some((tag) => String(tag || '').trim() === raw);
    return String((c && c.author) || '').trim() === raw;
  }
  const title = [c && c.title, c && c.seriesTitle].filter(Boolean).join(' ').toLowerCase();
  if (title.includes(q)) return true;
  if (kind === 'tag') return (c && c.tags || []).some((tag) => String(tag || '').toLowerCase().includes(q));
  return String((c && c.author) || '').toLowerCase().includes(q);
}

function passFilter(c, lists, kind) {
  if (lists.exclude.some((term) => filterTermMatch(c, term, kind))) return false;
  if (lists.require.some((term) => !filterTermMatch(c, term, kind))) return false;
  if (lists.include.length && !lists.include.some((term) => filterTermMatch(c, term, kind))) return false;
  return true;
}

function applyFilter({ soft = false } = {}) {
  const q = ($('#search')?.value || '').trim().toLowerCase();
  // 隐私模式隐藏标签时，筛选也一并停用，避免书架莫名其妙变空
  const tags = prefs().privacyTags ? { include: [], require: [], exclude: [] } : filterLists('tag');
  const authors = filterLists('author');
  const matched = comics.filter((c) => {
    if (!passFilter(c, tags, 'tag')) return false;
    if (!passFilter(c, authors, 'author')) return false;
    if (!q) return true;
    const hay = [c.title, c.author, c.seriesTitle, (c.tags || []).join(' '), c.serial, c.publishedAt].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
  // 命中任意一卷就把整个系列一起带上，书架上仍然只有一张卡
  const hitSeries = new Set(matched.filter((c) => c.seriesId).map((c) => c.seriesId));
  const base = comics.filter((c) => matched.includes(c) || (c.seriesId && hitSeries.has(c.seriesId)));
  filtered = orderComics(base);
  groups = groupComics(filtered);
  groups.sort(compareGroups);
  // 勾选 / 取消筛选只是把不匹配的卡片藏起来，不重画整排封面，点起来才跟手
  paintSelection();
  if (soft && applySoftFilter()) return;
  liveCovers = new Set();
  renderBooks();
  paintSelection();
  renderContinue();
  pruneCovers(liveCovers);
  renderEmpty();
  renderTagPicker();
  renderAuthorPicker();
  updateSortUi();
}

/* 书架已经画好时，筛选只切换卡片的显示状态 */
let renderedIds = new Set();

function applySoftFilter() {
  // 分页时藏掉几张卡片会让页码和总数对不上，直接整页重画
  const cfg = libConfig();
  if (cfg.coverMode === 'pages' || (cfg.spineMode === 'wrap' && cfg.spineWrap === 'pages')) return false;
  const cards = Array.from(document.querySelectorAll('#grid .book'));
  if (groups.length && !cards.length) return false;
  if (cards.length !== renderedIds.size) return false;
  const byId = new Set(cards.map((c) => c.dataset.id));
  if (![...renderedIds].every((id) => byId.has(id))) return false;
  const ids = new Set(groups.map((g) => g.rep.id));
  cards.forEach((card) => { card.hidden = !ids.has(card.dataset.id); });
  document.querySelectorAll('#shelf .spine').forEach((sp) => { sp.hidden = !ids.has(sp.dataset.id); });
  const add = document.querySelector('#grid .book-add');
  if (add) add.hidden = !!($('#search')?.value || '').trim() || !groups.length;
  renderEmpty();
  renderContinue();
  paintFilterSelection();
  updateSortUi();
  return true;
}

/* 只更新筛选弹层里的勾选状态与计数，不重建选项 */
function paintFilterSelection() {
  const paint = (selector, kind, attr, countSel, triggerSel, idleLabel) => {
    $$(selector).forEach((opt) => {
      const mode = filterMode(kind, opt.dataset[attr]);
      const mark = mode === 'include' ? '✓' : mode === 'require' ? '+' : mode === 'exclude' ? '-' : '';
      opt.classList.toggle('is-on', mode === 'include');
      opt.classList.toggle('is-require', mode === 'require');
      opt.classList.toggle('is-exclude', mode === 'exclude');
      opt.setAttribute('aria-selected', mode ? 'true' : 'false');
      const box = opt.querySelector('.tag-box');
      if (box) box.textContent = mark;
    });
    const n = filterCount(filterLists(kind));
    const count = $(countSel);
    if (count) { count.hidden = !n; count.textContent = String(n); }
    const trigger = $(triggerSel);
    if (trigger) {
      trigger.classList.toggle('is-on', n > 0);
      trigger.setAttribute('aria-label', n ? tf('filter.selected', { n }) : idleLabel);
    }
  };
  paint('#tag-list .tag-opt', 'tag', 'tag', '#tag-count', '#tag-trigger', t('filter.tags'));
  paint('#author-list .tag-opt', 'author', 'author', '#author-count', '#author-trigger', t('filter.author'));
}

/* 标签下拉：列出书库里所有标签，多选；选中的按使用次数排前面 */
function tagStats() {
  const counts = new Map();
  comics.forEach((c) => (c.tags || []).forEach((tag) => {
    const name = String(tag || '').trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }));
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
}

function filterMark(mode) {
  return mode === 'include' ? '✓' : mode === 'require' ? '+' : mode === 'exclude' ? '-' : '';
}

function filterModeClass(mode) {
  return mode === 'include' ? 'is-on' : mode === 'require' ? 'is-require' : mode === 'exclude' ? 'is-exclude' : '';
}

function syncFuzzyVisibility() {
  const wrap = $('#filter-fuzzy-wrap');
  if (!wrap) return;
  const tagOpen = !document.querySelector('#tag-picker')?.hidden;
  const authorOpen = !document.querySelector('#author-picker')?.hidden;
  wrap.hidden = !tagOpen && !authorOpen;
}

function renderTagPicker() {
  const picker = $('#tag-picker');
  const list = $('#tag-list');
  if (!picker || !list) return;
  const stats = tagStats();
  const lists = filterLists('tag');
  const total = filterCount(lists);
  const visible = !prefs().privacyTags && stats.length > 0;
  picker.hidden = !visible;
  if (!visible) closeTagPop();
  const count = $('#tag-count');
  if (count) {
    count.hidden = !total;
    count.textContent = String(total);
  }
  const trigger = $('#tag-trigger');
  if (trigger) {
    trigger.classList.toggle('is-on', total > 0);
    trigger.setAttribute('aria-label', total ? tf('filter.selected', { n: total }) : t('filter.tags'));
  }
  list.innerHTML = stats.length
    ? stats.map(([name, n]) => {
      const mode = filterMode('tag', name);
      return `
      <label class="tag-opt ${filterModeClass(mode)}" data-tag="${esc(name)}" role="option" tabindex="0" aria-selected="${mode ? 'true' : 'false'}">
        <span class="tag-box" aria-hidden="true">${filterMark(mode)}</span>
        <span class="tag-name">${esc(name)}</span>
        <em class="tag-num">${n}</em>
      </label>`;
    }).join('')
    : `<p class="tag-empty">${esc(t('filter.empty'))}</p>`;
  syncFuzzyVisibility();
}

function openTagPop(open) {
  const pop = $('#tag-pop');
  const trigger = $('#tag-trigger');
  if (!pop || !trigger) return;
  if (open) renderTagPicker();
  pop.hidden = !open;
  trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) placeTagPop();
}

/* 弹出层贴着触发按钮，并且不越出屏幕右边 */
function placePop(popSel, triggerSel) {
  const pop = $(popSel);
  const trigger = $(triggerSel);
  if (!pop || !trigger || pop.hidden) return;
  const r = trigger.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(pop.offsetWidth || 248, vw - 20);
  const left = clamp(r.left, 10, Math.max(10, vw - w - 10));
  const top = Math.min(r.bottom + 7, Math.max(10, vh - 120));
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function placeTagPop() {
  placePop('#tag-pop', '#tag-trigger');
}

function placeAuthorPop() {
  placePop('#author-pop', '#author-trigger');
}

/* 作者下拉：列出书库里所有作者，多选；和标签共用一套外观 */
function authorStats() {
  const counts = new Map();
  comics.forEach((c) => {
    const name = String(c.author || '').trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  });
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
}

function renderAuthorPicker() {
  const picker = $('#author-picker');
  const list = $('#author-list');
  if (!picker || !list) return;
  const stats = authorStats();
  const lists = filterLists('author');
  const total = filterCount(lists);
  picker.hidden = !stats.length;
  if (!stats.length) closeAuthorPop();
  const count = $('#author-count');
  if (count) {
    count.hidden = !total;
    count.textContent = String(total);
  }
  const trigger = $('#author-trigger');
  if (trigger) {
    trigger.classList.toggle('is-on', total > 0);
    trigger.setAttribute('aria-label', total ? tf('filter.selected', { n: total }) : t('filter.author'));
  }
  list.innerHTML = stats.length
    ? stats.map(([name, n]) => {
      const mode = filterMode('author', name);
      return `
      <label class="tag-opt ${filterModeClass(mode)}" data-author="${esc(name)}" role="option" tabindex="0" aria-selected="${mode ? 'true' : 'false'}">
        <span class="tag-box" aria-hidden="true">${filterMark(mode)}</span>
        <span class="tag-name">${esc(name)}</span>
        <em class="tag-num">${n}</em>
      </label>`;
    }).join('')
    : `<p class="tag-empty">${esc(t('filter.emptyAuthor'))}</p>`;
  syncFuzzyVisibility();
}

function openAuthorPop(open) {
  const pop = $('#author-pop');
  const trigger = $('#author-trigger');
  if (!pop || !trigger) return;
  if (open) renderAuthorPicker();
  pop.hidden = !open;
  trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) placeAuthorPop();
}

function closeAuthorPop() {
  const pop = $('#author-pop');
  const trigger = $('#author-trigger');
  if (pop) pop.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

/* 点一下循环：空 → ✓ 包含 → + 必须 → - 排除 → 空 */
async function cycleFilter(kind, name) {
  if (!name) return;
  const lists = filterLists(kind);
  const mode = filterMode(kind, name);
  const next = mode === '' ? 'include' : mode === 'include' ? 'require' : mode === 'require' ? 'exclude' : '';
  const strip = (arr) => arr.filter((x) => x !== name);
  const patch = {
    [`${kind}Filter`]: strip(lists.include),
    [`${kind}Require`]: strip(lists.require),
    [`${kind}Exclude`]: strip(lists.exclude),
  };
  if (next === 'include') patch[`${kind}Filter`].push(name);
  if (next === 'require') patch[`${kind}Require`].push(name);
  if (next === 'exclude') patch[`${kind}Exclude`].push(name);
  await savePrefs(patch);
  applyFilter({ soft: true });
}

function toggleAuthor(name) {
  cycleFilter('author', name);
}

/* 手机端排序下拉：自绘按钮 + 菜单，不再用系统 select */
const SORT_OPTIONS = ['created', 'serial', 'published', 'title', 'author', 'pages', 'volumes', 'rating'];

function sortLabel(key) {
  return t(`sort.${key}`);
}

function renderSortMenu() {
  const pop = $('#lib-sort-pop');
  if (!pop) return;
  const cur = prefs().sortBy || 'created';
  // 小屏用底部弹层：标题 + 大号选项，全部自绘
  pop.innerHTML = `<div class="sortsel-head">${esc(t('sort.sheetTitle'))}</div>`
    + SORT_OPTIONS.map((key) => `
    <button class="sortsel-opt${key === cur ? ' is-on' : ''}" type="button" role="option" aria-selected="${key === cur}" data-sort="${key}">
      <span>${esc(sortLabel(key))}</span>
      <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.4 8.3 2.8 2.8 6.4-6.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>`).join('');
}

function sortSheetMode() {
  return window.matchMedia('(max-width: 760px)').matches;
}

function openSortPop(open) {
  const pop = $('#lib-sort-pop');
  const btn = $('#lib-sort-btn');
  if (!pop || !btn) return;
  if (open) renderSortMenu();
  const sheet = !!open && sortSheetMode();
  const veil = $('#sort-veil');
  pop.classList.toggle('is-sheet', sheet);
  if (veil) veil.hidden = !sheet;
  pop.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (!open) return;
  if (sheet) {
    pop.style.left = '';
    pop.style.top = '';
    return;
  }
  const r = btn.getBoundingClientRect();
  const vw = window.innerWidth;
  const w = pop.offsetWidth || 168;
  pop.style.left = `${clamp(r.left, 8, Math.max(8, vw - w - 8))}px`;
  pop.style.top = `${r.bottom + 6}px`;
}

function closeSortPop() {
  const pop = $('#lib-sort-pop');
  const btn = $('#lib-sort-btn');
  const veil = $('#sort-veil');
  if (pop) {
    pop.hidden = true;
    pop.classList.remove('is-sheet');
  }
  if (veil) veil.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function closeTagPop() {
  const pop = $('#tag-pop');
  const trigger = $('#tag-trigger');
  if (pop) pop.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

function toggleTag(name) {
  cycleFilter('tag', name);
}

function updateSortUi() {
  const label = $('#lib-sort-label');
  if (label) label.textContent = sortLabel(prefs().sortBy || 'created');
  renderSortMenu();
  const dir = $('#lib-sort-dir');
  if (dir) {
    const asc = prefs().sortDir === 'asc';
    dir.textContent = asc ? '↑' : '↓';
    dir.setAttribute('aria-label', t(asc ? 'filter.asc' : 'filter.desc'));
    dir.classList.toggle('is-asc', asc);
  }
}

function renderEmpty() {
  const empty = $('#empty');
  const grid = $('#grid');
  const shelf = $('#shelf');
  if (!empty) return;
  // 第一次加载还没完成时先显示骨架，不要闪一下「什么书都没有」
  if (document.body.classList.contains('is-library-loading') && !comics.length) {
    empty.hidden = true;
    return;
  }
  const none = !groups.length;
  empty.hidden = !none;
  if (none) {
    empty.querySelector('.empty-title').textContent = t(comics.length ? 'library.emptyTitleFiltered' : 'library.emptyTitle');
    empty.querySelector('.empty-text').innerHTML = esc(t(comics.length ? 'library.emptyTextFiltered' : 'library.emptyText'));
    const demoBtn = $('#btn-demo');
    if (demoBtn) demoBtn.hidden = !!comics.length;
  }
  if (grid) grid.hidden = none || view !== 'grid';
  if (shelf) shelf.hidden = none || view !== 'shelf';
  const head = $('.lib-head');
  if (head) head.hidden = none;
  syncPagers();
}

/* ---------- 浏览方式：书封 / 书脊的滚动与分页 ---------- */
const LIB_PER_MIN = 8;
const LIB_PER_MAX = 60;

function libPer(key, fallback) {
  const n = Math.round(Number(prefs()[key]));
  if (!Number.isFinite(n)) return fallback;
  return clamp(n, LIB_PER_MIN, LIB_PER_MAX);
}

function libConfig() {
  const p = prefs();
  return {
    coverMode: p.libCoverMode === 'pages' ? 'pages' : 'scroll',
    coverPer: libPer('libCoverPer', 24),
    spineMode: p.libSpineMode === 'wrap' ? 'wrap' : 'scroll',
    spineWrap: p.libSpineWrap === 'scroll' ? 'scroll' : 'pages',
    spinePer: libPer('libSpinePer', 20),
    spineFit: !!p.libSpineFit,
  };
}

/* 当前视图的分页状态：书封看 coverMode，书脊只有「换行 + 换页」才分页 */
function libPageInfo() {
  const cfg = libConfig();
  const shelfSide = view === 'shelf';
  const paged = shelfSide
    ? (cfg.spineMode === 'wrap' && cfg.spineWrap === 'pages')
    : cfg.coverMode === 'pages';
  const per = shelfSide ? cfg.spinePer : cfg.coverPer;
  const total = Math.max(1, Math.ceil(groups.length / per));
  return {
    shelfSide,
    paged: paged && groups.length > 0,
    total,
    page: clamp(shelfSide ? spinePage : coverPage, 1, total),
  };
}

function libPagerHTML(page, total) {
  const off = (edge) => (edge ? ' disabled' : '');
  return `
    <button class="btn sm ghost" type="button" data-pager="first"${off(page <= 1)}>首页</button>
    <span class="lib-pager-mid">
      <input class="input num lib-pager-num" type="number" min="1" max="${total}" step="1" value="${page}" inputmode="numeric" data-pager="input" aria-label="页码" />
      <span class="lib-pager-total">/ 共 ${total} 页</span>
    </span>
    <button class="btn sm ghost" type="button" data-pager="last"${off(page >= total)}>末页</button>
    <button class="btn sm ghost" type="button" data-pager="prev"${off(page <= 1)}>上一页</button>
    <button class="btn sm ghost" type="button" data-pager="next"${off(page >= total)}>下一页</button>`;
}

/* 分页器只有一对，始终夹在当前列表（书封或书脊）上下；两个分页器由同一份数据渲染，状态自然同步 */
function libPagerEls() {
  let top = $('#lib-pager-top');
  let bottom = $('#lib-pager-bottom');
  if (!top) {
    top = document.createElement('div');
    top.className = 'lib-pager';
    top.id = 'lib-pager-top';
  }
  if (!bottom) {
    bottom = document.createElement('div');
    bottom.className = 'lib-pager';
    bottom.id = 'lib-pager-bottom';
  }
  const list = view === 'shelf' ? $('#shelf') : $('#grid');
  const host = list && list.parentNode;
  if (host) {
    if (top.parentNode !== host || top.nextElementSibling !== list) host.insertBefore(top, list);
    if (bottom.parentNode !== host || bottom.previousElementSibling !== list) host.insertBefore(bottom, list.nextSibling);
  }
  return { top, bottom, list };
}

function syncPagers() {
  const { top, bottom, list } = libPagerEls();
  const info = libPageInfo();
  const show = info.paged && !!list && !list.hidden;
  [top, bottom].forEach((el) => {
    if (!el) return;
    el.hidden = !show;
    if (show) el.innerHTML = libPagerHTML(info.page, info.total);
  });
}

function scrollLibTop() {
  const list = view === 'shelf' ? $('#shelf') : $('#grid');
  const scroller = $('.content');
  if (!list) return;
  if (!scroller) {
    list.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  const y = scroller.scrollTop + list.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 10;
  scroller.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
}

function goLibPage(next) {
  const info = libPageInfo();
  const page = clamp(Math.round(Number(next)) || 1, 1, info.total);
  if (info.shelfSide) spinePage = page;
  else coverPage = page;
  renderBooks();
  renderEmpty();
  paintSelection();
  scrollLibTop();
}

function bindPagers() {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest ? e.target.closest('.lib-pager [data-pager]') : null;
    if (!btn || btn.disabled || btn.dataset.pager === 'input') return;
    e.preventDefault();
    const info = libPageInfo();
    const act = btn.dataset.pager;
    if (act === 'first') goLibPage(1);
    else if (act === 'last') goLibPage(info.total);
    else if (act === 'prev') goLibPage(info.page - 1);
    else if (act === 'next') goLibPage(info.page + 1);
  });
  // 页码框回车跳转，Esc 还原成当前页
  document.addEventListener('keydown', (e) => {
    const input = e.target.closest ? e.target.closest('.lib-pager input[data-pager="input"]') : null;
    if (!input) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      goLibPage(input.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      input.value = String(libPageInfo().page);
      input.blur();
    }
  }, true);
  document.addEventListener('focusout', (e) => {
    const input = e.target.closest ? e.target.closest('.lib-pager input[data-pager="input"]') : null;
    if (!input) return;
    input.value = String(libPageInfo().page);
  });
}

let libSyncing = false;

function libSettingEls() {
  return {
    coverMode: $('#lib-cover-mode'),
    coverPer: $('#lib-cover-per'),
    coverPerField: $('#lib-cover-per-field'),
    spineMode: $('#lib-spine-mode'),
    spineWrap: $('#lib-spine-wrap'),
    spineWrapField: $('#lib-spine-wrap-field'),
    spinePer: $('#lib-spine-per'),
    spinePerField: $('#lib-spine-per-field'),
    spineFit: $('#lib-spine-fit'),
  };
}

function paintLibSettings() {
  const el = libSettingEls();
  const cfg = libConfig();
  if (!el.coverMode) return;
  libSyncing = true;
  el.coverMode.value = cfg.coverMode;
  el.coverPer.value = String(cfg.coverPer);
  el.spineMode.value = cfg.spineMode;
  el.spineWrap.value = cfg.spineWrap;
  el.spinePer.value = String(cfg.spinePer);
  el.spineFit.checked = cfg.spineFit;
  el.coverPerField.hidden = cfg.coverMode !== 'pages';
  el.spineWrapField.hidden = cfg.spineMode !== 'wrap';
  el.spinePerField.hidden = !(cfg.spineMode === 'wrap' && cfg.spineWrap === 'pages');
  // select 被换成了自绘下拉，改完值补一次 change 才会刷新按钮文字（同步标记挡住自己的回调）
  [el.coverMode, el.spineMode, el.spineWrap].forEach((sel) => sel.dispatchEvent(new Event('change')));
  libSyncing = false;
}

function bindLibSettings() {
  const el = libSettingEls();
  if (!el.coverMode) return;
  paintLibSettings();
  const onChange = (fn) => (e) => {
    if (libSyncing) return;
    fn(e);
  };
  const readPer = (input, fallback) => {
    const n = clamp(Math.round(Number(input.value) || fallback), LIB_PER_MIN, LIB_PER_MAX);
    input.value = String(n);
    return n;
  };
  // 改完立刻重画：筛选、搜索、选中状态都保留
  const commit = async (patch) => {
    await savePrefs(patch);
    paintLibSettings();
    coverPage = 1;
    spinePage = 1;
    applyFilter();
  };
  el.coverMode.addEventListener('change', onChange(() => commit({ libCoverMode: el.coverMode.value === 'pages' ? 'pages' : 'scroll' })));
  el.coverPer.addEventListener('change', onChange(() => commit({ libCoverPer: readPer(el.coverPer, 24) })));
  el.spineMode.addEventListener('change', onChange(() => commit({ libSpineMode: el.spineMode.value === 'wrap' ? 'wrap' : 'scroll' })));
  el.spineWrap.addEventListener('change', onChange(() => commit({ libSpineWrap: el.spineWrap.value === 'scroll' ? 'scroll' : 'pages' })));
  el.spinePer.addEventListener('change', onChange(() => commit({ libSpinePer: readPer(el.spinePer, 20) })));
  el.spineFit.addEventListener('change', onChange(() => commit({ libSpineFit: el.spineFit.checked })));
}

function renderBooks() {
  const grid = $('#grid');
  const shelf = $('#shelf');
  if (!grid || !shelf) return;

  const cfg = libConfig();
  const coverPaged = cfg.coverMode === 'pages';
  const coverTotal = coverPaged ? Math.max(1, Math.ceil(groups.length / cfg.coverPer)) : 1;
  coverPage = clamp(coverPage, 1, coverTotal);
  const coverList = coverPaged
    ? groups.slice((coverPage - 1) * cfg.coverPer, coverPage * cfg.coverPer)
    : groups;

  grid.innerHTML = coverList.map((g, i) => {
    const reading = groupReading(g);
    const progress = reading.progress || 0;
    const count = g.volumes.length;
    const pages = g.volumes.reduce((sum, v) => sum + (v.pageCount || 0), 0);
    const tags = [...new Set(g.volumes.flatMap((v) => v.tags || []))].slice(0, 2);
    const shown = groupTitle(g);
    const rawTitle = prefs().serialAsTitle ? '' : (g.rep.seriesTitle || g.rep.title || '');
    liveCovers.add(coverKey(g.rep));
    const coverKeyNow = coverKey(g.rep);
    const coverSrc = coverURL(g.rep);
    const badge = count > 1
      ? tf('series.badge', { n: count })
      : (g.rep.serial ? `VOL ${g.rep.serial}` : null);
    return `
      <article class="book ${progress > 0.001 ? 'has-progress' : ''}" data-id="${g.rep.id}" tabindex="0" style="--d:${Math.min(i, 12) * 26}ms">
        <div class="book-cover">
          ${g.rep.cover ? `<img data-cover-key="${coverKeyNow}"${coverSrc ? ` src="${coverSrc}"` : ` src="${BLANK_IMG}"`} alt="${esc(shown)}" loading="lazy" />` : ''}
          ${badge ? `<span class="vol">${esc(badge)}</span>` : ''}
          ${progress > 0.001 ? `<span class="book-progress"><i style="width:${Math.min(100, progress * 100)}%"></i></span>` : ''}
          <button class="book-read" data-read="${reading.id}" type="button">
            <svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
            ${progress > 0.001 ? t('library.continue') : t('library.read')}
          </button>
        </div>
        <div class="book-meta">
          <h3 title="${esc(shown)}" data-tr-title="${esc(rawTitle)}">${esc(shown)}</h3>
          <p class="author">${esc(g.rep.author || t('common.anonymous'))}${count > 1
            ? ` · ${esc(tf('series.count', { n: count }))} · ${esc(tf('common.pages', { n: pages }))}`
            : (g.rep.pageCount ? ` · ${tf('common.pages', { n: g.rep.pageCount })}` : '')}</p>
          ${tags.length ? `<div class="tags">${tags.map((tag, idx) => `<span class="tag ${idx ? 'neutral' : ''}">${esc(tag)}</span>`).join('')}</div>` : ''}
        </div>
      </article>`;
  }).join('') + (($('#search')?.value || '').trim() || coverPage < coverTotal ? '' : `
    <button class="book-add" type="button" data-add style="--d:${Math.min(groups.length, 12) * 26}ms">
      <svg viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      <b>${esc(t('library.addTitle'))}</b>
      <i>${esc(t('library.addHint'))}</i>
    </button>`);

  const spinePaged = cfg.spineMode === 'wrap' && cfg.spineWrap === 'pages';
  const spineTotal = spinePaged ? Math.max(1, Math.ceil(groups.length / cfg.spinePer)) : 1;
  spinePage = clamp(spinePage, 1, spineTotal);
  const spineFrom = spinePaged ? (spinePage - 1) * cfg.spinePer : 0;
  const spineList = spinePaged ? groups.slice(spineFrom, spineFrom + cfg.spinePer) : groups;

  shelf.classList.toggle('is-nowrap', cfg.spineMode === 'scroll');
  shelf.classList.toggle('is-wrap', cfg.spineMode === 'wrap');
  shelf.classList.toggle('is-fit', cfg.spineFit);

  shelf.innerHTML = spineList.map((g, i) => {
    const count = g.volumes.length;
    const h = 236 + ((g.rep.pageCount || 0) % 6) * 16;
    const baseW = 48 + ((g.rep.pageCount || 0) % 4) * 6;
    const progress = clamp((groupReading(g).progress || 0) * 100, 0, 100);
    const shown = groupTitle(g);
    // 自适应：按书名长度加宽，夹在 72–200px，书名一列放不下就再占一列，不省略
    const w = cfg.spineFit ? clamp(44 + [...shown].length * 9, 72, 200) : baseW;
    const rawTitle = prefs().serialAsTitle ? '' : (g.rep.seriesTitle || g.rep.title || '');
    const spineKey = coverKey(g.rep);
    const spineSrc = coverURL(g.rep);
    return `
      <button class="spine" data-id="${g.rep.id}" title="${esc(shown)}" type="button"
        style="--h:${h}px;--w:${w}px;animation-delay:${Math.min(i, 12) * 22}ms">
        ${g.rep.cover ? `<span class="spine-img" data-cover-key="${spineKey}"${spineSrc ? ` style="background-image:url(&quot;${spineSrc}&quot;)"` : ''}></span>` : ''}
        <span class="spine-shade"></span>
        <span class="spine-title" data-tr-title="${esc(rawTitle)}">${esc(shown)}</span>
        <span class="spine-vol">${esc(count > 1 ? tf('series.shortCount', { n: count }) : (g.rep.serial || String(spineFrom + i + 1).padStart(2, '0')))}</span>
        <span class="spine-prog" style="height:${progress}%"></span>
      </button>`;
  }).join('');
  renderedIds = new Set([...coverList, ...spineList].map((g) => g.rep.id));
  markTitleLoading();
  syncPagers();
}

function renderContinue() {
  const wrap = $('#continue-wrap');
  const row = $('#continue-row');
  if (!wrap || !row) return;
  const list = comics
    .filter((c) => c.readAt && (c.progress || 0) < 0.995 && c.pageCount)
    .sort((a, b) => b.readAt - a.readAt)
    .slice(0, continueLimit);
  wrap.hidden = !list.length;
  if (!list.length) { row.innerHTML = ''; return; }
  $('#hero-note').textContent = tf('library.heroNote', { n: list.length });
  row.innerHTML = list.map((c) => {
    const raw = c.progress || ((c.lastPage || 0) + 1) / (c.pageCount || 1);
    const pct = Math.round(clamp(raw, 0, 1) * 100);
    liveCovers.add(coverKey(c));
    const contKey = coverKey(c);
    const contSrc = coverURL(c);
    const rawTitle = c.seriesTitle || c.title || '';
    return `
      <button class="cont-card" data-open="${c.id}" type="button">
        ${c.cover ? `<img data-cover-key="${contKey}"${contSrc ? ` src="${contSrc}"` : ` src="${BLANK_IMG}"`} alt="" />` : ''}
        <span class="cont-txt">
          <b data-tr-title="${esc(rawTitle)}">${esc(volumeLabel(c))}</b>
          <i>${esc(tf('library.continueMeta', { p: (c.lastPage || 0) + 1, r: pct }))}</i>
          <span class="cont-bar"><span class="cont-fill" style="width:${pct}%"></span></span>
        </span>
        <span class="cont-go">
          <svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
        </span>
      </button>`;
  }).join('');
  markTitleLoading();
}

async function renderSettingsData() {
  const u = await usage();
  const sizeEl = $('#data-size');
  if (sizeEl) sizeEl.textContent = fmtBytes(u.bytes);
  const booksEl = $('#data-books');
  if (booksEl) booksEl.textContent = fmtNum(u.books);
  const pagesEl = $('#data-pages');
  if (pagesEl) pagesEl.textContent = fmtNum(u.pages);
}

export function refreshSettingsData() {
  return renderSettingsData().catch(() => {});
}

/* ---------- 导入 ---------- */
export async function importFiles(fileList) {
  resetDragState();
  const files = Array.from(fileList || []).filter((f) => !isWebPage(f));
  if (!files.length) {
    toast(t('import.pick'));
    return;
  }
  const zips = files.filter((f) => /\.(zip|cbz)$/i.test(f.name));
  const images = files.filter((f) => /^image\//.test(f.type));
  const others = files.filter((f) => !zips.includes(f) && !images.includes(f));
  if (!zips.length && !images.length) {
    toast(others.length ? tf('import.badFile', { name: others[0].name }) : t('import.pick'), 4200);
    return;
  }
  if (others.length) toast(tf('import.badFile', { name: others[0].name }), 3600);
  try {
    for (const z of zips) {
      await importZipBlob(z, { name: cleanTitle(z.name) });
    }
    if (images.length) {
      await importImageSet(images);
    }
    await refresh();
  } catch (err) {
    toast(err.message || t('import.fail'), 4000);
  } finally {
    // 任何一条路径失败都要把进度层收掉，不能让界面卡在「正在解包」
    busyEnd();
  }
}

export async function importZipBlob(blob, meta = {}) {
  const title = stripTitleNoise(meta.title || cleanTitle(meta.name || t('import.untitled')));
  busyStart(t('import.unzip'), title);
  const { images } = await readZipImages(blob, (done, total, name) => {
    busyProgress((done / Math.max(total, 1)) * 55, `${done} / ${total} · ${name}`);
  });
  busyProgress(56, tf('import.unzipNote', { n: images.length }));

  const id = (crypto.randomUUID && crypto.randomUUID()) || `c_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const cover = await makeCover(images[0].blob);

  let bytes = 0;
  for (let i = 0; i < images.length; i++) {
    await putPage(id, i, images[i].blob);
    bytes += images[i].size || 0;
    if (i % 8 === 0 || i === images.length - 1) {
      busyProgress(56 + ((i + 1) / images.length) * 42, tf('import.write', { i: i + 1, n: images.length }));
    }
  }

  const now = Date.now();
  const comic = {
    id,
    title,
    author: meta.author || '',
    tags: cleanTags(meta.tags),
    serial: meta.serial || '',
    desc: meta.desc || '',
    publishedAt: meta.publishedAt || '',
    cover,
    coverFit: 2,
    pageCount: images.length,
    bytes,
    createdAt: now,
    updatedAt: now,
    readAt: 0,
    lastPage: 0,
    progress: 0,
    mode: meta.mode || prefs().mode || 'ltr',
    fit: meta.fit || prefs().fit || 'contain',
    colorize: meta.colorize,
    seriesId: meta.seriesId || '',
    seriesTitle: meta.seriesTitle || '',
    volumeNo: meta.volumeNo || 0,
    multiVolume: !!meta.multiVolume,
    private: librarySpace === 'private',
  };
  await putComic(comic);
  busyProgress(100, t('import.done'));
  toast(tf('import.added', { t: title, n: images.length }));
  return comic;
}

async function importImageSet(files) {
  files.sort((a, b) => naturalCompare(a.name, b.name));
  const title = cleanTitle(files[0].name).replace(/\s*\d+$/, '') || t('import.untitled');
  busyStart(t('import.images'), tf('common.pages', { n: files.length }));
  const id = (crypto.randomUUID && crypto.randomUUID()) || `c_${Date.now()}`;
  const cover = await makeCover(files[0]);
  let bytes = 0;
  for (let i = 0; i < files.length; i++) {
    await putPage(id, i, files[i]);
    bytes += files[i].size;
    if (i % 6 === 0) busyProgress(((i + 1) / files.length) * 96, `${i + 1} / ${files.length}`);
  }
  const now = Date.now();
  await putComic({
    id, title, author: '', tags: [], serial: '', desc: '', cover, coverFit: 2,
    pageCount: files.length, bytes, createdAt: now, updatedAt: now,
    readAt: 0, lastPage: 0, progress: 0, mode: prefs().mode, fit: prefs().fit,
    private: librarySpace === 'private',
  });
  busyEnd();
  toast(tf('import.added', { t: title, n: files.length }));
}

/* 远程内容（在线漫画 / 插画）保存到隐私书架：沿用导入时的标题清理与标签清洗，强制私有 */
export async function importRemoteComic({ title, author, tags, desc, publishedAt, serial, images, cover, onProgress } = {}) {
  const list = Array.isArray(images) ? images.filter(Boolean) : [];
  if (!list.length) throw new Error(t('reader.noPages'));
  const name = stripTitleNoise(cleanTitle(title || t('import.untitled')));
  const id = (crypto.randomUUID && crypto.randomUUID()) || 'c_' + Date.now() + '_' + Math.random().toString(36).slice(2);
  let coverBlob = null;
  /* 视频不能当封面：makeCover 解不出来会把原 Blob 原样退回来，书架里就是一片空白 */
  const coverSrc = cover || list[0];
  if (coverSrc && !(await sniffVideoMime(coverSrc))) {
    try { coverBlob = await makeCover(coverSrc); } catch (e) { coverBlob = null; }
  }
  let bytes = 0;
  for (let i = 0; i < list.length; i++) {
    await putPage(id, i, list[i]);
    bytes += list[i].size || 0;
    if (onProgress) onProgress(i + 1, list.length);
  }
  const now = Date.now();
  await putComic({
    id,
    title: name || t('common.untitled'),
    author: author || '',
    tags: cleanTags(tags),
    serial: serial || '',
    desc: desc || '',
    publishedAt: publishedAt || '',
    cover: coverBlob,
    coverFit: 2,
    pageCount: list.length,
    bytes,
    createdAt: now,
    updatedAt: now,
    readAt: 0,
    lastPage: 0,
    progress: 0,
    mode: prefs().mode || 'ltr',
    fit: prefs().fit || 'contain',
    private: true,
    privateAt: now,
  });
  return id;
}

export async function importDemo() {
  try {
    busyStart(t('import.demo'), t('import.demoNote'));
    const list = await demoComics();
    for (let i = 0; i < list.length; i++) {
      busyProgress((i / list.length) * 100, list[i].meta.title);
      await importZipBlob(list[i].blob, { name: list[i].meta.title, ...list[i].meta });
    }
    await refresh();
    toast(t('import.demoDone'));
  } catch (e) {
    toast(e.message || t('import.demoFail'));
  } finally {
    busyEnd();
  }
}

/* ---------- 详情 ---------- */
async function volumesOf(c) {
  if (!c || !c.seriesId) return [];
  // 书架内存里已经有整套书，直接筛同一个 seriesId；只有找不到时才回库
  const local = comics.filter((x) => x.seriesId === c.seriesId);
  const all = local.some((x) => x.id === c.id) ? local : await loadSpaceComics();
  return all
    .filter((x) => x.seriesId === c.seriesId)
    .sort((a, b) => volumeNoOf(a) - volumeNoOf(b));
}

export async function openDetail(id, { keepScroll = false } = {}) {
  const c = await getComic(id);
  if (!c) return;
  clearTimeout(closeTimer);
  currentDetailId = id;
  if (c.cover) {
    const key = coverKey(c);
    liveCovers.add(key);
    detailCoverURL = coverCache.get(key) || coverURL(c);
    if (!detailCoverURL) detailCoverURL = await blobToDataURL(c.cover).catch(() => '');
    if (detailCoverURL) coverCache.set(key, detailCoverURL);
  } else {
    detailCoverURL = null;
  }

  const sheet = $('#sheet');
  const scrim = $('#scrim');
  scrim.hidden = false;
  sheet.hidden = false;
  renderDetail(c, await volumesOf(c), { keepScroll });
  requestAnimationFrame(() => sheet.classList.add('is-open'));
}

export function isDetailOpen() {
  const sheet = $('#sheet');
  return !!(sheet && !sheet.hidden && currentDetailId);
}

export function closeDetail() {
  const sheet = $('#sheet');
  const scrim = $('#scrim');
  sheet.classList.remove('is-open');
  closeTimer = setTimeout(() => {
    sheet.hidden = true;
    scrim.hidden = true;
    detailCoverURL = null;
  }, 300);
  currentDetailId = null;
}

/* 手动更新封面：用当前第一卷重新生成，分卷详情里就是这一卷的封面 */
async function refreshDetailCover(id) {
  const cover = await rebuildCover(id).catch(() => null);
  if (!cover) {
    toast(t('detail.coverMissing'), 3200);
    return;
  }
  const fresh = await getComic(id);
  if (!fresh) return;
  const local = comics.find((x) => x.id === id);
  if (local) Object.assign(local, fresh);
  // 更新的是当前这一卷时同步大图；更新别的分卷时只重画列表
  if (currentDetailId) {
    const shown = currentDetailId === id ? fresh : await getComic(currentDetailId);
    if (shown) {
      if (currentDetailId === id) {
        const key = coverKey(shown);
        detailCoverURL = coverCache.get(key) || coverURL(shown);
        if (!detailCoverURL) detailCoverURL = await blobToDataURL(shown.cover).catch(() => '');
        if (detailCoverURL) coverCache.set(key, detailCoverURL);
      }
      renderDetail(shown, await volumesOf(shown), { keepScroll: true });
    }
  }
  applyFilter({ soft: true });
  renderContinue();
  toast(t('detail.coverUpdated'), 2200);
}

/* 评分写在系列每一卷上，避免换一卷详情就丢分 */
async function setComicRating(id, value) {
  const c = comics.find((x) => x.id === id) || await getComic(id);
  if (!c) return;
  const targets = c.seriesId ? comics.filter((x) => x.seriesId === c.seriesId) : [c];
  for (const v of targets) {
    v.rating = value;
    v.updatedAt = Date.now();
    await putComic(v);
  }
  const volumes = await volumesOf(c);
  renderDetail(c, volumes, { keepScroll: true });
  applyFilter({ soft: true });
  renderContinue();
}

function renderDetail(c, volumes = [], { keepScroll = false } = {}) {  // 详情面板自己就是滚动容器（.sheet），不是里面的 .sheet-body
  const scroller = $('#sheet');
  const prevTop = keepScroll && scroller ? scroller.scrollTop : 0;
  const volScroller = $('.vol-rows');
  const prevVolTop = keepScroll && volScroller ? volScroller.scrollTop : 0;
  const pct = Math.round((c.progress || 0) * 100);
  const tags = (c.tags || []).map((tag) => `<span class="tag is-filter" data-tag="${esc(tag)}" role="button" tabindex="0" title="${esc(t('filter.title'))}">${esc(tag)}</span>`).join('');
  const rating = clamp(Number(c.rating) || 0, 0, 5);
  const stars = [1, 2, 3, 4, 5].map((n) => `<button class="dt-star${n <= rating ? ' is-on' : ''}" type="button" data-rate="${n}" aria-label="${esc(tf('detail.rateN', { n }))}" aria-pressed="${n <= rating}">★</button>`).join('');
  const shown = bookTitle(c);
  const inSeries = !!c.seriesId;
  const kicker = inSeries
    ? `${esc(seriesTitleOf(c))} · ${esc(tf('series.volumeNo', { n: volumeNoOf(c) }))}${c.publishedAt ? ` · ${esc(tf('detail.published', { d: c.publishedAt }))}` : ''} · ${fmtDate(c.createdAt)}`
    : `${esc(tf('detail.vol', { n: c.serial || '—' }))}${c.publishedAt ? ` · ${esc(tf('detail.published', { d: c.publishedAt }))}` : ''} · ${fmtDate(c.createdAt)}`;
  const volStrip = inSeries ? `
    <div class="vol-list">
      <div class="vol-list-head"><span>${esc(t('series.title'))}</span><em>${esc(tf('series.count', { n: volumes.length }))}</em></div>
      <div class="vol-rows">
      ${volumes.map((v) => {
        const blank = !((v.pageCount || 0) > 0);
        liveCovers.add(coverKey(v));
        const vKey = coverKey(v);
        const vSrc = coverURL(v);
        return `
        <div class="vol-row${v.id === c.id ? ' is-on' : ''}${blank ? ' is-blank' : ''}" data-vol-id="${v.id}" data-blank="${blank ? 1 : 0}" draggable="true" title="${esc(t('series.dragHint'))}">
          <span class="vol-no">${esc(tf('series.volumeNo', { n: volumeNoOf(v) }))}</span>
          <span class="vol-info">
            <b>${esc(v.serial || bookTitle(v))}</b>
            <i>${blank ? esc(t('series.blankHint')) : `${esc(tf('common.pages', { n: v.pageCount || 0 }))}${v.bytes ? ` · ${fmtBytes(v.bytes)}` : ''}`}</i>
          </span>
          <button class="vol-cover-refresh" type="button" data-vol-cover="${v.id}" title="${esc(t('detail.refreshCover'))}" aria-label="${esc(t('detail.refreshCover'))}">
            <svg viewBox="0 0 24 24" fill="none"><path d="M19.2 9.4a7.4 7.4 0 1 0 .3 4.8M19.2 5.2v4.2H15" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button class="vol-del" type="button" data-vol-del="${v.id}" title="${esc(t('series.deleteVolume'))}" aria-label="${esc(t('series.deleteVolume'))}">
            <svg viewBox="0 0 24 24" fill="none"><path d="M5 7h14M9.5 7V5.2h5V7M7.2 7l.8 12h8l.8-12M10.4 10.6v5.2M13.6 10.6v5.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          ${v.cover ? `<span class="vol-cover" data-cover-key="${vKey}"${vSrc ? ` style="background-image:url(&quot;${vSrc}&quot;)"` : ''}></span>` : ''}
        </div>`;
      }).join('')}
      </div>
      <button class="vol-row vol-add-row" type="button" data-act="add-volume">
        <span class="vol-no">+</span>
        <span class="vol-info"><b>${esc(t('series.add'))}</b><i>${esc(t('series.addHint'))}</i></span>
      </button>
    </div>` : '';
  $('#sheet-body').innerHTML = `
    ${detailCoverURL ? `<img class="dt-cover" data-cover-key="${coverKey(c)}" src="${detailCoverURL}" alt="${esc(shown)}" />` : ''}
    <p class="dt-kicker">${kicker}</p>
    <h2 class="dt-title" data-tr-title="${esc(c.title || '')}">${esc(shown)}</h2>
    <p class="dt-author${c.author ? ' is-filter' : ''}"${c.author ? ` data-author="${esc(c.author)}" role="button" tabindex="0" title="${esc(t('filter.byAuthor'))}"` : ''}>${esc(c.author || t('common.anonymous'))}</p>
    ${tags ? `<div class="dt-tags">${tags}</div>` : ''}
    <div class="dt-rating">
      <span>${esc(t('detail.rating'))}</span>
      <div class="dt-stars" role="group" aria-label="${esc(t('detail.rating'))}">${stars}</div>
      ${rating ? `<button class="dt-rate-clear" type="button" data-rate="0">${esc(t('detail.rateClear'))}</button>` : ''}
    </div>
    ${volStrip}
    <div class="dt-stats">
      <div><b>${c.pageCount || 0}</b><i>${esc(t('detail.pages'))}</i></div>
      <div><b>${pct}%</b><i>${esc(t('detail.readPct'))}</i></div>
      <div><b>${c.readAt ? (c.lastPage || 0) + 1 : '—'}</b><i>${esc(t('detail.lastPage'))}</i></div>
    </div>
    ${c.desc ? `<p class="dt-desc">${esc(c.desc)}</p>` : ''}
    <div class="dt-actions">
      <button class="btn accent" data-act="read">
        <svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
        ${esc(t((c.progress || 0) > 0.001 ? 'detail.continue' : 'detail.read'))}
      </button>
      <button class="btn" data-act="edit">${esc(t('detail.edit'))}</button>
      <button class="btn" data-act="refresh-cover">${esc(t('detail.refreshCover'))}</button>
      ${inSeries
        ? `<button class="btn" data-act="split-series">${esc(t('series.split'))}</button>`
        : `<button class="btn" data-act="make-series">${esc(t('series.mark'))}</button>`}
    </div>
    ${inSeries ? `<input id="ed-volume-file" type="file" accept=".zip,.cbz" multiple hidden />` : `<p class="hint">${esc(t('series.hint'))}</p>`}
    <div class="dt-sub">${esc(t('detail.info'))}</div>
    <p class="hint">${fmtBytes(c.bytes)} · ${esc(tf('detail.importedAt', { d: fmtDate(c.createdAt) }))} · ${esc(tf('common.pages', { n: c.pageCount || 0 }))}</p>
    <div class="dt-sub">${esc(t('detail.danger'))}</div>
    <button class="btn danger" data-act="delete">${esc(t('detail.delete'))}</button>
  `;
  // 选中某一卷后详情会重画，分卷列表要停在原来的位置，不要弹回顶部
  if (keepScroll && prevVolTop) {
    const restoreRows = () => {
      const rows = $('.vol-rows');
      if (rows) rows.scrollTop = prevVolTop;
    };
    restoreRows();
    requestAnimationFrame(restoreRows);
  }
  markTitleLoading();
  // 新建空白卷 / 给空白卷导入 ZIP 后只重画详情，滚动位置保持原样
  if (keepScroll && prevTop) {
    requestAnimationFrame(() => {
      const s = $('#sheet');
      if (s) s.scrollTop = prevTop;
    });
  }

  const volInput = $('#ed-volume-file');
  if (volInput) {
    volInput.addEventListener('change', () => {
      const files = Array.from(volInput.files || []);
      volInput.value = '';
      if (files.length) addVolumes(files);
    });
  }

  // 分卷列表：一行一卷；点行切卷，拖行改卷号，压缩包拖到空白卷那一行才导入
  const list = $('.vol-list');
  if (list) {
    list.addEventListener('click', async (e) => {
      const coverBtn = e.target.closest('[data-vol-cover]');
      if (coverBtn) {
        e.preventDefault();
        e.stopPropagation();
        await refreshDetailCover(coverBtn.dataset.volCover);
        return;
      }
      const del = e.target.closest('[data-vol-del]');
      if (del) {
        e.preventDefault();
        e.stopPropagation();
        await deleteVolume(del.dataset.volDel);
        return;
      }
      const row = e.target.closest('.vol-row[data-vol-id]');
      if (!row || row.dataset.volId === currentDetailId) return;
      openDetail(row.dataset.volId, { keepScroll: true });
    });
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
    list.addEventListener('dragstart', (e) => {
      const row = e.target.closest('.vol-row[data-vol-id]');
      if (!row) return;
      volDragId = row.dataset.volId;
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', volDragId);
      } catch (err) { /* 某些 WebView 限制 */ }
      row.classList.add('is-dragging');
      document.body.classList.add('is-vol-drag');
    });
    list.addEventListener('dragend', () => {
      volDragId = null;
      document.body.classList.remove('is-vol-drag');
      list.querySelectorAll('.is-dragging, .is-drop, .is-drop-before, .is-drop-after').forEach((r) => {
        r.classList.remove('is-dragging', 'is-drop', 'is-drop-before', 'is-drop-after');
      });
    });
    list.addEventListener('dragover', (e) => {
      const row = e.target.closest('.vol-row');
      if (!row) return;
      stop(e);
      resetDragState();
      if (volDragId) {
        if (!row.dataset.volId || row.dataset.volId === volDragId) return;
        const r = row.getBoundingClientRect();
        const after = e.clientY > r.top + r.height / 2;
        list.querySelectorAll('.is-drop-before, .is-drop-after').forEach((n) => n.classList.remove('is-drop-before', 'is-drop-after'));
        row.classList.add(after ? 'is-drop-after' : 'is-drop-before');
        return;
      }
      if (row.classList.contains('vol-add-row')) return;
      list.querySelectorAll('.vol-row.is-drop').forEach((r) => { if (r !== row) r.classList.remove('is-drop'); });
      row.classList.add('is-drop');
    });
    list.addEventListener('dragleave', (e) => {
      const row = e.target.closest('.vol-row[data-vol-id]');
      if (row && !row.contains(e.relatedTarget)) {
        row.classList.remove('is-drop', 'is-drop-before', 'is-drop-after');
      }
    });
    list.addEventListener('drop', async (e) => {
      const row = e.target.closest('.vol-row');
      if (!row) return;
      stop(e);
      const after = row.classList.contains('is-drop-after');
      list.querySelectorAll('.is-drop, .is-drop-before, .is-drop-after').forEach((r) => {
        r.classList.remove('is-drop', 'is-drop-before', 'is-drop-after');
      });
      resetDragState();
      // 拖动分卷行：换顺序，重新排卷号
      if (volDragId) {
        const dragId = volDragId;
        volDragId = null;
        document.body.classList.remove('is-vol-drag');
        if (row.dataset.volId && row.dataset.volId !== dragId) {
          await reorderVolume(dragId, row.dataset.volId, after);
        }
        return;
      }
      if (row.classList.contains('vol-add-row')) { toast(t('series.addHint'), 3600); return; }
      const files = Array.from(e.dataTransfer?.files || []);
      const pages = files.filter(isWebPage);
      const zips = files.filter((f) => /\.(zip|cbz)$/i.test(f.name));
      if (pages.length) { handlePageDrop(pages[0]); return; }
      if (!zips.length) { toast(t('series.needZip'), 4200); return; }
      if (row.dataset.blank !== '1') { toast(t('series.rowFilled'), 3600); return; }
      importZipInto(row.dataset.volId, zips[0]);
    });
  }
}

/* 拖动分卷行：把 dragId 放到 targetId 前面 / 后面，然后整体重排卷号 */
let volDragId = null;

async function reorderVolume(dragId, targetId, after) {
  const c = currentDetailId ? await getComic(currentDetailId) : null;
  if (!c || !c.seriesId) return;
  const all = await loadSpaceComics();
  const vols = all.filter((x) => x.seriesId === c.seriesId).sort((a, b) => volumeNoOf(a) - volumeNoOf(b));
  const from = vols.findIndex((v) => v.id === dragId);
  if (from < 0) return;
  const [moved] = vols.splice(from, 1);
  let to = vols.findIndex((v) => v.id === targetId);
  if (to < 0) to = vols.length;
  vols.splice(to + (after ? 1 : 0), 0, moved);
  let changed = false;
  for (let i = 0; i < vols.length; i++) {
    const v = vols[i];
    const no = i + 1;
    if (volumeNoOf(v) === no) continue;
    const oldNo = volumeNoOf(v);
    v.volumeNo = no;
    // 自动生成的标题跟着卷号走，自定义标题不动
    if (v.seriesTitle && oldNo) {
      const auto = `${v.seriesTitle} · ${tf('series.volumeNo', { n: oldNo })}`;
      if (v.title === auto) v.title = `${v.seriesTitle} · ${tf('series.volumeNo', { n: no })}`;
    }
    v.updatedAt = Date.now();
    await putComic(v);
    changed = true;
  }
  await patchSeriesCard(dragId);
  await openDetail(dragId);
  if (changed) toast(t('series.reordered'));
}

/* 删除一卷之后把剩下的卷号从 1 重新排好；自动生成的标题跟着卷号走 */
async function renumberSeries(seriesId) {
  const vols = (await loadSpaceComics())
    .filter((x) => x.seriesId === seriesId)
    .sort((a, b) => volumeNoOf(a) - volumeNoOf(b));
  for (let i = 0; i < vols.length; i++) {
    const v = vols[i];
    const no = i + 1;
    const oldNo = volumeNoOf(v);
    let dirty = false;
    if (oldNo !== no) {
      v.volumeNo = no;
      dirty = true;
      if (v.seriesTitle && oldNo) {
        const auto = `${v.seriesTitle} · ${tf('series.volumeNo', { n: oldNo })}`;
        if (v.title === auto) v.title = `${v.seriesTitle} · ${tf('series.volumeNo', { n: no })}`;
      }
    }
    if (dirty) {
      v.updatedAt = Date.now();
      await putComic(v);
    }
  }
  return vols;
}

async function deleteVolume(id) {
  const c = await getComic(id);
  if (!c) return;
  const ok = await confirmDialog({
    title: t('series.deleteVolume'),
    message: tf('series.deleteVolumeConfirm', { name: c.serial || bookTitle(c) }),
    confirmText: t('detail.delete'),
    danger: true,
  });
  if (!ok) return;
  await deleteComic(id);
  const rest = (await loadSpaceComics()).filter((x) => x.seriesId && x.seriesId === c.seriesId);
  // 只剩一卷时退回普通单本，免得书架上留一个只有一卷的「系列」
  if (rest.length === 1) {
    const only = rest[0];
    delete only.seriesId;
    delete only.seriesTitle;
    delete only.volumeNo;
    delete only.multiVolume;
    only.updatedAt = Date.now();
    await putComic(only);
  } else if (rest.length > 1) {
    // 删掉中间一卷后，后面的卷号要补上来：1、2、4 → 1、2、3
    await renumberSeries(c.seriesId);
  }
  if (rest.length === 1) await refresh();
  else await patchSeriesCard(rest[0] ? rest[0].id : c.seriesId);
  if (currentDetailId === id) {
    if (rest.length) await openDetail(rest[0].id);
    else closeDetail();
  } else if (currentDetailId) {
    await openDetail(currentDetailId);
  }
  toast(t('series.volumeDeleted'));
}

/* 拖入网页文件：编辑面板直接填；详情里先切到编辑再填 */
async function handlePageDrop(file) {
  if ($('#ed-album-file')) {
    fillAlbumFile(file);
    return;
  }
  if (currentDetailId) {
    const c = await getComic(currentDetailId);
    if (c) {
      renderEdit(c);
      await new Promise((r) => setTimeout(r, 80));
      fillAlbumFile(file);
      return;
    }
  }
  toast(t('edit.dropFileHint'), 4200);
}

/* 把当前这本标记成多卷系列的第一卷 */
async function makeSeries(c) {
  if (!c || c.seriesId) return;
  c.seriesId = `s_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  c.seriesTitle = c.title || t('common.untitled');
  c.volumeNo = 1;
  c.multiVolume = true;
  c.updatedAt = Date.now();
  await putComic(c);
  await patchSeriesCard(c.id);
  await openDetail(c.id, { keepScroll: true });
  toast(t('series.marked'));
}

/* 一次可以选多个压缩包，一个包算一卷；书名、作者、标签、简介都沿用第一卷，序列号用文件名 */
async function addVolumes(files) {
  // 先拿到文件列表再等数据库：清空 input 会把 FileList 一起清掉
  const list = Array.from(files || []).filter((f) => /\.(zip|cbz)$/i.test(f.name));
  if (!list.length) {
    toast(t('series.needZip'), 4200);
    return;
  }
  const c = currentDetailId ? await getComic(currentDetailId) : null;
  if (!c || !c.seriesId) {
    toast(t('series.needSeries'), 4200);
    return;
  }
  const existing = comics.filter((x) => x.seriesId === c.seriesId);
  let next = existing.reduce((max, x) => Math.max(max, volumeNoOf(x)), 0) + 1;
  try {
    for (const file of list) {
      await importZipBlob(file, {
        name: cleanTitle(file.name),
        title: c.seriesTitle || c.title,
        seriesId: c.seriesId,
        seriesTitle: c.seriesTitle || c.title,
        volumeNo: next,
        multiVolume: true,
        serial: cleanTitle(file.name),
        author: c.author || '',
        tags: cleanTags(c.tags),
        desc: c.desc || '',
        publishedAt: c.publishedAt || '',
        mode: c.mode,
        fit: c.fit,
        colorize: c.colorize,
      });
      next++;
    }
    await patchSeriesCard(c.id);
    const fresh = await getComic(currentDetailId);
    if (fresh) renderDetail(fresh, await volumesOf(fresh), { keepScroll: true });
    toast(tf('series.added', { n: list.length }));
  } catch (e) {
    toast(e.message || t('import.fail'), 4200);
  } finally {
    busyEnd();
  }
}

/* 新建一个空白卷：先占好卷号，再把压缩包拖到这一行导入 */
async function addBlankVolume() {
  const c = currentDetailId ? await getComic(currentDetailId) : null;
  if (!c || !c.seriesId) {
    toast(t('series.needSeries'), 4200);
    return;
  }
  const keepId = c.id;
  const members = comics.filter((x) => x.seriesId === c.seriesId);
  const next = members.reduce((max, x) => Math.max(max, volumeNoOf(x)), 0) + 1;
  const now = Date.now();
  const vol = {
    id: (crypto.randomUUID && crypto.randomUUID()) || `c_${now}_${Math.random().toString(36).slice(2)}`,
    title: `${seriesTitleOf(c)} · ${tf('series.volumeNo', { n: next })}`,
    author: c.author || '',
    tags: cleanTags(c.tags),
    desc: c.desc || '',
    publishedAt: c.publishedAt || '',
    serial: '',
    pageCount: 0,
    bytes: 0,
    createdAt: now,
    updatedAt: now,
    readAt: 0,
    lastPage: 0,
    progress: 0,
    mode: c.mode || 'ltr',
    fit: c.fit || 'contain',
    colorize: c.colorize,
    seriesId: c.seriesId,
    seriesTitle: seriesTitleOf(c),
    volumeNo: next,
    multiVolume: true,
    existed: true,
    private: !!c.private,
  };
  await putComic(vol);
  await patchSeriesCard(vol.id);
  // 详情仍然停在这一卷：新建空白卷只往列表里加一行，滚动位置保持不动
  await openDetail(keepId, { keepScroll: true });
  toast(t('series.addedBlank'));
}

/* 把压缩包导入到指定卷（空白卷）里 */
async function importZipInto(volId, file) {
  const vol = await getComic(volId);
  if (!vol) return;
  if ((vol.pageCount || 0) > 0) { toast(t('series.rowFilled'), 3600); return; }
  busyStart(t('import.unzip'), cleanTitle(file.name));
  try {
    const { images } = await readZipImages(file, (done, total, name) => {
      busyProgress((done / Math.max(total, 1)) * 55, `${done} / ${total} · ${name}`);
    });
    if (!images.length) throw new Error(t('import.fail'));
    const cover = await makeCover(images[0].blob);
    let bytes = 0;
    for (let i = 0; i < images.length; i++) {
      await putPage(volId, i, images[i].blob);
      bytes += images[i].size || 0;
      if (i % 8 === 0 || i === images.length - 1) {
        busyProgress(56 + ((i + 1) / images.length) * 42, tf('import.write', { i: i + 1, n: images.length }));
      }
    }
    vol.pageCount = images.length;
    vol.bytes = bytes;
    vol.cover = cover;
    vol.coverFit = 2;
    vol.serial = stripSiteId(cleanTitle(file.name));
    vol.updatedAt = Date.now();
    await putComic(vol);
    busyProgress(100, t('import.done'));
    // 只补这张书架卡片和详情，不重画整排书架，也不把分卷列表拉回顶部
    await patchSeriesCard(volId);
    const fresh = await getComic(volId);
    if (fresh) renderDetail(fresh, await volumesOf(fresh), { keepScroll: true });
    toast(tf('import.added', { t: vol.serial, n: images.length }));
  } catch (e) {
    toast(e.message || t('import.fail'), 4200);
  } finally {
    busyEnd();
  }
}

function renderEdit(c) {
  editTags = [...(c.tags || [])];
  $('#sheet-body').innerHTML = `
    <p class="dt-kicker">${esc(t('edit.kicker'))}</p>
    <h2 class="dt-title">${esc(t('edit.title'))}</h2>
    <div class="form-grid" style="margin-top:18px">
      <div class="field album-fill">
        <label>${esc(t('edit.album'))}</label>
        <div class="album-row file-row">
          <button class="btn sm accent" type="button" data-act="album-file">${esc(t('edit.albumFile'))}</button>
          <span class="album-file-name" id="ed-album-file-name">${esc(t('edit.noFile'))}</span>
          <input id="ed-album-file" type="file" accept=".htm,.html,text/html" hidden />
        </div>
        <p class="album-hint" id="ed-album-hint">${esc(t('edit.albumHint'))}</p>
      </div>
      <div class="field">
        <label for="ed-title">${esc(t('edit.bookTitle'))}</label>
        <input id="ed-title" type="text" value="${esc(c.title)}" maxlength="80" />
      </div>
      <div class="field-row gap">
        <div class="field">
          <label for="ed-author">${esc(t('edit.author'))}</label>
          <input id="ed-author" type="text" value="${esc(c.author || '')}" maxlength="40" />
        </div>
        <div class="field">
          <label for="ed-serial">${esc(t('edit.serial'))}</label>
          <input id="ed-serial" type="text" value="${esc(c.serial || '')}" placeholder="03" maxlength="16" />
        </div>
      </div>
      <div class="field">
        <label for="ed-pub">${esc(t('edit.published'))}</label>
        <input id="ed-pub" type="text" inputmode="numeric" maxlength="10" placeholder="YYYY-MM-DD" value="${esc(c.publishedAt || '')}" spellcheck="false" />
      </div>
      <div class="field">
        <label>${esc(t('edit.tags'))}</label>
        <div class="tag-editor" id="ed-tags">
          ${editTags.map((tag, i) => `<span class="tag-pill">${esc(tag)}<button type="button" data-tag-remove="${i}" aria-label="${esc(t('edit.remove'))}">×</button></span>`).join('')}
          <input id="ed-tag-input" type="text" placeholder="${esc(t('edit.tagPh'))}" maxlength="16" />
        </div>
      </div>
      <div class="field">
        <label for="ed-desc">${esc(t('edit.desc'))}</label>
        <textarea id="ed-desc" maxlength="4000" placeholder="${esc(t('edit.descPh'))}">${esc(c.desc || '')}</textarea>
      </div>
    </div>
    <div class="dt-actions">
      <button class="btn accent" data-act="save">${esc(t('edit.save'))}</button>
      <button class="btn" data-act="cancel">${esc(t('edit.cancel'))}</button>
    </div>
  `;

  const input = $('#ed-tag-input');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      const val = stripSiteId(input.value.trim().replace(/^#/, ''));
      if (val && !isSiteIdTag(val) && !editTags.includes(val) && editTags.length < 12) {
        editTags.push(val);
        input.value = '';
        renderTagPills();
      }
    } else if (e.key === 'Backspace' && !input.value && editTags.length) {
      editTags.pop();
      renderTagPills();
    }
  });
  $('#ed-tags').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tag-remove]');
    if (!btn) return;
    editTags.splice(Number(btn.dataset.tagRemove), 1);
    renderTagPills();
  });
  setTimeout(() => $('#ed-title')?.focus(), 60);

  // 网页文件：选择或拖进来都能识别
  const fileInput = $('#ed-album-file');
  fileInput?.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) fillAlbumFile(file);
    fileInput.value = '';
  });
  const albumBox = $('.album-fill');
  if (albumBox) {
    albumBox.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    albumBox.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const file = e.dataTransfer?.files && e.dataTransfer.files[0];
      if (file) fillAlbumFile(file);
    });
  }
  // 出版日期只允许 YYYY-MM-DD，年份最多 4 位，输入时自动补横线
  const pub = $('#ed-pub');
  if (pub) {
    pub.addEventListener('input', () => {
      const digits = pub.value.replace(/\D/g, '').slice(0, 8);
      let out = digits;
      if (digits.length > 4) out = `${digits.slice(0, 4)}-${digits.slice(4)}`;
      if (digits.length > 6) out = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
      pub.value = out;
    });
  }
}

function renderTagPills() {
  const wrap = $('#ed-tags');
  if (!wrap) return;
  const input = $('#ed-tag-input');
  wrap.querySelectorAll('.tag-pill').forEach((n) => n.remove());
  editTags.forEach((tag, i) => {
    const pill = document.createElement('span');
    pill.className = 'tag-pill';
    pill.innerHTML = `${esc(tag)}<button type="button" data-tag-remove="${i}" aria-label="${esc(t('edit.remove'))}">×</button>`;
    wrap.insertBefore(pill, input);
  });
}

function applyAlbumMeta(meta) {
  if (meta.title && $('#ed-title')) $('#ed-title').value = stripTitleNoise(meta.title);
  if (meta.serial && $('#ed-serial')) $('#ed-serial').value = meta.serial;
  if (meta.author && $('#ed-author')) $('#ed-author').value = meta.author;
  if (meta.publishedAt && $('#ed-pub')) $('#ed-pub').value = meta.publishedAt;
  if (meta.desc && $('#ed-desc')) $('#ed-desc').value = meta.desc;
  if (meta.tags && meta.tags.length) {
    cleanTags(meta.tags).forEach((tag) => {
      if (!editTags.includes(tag) && editTags.length < 12) editTags.push(tag);
    });
    renderTagPills();
  }
}

function albumMetaLine(meta) {
  return tf('edit.albumOk', {
    title: meta.title || '—',
    author: meta.author || '—',
    n: meta.tags.length,
    date: meta.publishedAt || '—',
  });
}

async function fillAlbumFile(file) {
  const hint = $('#ed-album-hint');
  const nameEl = $('#ed-album-file-name');
  if (nameEl) nameEl.textContent = file.name;
  if (hint) { hint.classList.remove('is-error'); hint.textContent = t('edit.fileParsing'); }
  try {
    const meta = await parseAlbumFile(file);
    applyAlbumMeta(meta);
    if (hint) hint.textContent = albumMetaLine(meta);
    toast(t('edit.albumDone'));
  } catch (err) {
    if (hint) { hint.classList.add('is-error'); hint.textContent = tf('edit.fileFail', { msg: err.message }); }
    toast(err.message, 4200);
  }
}

async function saveDetail(id) {
  const c = await getComic(id);
  if (!c) return;
  const title = stripTitleNoise($('#ed-title')?.value.trim() || c.title);
  const author = $('#ed-author')?.value.trim() || '';
  const serial = $('#ed-serial')?.value.trim() || '';
  const publishedAt = $('#ed-pub')?.value.trim() || '';
  const desc = $('#ed-desc')?.value.trim() || '';
  if (publishedAt) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(publishedAt)) {
      toast(t('edit.dateFormat'));
      return;
    }
    const [, mm, dd] = publishedAt.split('-').map(Number);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) {
      toast(t('edit.dateInvalid'));
      return;
    }
  }
  Object.assign(c, { title, author, serial, publishedAt, desc, tags: cleanTags(editTags), updatedAt: Date.now() });
  // 多卷系列的书架只显示系列名：改书名时把同系列的 seriesTitle 一起更新，
  // 否则书架会继续显示改名前的旧名字。
  // 注意：必须逐本从数据库重新读，不能拿内存里的 comics 数组直接写回，
  // 否则会用改名前的旧对象覆盖刚保存的新书名。
  if (c.seriesId) {
    c.seriesTitle = title;
    const ids = new Set(comics.filter((x) => x.seriesId === c.seriesId).map((x) => x.id));
    ids.add(c.id);
    for (const vid of ids) {
      if (vid === c.id) {
        await putComic(c);
        continue;
      }
      const v = await getComic(vid);
      if (!v) continue;
      v.seriesTitle = title;
      v.updatedAt = Date.now();
      await putComic(v);
    }
  } else {
    await putComic(c);
  }
  // 只补这一张书架卡片：别的书不用跟着重绘，详情也保持原来的滚动位置
  const filteredNow = ($('#search')?.value || '').trim()
    || filterCount(filterLists('tag'))
    || filterCount(filterLists('author'));
  if (filteredNow) {
    await syncLibraryData();
    applyFilter();
  } else {
    await patchSeriesCard(c.id);
  }
  toast(t('edit.saved'));
  const fresh = await getComic(id);
  if (fresh) renderDetail(fresh, await volumesOf(fresh), { keepScroll: true });
}

/* 多卷系列退回单卷：系列里已有的每一卷都拆成独立单本 */
async function splitSeries(c) {
  if (!c || !c.seriesId) return;
  const members = comics.filter((x) => x.seriesId === c.seriesId);
  if (!members.length) return;
  const ok = await confirmDialog({
    title: t('series.splitTitle'),
    message: tf('series.splitConfirm', { n: members.length }),
    confirmText: t('series.split'),
    danger: true,
  });
  if (!ok) return;
  const now = Date.now();
  const used = new Set(comics.filter((x) => x.seriesId !== c.seriesId).map((x) => (x.title || '').trim().toLowerCase()));
  for (const v of members) {
    const next = { ...v };
    let title = (next.title || '').trim();
    // 拆开后同名会分不清，用「· 第N卷」补上卷号
    if (!title || used.has(title.toLowerCase())) {
      const base = (next.seriesTitle || c.seriesTitle || title || t('common.untitled')).trim();
      title = `${base} · ${tf('series.volumeNo', { n: volumeNoOf(v) })}`;
    }
    used.add(title.toLowerCase());
    next.title = title;
    next.seriesId = '';
    next.seriesTitle = '';
    next.volumeNo = 0;
    next.multiVolume = false;
    next.updatedAt = now;
    await putComic(next);
  }
  await refresh();
  await openDetail(c.id);
  toast(tf('series.splitDone', { n: members.length }));
}

async function removeComic(id) {
  const c = await getComic(id);
  if (!c) return;
  const ok = await confirmDialog({
    title: tf('dlg.deleteTitle', { t: c.title }),
    message: t('detail.deleteConfirm'),
    confirmText: t('dlg.deleteOk'),
    danger: true,
  });
  if (!ok) return;
  const seriesId = c.seriesId || '';
  await deleteComic(id);
  const p = prefs();
  const tombstones = [...(p.tombstones || []).filter((tm) => Date.now() - tm.updatedAt < 90 * 864e5), { id, updatedAt: Date.now() }];
  await savePrefs({ tombstones });
  closeDetail();
  await refresh();
  if (seriesId) {
    const left = comics.filter((x) => x.seriesId === seriesId).sort((a, b) => volumeNoOf(a) - volumeNoOf(b));
    if (left.length) await openDetail(left[0].id);
  }
  window.dispatchEvent(new CustomEvent('manbox:comic-deleted', { detail: { id } }));
  toast(t('detail.deleted'));
}

/* ---------- 事件 ---------- */
function bindSheet() {
  const sheet = $('#sheet');
  $('#sheet-close').addEventListener('click', closeDetail);
  $('#scrim').addEventListener('click', closeDetail);

  sheet.addEventListener('click', async (e) => {
    // 点详情里的作者 / 标签：直接把对应筛选条件选中，回到书架看同类作品
    const authorBtn = e.target.closest('.dt-author.is-filter');
    const tagBtn = e.target.closest('.tag.is-filter');
    if (authorBtn || tagBtn) {
      const author = authorBtn ? authorBtn.dataset.author : '';
      const tag = tagBtn ? tagBtn.dataset.tag : '';
      closeDetail();
      const search = $('#search');
      if (search) search.value = '';
      if (author) {
        await savePrefs({
          authorFilter: [author], authorRequire: [], authorExclude: [],
          tagFilter: [], tagRequire: [], tagExclude: [],
        });
        toast(tf('filter.appliedAuthor', { name: author }), 2400);
      } else if (tag) {
        await savePrefs({
          tagFilter: [tag], tagRequire: [], tagExclude: [],
          authorFilter: [], authorRequire: [], authorExclude: [],
        });
        toast(tf('filter.appliedTag', { name: tag }), 2400);
      }
      applyFilter({ soft: true });
      return;
    }
    const rateBtn = e.target.closest('[data-rate]');
    if (rateBtn && currentDetailId) {
      const value = clamp(Number(rateBtn.dataset.rate) || 0, 0, 5);
      await setComicRating(currentDetailId, value);
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = currentDetailId;
    if (!id) return;
    if (act === 'read') {
      const c = await getComic(id);
      closeDetail();
      openReader(id, c?.lastPage || 0);
    } else if (act === 'volume') {
      const volId = btn.dataset.volId;
      if (volId) await openDetail(volId);
    } else if (act === 'make-series') {
      const c = await getComic(id);
      if (c) await makeSeries(c);
    } else if (act === 'split-series') {
      const c = await getComic(id);
      if (c) await splitSeries(c);
    } else if (act === 'add-volume') {
      await addBlankVolume();
    } else if (act === 'edit') {
      const c = await getComic(id);
      if (c) renderEdit(c);
    } else if (act === 'refresh-cover') {
      await refreshDetailCover(id);
    } else if (act === 'album-file') {
      $('#ed-album-file')?.click();
    } else if (act === 'cancel') {
      const c = await getComic(id);
      if (c) renderDetail(c, await volumesOf(c));
    } else if (act === 'save') {
      await saveDetail(id);
    } else if (act === 'delete') {
      await removeComic(id);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && currentDetailId && !isReaderOpen()) closeDetail();
  });
}

function paintSelection() {
  const cards = document.querySelectorAll('#grid .book[data-id], #shelf .spine[data-id]');
  cards.forEach((card) => card.classList.toggle('is-selected', selectedGroups.has(card.dataset.id)));
  const count = $('#lib-select-count');
  const move = $('#lib-select-move');
  if (count) count.textContent = tf('select.count', { n: selectedGroups.size });
  if (move) {
    const target = privatePicker || librarySpace !== 'private';
    move.textContent = t(target ? 'select.toPrivacy' : 'select.toMain');
  }
  const bar = $('#lib-selectbar');
  if (bar) bar.hidden = !selectMode;
  const hint = $('#private-pick-hint');
  if (hint) hint.hidden = !privatePicker;
  const btn = $('#lib-select-btn');
  if (btn) {
    btn.hidden = privatePicker;
    btn.classList.toggle('is-on', selectMode);
    btn.textContent = t(selectMode ? 'select.exit' : 'select.enter');
  }
  const addBtn = $('#lib-add-private');
  if (addBtn) addBtn.hidden = privatePicker || librarySpace !== 'private';
}

function setSelectMode(on) {
  selectMode = !!on;
  if (!selectMode) selectedGroups.clear();
  paintSelection();
}

function toggleSelected(id) {
  if (!id) return;
  setSelected(id, !selectedGroups.has(id));
}

function setSelected(id, on) {
  if (!id) return;
  if (on) selectedGroups.add(id);
  else selectedGroups.delete(id);
  paintSelection();
}

function selectAllVisible() {
  const ids = groups.map((g) => g.rep.id).filter(Boolean);
  const all = ids.length && ids.every((id) => selectedGroups.has(id));
  selectedGroups.clear();
  if (!all) ids.forEach((id) => selectedGroups.add(id));
  paintSelection();
}

async function enterPrivatePicker() {
  if (librarySpace !== 'private') return;
  privatePicker = true;
  librarySpace = 'main';
  selectMode = true;
  selectedGroups.clear();
  await refresh({ useCache: true });
  paintSelection();
}

async function leavePrivatePicker() {
  if (!privatePicker) return;
  privatePicker = false;
  librarySpace = 'private';
  selectMode = false;
  selectedGroups.clear();
  await refresh({ useCache: true });
  paintSelection();
}

async function moveSelected() {
  if (!selectedGroups.size) {
    toast(t('select.empty'), 2200);
    return;
  }
  const target = privatePicker || librarySpace !== 'private';
  const ids = new Set();
  for (const repId of selectedGroups) {
    const rep = comics.find((c) => c.id === repId);
    if (!rep) continue;
    if (rep.seriesId) {
      comics.filter((c) => c.seriesId === rep.seriesId).forEach((c) => ids.add(c.id));
    } else {
      ids.add(rep.id);
    }
  }
  if (!ids.size) return;
  const now = Date.now();
  const moved = [];
  for (const id of ids) {
    const c = await getComic(id).catch(() => null);
    if (!c) continue;
    c.private = target;
    c.privateAt = target ? now : 0;
    c.updatedAt = now;
    await putComic(c);
    moved.push(c);
  }
  // 同步更新两边的内存快照，退出隐私空间时不用再读一遍主书架
  if (target) {
    const mainCache = spaceCache.get('main');
    if (mainCache) spaceCache.set('main', mainCache.filter((c) => !ids.has(c.id)));
    const privateCache = spaceCache.get('private');
    if (privateCache) spaceCache.set('private', [...privateCache.filter((c) => !ids.has(c.id)), ...moved]);
  } else {
    const privateCache = spaceCache.get('private');
    if (privateCache) spaceCache.set('private', privateCache.filter((c) => !ids.has(c.id)));
    const mainCache = spaceCache.get('main');
    if (mainCache) spaceCache.set('main', [...mainCache.filter((c) => !ids.has(c.id)), ...moved]);
    else spaceCache.delete('main');
  }
  const n = ids.size;
  if (privatePicker) await leavePrivatePicker();
  else {
    setSelectMode(false);
    await refresh();
  }
  toast(tf(target ? 'select.movedIn' : 'select.movedOut', { n }), 3200);
}

function bindBooks() {
  const onOpen = (e) => {
    const addBtn = e.target.closest('[data-add]');
    if (addBtn) {
      e.stopPropagation();
      $('#file-input').click();
      return;
    }
    const readBtn = e.target.closest('[data-read]');
    if (readBtn) {
      e.stopPropagation();
      if (selectMode) return;
      const id = readBtn.dataset.read;
      getComic(id).then((c) => openReader(id, c?.lastPage || 0));
      return;
    }
    const book = e.target.closest('[data-id]');
    if (selectMode) {
      if (book) toggleSelected(book.dataset.id);
      return;
    }
    const cont = e.target.closest('[data-open]');
    if (cont) {
      openReader(cont.dataset.open);
      return;
    }
    if (book && !e.target.closest('[data-read]')) openDetail(book.dataset.id);
  };
  $('#grid').addEventListener('click', onOpen);
  $('#shelf').addEventListener('click', onOpen);
  $('#continue-row').addEventListener('click', onOpen);

  $('#grid').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const book = e.target.closest('[data-id]');
    if (!book) return;
    e.preventDefault();
    if (selectMode) toggleSelected(book.dataset.id);
    else openDetail(book.dataset.id);
  });
  bindSelectionGestures();
}

/* 选择模式下长按一本，继续拖动可以连续多选 / 取消 */
let pickGesture = null;
let suppressPickClick = false;

function cardAt(x, y) {
  const el = document.elementFromPoint(x, y);
  return el && el.closest('#grid .book[data-id], #shelf .spine[data-id]');
}

function bindSelectionGestures() {
  document.addEventListener('dragstart', (e) => {
    if (e.target.closest('.book, .spine, .grid, .shelf, .hero-row')) e.preventDefault();
  }, true);

  document.addEventListener('pointerdown', (e) => {
    if (!selectMode || e.button !== 0) return;
    const card = e.target.closest('#grid .book[data-id], #shelf .spine[data-id]');
    if (!card) return;
    const id = card.dataset.id;
    const want = !selectedGroups.has(id);
    pickGesture = {
      startX: e.clientX,
      startY: e.clientY,
      id,
      want,
      active: false,
      timer: setTimeout(() => {
        if (!pickGesture) return;
        pickGesture.active = true;
        suppressPickClick = true;
        setSelected(id, want);
        if (navigator.vibrate) navigator.vibrate(8);
      }, 360),
    };
  }, true);

  document.addEventListener('pointermove', (e) => {
    if (!pickGesture) return;
    if (!pickGesture.active) {
      if (Math.hypot(e.clientX - pickGesture.startX, e.clientY - pickGesture.startY) > 8) {
        clearTimeout(pickGesture.timer);
        pickGesture = null;
      }
      return;
    }
    e.preventDefault();
    const card = cardAt(e.clientX, e.clientY);
    if (card && card.dataset.id) setSelected(card.dataset.id, pickGesture.want);
  }, { passive: false });

  const stop = () => {
    if (!pickGesture) return;
    clearTimeout(pickGesture.timer);
    if (pickGesture.active) suppressPickClick = true;
    pickGesture = null;
    setTimeout(() => { suppressPickClick = false; }, 60);
  };
  document.addEventListener('pointerup', stop, true);
  document.addEventListener('pointercancel', stop, true);
  document.addEventListener('click', (e) => {
    if (!suppressPickClick) return;
    suppressPickClick = false;
    e.preventDefault();
    e.stopPropagation();
  }, true);
}

function bindToolbar() {
  const triggerImport = () => $('#file-input').click();
  $('#nav-import').addEventListener('click', triggerImport);
  $('#btn-import').addEventListener('click', triggerImport);
  $('#btn-empty-import')?.addEventListener('click', triggerImport);
  $('#tab-import')?.addEventListener('click', triggerImport);

  $('#file-input').addEventListener('change', (e) => {
    const files = e.target.files;
    if (files && files.length) importFiles(files);
    e.target.value = '';
  });

  $('#search').addEventListener('input', debounce(() => applyFilter({ soft: true }), 140));

  // 模糊筛选：默认开，标题 / 系列名里出现筛选词也算命中
  const fuzzy = $('#filter-fuzzy');
  if (fuzzy) {
    fuzzy.checked = prefs().filterFuzzy !== false;
    fuzzy.addEventListener('change', () => {
      savePrefs({ filterFuzzy: fuzzy.checked });
      applyFilter({ soft: true });
    });
  }

  $('#lib-select-btn')?.addEventListener('click', () => setSelectMode(!selectMode));
  $('#lib-add-private')?.addEventListener('click', enterPrivatePicker);
  $('#private-pick-cancel')?.addEventListener('click', leavePrivatePicker);
  $('#lib-select-cancel')?.addEventListener('click', () => {
    if (privatePicker) leavePrivatePicker();
    else setSelectMode(false);
  });
  $('#lib-select-all')?.addEventListener('click', selectAllVisible);
  $('#lib-select-move')?.addEventListener('click', moveSelected);

  $('#lib-sort-btn')?.addEventListener('click', () => {
    const pop = $('#lib-sort-pop');
    openSortPop(!!(pop && pop.hidden));
  });
  $('#lib-sort-pop')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sort]');
    if (!btn) return;
    closeSortPop();
    savePrefs({ sortBy: btn.dataset.sort });
    applyFilter();
  });
  $('#lib-sort-dir')?.addEventListener('click', () => {
    savePrefs({ sortDir: prefs().sortDir === 'asc' ? 'desc' : 'asc' });
    applyFilter();
  });
  $('#tag-trigger')?.addEventListener('click', () => {
    const pop = $('#tag-pop');
    closeSortPop();
    closeAuthorPop();
    openTagPop(!!(pop && pop.hidden));
  });
  $('#tag-list')?.addEventListener('click', (e) => {
    const row = e.target.closest('.tag-opt');
    if (!row) return;
    toggleTag(row.dataset.tag);
  });
  $('#tag-list')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.tag-opt');
    if (!row) return;
    e.preventDefault();
    toggleTag(row.dataset.tag);
  });
  $('#tag-clear')?.addEventListener('click', () => {
    savePrefs({ tagFilter: [], tagRequire: [], tagExclude: [] });
    applyFilter({ soft: true });
  });
  $('#author-trigger')?.addEventListener('click', () => {
    const pop = $('#author-pop');
    closeSortPop();
    closeTagPop();
    openAuthorPop(!!(pop && pop.hidden));
  });
  $('#author-list')?.addEventListener('click', (e) => {
    const row = e.target.closest('.tag-opt');
    if (!row) return;
    toggleAuthor(row.dataset.author);
  });
  $('#author-list')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.tag-opt');
    if (!row) return;
    e.preventDefault();
    toggleAuthor(row.dataset.author);
  });
  $('#author-clear')?.addEventListener('click', () => {
    savePrefs({ authorFilter: [], authorRequire: [], authorExclude: [] });
    applyFilter({ soft: true });
  });
  $('#sort-veil')?.addEventListener('click', () => closeSortPop());
  document.addEventListener('pointerdown', (e) => {
    const pop = $('#tag-pop');
    if (pop && !pop.hidden && !e.target.closest('#tag-picker') && !e.target.closest('#tag-pop')) closeTagPop();
    const apop = $('#author-pop');
    if (apop && !apop.hidden && !e.target.closest('#author-picker') && !e.target.closest('#author-pop')) closeAuthorPop();
    const sort = $('#lib-sort-pop');
    if (sort && !sort.hidden && !e.target.closest('#lib-sort') && !e.target.closest('#lib-sort-pop')) closeSortPop();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeSortPop();
    const pop = $('#tag-pop');
    if (pop && !pop.hidden) closeTagPop();
    const apop = $('#author-pop');
    if (apop && !apop.hidden) closeAuthorPop();
  });
  // 滚动时每帧最多重排一次弹出层，弹出层没开时什么都不做
  let popRaf = 0;
  const placePops = () => {
    if (popRaf) return;
    popRaf = requestAnimationFrame(() => {
      popRaf = 0;
      closeSortPop();
      placeTagPop();
      placeAuthorPop();
    });
  };
  document.querySelector('.content')?.addEventListener('scroll', placePops, { passive: true });
  window.addEventListener('resize', () => {
    placeTagPop();
    placeAuthorPop();
    if ($('#lib-sort-pop') && !$('#lib-sort-pop').hidden) openSortPop(true);
  });

  $('#view-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view]');
    if (!btn) return;
    view = btn.dataset.view;
    setSelector($('#view-seg'), view);
    $('#grid').hidden = view !== 'grid' || !groups.length;
    $('#shelf').hidden = view !== 'shelf' || !groups.length;
    syncPagers();
    try { localStorage.setItem('manbox:view', view); } catch (err) { /* 忽略 */ }
  });

  $('#btn-demo')?.addEventListener('click', importDemo);

  // 拖拽：只有「书架顶层」才接收全局导入；阅读器、详情、设置、同步里拖文件不触发
  const libraryRootReady = () => {
    const lib = document.getElementById('view-library');
    if (!lib || !lib.classList.contains('is-active')) return false;
    if (document.body.classList.contains('reader-open')) return false;
    if (!$('#reader').hidden) return false;
    if (!$('#sheet').hidden) return false;
    const confirm = $('#confirm');
    if (confirm && !confirm.hidden) return false;
    return true;
  };

  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    if (!libraryRootReady()) return;
    dragDepth++;
    document.body.classList.add('is-dragging');
  });
  window.addEventListener('dragover', (e) => {
    if (!libraryRootReady()) return;
    if (Array.from(e.dataTransfer?.types || []).includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('is-dragging');
  });
  // 拖拽结束 / 失焦 / 任何落点都强制收掉拖拽提示，避免卡在「松手」画面
  window.addEventListener('dragend', resetDragState);
  window.addEventListener('blur', resetDragState);
  window.addEventListener('drop', resetDragState, true);

  window.addEventListener('drop', (e) => {
    if (!libraryRootReady()) return;
    e.preventDefault();
    resetDragState();
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    const pages = files.filter(isWebPage);
    const rest = files.filter((f) => !isWebPage(f));
    // 网页文件永远先按相册信息处理，不会进漫画导入
    if (pages.length) handlePageDrop(pages[0]);
    if (!rest.length) return;

    const inSheet = !!(e.target.closest && e.target.closest('.sheet'));
    if (inSheet) {
      const zips = rest.filter((f) => /\.(zip|cbz)$/i.test(f.name));
      if (zips.length) {
        if ($('.vol-strip')) addVolumes(zips);
        else toast(t('series.needSeries'), 4200);
      } else {
        toast(t('series.needZip'), 4200);
      }
      return;
    }
    importFiles(rest);
  });

  window.addEventListener('manbox:reader-detail', (e) => {
    if (e.detail?.id) openDetail(e.detail.id);
  });
}

/* 把书库里所有书名交给翻译队列（只在设置里开了「翻译书名」时生效） */
function titleTexts() {
  const out = [];
  comics.forEach((c) => {
    if (c.title) out.push(c.title);
    if (c.seriesTitle) out.push(c.seriesTitle);
  });
  return out;
}

/* 书名等待翻译时盖一层灰色进度条，译文回来后再渐变替换 */
const titleSwapTimers = new WeakMap();

function markTitleLoading() {
  document.querySelectorAll('[data-tr-title]').forEach((el) => {
    if (el.dataset.trNext || el.classList.contains('is-tr-done')) return;
    el.classList.toggle('is-tr-loading', isTitlePending(el.dataset.trTitle));
  });
}

function applyTitleText(el, text) {
  if (!el) return;
  const shown = String(text || '');
  if (el.textContent === shown) {
    el.classList.remove('is-tr-loading');
    return;
  }
  if (el.dataset.trNext === shown) return;
  el.dataset.trNext = shown;
  const finish = () => {
    delete el.dataset.trNext;
    el.textContent = shown;
    if (el.tagName === 'H3' || el.classList.contains('dt-title')) el.title = shown;
    el.classList.remove('is-tr-loading', 'is-tr-done');
    el.classList.add('is-tr-swap');
    clearTimeout(titleSwapTimers.get(el));
    titleSwapTimers.set(el, setTimeout(() => {
      el.classList.remove('is-tr-swap');
    }, 460));
  };
  if (el.classList.contains('is-tr-loading')) {
    // 灰色条先推到底，再换文字
    el.classList.add('is-tr-done');
    clearTimeout(titleSwapTimers.get(el));
    titleSwapTimers.set(el, setTimeout(finish, 190));
  } else {
    finish();
  }
}

/* 译文陆续回来时，只改书名文字，不重画封面 */
function paintTranslatedTitles() {
  const byId = new Map(groups.map((g) => [g.rep.id, g]));
  document.querySelectorAll('#grid .book').forEach((card) => {
    const g = byId.get(card.dataset.id);
    if (!g) return;
    const shown = groupTitle(g);
    const h3 = card.querySelector('.book-meta h3');
    if (h3) applyTitleText(h3, shown);
    const img = card.querySelector('.book-cover img');
    if (img) img.alt = shown;
  });
  document.querySelectorAll('#shelf .spine').forEach((sp) => {
    const g = byId.get(sp.dataset.id);
    if (!g) return;
    const shown = groupTitle(g);
    const label = sp.querySelector('.spine-title');
    if (label) applyTitleText(label, shown);
    sp.title = shown;
  });
  renderContinue();
  if (currentDetailId && !$('#ed-title')) {
    getComic(currentDetailId).then(async (c) => {
      if (c && currentDetailId && !$('#ed-title')) renderDetail(c, await volumesOf(c), { keepScroll: true });
    }).catch(() => {});
  }
  markTitleLoading();
  window.dispatchEvent(new CustomEvent('manbox:titles-changed'));
}

export function refreshTitles() {
  ensureTitles(titleTexts());
  paintTranslatedTitles();
}

export async function initLibrary() {
  try { view = localStorage.getItem('manbox:view') || 'grid'; } catch (e) { view = 'grid'; }
  setSelector($('#view-seg'), view);
  $('#grid').hidden = view !== 'grid';
  $('#shelf').hidden = view !== 'shelf';

  bindToolbar();
  bindPagers();
  bindLibSettings();
  bindBooks();
  bindSheet();
  document.body.classList.add('is-library-loading');
  const skeleton = $('#grid');
  if (skeleton) {
    skeleton.innerHTML = Array.from({ length: 8 }, () => `
      <div class="book-skeleton" aria-hidden="true"><i></i><b></b><span></span></div>`).join('');
  }
  try {
    await loadTitleCache();
    await refresh();
  } finally {
    document.body.classList.remove('is-library-loading');
  }
  // 加载完成后重新判一次空状态，避免骨架和「没有漫画」同时出现
  renderEmpty();

  // 切换语言：静态文案由 applyI18n 负责，这里补动态部分
  window.addEventListener('manbox:lang', async () => {
    applyFilter();
    renderNavCount();
    renderSettingsData();
    await loadTitleCache();
    ensureTitles(titleTexts());
    if (!currentDetailId || $('#ed-title')) return;
    const c = await getComic(currentDetailId).catch(() => null);
    if (c && currentDetailId) renderDetail(c, await volumesOf(c));
  });

  window.addEventListener('manbox:titles', paintTranslatedTitles);
  window.addEventListener('manbox:titles-status', markTitleLoading);
}
