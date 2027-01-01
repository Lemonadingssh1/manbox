/* 阅读器：左滑 / 右滑 / 上下滚动，双指缩放，整页译制 */
import { $, $$, clamp, toast, debounce, setSelector, confirmDialog, esc } from './ui.js';
import { getComic, getPage as getLocalPage, putPage, putComic, getTr, putTr, deleteTr, getTrPage, getColorPage, putColorPage, listTrPages, listTr, listColorPages, listWmBackups, deleteColorPage, deleteTrPage, deleteWmBackup, listComics, listSeriesMeta, deletePage, clearComicCaches, clearTrFor, listPageKeys } from './db.js';
import { prefs, savePrefs } from './prefs.js';
import { paintOverlay, clearOverlay, translatePage } from './translate.js';
import { translatePageLocal, coreAvailable } from './core.js';
import { colorizeBlob, looksColored } from './colorize.js';
import { openWatermark, closeWatermark, isWatermarkOpen, setWatermarkPagePicker, restoreWatermark, getLastWatermarkStrokes } from './watermark.js';
import { rebuildCover } from './cover.js';
import { t, tf } from './i18n.js';
import { displayTitle, isTitlePending } from './titles.js';
import { netRequest, streamDownload } from './net.js';
import { remoteImage } from './remote-ui.js';
import { createVideoPlayer, sniffVideoMime } from './vplayer.js';

const S = {
  comic: null,
  pages: 0,
  index: 0,
  mode: 'ltr',
  fit: 'contain',
  active: false,
  zoom: 1,
  panX: 0,
  panY: 0,
  panAt: 0,
  urls: new Map(),
  pointers: new Map(),
  drag: null,
  pinch: null,
  lastTap: 0,
  chromeTimer: 0,
  wheelAt: 0,
  io: null,
  tr: null,
  trIdx: -1,
  transOpen: false,
  translating: false,
  localRunning: false,
  showTr: true,
  showTx: true,
  trPages: new Set(),
  scrollSettle: 0,
  aspects: {},
  userAt: 0,
  settleTimer: 0,
  clockTimer: 0,
  fullscreenEntered: false,
  // AI 上色
  colorize: false,
  colorPages: new Set(),
  colorPending: new Map(),
  colorJob: null,
  colorFail: new Set(),
  colorBroken: false,
  colorSkip: new Set(),
  colorShown: new Set(),
  colorUrls: new Map(),
  colorJump: 0,
  colorNoteTimer: 0,
  // 上色任务只跑选中的页；null 表示整本
  colorTarget: null,
  colorBusyToggle: false,
  // 后台上色队列：开着上色时把本卷剩下的页排队算完
  colorQueueRun: false,
  colorPendingList: [],
  colorAutoDone: 0,
  colorGen: 0,
  // 多卷系列里的上一话 / 下一话
  vols: [],
  volPos: -1,
  // 无缝阅读：把整个系列拼成一条连续的页流
  segments: [],
  segIndex: 0,
  // 滚动模式页内偏移，用于恢复上次停下的位置
  pendingOffset: 0,
  // 拖动页码滑条后短暂锁定，避免滚动居中计算把页码抢回去
  sliderLock: 0,
  scrubbing: false,
  scrubTimer: 0,
  // 翻页动画进行中时锁住，避免连点时多次重排把页面节点弄丢
  flipLock: 0,
  flipTimer: 0,
  flipPending: -1,
};

let el = {};
/* 翻页模式复用已经加载好的页面元素，避免每次翻页重建导致图片闪一下 */
const pageCache = new Map();
/* 滚动模式下用来锚定当前页，图片陆续加载时补偿位移 */
let anchor = null;

export function isReaderOpen() {
  return S.active;
}

/* ---------- 打开 / 关闭 ---------- */
function volumeOrder(a, b) {
  return (Number(a.volumeNo) || 0) - (Number(b.volumeNo) || 0);
}

function segIndexAt(g) {
  for (let i = 0; i < S.segments.length; i++) {
    const s = S.segments[i];
    if (g >= s.offset && g < s.offset + s.count) return i;
  }
  return Math.max(0, S.segments.length - 1);
}

function segAt(g) {
  const i = segIndexAt(g);
  const seg = S.segments[i] || { comic: S.comic, offset: 0, count: S.pages };
  return { i, seg, local: clamp(g - seg.offset, 0, Math.max(0, seg.count - 1)) };
}

/* 无缝阅读时把系列里所有卷拼成一条页流；关掉时只读这一卷 */
async function buildChain(comic, startLocal) {
  let vols = [];
  if (prefs().seamless && comic.seriesId) {
    // 只取页数、比例这些元数据，不要把每卷的封面也读出来
    const all = await listSeriesMeta(comic.seriesId, !!comic.private).catch(() => []);
    vols = all.filter((x) => (x.pageCount || 0) > 0).sort(volumeOrder);
  }
  if (!vols.length) vols = [comic];
  if (!vols.some((v) => v.id === comic.id)) vols.push(comic);
  S.vols = vols;
  S.segments = [];
  S.aspects = {};
  let offset = 0;
  for (const v of vols) {
    const count = v.pageCount || 0;
    S.segments.push({ comic: v, offset, count });
    const asp = v.aspects || {};
    for (const [key, val] of Object.entries(asp)) {
      const n = Number(key);
      if (Number.isFinite(n) && n >= 0 && n < count) S.aspects[offset + n] = val;
    }
    offset += count;
  }
  S.pages = offset;
  const target = vols.findIndex((v) => v.id === comic.id);
  const base = S.segments[Math.max(0, target)];
  S.index = clamp(base.offset + (Number(startLocal) || 0), 0, Math.max(0, S.pages - 1));
  S.segIndex = segIndexAt(S.index);
  // 当前这一卷用完整的书对象（带封面），别的卷保持轻量
  if (S.segments[S.segIndex].comic.id === comic.id) S.segments[S.segIndex].comic = comic;
  S.comic = S.segments[S.segIndex].comic;
  S.volPos = S.segIndex;
  S.trPages = new Set();
  S.colorPages = new Set();
  S.chainGen = (S.chainGen || 0) + 1;
  // 当前卷的译文 / 上色页号先就位，其余卷等界面出来再补
  await loadSegFlags(S.segIndex);
}

/* 某一卷有哪些译文页 / 上色页（只读 key，开销很小） */
async function loadSegFlags(i) {
  const seg = S.segments[i];
  if (!seg) return;
  const [trs, cols] = await Promise.all([
    listTrPages(seg.comic.id).catch(() => []),
    listColorPages(seg.comic.id).catch(() => []),
  ]);
  trs.forEach((n) => S.trPages.add(seg.offset + n));
  cols.forEach((n) => S.colorPages.add(seg.offset + n));
}

/* 前后两卷的页号索引先备好；再远的卷等真的翻过去再按需取 */
async function hydrateSegFlags() {
  const around = [S.segIndex - 1, S.segIndex + 1]
    .filter((i) => i >= 0 && i < S.segments.length);
  await Promise.all(around.map((i) => loadSegFlags(i).catch(() => {})));
}

/* ---------- 远程内容（Comic / Pixiv）：沿用这套阅读器，只是图片来自网络 ---------- */
const REMOTE = {
  active: false,
  id: '',
  images: [],
  headers: {},
  cache: new Map(),
  title: '',
  onClose: null,
  // 动图（Pixiv ugoira）：load() 拿到帧地址后由阅读器自己循环播放
  anim: null,
  animStarted: false,
  animStop: null,
  // 作者作品胶片条：items / index / onPick
  works: null,
};

const REMOTE_PROGRESS_KEY = 'manbox:remote-reader';

function remoteProgress(id) {
  try {
    const map = JSON.parse(localStorage.getItem(REMOTE_PROGRESS_KEY) || '{}');
    return Number(map[id]) || 0;
  } catch (e) {
    return 0;
  }
}

function saveRemoteProgress(id, index) {
  try {
    const map = JSON.parse(localStorage.getItem(REMOTE_PROGRESS_KEY) || '{}');
    map[id] = Math.max(0, Number(index) || 0);
    const keys = Object.keys(map);
    if (keys.length > 60) keys.slice(0, keys.length - 60).forEach((k) => delete map[k]);
    localStorage.setItem(REMOTE_PROGRESS_KEY, JSON.stringify(map));
  } catch (e) { /* 忽略 */ }
}

async function remotePageBlob(idx) {
  if (REMOTE.cache.has(idx)) return REMOTE.cache.get(idx);
  const src = REMOTE.images[idx];
  if (!src) throw new Error(t('reader.noPages'));
  const res = await netRequest(src, { headers: REMOTE.headers, timeout: 45000 });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const type = res.headers['content-type'] || 'image/jpeg';
  const blob = new Blob([await res.arrayBuffer()], { type });
  // 只留最近 12 页，长条漫也不会把内存吃满
  REMOTE.cache.set(idx, blob);
  if (REMOTE.cache.size > 12) {
    const first = REMOTE.cache.keys().next().value;
    if (first !== idx) REMOTE.cache.delete(first);
  }
  return blob;
}

/* 阅读器里所有取页都走这里：远程模式读 URL，本地模式读 IndexedDB */
async function getPage(id, idx) {
  if (REMOTE.active && id === REMOTE.id) return remotePageBlob(idx);
  return getLocalPage(id, idx);
}

export async function openRemoteReader(opts = {}) {
  const images = Array.isArray(opts.images) ? opts.images.filter(Boolean) : [];
  if (!images.length) { toast(t('reader.noPages')); return; }
  const id = 'remote:' + (opts.id || Date.now());
  REMOTE.active = true;
  REMOTE.id = id;
  REMOTE.images = images;
  REMOTE.headers = opts.headers || {};
  REMOTE.cache.clear();
  REMOTE.title = opts.title || '';
  REMOTE.onClose = typeof opts.onClose === 'function' ? opts.onClose : null;
  if (REMOTE.animStop) { try { REMOTE.animStop(); } catch (e) { /* 忽略 */ } }
  REMOTE.animStop = null;
  REMOTE.animStarted = false;
  REMOTE.anim = opts.anim || null;
  REMOTE.works = opts.works || null;
  /* 换作品时清掉上一件的页面节点与对象地址，否则会先看到上一张 */
  dropURLs();
  const comic = {
    id,
    title: opts.title || '',
    author: opts.author || '',
    serial: '',
    pageCount: images.length,
    aspects: opts.aspects || {},
    mode: opts.mode || '',
    modeLocked: !!opts.lockMode,
    fit: opts.fit || '',
    colorize: false,
    multiVolume: false,
    tags: [],
    lastPage: remoteProgress(id),
  };
  await startReading(comic, opts.start != null ? opts.start : remoteProgress(id));
  paintWorkStrip();
}

/* 胶片条晚一点补上：作品接口回来后再刷新，不阻塞打开阅读器 */
export function updateRemoteWorks(works) {
  REMOTE.works = works || null;
  paintWorkStrip();
}

/* 阅读器底部：当前作者左右相邻的作品，点一下就换过去 */
function paintWorkStrip() {
  const old = document.getElementById('rd-works');
  if (old) old.remove();
  const works = REMOTE.works;
  if (!REMOTE.active || !works || !Array.isArray(works.items) || works.items.length < 2) return;
  const box = document.createElement('div');
  box.id = 'rd-works';
  box.className = 'rd-works';
  box.innerHTML = works.items.map((w, i) => '<button type="button" class="rd-work' + (i === (Number(works.index) || 0) ? ' is-on' : '')
    + '" data-work="' + esc(w.id) + '" aria-label="' + esc(w.title || '') + '"><img alt="" /></button>').join('');
  el.reader.appendChild(box);
  const imgs = box.querySelectorAll('img');
  works.items.forEach((w, i) => {
    if (imgs[i] && w.thumb) remoteImage(imgs[i], w.thumb, REMOTE.headers, 'rw:' + w.id);
  });
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-work]');
    if (!btn) return;
    const idx = Number(works.index) || 0;
    if (String(btn.dataset.work) === String((works.items[idx] || {}).id)) return;
    if (typeof works.onPick === 'function') works.onPick(btn.dataset.work);
  });
  const cur = box.querySelector('.is-on');
  if (cur && cur.scrollIntoView) cur.scrollIntoView({ inline: 'center', block: 'nearest' });
}

export async function openReader(comicId, startPage) {
  const comic = await getComic(comicId);
  if (!comic) { toast(t('reader.gone')); return; }
  REMOTE.active = false;
  REMOTE.cache.clear();
  document.body.classList.remove('reader-remote');
  await startReading(comic, startPage);
}

async function startReading(comic, startPage) {
  const localStart = clamp(startPage != null ? startPage : (comic.lastPage || 0), 0, Math.max(0, (comic.pageCount || 1) - 1));
  if (!(comic.pageCount || 0)) { S.comic = comic; S.pages = 0; toast(t('reader.noPages')); return; }
  if (REMOTE.active) {
    S.vols = [comic];
    S.segments = [{ comic, offset: 0, count: comic.pageCount }];
    S.pages = comic.pageCount;
    S.index = clamp(localStart, 0, Math.max(0, comic.pageCount - 1));
    S.segIndex = 0;
    S.aspects = comic.aspects || {};
    S.trPages = new Set();
    S.colorPages = new Set();
    S.comic = comic;
  } else {
    await buildChain(comic, localStart);
  }
  document.body.classList.toggle('reader-remote', REMOTE.active);
  // 手动在阅读器里改过翻页方式的书记住自己的选择；没改过的书跟随设置里的默认值
  S.mode = comic.modeLocked ? (comic.mode || 'ltr') : (prefs().mode || comic.mode || 'ltr');
  S.fit = comic.fit || prefs().fit || 'contain';
  S.pendingOffset = Number(comic.scrollOffset) || 0;
  S.active = true;
  S.zoom = 1; S.panX = 0; S.panY = 0;
  S.tr = null; S.trIdx = -1;
  S.showTx = prefs().trText !== false;
  S.transOpen = false;
  S.localRunning = false;
  S.showTr = true;
  S.colorPending = new Map();
  S.colorJob = null;
  S.colorFail = new Set();
  S.colorBroken = false;
  S.colorSkip = new Set();
  S.colorShown = new Set();
  S.colorUrls = new Map();
  S.colorQueueRun = false;
  S.colorPendingList = [];
  S.colorAutoDone = 0;
  S.colorTarget = null;
  S.colorBusyToggle = false;
  S.colorGen = (S.colorGen || 0) + 1;
  closePageEditor();
  S.colorize = REMOTE.active ? false : (comic.colorize != null ? !!comic.colorize : !!prefs().colorizeOn);
  paintColorToggle();

  el.reader.hidden = false;
  el.reader.classList.toggle('tx-off', !S.showTx);
  document.body.classList.add('is-locked', 'reader-open');
  el.name.textContent = S.comic.title || t('common.untitled');
  const seg = segAt(S.index).seg;
  el.sub.textContent = [S.comic.author || t('common.anonymous'), S.comic.serial ? tf('common.volume', { n: S.comic.serial }) : tf('common.pages', { n: seg.count })].join(' · ');
  el.total.textContent = seg.count;
  setSelector(el.modes, S.mode);
  updateFitLabel();
  el.trans.hidden = true;
  if (el.colorNote) el.colorNote.hidden = true;
  hideTransProg();
  el.hint.textContent = hintText();

  await renderMode(true);
  updateHud();
  if (!REMOTE.active) {
    queueColorPages(S.index);
    // 打开时就把这一页缓存过的译文铺上，不必等翻页
    maybeCachedTranslation();
  }
  showChrome();
  showHint();
  startClock();
  enterReaderFullscreen();
  if (!REMOTE.active) {
    // 上一话 / 下一话的列表可以晚一点取，先让当前页和工具栏出来
    setTimeout(() => updateVolumeNav().catch(() => {}), 260);
    // 别的卷有哪些译文页 / 上色页也在后台补，别挡着开书
    setTimeout(() => { hydrateSegFlags().catch(() => {}); }, 700);
  }
}

/* ---------- 上一话 / 下一话 ---------- */
async function updateVolumeNav() {
  const c = S.comic;
  if (S.segments.length > 1) {
    S.vols = S.segments.map((s) => s.comic);
    S.volPos = S.segIndex;
  } else {
    S.vols = [];
    S.volPos = -1;
    if (c && c.seriesId) {
      const all = await listSeriesMeta(c.seriesId, !!c.private).catch(() => []);
      S.vols = all.sort(volumeOrder);
      S.volPos = S.vols.findIndex((x) => x.id === c.id);
    }
  }
  if (!el.volNav) return;
  const many = S.vols.length > 1 && S.volPos >= 0;
  el.volNav.hidden = !many;
  if (!many) return;
  el.volPrev.disabled = S.volPos <= 0;
  el.volNext.disabled = S.volPos >= S.vols.length - 1;
  el.volPrev.title = S.volPos > 0
    ? t('reader.prevVolume') + ' · ' + volumeName(S.vols[S.volPos - 1])
    : t('reader.prevVolume');
  el.volNext.title = S.volPos < S.vols.length - 1
    ? t('reader.nextVolume') + ' · ' + volumeName(S.vols[S.volPos + 1])
    : t('reader.nextVolume');
  paintVolSentinel();
}

function volumeName(v) {
  return String(v.serial || v.title || '').trim();
}

async function goVolume(delta, atEnd = false) {
  const target = S.vols[S.volPos + delta];
  if (!target || target.id === (S.comic && S.comic.id)) return;
  const snap = progressSnapshot();
  persistSnapshot(snap).catch(() => {});
  closePageEditor();
  if (isWatermarkOpen()) closeWatermark();
  S.colorGen = (S.colorGen || 0) + 1;
  S.colorPendingList = [];
  pageCache.clear();
  // 换卷时整屏轻轻滑走再滑进来，不再是硬切
  const dir = delta > 0 ? 1 : -1;
  if (el.stage) {
    el.stage.style.transition = 'opacity .16s ease, transform .16s ease';
    el.stage.style.opacity = '0';
    el.stage.style.transform = `translateX(${-dir * 34}px)`;
    await sleep(150);
  }
  dropURLs();
  const start = atEnd ? Math.max(0, (target.pageCount || 1) - 1) : 0;
  await openReader(target.id, start);
  if (el.stage) {
    el.stage.style.transition = 'none';
    el.stage.style.transform = `translateX(${dir * 34}px)`;
    el.stage.style.opacity = '0';
    requestAnimationFrame(() => {
      el.stage.style.transition = 'opacity .22s ease, transform .22s ease';
      el.stage.style.opacity = '1';
      el.stage.style.transform = 'translateX(0)';
      setTimeout(() => { el.stage.style.transition = ''; }, 280);
    });
  }
}

/* ---------- 无缝阅读：读到本卷最后一页继续翻，自动进下一话 ---------- */
function nextVolume() {
  if (!prefs().seamless || S.segments.length > 1) return null;
  return S.vols[S.volPos + 1] || null;
}

function prevVolume() {
  if (!prefs().seamless || S.segments.length > 1) return null;
  return S.vols[S.volPos - 1] || null;
}

/* 滚动模式：在卷首 / 卷末放接续入口，滚到底或拉过头就能进下一话 / 上一话 */
function paintVolSentinel() {
  if (!el.scroll) return;
  el.scroll.querySelectorAll('.rd-next-vol, .rd-prev-vol').forEach((n) => n.remove());
  if (S.mode !== 'vertical') return;
  const prev = prevVolume();
  const next = nextVolume();
  if (prev) {
    const top = document.createElement('button');
    top.type = 'button';
    top.className = 'rd-next-vol rd-prev-vol';
    top.innerHTML = `<span>${esc(t('reader.prevVolume'))}</span><b>${esc(String(prev.serial || prev.title || ''))}</b>`;
    top.addEventListener('click', (e) => {
      e.stopPropagation();
      goVolume(-1, true);
    });
    el.scroll.insertBefore(top, el.scroll.firstChild);
  }
  if (next) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rd-next-vol';
    btn.innerHTML = `<span>${esc(t('reader.nextVolume'))}</span><b>${esc(String(next.serial || next.title || ''))}</b>`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      goVolume(1);
    });
    el.scroll.appendChild(btn);
  }
}

/* ---------- 阅读时钟 ---------- */
function paintClock() {
  if (!el.clock) return;
  const show = prefs().readerClock !== false;
  el.clock.hidden = !show;
  if (!show) return;
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  el.clock.textContent = prefs().readerClockSeconds !== false
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function startClock() {
  stopClock();
  paintClock();
  S.clockTimer = setInterval(paintClock, 1000);
}

function stopClock() {
  if (S.clockTimer) clearInterval(S.clockTimer);
  S.clockTimer = 0;
}

/* ---------- 阅读全屏 ---------- */
function enterReaderFullscreen() {
  if (!prefs().readerFullscreen || !window.manbox?.window) return;
  window.manbox.window('fullscreen', true)
    .then((on) => { S.fullscreenEntered = !!on; })
    .catch(() => {});
}

function exitReaderFullscreen() {
  if (!window.manbox?.window) return;
  const done = () => {
    S.fullscreenEntered = false;
    window.manbox.window('fullscreen', false).catch(() => {});
  };
  if (typeof window.manbox.windowState === 'function') {
    window.manbox.windowState()
      .then((state) => { if (state && state.fullscreen) done(); })
      .catch(() => { if (S.fullscreenEntered) done(); });
  } else if (S.fullscreenEntered) {
    done();
  }
}

/* 退出阅读：先把界面收起来，进度异步写库。
   iOS 上 IndexedDB 偶尔会卡住，以前 await 保存导致点了退出没反应。 */
function progressSnapshot() {
  if (!S.comic) return null;
  const { seg, local } = segAt(S.index);
  let offset = 0;
  if (S.mode === 'vertical') {
    const page = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
    offset = page ? Math.max(0, el.scroll.scrollTop - page.offsetTop) : 0;
  }
  return { id: seg.comic.id, index: local, pages: seg.count, mode: S.mode, fit: S.fit, offset };
}

async function persistSnapshot(snap) {
  if (!snap) return;
  if (REMOTE.active && snap.id === REMOTE.id) {
    saveRemoteProgress(snap.id, snap.index);
    return;
  }
  const fresh = await getComic(snap.id);
  if (!fresh) return;
  fresh.lastPage = snap.index;
  fresh.progress = snap.pages ? (snap.index + 1) / snap.pages : 0;
  fresh.readAt = Date.now();
  fresh.mode = snap.mode;
  fresh.fit = snap.fit;
  fresh.scrollOffset = snap.mode === 'vertical' ? snap.offset : 0;
  await putComic(fresh);
  const seg = S.segments.find((s) => s.comic.id === snap.id);
  if (seg) seg.comic = { ...seg.comic, ...fresh };
  if (S.comic && S.comic.id === snap.id) S.comic = fresh;
}

export async function closeReader() {
  if (!S.active) return;
  if (isWatermarkOpen()) closeWatermark();
  closePageEditor();
  const snap = progressSnapshot();
  S.colorPendingList = [];
  S.active = false;
  if (S.flipTimer) { clearTimeout(S.flipTimer); S.flipTimer = 0; S.flipPending = -1; }
  S.flipLock = 0;
  stopClock();
  exitReaderFullscreen();
  resetZoom(false);
  clearTimeout(S.colorNoteTimer);
  if (el.colorNote) el.colorNote.hidden = true;
  hideTransProg();
  el.reader.hidden = true;
  document.body.classList.remove('is-locked', 'reader-open', 'reader-remote');
  const wasRemote = REMOTE.active;
  const remoteClose = REMOTE.onClose;
  if (wasRemote) {
    REMOTE.active = false;
    REMOTE.cache.clear();
    REMOTE.images = [];
    REMOTE.onClose = null;
    REMOTE.anim = null;
    REMOTE.animStarted = false;
    if (REMOTE.animStop) { try { REMOTE.animStop(); } catch (e) { /* 忽略 */ } REMOTE.animStop = null; }
  }
  if (S.io) { S.io.disconnect(); S.io = null; }
  const workStrip = document.getElementById('rd-works');
  if (workStrip) workStrip.remove();
  REMOTE.works = null;
  if (wasRemote && remoteClose) { try { remoteClose(); } catch (e) { /* 忽略 */ } }
  el.flip.innerHTML = '';
  el.scroll.innerHTML = '';
  dropURLs();
  S.tr = null;
  S.transOpen = false;
  persistSnapshot(snap).catch(() => {});
  // 只把这一本的进度交给书架，不要触发整排藏书重绘
  window.dispatchEvent(new CustomEvent('manbox:library-changed', {
    detail: snap ? { soft: true, id: snap.id, lastPage: snap.index, progress: snap.pages ? (snap.index + 1) / snap.pages : 0 } : { soft: true },
  }));
}

/* ---------- 页面尺寸 ---------- */
function stageW() {
  return el.stage.clientWidth || window.innerWidth;
}

/* ---------- 图片加载 ---------- */
function pageURL(idx, ready) {
  let rec = S.urls.get(idx);
  if (rec) return rec.promise;
  rec = { url: null, promise: null };
  rec.promise = (ready ? Promise.resolve(ready) : pageBlob(idx)).then((blob) => {
    if (!blob) throw new Error('missing');
    rec.url = URL.createObjectURL(blob);
    return rec.url;
  }).catch((e) => {
    S.urls.delete(idx);
    throw e;
  });
  S.urls.set(idx, rec);
  return rec.promise;
}

/* 优先用本地核心的成品图，其次已缓存的上色图，最后原图。
   没缓存的上色放到图片显示之后异步做，避免整页先消失。 */
async function pageBlob(idx) {
  const { seg, local } = segAt(idx);
  const cid = (seg.comic || S.comic).id;
  if (S.showTr) {
    const row = await getTrPage(cid, local).catch(() => null);
    if (row && row.blob) {
      S.trPages.add(idx);
      return row.blob;
    }
    // 只有确认这一页确实没有成品图时才从可用列表里去掉；
    // 切到原图时不查数据库，也就不能清，否则译图按钮会永久变灰
    S.trPages.delete(idx);
  }
  if (S.colorize && !S.colorBroken && !S.colorFail.has(idx)) {
    const colored = await getColorPage(cid, local).catch(() => null);
    if (colored && colored.blob) {
      S.colorPages.add(idx);
      S.colorShown.add(idx);
      return colored.blob;
    }
  }
  S.colorShown.delete(idx);
  return getPage(cid, local);
}

/* ---------- 上色：先显示原图，算好后做黑白→彩色消融 ---------- */
function colorObjectURL(idx, blob) {
  const old = S.colorUrls.get(idx);
  if (old) URL.revokeObjectURL(old);
  const url = URL.createObjectURL(blob);
  S.colorUrls.set(idx, url);
  return url;
}

function showColorBusy(page) {
  const zoom = page.querySelector('.rd-zoom');
  if (!zoom) return { remove() {} };
  const busy = document.createElement('div');
  busy.className = 'rd-color-busy';
  busy.innerHTML = `<span class="ink" aria-hidden="true"><i></i><i></i><i></i></span><em>${esc(t('color.inferring'))}</em>`;
  zoom.appendChild(busy);
  return busy;
}

/* 溶解切换：用 JS 逐帧改径向遮罩，Safari 不支持 clip-path 过渡也能跑，
   桌面 / Android / iOS 看到的是同一套动画。 */
const DISSOLVE_MS = 820;

function dissolveLayer(img, url) {
  const zoom = img.closest('.rd-zoom');
  if (!zoom || !img.isConnected) return false;
  const old = zoom.querySelector('.rd-color-reveal');
  if (old) old.remove();
  const overlay = document.createElement('img');
  overlay.className = 'rd-color-reveal';
  overlay.alt = '';
  overlay.draggable = false;
  const paint = (p) => {
    const stop = p * 150;
    const soft = Math.max(0, stop - 26);
    const mask = `radial-gradient(circle at 50% 46%, #000 ${soft}%, rgba(0,0,0,.72) ${stop}%, transparent ${Math.min(100, stop + 8)}%)`;
    overlay.style.webkitMaskImage = mask;
    overlay.style.maskImage = mask;
    overlay.style.opacity = String(Math.min(1, 0.35 + p * 0.65));
    overlay.style.filter = `blur(${(1 - p) * 5}px) saturate(${0.55 + p * 0.45})`;
  };
  paint(0);
  overlay.style.visibility = 'hidden';
  zoom.appendChild(overlay);
  preload(url).then(() => {
    if (!overlay.isConnected) return;
    overlay.onerror = () => {
      overlay.remove();
      img.classList.add('is-ready');
    };
    overlay.src = url;
    overlay.style.visibility = '';
    const started = performance.now();
    const step = (now) => {
      const p = Math.min(1, (now - started) / DISSOLVE_MS);
      paint(p);
      if (p < 1) {
        requestAnimationFrame(step);
        return;
      }
      img.src = url;
      img.classList.add('is-ready');
      overlay.remove();
    };
    requestAnimationFrame(step);
  });
  return true;
}

function revealColor(img, url) {
  if (!dissolveLayer(img, url)) {
    img.src = url;
    img.classList.add('is-ready');
  }
}

async function maybeColorPage(page, img, idx) {
  if (!S.colorize || S.colorBroken || S.colorFail.has(idx) || S.colorSkip.has(idx)) return;
  if (S.colorTarget && !S.colorTarget.has(idx)) return;
  if (S.colorShown.has(idx) || S.trPages.has(idx)) return;
  const { seg, local } = segAt(idx);
  const cid = seg.comic.id;
  const cached = await getColorPage(cid, local).catch(() => null);
  let blob = cached && cached.blob;
  if (!blob) {
    const base = await getPage(cid, local).catch(() => null);
    if (!base) return;
    // GIF / 动图不参与上色：上色会把它压成一张静态图
    if (/gif|animated/i.test(base.type || '')) {
      S.colorSkip.add(idx);
      return;
    }
    // 已经是彩色的页面不用再上色
    if (await looksColored(base)) {
      S.colorSkip.add(idx);
      return;
    }
    const busy = showColorBusy(page);
    try {
      blob = await colorizeInto(idx);
    } catch (e) {
      busy.remove();
      S.colorFail.add(idx);
      if (!S.colorBroken) {
        S.colorBroken = true;
        toast(tf('color.pageFail', { msg: e.message }), 4600);
      }
      return;
    } finally {
      busy.remove();
    }
  }
  if (!blob || !S.active || !S.colorize || !img.isConnected) return;
  const url = colorObjectURL(idx, blob);
  revealColor(img, url);
}

/* 整页上色：同一页只跑一次，前后页排队算，避免同时吃满 CPU */
let colorQueue = Promise.resolve();

function colorizeInto(idx) {
  if (S.colorJob && S.colorJob.idx === idx) return S.colorJob.promise;
  if (S.colorPending.has(idx)) return S.colorPending.get(idx);
  const job = { idx, promise: null };
  const task = colorQueue.then(async () => {
    if (!S.active || !S.colorize) return null;
    if (S.colorTarget && !S.colorTarget.has(idx)) return null;
    const { seg, local } = segAt(idx);
    const cid = seg.comic.id;
    // 已经上过色的页直接复用缓存，不再跑一遍推理
    const cached = await getColorPage(cid, local).catch(() => null);
    if (cached && cached.blob) {
      S.colorPages.add(idx);
      return cached.blob;
    }
    const blob = await getPage(cid, local);
    if (!blob) throw new Error(t('core.noPage'));
    const wanted = Number(prefs().colorLongSide);
    const longSide = [256, 384, 576].includes(wanted) ? wanted : 384;
    const out = await colorizeBlob(blob, {
      longSide,
      onProgress: (p) => { if (S.active) paintColorNote(p); },
    });
    if (S.active) {
      await putColorPage(cid, local, out, { longSide, engine: 'manga-colorizer-int8' });
      S.colorPages.add(idx);
    }
    finishColorNote();
    return out;
  }).catch((e) => {
    if (el.colorNote) el.colorNote.hidden = true;
    throw e;
  }).finally(() => {
    S.colorPending.delete(idx);
    if (S.colorJob === job) S.colorJob = null;
  });
  colorQueue = task.catch(() => {});
  job.promise = task;
  S.colorPending.set(idx, task);
  S.colorJob = job;
  return task;
}

function paintColorNote(p) {
  if (!el.colorNote) return;
  clearTimeout(S.colorNoteTimer);
  el.colorNote.hidden = false;
  if (p.stage === 'download') {
    el.colorNote.textContent = tf('color.downloading', { p: Math.round(p.pct) });
  } else if (p.stage === 'post') {
    el.colorNote.textContent = t('color.post');
  } else {
    el.colorNote.textContent = t('color.inferring');
  }
}

function finishColorNote() {
  if (!el.colorNote) return;
  el.colorNote.textContent = t('color.done');
  clearTimeout(S.colorNoteTimer);
  S.colorNoteTimer = setTimeout(() => { el.colorNote.hidden = true; }, 1600);
}

/* ---------- 后台上色：把本卷剩下的页排队算完，切到别的应用也继续 ---------- */
function autoColorEnabled() {
  return !!(S.colorize && !S.colorBroken && prefs().colorAuto);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function queueColorPages(from) {
  if (!autoColorEnabled() || !S.comic) return;
  const list = [];
  const push = (i) => {
    if (i < 0 || i >= S.pages) return;
    if (S.colorPages.has(i) || S.colorSkip.has(i) || S.colorFail.has(i) || S.trPages.has(i)) return;
    list.push(i);
  };
  if (S.colorTarget) {
    [...S.colorTarget].sort((a, b) => a - b).forEach(push);
  } else {
    // 只排当前这一卷，多卷无缝时不要把整个系列几千页都塞进队列
    const seg = S.segments[S.segIndex] || { offset: 0, count: S.pages };
    const begin = Math.max(seg.offset, from | 0);
    const end = seg.offset + seg.count;
    for (let i = begin; i < end; i++) push(i);
  }
  S.colorPendingList = list;
  runColorQueue();
}

async function runColorQueue() {
  if (S.colorQueueRun || !autoColorEnabled() || !S.comic) return;
  S.colorQueueRun = true;
  const gen = S.colorGen || 0;
  try {
    while (S.active && S.colorize && !S.colorBroken && S.colorPendingList.length && (S.colorGen || 0) === gen) {
      const idx = S.colorPendingList.shift();
      if (S.colorPages.has(idx) || S.colorSkip.has(idx) || S.colorFail.has(idx)) continue;
      // 已经有本地译图的页不重画
      const { seg, local } = segAt(idx);
      const trp = await getTrPage(seg.comic.id, local).catch(() => null);
      if (trp) { S.trPages.add(idx); continue; }
      // 正在看的这一页优先，等它算完再轮到后台
      while (S.active && S.colorPending.has(S.index)) await sleep(220);
      try {
        const out = await colorizeInto(idx);
        if (out) {
          S.colorAutoDone++;
          paintQueueNote();
        }
      } catch (e) { /* 单页失败不打断整卷 */ }
      // 每页之间喘口气，避免后台把 CPU 一直占满
      await sleep(320);
    }
  } finally {
    S.colorQueueRun = false;
  }
}

function paintQueueNote() {
  if (!el.colorNote || !S.active || !S.colorPendingList.length) return;
  clearTimeout(S.colorNoteTimer);
  el.colorNote.hidden = false;
  el.colorNote.textContent = tf('color.background', { n: S.colorPendingList.length });
  S.colorNoteTimer = setTimeout(() => { if (el.colorNote) el.colorNote.hidden = true; }, 1500);
}

async function toggleColorize() {
  if (S.colorBusyToggle) return;
  S.colorBusyToggle = true;
  try {
    if (!S.colorize) {
      // 这一页已经有彩色缓存时直接切回彩色，像普通开关一样；
      // 只有还没上过色才弹选页面板
      const cur = segAt(S.index);
      const cached = await getColorPage(cur.seg.comic.id, cur.local).catch(() => null);
      if (cached && cached.blob) {
        S.colorTarget = null;
        S.colorize = true;
      } else {
        const pages = await openPagePicker({
          scope: 'chain',
          title: t('color.pickPages'),
          initial: Array.from({ length: S.pages }, (_, i) => i),
          confirmText: t('color.pickOk'),
        });
        if (!pages || !pages.length) return;
        // 全选就当作整条页流都上色，翻到别的卷也继续；部分选择只作用在选中的页
        S.colorTarget = pages.length >= S.pages ? null : new Set(pages);
        S.colorize = true;
      }
    } else {
      S.colorize = false;
      S.colorTarget = null;
    }
    S.colorJob = null;
    S.colorFail = new Set();
    S.colorBroken = false;
    S.colorSkip = new Set();
    S.colorShown = new Set();
    paintColorToggle();
    el.colorNote.hidden = true;
    await savePrefs({ colorizeOn: S.colorize });
    if (S.comic) {
      S.comic.colorize = S.colorize;
      // 只补 colorize 字段，避免用打开时的旧对象覆盖刚保存的阅读进度
      getComic(S.comic.id).then((fresh) => {
        if (!fresh) return;
        fresh.colorize = S.colorize;
        return putComic(fresh);
      }).catch(() => {});
    }

    const idx = S.index;
    const pageEl = S.mode === 'vertical'
      ? el.scroll.querySelector(`.rd-page[data-idx="${idx}"]`)
      : currentPageEl();
    const img = pageEl ? pageEl.querySelector('.rd-zoom > img') : null;
    // 当前页重新取一次图源：开上色取彩图，关掉取原图
    S.urls.delete(idx);
    let nextUrl = null;
    try { nextUrl = await pageURL(idx); } catch (e) { nextUrl = null; }
    let dissolved = false;
    if (img && nextUrl && img.dataset.srcUrl !== nextUrl) {
      dissolved = dissolveLayer(img, nextUrl);
      if (dissolved) await new Promise((r) => setTimeout(r, DISSOLVE_MS + 80));
    }
    if (!dissolved && pageEl) {
      pageEl.dataset.loaded = '0';
      pageEl.dataset.retried = '0';
      loadPage(pageEl, idx);
    }

    // 其它页不抽走地址、不删节点：只标记成待换源，翻过去时按新状态重新加载。
    // 这样切换上色不会让正在显示的邻页变黑，也不会在溶解动画中把后面的图弄丢。
    if (S.mode === 'vertical') {
      for (const node of el.scroll.querySelectorAll('.rd-page')) {
        if (Number(node.dataset.idx) === idx) continue;
        node.dataset.loaded = '0';
        if (S.io) S.io.observe(node);
      }
    } else {
      for (const [key, node] of pageCache) {
        if (key === idx) continue;
        node.dataset.loaded = '0';
      }
      for (const node of el.flip.children) {
        const key = Number(node.dataset.idx);
        if (Number.isFinite(key) && key !== idx) node.dataset.loaded = '0';
      }
    }

    updateHud();
    showChrome();
    if (S.colorize) {
      toast(S.colorTarget && S.colorTarget.size < S.pages
        ? tf('color.onPartialToast', { n: S.colorTarget.size })
        : t('color.onToast'), 2800);
      queueColorPages(S.index);
    } else {
      S.colorPendingList = [];
      toast(t('color.offToast'), 2000);
    }
  } finally {
    S.colorBusyToggle = false;
  }
}

function paintColorToggle() {
  if (!el.colorToggle) return;
  el.colorToggle.classList.toggle('is-on', S.colorize);
  el.colorToggle.setAttribute('aria-pressed', S.colorize ? 'true' : 'false');
  el.colorToggle.title = S.colorize ? t('reader.colorOffTitle') : t('reader.colorTitle');
}

function dropURLs() {
  S.urls.forEach((rec) => { if (rec.url) URL.revokeObjectURL(rec.url); });
  S.urls.clear();
  S.colorUrls.forEach((url) => URL.revokeObjectURL(url));
  S.colorUrls.clear();
  videoPlayers.forEach((player) => { try { player.destroy(); } catch (e) { /* 忽略 */ } });
  videoPlayers.clear();
  videoUrls.forEach((url) => { try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ } });
  videoUrls.clear();
  decoded.clear();
  pageCache.clear();
  anchor = null;
}

function cleanupURLs() {
  // 只回收确定没人用的地址：当前页前后 3 页、缓存里的节点、还有画面上的节点都要留着。
  // 之前按「前后 2 页」硬砍，正在加载 / 刚被复用的节点会被抽走地址，于是整页变黑再也不出来。
  const keep = new Set();
  for (let i = S.index - 3; i <= S.index + 3; i++) {
    if (i >= 0 && i < S.pages) keep.add(i);
  }
  for (const idx of pageCache.keys()) keep.add(idx);
  for (const node of el.flip.children) {
    const idx = Number(node.dataset.idx);
    if (Number.isFinite(idx)) keep.add(idx);
  }
  for (const [idx, rec] of S.urls) {
    if (keep.has(idx)) continue;
    if (rec.url) {
      URL.revokeObjectURL(rec.url);
      decoded.delete(rec.url);
    }
    S.urls.delete(idx);
  }
}

function pruneCache() {
  if (S.mode === 'vertical') { pageCache.clear(); return; }
  for (const idx of [...pageCache.keys()]) {
    if (Math.abs(idx - S.index) > 2) pageCache.delete(idx);
  }
}

/* 占位高度同时算出整页 / 适宽两种，挂成 CSS 变量；
   切换时只改容器 class，浏览器一次重排，不再逐页写样式 */
function applyPlaceholder(page, idx) {
  const ratio = clamp(Number(S.aspects[idx]) || 1.42, 0.35, 4);
  const baseW = Math.min(880, (el.scroll && el.scroll.clientWidth) || stageW());
  const full = Math.round(baseW * ratio);
  const cap = (el.stage && el.stage.clientHeight) || window.innerHeight || full;
  page.style.setProperty('--phw', `${full}px`);
  page.style.setProperty('--phc', `${Math.round(Math.min(full, cap))}px`);
}

/* 远处只留一个撑好高度的空壳：整条页流几千页时，开书不用给每页都建 4 个节点 */
function makeShell(idx) {
  const page = document.createElement('div');
  page.className = 'rd-page is-shell';
  page.dataset.idx = String(idx);
  page.dataset.shell = '1';
  applyPlaceholder(page, idx);
  return page;
}

function upgradeShell(page, idx) {
  if (page.dataset.shell !== '1') return false;
  delete page.dataset.shell;
  page.classList.remove('is-shell');
  const zoom = document.createElement('div');
  zoom.className = 'rd-zoom';
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  const layer = document.createElement('div');
  layer.className = 'tx-layer';
  zoom.append(img, layer);
  page.append(zoom);
  return true;
}

function makePage(idx, { lazy = false } = {}) {
  const cacheable = S.mode !== 'vertical';
  if (cacheable) {
    const cached = pageCache.get(idx);
    if (cached) {
      cached.classList.toggle('fit-width', S.fit === 'width' || cached.dataset.tall === '1');
      // 复用的节点如果地址已经被回收，就当没加载过，重新来一遍
      const img = cached.querySelector('img');
      const rec = S.urls.get(idx);
      /* 视频页不在这张地址表里：只要播放器还在，就别把它重置成未加载 */
      const keepVideo = cached.classList.contains('is-video') && !!cached._videoPlayer;
      if (!keepVideo && cached.dataset.loaded === '1' && img && (!rec || (rec.url && img.dataset.srcUrl !== rec.url))) {
        cached.dataset.loaded = '0';
        cached.dataset.retried = '0';
        img.classList.remove('is-ready');
        cached.classList.remove('is-ready');
      }
      if (!lazy && cached.dataset.loaded !== '1') loadPage(cached, idx);
      return cached;
    }
  }
  const page = document.createElement('div');
  page.className = 'rd-page';
  page.dataset.idx = String(idx);
  // 适宽只作用在翻页模式；滚动模式交给容器上的 class
  if (S.mode !== 'vertical' && (S.fit === 'width' || (Number(S.aspects[idx]) || 0) > 2.2)) page.classList.add('fit-width');
  if (S.mode === 'vertical') {
    // 已知比例就先占好高度，图片加载完页面不会跳
    applyPlaceholder(page, idx);
  }
  const zoom = document.createElement('div');
  zoom.className = 'rd-zoom';
  const img = document.createElement('img');
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  const layer = document.createElement('div');
  layer.className = 'tx-layer';
  zoom.append(img, layer);
  page.append(zoom);
  if (cacheable) pageCache.set(idx, page);
  if (!lazy) loadPage(page, idx);
  return page;
}

function renderMissing(page, idx) {
  page.classList.add('is-missing');
  page.innerHTML = `<div class="rd-missing">
    <b>${esc(tf('reader.missingTitle', { n: idx + 1 }))}</b>
    <p>${esc(t('reader.missingText'))}</p>
    <button type="button">${esc(t('reader.retry'))}</button>
  </div>`;
  page.querySelector('button').addEventListener('click', (e) => {
    e.stopPropagation();
    pageCache.delete(idx);
    page.classList.remove('is-missing');
    page.innerHTML = '';
    const fresh = makePage(idx);
    page.replaceWith(fresh);
  });
}

let aspectPending = {};
const flushAspects = debounce(async () => {
  if (!Object.keys(aspectPending).length) return;
  const pending = aspectPending;
  aspectPending = {};
  for (const [cid, patch] of Object.entries(pending)) {
    try {
      const fresh = await getComic(cid);
      if (!fresh) continue;
      fresh.aspects = { ...(fresh.aspects || {}), ...patch };
      await putComic(fresh);
      if (S.comic && S.comic.id === cid) S.comic.aspects = fresh.aspects;
      const seg = S.segments.find((s) => s.comic && s.comic.id === cid);
      if (seg) seg.comic.aspects = fresh.aspects;
    } catch (e) { /* 记录失败不影响阅读 */ }
  }
}, 1200);

/* 先把图片解码好再换 src：iOS 的 WKWebView 换 src 会立刻清空旧画面，
   没解码完就会先黑一下。桌面端只是多等一帧，看不出差别。 */
const decoded = new Map();
function preload(url) {
  if (decoded.has(url)) return decoded.get(url);
  const task = new Promise((resolve) => {
    const probe = new Image();
    probe.decoding = 'async';
    probe.onload = () => {
      if (probe.decode) probe.decode().then(resolve, resolve);
      else resolve();
    };
    probe.onerror = () => resolve();
    probe.src = url;
  });
  decoded.set(url, task);
  return task;
}

function loadPage(page, idx) {
  if (page.dataset.loaded === '1') return;
  page.dataset.loaded = '1';
  /* 视频条目：直接用自制播放器播放，不再当成图片解码 */
  if (REMOTE.active && isVideoURL(REMOTE.images[idx])) { loadRemoteVideo(page, idx); return; }
  if (!REMOTE.active) {
    /* 书架里存下来的视频页：先探一下这一页是不是视频，是就交给自制播放器 */
    pageBlob(idx).then(async (blob) => {
      if (!page.isConnected) { page.dataset.loaded = '0'; return; }
      const mime = await sniffVideoMime(blob);
      if (mime) { startLocalVideo(page, idx, blob, mime); return; }
      loadImagePage(page, idx, pageURL(idx, blob));
    }).catch(() => loadImagePage(page, idx));
    return;
  }
  loadImagePage(page, idx);
}

/* 图片页：拿到地址后先解码，再一次性点亮 */
function loadImagePage(page, idx, urlPromise) {
  (urlPromise || pageURL(idx)).then(async (url) => {
    const img = page.querySelector('img');
    if (!img) return;
    await preload(url);
    // 解码期间这一页可能已经被快速翻页移出画面：把 loaded 还回去，
    // 否则节点被缓存复用时会一直停在空白状态，后面的页也跟着“消失”
    const rec = S.urls.get(idx);
    if (!img.isConnected || (rec && rec.url && rec.url !== url)) {
      page.dataset.loaded = '0';
      return;
    }
    if (img.dataset.srcUrl === url && img.classList.contains('is-ready')) return;

    // 地址失效（对象 URL 已被回收）时重新取一次，避免永久黑屏
    img.onerror = () => {
      if (!img.isConnected) return;
      img.classList.remove('is-ready');
      page.classList.remove('is-ready');
      const tries = Number(page.dataset.retried) || 0;
      if (tries >= 2) return;
      page.dataset.retried = String(tries + 1);
      page.dataset.loaded = '0';
      S.urls.delete(idx);
      if (img.dataset.srcUrl) decoded.delete(img.dataset.srcUrl);
      img.dataset.srcUrl = '';
      setTimeout(() => { if (img.isConnected && page.dataset.loaded === '0') loadPage(page, idx); }, 140);
    };

    img.dataset.srcUrl = url;
    img.src = url;
    // 先把这张图解码完，再一次性点亮：不做淡入，翻页不会再「先黑一下」
    if (img.decode) {
      try { await img.decode(); } catch (e) { /* 解码失败时交给 onerror 兜底 */ }
    }
    if (!img.isConnected || img.dataset.srcUrl !== url) return;
    if (!img.naturalWidth && img.complete) return;
    paintPageReady(page, img, idx);
    if (REMOTE.active && idx === 0 && REMOTE.anim) startRemoteAnim(page, img).catch(() => {});
  }).catch(() => {
    page.dataset.loaded = '0';
    renderMissing(page, idx);
  });
}

/* 图片真正可画了：点亮这一页，顺便记下比例、铺译文、排上色 */
function paintPageReady(page, img, idx) {
  img.classList.add('is-ready');
  page.classList.add('is-ready');
  /* 条漫式长图：不管当前是整页还是适宽，单页都改成按宽度铺满、页内滚动 */
  if (S.mode !== 'vertical' && img.naturalWidth > 0) {
    const ratio = img.naturalHeight / img.naturalWidth;
    if (ratio > 2.2) {
      page.dataset.tall = '1';
      page.classList.add('fit-width');
    }
  }
  if (S.mode === 'vertical') {
    page.style.minHeight = '';
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (nw > 0 && nh > 0) {
      const ratio = nh / nw;
      const old = Number(S.aspects[idx]);
      if (!old || Math.abs(old - ratio) > 0.012) {
        S.aspects[idx] = ratio;
        const { seg, local } = segAt(idx);
        const cid = (seg.comic || S.comic).id;
        if (!aspectPending[cid]) aspectPending[cid] = {};
        aspectPending[cid][local] = ratio;
        flushAspects();
      }
    }
    requestAnimationFrame(settleAfterLayout);
  }
  if (S.tr && S.trIdx === idx) paintOverlay(page, S.tr);
  if (!S.colorShown.has(idx)) maybeColorPage(page, img, idx).catch(() => {});
}

/* ---------- 远程视频：带进度条下载，播起来之后才收起静帧（播不了就留静帧，不会黑屏） ---------- */
function videoType(url, header) {
  const ext = (/\.(mp4|webm|m4v|mov)(\?|$)/i.exec(String(url)) || [])[1];
  const byExt = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }[String(ext || '').toLowerCase()];
  const clean = String(header || '').split(';')[0].trim().toLowerCase();
  if (clean.startsWith('video/')) return clean;
  return byExt || 'video/mp4';
}

function fetchVideoBlob(url, headers, onProgress) {
  const parts = [];
  let got = 0;
  let total = 0;
  let ctype = '';
  return new Promise((resolve, reject) => {
    const finish = () => resolve(new Blob(parts, { type: videoType(url, ctype) }));
    /* 桌面端走流式通道：边下边报进度 */
    const handle = streamDownload(url, { headers: headers, timeout: 180000 }, {
      onHead: (head) => {
        const h = head || {};
        ctype = h['content-type'] || h['Content-Type'] || '';
        total = Number(h['content-length'] || h['Content-Length'] || 0);
        onProgress(0, total);
      },
      onData: (chunk) => {
        parts.push(chunk);
        got += chunk.length;
        onProgress(got, total);
      },
      onEnd: finish,
      onError: (msg) => reject(new Error(String(msg || '下载失败'))),
    });
    if (handle) return;
    /* 手机端没有流式通道：fetch 之后按块读，同样给进度 */
    netRequest(url, { headers: headers, timeout: 180000 }).then(async (res) => {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      ctype = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '';
      total = Number((res.headers && (res.headers['content-length'] || res.headers['Content-Length'])) || 0);
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          parts.push(step.value);
          got += step.value.length;
          onProgress(got, total);
        }
        finish();
        return;
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      parts.push(buf);
      onProgress(buf.length, buf.length);
      finish();
    }).catch(reject);
  });
}

const videoUrls = new Set();
const videoPlayers = new Set();

const isVideoURL = (u) => /\.(mp4|webm|m4v|mov)(\?|$)/i.test(String(u || ''));

/* 清掉这一页上的视频：遮罩、播放器、对象地址一起收 */
function clearPageVideo(page) {
  clearTimeout(page._videoGuard);
  page._videoGuard = 0;
  const player = page._videoPlayer;
  if (player) {
    videoPlayers.delete(player);
    try { player.destroy(); } catch (e) { /* 忽略 */ }
    page._videoPlayer = null;
  }
  page.querySelectorAll('.rd-anim-busy, .vp').forEach((node) => node.remove());
  const prev = page.dataset.videoUrl;
  if (prev) {
    try { URL.revokeObjectURL(prev); } catch (e) { /* 忽略 */ }
    videoUrls.delete(prev);
    delete page.dataset.videoUrl;
  }
}

function failPageVideo(page, idx) {
  clearPageVideo(page);
  page.classList.remove('is-video', 'is-ready');
  const img = page.querySelector('img');
  if (img) img.style.visibility = '';
  renderMissing(page, idx);
}

/* 把视频挂到这一页：自制播放器，不用原生控件（原生缓冲转圈会和加载动画叠成两个） */
function mountVideo(page, idx, blob, token, mime) {
  const zoom = page.querySelector('.rd-zoom');
  if (!zoom || !blob) { failPageVideo(page, idx); return; }
  const alive = () => !token || page._videoToken === token;
  /* 类型不对（常见是 application/octet-stream）时补一个，播放器才认 */
  const typed = mime && !/^video\//i.test(String(blob.type || '')) ? new Blob([blob], { type: mime }) : blob;
  const url = URL.createObjectURL(typed);
  /* 不写进 S.urls：那是图片页的地址表，会被按页回收，视频被回收就变黑 */
  videoUrls.add(url);
  page.dataset.videoUrl = url;
  const player = createVideoPlayer({
    src: url,
    autoplay: true,
    loop: true,
    muted: true,
    onReady: () => {
      if (!alive() || !page.isConnected) return;
      clearTimeout(page._videoGuard);
      const img = page.querySelector('img');
      if (img) img.style.visibility = 'hidden';
      page.classList.add('is-ready');
    },
    onError: () => { if (alive()) failPageVideo(page, idx); },
  });
  page._videoPlayer = player;
  videoPlayers.add(player);
  zoom.appendChild(player.el);
  /* 兜底：20 秒还没出画面就退回「页面缺失」，不留一块黑 */
  page._videoGuard = setTimeout(() => {
    if (alive() && !page.classList.contains('is-ready')) failPageVideo(page, idx);
  }, 20000);
}

/* 书架里存下来的视频页：本地 Blob 直接播 */
function startLocalVideo(page, idx, blob, mime) {
  const token = (page._videoToken = (page._videoToken || 0) + 1);
  clearPageVideo(page);
  page.classList.add('is-video');
  page.classList.remove('is-missing');
  mountVideo(page, idx, blob, token, mime);
}

async function loadRemoteVideo(page, idx) {
  const zoom = page.querySelector('.rd-zoom');
  if (!zoom) { renderMissing(page, idx); return; }
  /* 同一页重复加载：先清掉上一次的遮罩和播放器，并用令牌让上一次的任务自己作废 */
  const token = (page._videoToken = (page._videoToken || 0) + 1);
  const alive = () => page._videoToken === token;
  clearPageVideo(page);
  const img = page.querySelector('img');
  if (img) img.style.visibility = '';
  /* 视频页没有静帧撑着，容器要自己给高度，否则播放器塌成 0×0 就是一块黑 */
  page.classList.add('is-video');
  page.classList.remove('is-missing');
  const busy = document.createElement('div');
  busy.className = 'rd-anim-busy';
  busy.innerHTML = '<i></i><em>视频加载中…</em><b class="rd-video-bar"><span></span></b>';
  zoom.appendChild(busy);
  const bar = busy.querySelector('.rd-video-bar span');
  const label = busy.querySelector('em');
  const setProgress = (done, total) => {
    if (!busy.isConnected || !alive()) return;
    if (total > 0) {
      const pct = Math.min(100, Math.round((done / total) * 100));
      if (bar) bar.style.width = pct + '%';
      if (label) label.textContent = '视频加载中 ' + pct + '%（' + (done / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB）';
    } else if (label) {
      label.textContent = '视频加载中 ' + (done / 1048576).toFixed(1) + ' MB';
    }
  };
  try {
    const blob = await fetchVideoBlob(REMOTE.images[idx], REMOTE.headers, setProgress);
    if (!page.isConnected || !S.active || !alive()) { busy.remove(); return; }
    busy.remove();
    mountVideo(page, idx, blob, token);
  } catch (e) {
    busy.remove();
    if (!alive()) return;
    failPageVideo(page, idx);
  }
}

/* ---------- 远程动图：静帧先垫着，帧一到就解码，解码好就用 canvas 逐帧播放 ----------
   画布真正画出第一帧之后才把静帧藏起来：任何一步失败都还留着静帧，不会黑屏。 */
async function startRemoteAnim(page, img) {
  if (!REMOTE.anim || REMOTE.animStarted) return;
  REMOTE.animStarted = true;
  const zoom = page.querySelector('.rd-zoom');
  let busy = null;
  if (zoom) {
    busy = document.createElement('div');
    busy.className = 'rd-anim-busy';
    busy.innerHTML = '<i></i><em>动图加载中…</em>';
    zoom.appendChild(busy);
  }
  const setBusy = (text) => {
    if (!busy) return;
    const em = busy.querySelector('em');
    if (em) em.textContent = text;
  };
  const frames = [];
  const seen = new Set();
  const live = { playing: false, painted: false, stopped: false, canvas: null, ctx: null, layer: null, raf: 0 };
  let out = null;

  const addFrame = (url, delay) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    const rec = { url: url, delay: Math.max(20, Number(delay) || 100), img: new Image(), ok: false };
    rec.img.decoding = 'async';
    rec.img.draggable = false;
    const settle = () => { rec.ok = rec.img.naturalWidth > 0; ensurePlaying(); };
    rec.img.onload = () => { if (rec.img.decode) rec.img.decode().then(settle, settle); else settle(); };
    rec.img.onerror = () => { rec.ok = false; };
    rec.img.src = url;
    frames.push(rec);
  };

  const stop = (revoke) => {
    live.stopped = true;
    if (live.raf) cancelAnimationFrame(live.raf);
    live.raf = 0;
    if (live.canvas) live.canvas.remove();
    if (live.layer) live.layer.remove();
    live.canvas = null;
    live.layer = null;
    if (img.isConnected) img.style.visibility = '';
    if (revoke && out && !out.keep && Array.isArray(out.frames)) {
      out.frames.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) { /* 忽略 */ } });
    }
  };

  function ensurePlaying() {
    if (live.playing || live.stopped || !zoom || !zoom.isConnected) return;
    if (!frames.some((f) => f.ok)) return;
    live.playing = true;
    if (busy) { busy.remove(); busy = null; }
    let ctx = null;
    const canvas = document.createElement('canvas');
    canvas.className = 'rd-anim-canvas';
    try { ctx = canvas.getContext('2d'); } catch (e) { ctx = null; }
    if (ctx) {
      zoom.appendChild(canvas);
      live.canvas = canvas;
      live.ctx = ctx;
    } else {
      const layer = document.createElement('img');
      layer.className = 'rd-anim-layer';
      layer.alt = '';
      layer.draggable = false;
      zoom.appendChild(layer);
      live.layer = layer;
    }
    let cursor = 0;
    let nextAt = 0;
    const paint = (rec) => {
      if (live.canvas) {
        if (live.canvas.width !== rec.img.naturalWidth || live.canvas.height !== rec.img.naturalHeight) {
          live.canvas.width = rec.img.naturalWidth;
          live.canvas.height = rec.img.naturalHeight;
        }
        live.ctx.drawImage(rec.img, 0, 0);
      } else if (live.layer) {
        live.layer.src = rec.url;
      }
      if (!live.painted) {
        live.painted = true;
        img.style.visibility = 'hidden';
      }
    };
    const step = (now) => {
      if (live.stopped) return;
      const host = live.canvas || live.layer;
      if (!host || !host.isConnected || !page.isConnected) return;
      if (!nextAt) nextAt = now;
      if (now < nextAt) { live.raf = requestAnimationFrame(step); return; }
      let pick = -1;
      for (let i = 0; i < frames.length; i++) {
        const idx = (cursor + i) % frames.length;
        if (frames[idx].ok) { pick = idx; break; }
      }
      if (pick >= 0) {
        try { paint(frames[pick]); } catch (e) { /* 这一帧画不了就跳过，下一帧再来 */ }
        nextAt = now + frames[pick].delay;
        cursor = (pick + 1) % frames.length;
      } else {
        nextAt = now + 40;
      }
      live.raf = requestAnimationFrame(step);
    };
    live.raf = requestAnimationFrame(step);
  }

  try {
    const startedAt = Date.now();
    let lastProgress = 0;
    const ticker = setInterval(() => {
      if (Date.now() - lastProgress < 1200) return;
      const secs = Math.round((Date.now() - startedAt) / 1000);
      setBusy('动图加载中 ' + secs + 's' + (secs >= 8 ? ' · 正在边下边播' : '') + '…');
    }, 500);
    try {
      out = await Promise.race([
        REMOTE.anim.load((done, total) => {
          lastProgress = Date.now();
          setBusy(total ? '动图帧 ' + done + '/' + total : '动图加载中…');
        }, (url, delay) => addFrame(url, delay)),
        new Promise((resolve, reject) => {
          setTimeout(() => reject(new Error('anim timeout')), 300000);
        }),
      ]);
    } finally {
      clearInterval(ticker);
    }
    if (out && Array.isArray(out.frames)) {
      const delays = Array.isArray(out.delays) ? out.delays : [];
      out.frames.forEach((u, i) => addFrame(u, delays[i]));
    }
    ensurePlaying();
    if (!live.playing) throw new Error('no frames');
    if (!img.isConnected || !S.active) { stop(true); return; }
    REMOTE.animStop = () => stop(true);
  } catch (e) {
    if (busy) busy.remove();
    stop(false);
    /* 动图准备失败就保留静帧，不影响阅读 */
  }
}

/* ---------- 缩放：整个画面一起放大，排版保持不动 ---------- */
function applyZoom(animate = false) {
  if (!el.view) return;
  el.view.style.transition = animate ? 'transform .24s var(--ease)' : 'none';
  el.view.style.transform = `translate3d(${S.panX}px, ${S.panY}px, 0) scale(${S.zoom})`;
  el.reader.classList.toggle('is-zoomed', S.zoom > 1.001);
  if (S.zoom <= 1.001) el.reader.classList.remove('is-panning');
}

function clampPan() {
  const W = el.stage.clientWidth || window.innerWidth;
  const H = el.stage.clientHeight || window.innerHeight;
  S.panX = clamp(S.panX, W - W * S.zoom, 0);
  // 滚动模式纵向靠滚动，不做纵向平移，上下能一直拖
  if (S.mode === 'vertical') { S.panY = 0; return; }
  S.panY = clamp(S.panY, H - H * S.zoom, 0);
}

/* 以画布上的 (cx, cy) 为锚点缩放，锚点下的画面保持不动 */
function zoomAt(z, cx, cy, animate = false) {
  const next = clamp(z, 1, 5);
  const px = (cx - S.panX) / S.zoom;
  const py = (cy - S.panY) / S.zoom;
  S.zoom = next;
  if (next <= 1.001) {
    S.zoom = 1;
    S.panX = 0;
    S.panY = 0;
  } else {
    S.panX = cx - next * px;
    S.panY = cy - next * py;
  }
  clampPan();
  applyZoom(animate);
}

function resetZoom(animate = true) {
  S.zoom = 1; S.panX = 0; S.panY = 0;
  S.pinch = null;
  applyZoom(animate);
}

function stagePoint(e) {
  const r = el.stage.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

/* ---------- 翻页（左右滑） ---------- */
function renderTrack() {
  const w = stageW();
  if (S.flipTimer) { clearTimeout(S.flipTimer); S.flipTimer = 0; S.flipPending = -1; }
  el.flip.hidden = false;
  el.scroll.hidden = true;
  el.flip.innerHTML = '';
  const leftIdx = S.mode === 'rtl' ? S.index + 1 : S.index - 1;
  const rightIdx = S.mode === 'rtl' ? S.index - 1 : S.index + 1;
  const order = [leftIdx, S.index, rightIdx];
  order.forEach((i) => {
    if (i < 0 || i >= S.pages) {
      const blind = document.createElement('div');
      blind.className = 'rd-page';
      el.flip.appendChild(blind);
      return;
    }
    el.flip.appendChild(makePage(i));
  });
  el.flip.style.transition = 'none';
  el.flip.style.transform = `translate3d(${-w}px,0,0)`;
  void el.flip.offsetWidth;
  S.flipLock = 0;
  cleanupURLs();
  pruneCache();
  preloadNeighbors();
  resetZoom(false);
}

function snapBack() {
  const w = stageW();
  el.flip.style.transition = 'transform .24s var(--ease)';
  el.flip.style.transform = `translate3d(${-w}px,0,0)`;
}

/* 页面像素被改写（去水印）后，丢掉旧缓存重新加载这一页 */
function refreshPagePixels(idx) {
  S.urls.delete(idx);
  pageCache.delete(idx);
  const cu = S.colorUrls.get(idx);
  if (cu) { URL.revokeObjectURL(cu); S.colorUrls.delete(idx); }
  S.colorShown.delete(idx);
  S.colorPages.delete(idx);
  S.trPages.delete(idx);
  S.colorSkip.delete(idx);
  S.colorFail.delete(idx);
  if (S.mode === 'vertical') {
    const page = el.scroll.querySelector(`.rd-page[data-idx="${idx}"]`);
    if (!page) return;
    page.dataset.loaded = '0';
    page.classList.remove('is-ready');
    const img = page.querySelector('img');
    if (img) {
      img.classList.remove('is-ready');
      img.removeAttribute('src');
    }
    const tx = page.querySelector('.tx-layer');
    if (tx) tx.innerHTML = '';
    loadPage(page, idx);
  } else if (idx === S.index) {
    renderTrack();
  }
}

function makeBlind() {
  const blind = document.createElement('div');
  blind.className = 'rd-page';
  blind.dataset.blind = '1';
  return blind;
}

function pageNodeFor(idx) {
  if (idx < 0 || idx >= S.pages) return makeBlind();
  return makePage(idx);
}

/* 翻页完成后只换掉两边的一页，中间的图片节点不摘下来，避免重绘闪烁 */
function rotateTrack(visualSign) {
  const w = stageW();
  const leftIdx = S.mode === 'rtl' ? S.index + 1 : S.index - 1;
  const rightIdx = S.mode === 'rtl' ? S.index - 1 : S.index + 1;
  const order = [leftIdx, S.index, rightIdx];
  el.flip.style.transition = 'none';
  el.flip.style.transform = `translate3d(${-w}px,0,0)`;
  if (visualSign < 0) {
    const first = el.flip.firstElementChild;
    if (first) first.remove();
    el.flip.appendChild(pageNodeFor(order[2]));
  } else {
    const last = el.flip.lastElementChild;
    if (last) last.remove();
    el.flip.insertBefore(pageNodeFor(order[0]), el.flip.firstElementChild);
  }
  // 切换上色 / 译图后，翻过来的这一页可能被标记成待换源，立刻补载
  const center = el.flip.children[1];
  if (center && center.dataset.loaded !== '1') loadPage(center, S.index);
  cleanupURLs();
  pruneCache();
  preloadNeighbors();
  resetZoom(false);
}

function commitFlip(visualSign) {
  const w = stageW();
  // 上一次翻页还没落位时忽略新的翻页请求：
  // 以前连点会让多个定时器用同一个旧页码反复重排，节点被搬走，画面直接变黑
  if (Date.now() < S.flipLock) return;
  const newIndex = S.mode === 'rtl' ? S.index + visualSign : S.index - visualSign;
  if (newIndex < 0 || newIndex >= S.pages) {
    // 滑到本卷尽头：无缝阅读时直接接下一话 / 上一话
    const forward = S.mode === 'rtl' ? visualSign > 0 : visualSign < 0;
    if (forward && nextVolume()) { goVolume(1); return; }
    if (!forward && prevVolume()) { goVolume(-1, true); return; }
    snapBack();
    return;
  }
  S.flipLock = Date.now() + 340;
  el.flip.style.transition = 'transform .3s cubic-bezier(.2,0,0,1)';
  el.flip.style.transform = `translate3d(${-w + visualSign * w}px,0,0)`;
  const prev = S.index;
  S.flipPending = newIndex;
  S.flipTimer = setTimeout(() => {
    S.flipTimer = 0;
    S.flipPending = -1;
    if (!S.active) return;
    S.index = newIndex;
    rotateTrack(visualSign);
    afterIndexChange(prev);
  }, 310);
}

function go(delta) {
  if (S.mode === 'vertical') {
    const target = clamp(S.index + delta, 0, S.pages - 1);
    if (target === S.index) {
      if (delta > 0 && nextVolume()) goVolume(1);
      else if (delta < 0 && prevVolume()) goVolume(-1, true);
      return;
    }
    scrollToIndex(target);
    return;
  }
  if (S.zoom > 1) return;
  const visual = S.mode === 'rtl' ? delta : -delta;
  const newIndex = S.mode === 'rtl' ? S.index + visual : S.index - visual;
  if (newIndex < 0 || newIndex >= S.pages) {
    // 无缝阅读：最后一页再往前翻，直接接下一话；第一页往回翻接上一话的最后一页
    if (delta > 0 && nextVolume()) { goVolume(1); return; }
    if (delta < 0 && prevVolume()) { goVolume(-1, true); return; }
  }
  commitFlip(visual);
}

/* ---------- 滚动模式 ---------- */
function captureAnchor() {
  if (S.mode !== 'vertical') { anchor = null; return; }
  const page = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
  anchor = page ? { el: page, top: page.offsetTop } : null;
}

/* 上面的图片陆续加载会改变高度，这里补偿滚动位置，避免画面自己往上跑 */
function settleAfterLayout() {
  if (!anchor || !anchor.el || S.mode !== 'vertical' || !S.active) return;
  // 用户正在拖动 / 滚动时先别抢滚动位置，等停手再补一次
  if (Date.now() - S.userAt < 320) {
    clearTimeout(S.settleTimer);
    S.settleTimer = setTimeout(() => settleAfterLayout(), 360);
    return;
  }
  const top = anchor.el.offsetTop;
  const d = top - anchor.top;
  if (d) el.scroll.scrollTop += d;
  anchor.top = top;
}

/* 无缝阅读会把整个系列铺成一条长页流，读到后面时把远处的图片卸掉，
   只留撑好高度的占位，避免十几卷的图片一直占着内存 */
const pruneVertical = debounce(() => {
  if (!S.active || S.mode !== 'vertical') return;
  el.scroll.querySelectorAll('.rd-page').forEach((node) => {
    const i = Number(node.dataset.idx);
    if (!Number.isFinite(i)) return;
    if (Math.abs(i - S.index) <= 12) return;
    if (node.dataset.loaded !== '1') return;
    const img = node.querySelector('img');
    if (!img || !img.getAttribute('src')) return;
    // 用比例占位（整页 / 适宽两套高度都已存好），切适配方式时也不会跳
    node.style.minHeight = '';
    applyPlaceholder(node, i);
    node.dataset.loaded = '0';
    node.classList.remove('is-ready');
    img.classList.remove('is-ready');
    img.removeAttribute('src');
    img.dataset.srcUrl = '';
    const rec = S.urls.get(i);
    if (rec && rec.url) {
      URL.revokeObjectURL(rec.url);
      decoded.delete(rec.url);
    }
    S.urls.delete(i);
    // 回来时再重新按需加载
    if (S.io) S.io.observe(node);
  });
}, 700);

function renderVertical(restore = true) {
  pageCache.clear();
  anchor = null;
  el.flip.hidden = true;
  el.flip.innerHTML = '';
  el.scroll.hidden = false;
  el.scroll.innerHTML = '';
  el.scroll.classList.toggle('is-fit-width', S.fit === 'width');
  verticalNodes = [];
  if (S.io) { S.io.disconnect(); S.io = null; }

  S.io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const page = en.target;
      S.io.unobserve(page);
      const idx = Number(page.dataset.idx);
      upgradeShell(page, idx);
      loadPage(page, idx);
    });
  }, { root: el.scroll, rootMargin: '1600px 0px' });

  const frag = document.createDocumentFragment();
  // 只有当前位置附近的页先建完整节点，远处的等滚过去再补
  const near = (i) => S.pages <= 400 || Math.abs(i - S.index) <= 60;
  for (let i = 0; i < S.pages; i++) {
    const page = near(i) ? makePage(i, { lazy: true }) : makeShell(i);
    frag.appendChild(page);
    S.io.observe(page);
  }
  el.scroll.appendChild(frag);
  verticalNodes = Array.from(el.scroll.querySelectorAll('.rd-page'));

  if (restore) {
    // 只定位一次；不要再反复跳，否则用户往下滚时会被拽回去
    const offset = Math.max(0, S.pendingOffset || 0);
    S.pendingOffset = 0;
    requestAnimationFrame(() => {
      if (!S.active || S.mode !== 'vertical') return;
      const target = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
      if (target) el.scroll.scrollTop = Math.max(0, target.offsetTop + offset);
      captureAnchor();
    });
  }
  paintVolSentinel();
  resetZoom(false);
  updateHud();
}

function scrollToIndex(index) {
  const page = el.scroll.querySelector(`.rd-page[data-idx="${index}"]`);
  if (page) el.scroll.scrollTo({ top: page.offsetTop, behavior: 'smooth' });
  S.index = index;
  afterIndexChange(index);
}

function onScroll() {
  if (!S.active || S.mode !== 'vertical') return;
  // 刚从滑条跳页时，以滑条选的页为准，不让居中计算改写页码
  if (Date.now() < S.sliderLock) {
    updateProgressOnly();
    saveProgressDebounced();
    return;
  }
  const box = el.scroll;
  const mid = box.scrollTop + box.clientHeight / 2;
  const idx = pageAtY(mid);
  if (idx !== S.index) {
    const prev = S.index;
    S.index = idx;
    afterIndexChange(prev);
    captureAnchor();
  } else {
    updateProgressOnly();
  }
  saveProgressDebounced();
  pruneVertical();
}

/* 整条页流可能有几千页，滚动时不能再逐页量高度：页节点是有序的，直接二分 */
let verticalNodes = [];
function pageAtY(mid) {
  if (!verticalNodes.length) return S.index;
  let lo = 0;
  let hi = verticalNodes.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    const p = verticalNodes[m];
    const top = p.offsetTop;
    const bottom = top + p.offsetHeight;
    if (mid < top) hi = m - 1;
    else if (mid >= bottom) lo = m + 1;
    else return Number(p.dataset.idx);
  }
  return S.index;
}

/* ---------- 模式切换 ---------- */
async function renderMode(restore) {
  el.flip.style.transform = '';
  if (S.mode === 'vertical') {
    renderVertical(restore);
  } else {
    if (S.io) { S.io.disconnect(); S.io = null; }
    renderTrack();
  }
  updateHud();
}

/* ---------- 界面状态 ---------- */
function updateHud() {
  const { seg, local } = segAt(S.index);
  const total = seg.count || S.pages;
  if (el.page) {
    if ('value' in el.page) el.page.value = String(local + 1);
    else el.page.textContent = local + 1;
  }
  if (el.total) el.total.textContent = total;
  if (el.slider) {
    el.slider.max = String(Math.max(1, total));
    el.slider.value = String(local + 1);
    el.slider.setAttribute('aria-valuetext', `${local + 1} / ${total}`);
  }
  paintHeader(seg);
  updateProgressOnly();
  updateFitLabel();
  updateTrToggle();
  updateTxToggle();
  setSelector(el.modes, S.mode);
}

/* 跨卷时书名、卷号、页数一起换，像翻到下一本书的扉页 */
let readerNameTimer = 0;
function paintHeader(seg) {
  const s = seg || segAt(S.index).seg;
  const c = s.comic || S.comic;
  if (el.name) {
    const shown = displayTitle(c.title, t('common.untitled'));
    const raw = c.title || '';
    el.name.dataset.trTitle = raw;
    if (el.name.textContent !== shown) {
      el.name.textContent = shown;
      el.name.classList.remove('is-tr-loading', 'is-tr-done');
      el.name.classList.add('is-tr-swap');
      clearTimeout(readerNameTimer);
      readerNameTimer = setTimeout(() => el.name.classList.remove('is-tr-swap'), 460);
    }
    el.name.classList.toggle('is-tr-loading', isTitlePending(raw));
  }
  if (el.sub) {
    el.sub.textContent = [c.author || t('common.anonymous'), c.serial ? tf('common.volume', { n: c.serial }) : tf('common.pages', { n: s.count })].join(' · ');
  }
  if (el.total) el.total.textContent = s.count;
}

/* 原图 / 本地译图 开关：只有这一页有成品图时才可用 */
function updateTrToggle() {
  if (!el.trToggle) return;
  const has = S.trPages.has(S.index);
  el.trToggle.disabled = !has;
  el.trToggle.classList.toggle('is-on', has && S.showTr);
  el.trToggle.textContent = has && S.showTr ? t('reader.translated') : t('reader.original');
  el.trToggle.title = has ? t('reader.toggleTr') : t('reader.noTr');
}

/* 轻量 OCR 的译文气泡：可以整层关掉，也可以只清掉当前页 */
function updateTxToggle() {
  if (!el.txToggle) return;
  const has = !!(S.tr && S.tr.lines && S.tr.lines.some((l) => l.dst));
  el.txToggle.disabled = !has;
  el.txToggle.classList.toggle('is-on', has && S.showTx);
  el.txToggle.title = has ? t('reader.txTitle') : t('reader.noTr');
}

function applyTxVisibility() {
  if (!el.reader) return;
  el.reader.classList.toggle('tx-off', !S.showTx);
  updateTxToggle();
}

async function toggleTxLayer() {
  const has = !!(S.tr && S.tr.lines && S.tr.lines.some((l) => l.dst));
  if (!has) {
    toast(t('reader.noTrToast'));
    return;
  }
  S.showTx = !S.showTx;
  applyTxVisibility();
  await savePrefs({ trText: S.showTx }).catch(() => {});
  toast(S.showTx ? t('reader.txOnToast') : t('reader.txOffToast'), 1800);
}

async function clearTxLayer() {
  if (!S.comic) return;
  const { seg, local } = segAt(S.index);
  await deleteTr(seg.comic.id, local).catch(() => {});
  S.trPages.delete(S.index);
  S.tr = null;
  S.trIdx = -1;
  clearAllOverlays();
  updateTxToggle();
  updateTrToggle();
  if (S.transOpen) {
    el.transMeta.textContent = t('trans.sub');
    el.transBody.innerHTML = `<p class="trans-empty">${esc(t('trans.noTr'))}</p>`;
  }
  toast(t('trans.cleared'), 2000);
}

async function toggleShowTr() {
  if (!S.trPages.has(S.index)) {
    toast(t('reader.noTrToast'));
    return;
  }
  S.showTr = !S.showTr;
  const keepScroll = S.mode === 'vertical' ? el.scroll.scrollTop : 0;
  await swapWithFade(() => {
    dropURLs();
    if (S.mode === 'vertical') {
      renderVertical(false);
      requestAnimationFrame(() => {
        el.scroll.scrollTop = keepScroll;
        captureAnchor();
      });
    } else {
      renderTrack();
    }
  });
  updateHud();
  showChrome();
}

/* 切换原图/译图、黑白/彩色时，整屏淡出再淡入，避免硬切 */
async function swapWithFade(render) {
  const view = el.view;
  view.style.transition = 'opacity .16s ease, filter .16s ease';
  view.style.opacity = '0';
  view.style.filter = 'blur(2px)';
  await new Promise((resolve) => setTimeout(resolve, 170));
  render();
  requestAnimationFrame(() => {
    view.style.opacity = '1';
    view.style.filter = '';
    setTimeout(() => { view.style.transition = ''; }, 260);
  });
}

function updateProgressOnly() {
  const { seg, local } = segAt(S.index);
  const total = Math.max(1, seg.count || S.pages);
  let pct;
  if (S.mode === 'vertical') {
    // 只算当前页内的偏移，避免滚到很后面时整条直接变满；
    // 页面还没量出高度（懒加载占位为 0）时按页首算，别把整条涂蓝
    const page = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
    const h = page ? page.offsetHeight : 0;
    const offset = page && h > 0
      ? clamp((el.scroll.scrollTop - page.offsetTop) / h, 0, 1)
      : 0;
    pct = clamp(((local + offset) / total) * 100, 0.5, 100);
  } else {
    // 蓝条表示已经读过的位置：当前页还没读完时不能把这一格也算进去
    pct = (local / total) * 100;
  }
  el.progress.style.width = `${pct}%`;
  // 底部页码滑条：看过的一段蓝色，没看过的一段灰色
  if (el.slider) el.slider.style.setProperty('--fill', `${pct}%`);
}

function updateFitLabel() {
  el.fit.textContent = S.fit === 'width' ? t('reader.fitWidth') : t('reader.fitContain');
}

function hintText() {
  if (S.mode === 'vertical') return t('reader.hintScroll');
  return S.mode === 'rtl' ? t('reader.hintRtl') : t('reader.hintLtr');
}

function afterIndexChange() {
  // 翻到另一卷的第一页 / 最后一页：把上一卷读到哪停住，再切书名与卷号
  const segIdx = segIndexAt(S.index);
  const crossed = segIdx !== S.segIndex;
  let flags = null;
  if (crossed) {
    S.segIndex = segIdx;
    S.comic = S.segments[segIdx].comic || S.comic;
    S.tr = null;
    S.trIdx = -1;
    updateVolumeNav().catch(() => {});
    // 跨进新的一卷才去取它的页号索引，不提前扫整个系列
    flags = loadSegFlags(segIdx).catch(() => {});
  }
  if (S.mode !== 'vertical') resetZoom(false);
  updateHud();
  el.hint.classList.remove('is-on');
  clearAllOverlays();
  maybeCachedTranslation();
  saveProgressDebounced();
  preloadNeighbors();
  // 刚跨进新的一卷，等索引到手再排队上色，别把已经有译文 / 彩图的页重算一遍
  if (crossed) {
    flags.then(() => {
      if (!S.active || S.segIndex !== segIdx) return;
      updateTrToggle();
      queueColorPages(S.index);
    });
  }
}

/* 提前把前后两页的图片与 DOM 建好，翻页时直接复用，不会闪 */
function preloadNeighbors() {
  if (S.mode === 'vertical') return;
  [S.index + 1, S.index - 1, S.index + 2, S.index - 2].forEach((i) => {
    if (i < 0 || i >= S.pages) return;
    if (pageCache.has(i)) return;
    makePage(i);
  });
}

function showChrome() {
  el.reader.classList.remove('is-idle');
  clearTimeout(S.chromeTimer);
  if (S.transOpen) return;
  S.chromeTimer = setTimeout(() => {
    if (!S.transOpen) el.reader.classList.add('is-idle');
  }, 3200);
}

function toggleChrome() {
  const idle = el.reader.classList.contains('is-idle');
  if (idle) showChrome();
  else {
    clearTimeout(S.chromeTimer);
    el.reader.classList.add('is-idle');
  }
}

function showHint() {
  el.hint.textContent = hintText();
  el.hint.classList.add('is-on');
  setTimeout(() => el.hint.classList.remove('is-on'), 1400);
}

/* ---------- 进度保存 ---------- */
async function saveProgress(immediate = false) {
  const snap = progressSnapshot();
  if (!snap) return;
  await persistSnapshot(snap);
}

const saveProgressDebounced = debounce(() => { saveProgress(); }, 900);

/* ---------- 手势 ---------- */
function tapAt(x) {
  const w = stageW();
  if (x < w * 0.32) {
    if (S.mode === 'rtl') go(1); else go(-1);
  } else if (x > w * 0.68) {
    if (S.mode === 'rtl') go(-1); else go(1);
  } else {
    toggleChrome();
  }
}

function onPointerDown(e) {
  if (!S.active) return;
  S.userAt = Date.now();
  if (e.target.closest('.tx-box')) return;
  S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  try { el.stage.setPointerCapture?.(e.pointerId); } catch (err) { /* 合成事件或指针已释放 */ }

  if (S.pointers.size === 2) {
    S.drag = null;
    const pts = [...S.pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    S.pinch = {
      startDist: dist || 1,
      startZoom: S.zoom,
      startPanX: S.panX,
      startPanY: S.panY,
    };
    return;
  }

  if (S.pointers.size === 1) {
    // 滚动模式没放大时，手指交给系统原生滚动；鼠标没有原生拖动滚动，这里自己滚
    if (S.mode === 'vertical' && S.zoom <= 1 && e.pointerType === 'touch') return;
    S.drag = {
      x0: e.clientX, y0: e.clientY,
      time: Date.now(),
      moved: false,
      panX0: S.panX, panY0: S.panY,
      scrollTop0: el.scroll.scrollTop,
    };
    if (S.mode !== 'vertical') el.flip.style.transition = 'none';
  }
}

function onPointerMove(e) {
  if (!S.active) return;
  S.userAt = Date.now();
  if (!S.pointers.has(e.pointerId)) return;
  S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (S.pointers.size >= 2 && S.pinch) {
    const pts = [...S.pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    const r = el.stage.getBoundingClientRect();
    const cx = mid.x - r.left;
    const cy = mid.y - r.top;
    const z = clamp(S.pinch.startZoom * (dist / S.pinch.startDist), 1, 5);
    const px = (cx - S.pinch.startPanX) / S.pinch.startZoom;
    const py = (cy - S.pinch.startPanY) / S.pinch.startZoom;
    S.zoom = z;
    S.panX = cx - z * px;
    S.panY = cy - z * py;
    clampPan();
    applyZoom();
    return;
  }

  if (!S.drag) return;
  const dx = e.clientX - S.drag.x0;
  const dy = e.clientY - S.drag.y0;
  if (Math.abs(dx) > 6 || Math.abs(dy) > 6) S.drag.moved = true;

  // 滚动模式：上下拖动直接滚文档，能一直滚到底；放大后左右拖动看两边
  if (S.mode === 'vertical') {
    if (S.zoom > 1) {
      S.panX = S.drag.panX0 + dx;
      clampPan();
      applyZoom();
    }
    el.scroll.scrollTop = S.drag.scrollTop0 - dy;
    return;
  }

  if (S.zoom > 1) {
    el.reader.classList.add('is-panning');
    S.panX = S.drag.panX0 + dx;
    S.panY = S.drag.panY0 + dy;
    clampPan();
    applyZoom();
    return;
  }

  if (Math.abs(dx) > Math.abs(dy)) {
    const w = stageW();
    const canPrev = S.mode === 'rtl' ? S.index < S.pages - 1 : S.index > 0;
    const canNext = S.mode === 'rtl' ? S.index > 0 : S.index < S.pages - 1;
    let move = dx;
    if ((dx > 0 && !canPrev) || (dx < 0 && !canNext)) move *= 0.28;
    el.flip.style.transform = `translate3d(${-w + move}px,0,0)`;
  }
}

function onPointerUp(e) {
  if (!S.active) return;
  const start = S.drag;
  S.pointers.delete(e.pointerId);
  if (S.pointers.size < 2) S.pinch = null;

  if (S.zoom > 1) {
    S.drag = null;
    el.reader.classList.remove('is-panning');
    if (start && start.moved) S.panAt = Date.now();
    return;
  }

  if (S.mode === 'vertical') {
    S.drag = null;
    if (start && start.moved) S.panAt = Date.now();
    return;
  }

  if (!start) {
    if (S.pointers.size === 0) el.flip.style.transition = 'transform .2s var(--ease)';
    return;
  }
  if (S.pointers.size > 0) return;
  S.drag = null;

  const dx = e.clientX - start.x0;
  const dt = Date.now() - start.time;
  const w = stageW();

  if (!start.moved && dt < 380) {
    snapBack();
    tapAt(e.clientX);
    return;
  }

  const threshold = Math.max(56, Math.min(140, w * 0.15));
  if (dx <= -threshold) commitFlip(-1);
  else if (dx >= threshold) commitFlip(1);
  else snapBack();
}

function onWheel(e) {
  if (!S.active) return;
  S.userAt = Date.now();
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    const p = stagePoint(e);
    zoomAt(S.zoom + (e.deltaY > 0 ? -0.25 : 0.25), p.x, p.y);
    return;
  }
  if (S.zoom > 1) {
    e.preventDefault();
    S.panX -= e.deltaX;
    S.panY -= e.deltaY;
    clampPan();
    applyZoom();
    return;
  }
  // 翻页模式下「适宽」会把长图裁出屏幕，先用滚轮把这一页看完再翻页
  if (S.mode !== 'vertical' && S.fit === 'width') {
    const page = currentPageEl();
    if (page && page.scrollHeight > page.clientHeight) {
      const atTop = page.scrollTop <= 0;
      const atBottom = page.scrollTop + page.clientHeight >= page.scrollHeight - 1;
      if ((e.deltaY > 0 && !atBottom) || (e.deltaY < 0 && !atTop)) {
        e.preventDefault();
        page.scrollTop += e.deltaY;
        return;
      }
    }
  }
  if (S.mode === 'vertical') {
    // 滚到卷末继续往下 / 卷首继续往上：无缝阅读接下一话 / 上一话
    const box = el.scroll;
    const now = Date.now();
    if (e.deltaY > 0 && nextVolume() && box.scrollTop + box.clientHeight >= box.scrollHeight - 4) {
      if (now - S.wheelAt > 700) {
        S.wheelAt = now;
        goVolume(1);
      }
    } else if (e.deltaY < 0 && prevVolume() && box.scrollTop <= 2) {
      if (now - S.wheelAt > 700) {
        S.wheelAt = now;
        goVolume(-1, true);
      }
    }
    return;
  }
  const now = Date.now();
  if (now - S.wheelAt < 300) return;
  if (Math.abs(e.deltaY) < 8) return;
  S.wheelAt = now;
  if (e.deltaY > 0) go(1); else go(-1);
}

/* ---------- 译制 ---------- */
function currentPageEl() {
  if (S.mode === 'vertical') {
    return el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
  }
  return el.flip.children[1] || null;
}

function clearAllOverlays() {
  $$('.rd-page', S.mode === 'vertical' ? el.scroll : el.flip).forEach((page) => clearOverlay(page));
}

function maybeCachedTranslation() {
  if (!S.comic) return;
  const { seg, local } = segAt(S.index);
  getTr(seg.comic.id, local).then((tr) => {
    if (!S.active) return;
    if (!tr) {
      S.tr = null;
      S.trIdx = -1;
      updateTxToggle();
      if (S.transOpen) {
        el.transMeta.textContent = t('trans.sub');
        el.transBody.innerHTML = `<p class="trans-empty">${esc(t('trans.noTr'))}</p>`;
      }
      return;
    }
    S.tr = tr;
    S.trIdx = S.index;
    updateTxToggle();
    const page = currentPageEl();
    if (page) paintOverlay(page, tr);
    if (S.transOpen) renderTransBody(tr, true);
  }).catch(() => {});
}

function setTransStatus(html) {
  el.transBody.innerHTML = `<div class="trans-status">${html}</div>`;
}

function renderTransBody(tr, cached = false) {
  const body = el.transBody;
  if (!tr || !tr.lines || !tr.lines.length) {
    body.innerHTML = `<p class="trans-empty">${esc(t('trans.noLines'))}</p>`;
    return;
  }
  const engineName = {
    online: t('trans.engineOnline'),
    ai: t('trans.engineAi'),
    offline: t('trans.engineOffline'),
    none: t('trans.engineNone'),
  }[tr.engine] || t('trans.engineAuto');
  el.transMeta.textContent = `${tf('trans.sentences', { n: tr.lines.length })} · ${engineName}${cached ? t('trans.cached') : ''}`;
  const rows = tr.lines.map((l, i) => `
    <div class="trans-item">
      <span class="ti-index">${String(i + 1).padStart(2, '0')}</span>
      <div class="ti-txt">
        <div class="ti-src">${esc(l.src)}</div>
        <div class="ti-dst" style="${l.dst ? '' : 'opacity:.5'}">${esc(l.dst || t('trans.untranslated'))}</div>
      </div>
    </div>`).join('');
  body.innerHTML = rows;
  requestAnimationFrame(() => {
    const page = currentPageEl();
    if (page) paintOverlay(page, tr);
  });
}

function setTransProg(pct) {
  if (!el.transProg) return;
  const v = clamp(Math.round(Number(pct) || 0), 0, 100);
  el.transProg.hidden = false;
  if (el.transProgFill) el.transProgFill.style.width = `${v}%`;
  if (el.transProgPct) el.transProgPct.textContent = `${v}%`;
}

function hideTransProg(delay = 0) {
  if (!el.transProg) return;
  const hide = () => { el.transProg.hidden = true; };
  if (delay) setTimeout(hide, delay);
  else hide();
}

async function runTranslate(indices) {
  if (S.translating) return;
  if (!S.comic) return;
  const seg0 = segAt(S.index).seg;
  const localNow = segAt(S.index).local;
  const list = Array.isArray(indices) && indices.length ? indices : [localNow];
  S.translating = true;
  el.transRun.disabled = true;
  el.transRun.textContent = t('trans.working');
  setTransStatus(`<span class="spinner"></span> ${esc(t('trans.preparing'))}`);
  setTransProg(2);

  const id = seg0.comic.id;
  let done = 0;
  let lines = 0;
  let fail = 0;
  let lastMsg = '';
  let currentTr = null;
  try {
    for (let n = 0; n < list.length; n++) {
      const idx = list[n];
      setTransStatus(`<span class="spinner"></span> ${esc(tf('trans.pageWorking', { i: n + 1, n: list.length }))}`);
      setTransProg((n / list.length) * 96 + 2);
      try {
        const blob = await getPage(id, idx);
        if (!blob) throw new Error(t('core.noPage'));
        const tr = await translatePage(id, idx, blob, {
          onStatus: (s) => {
            if (s.msg) setTransStatus(`<span class="spinner"></span> ${esc(s.msg)}`);
          },
        });
        await putTr(id, idx, tr);
        lines += tr.lines.filter((l) => l.dst).length;
        if (idx === localNow) {
          currentTr = tr;
          S.tr = tr;
          S.trIdx = S.index;
          updateTxToggle();
        }
        done++;
      } catch (err) {
        fail++;
        lastMsg = err.message || String(err);
        if (err.partial) {
          await putTr(id, idx, err.partial).catch(() => {});
          if (idx === localNow) {
            currentTr = err.partial;
            S.tr = err.partial;
            S.trIdx = S.index;
            updateTxToggle();
          }
        }
      }
      setTransProg(((n + 1) / list.length) * 96 + 2);
    }
    S.trPages = new Set([...S.trPages, ...list.map((i) => seg0.offset + i)]);
    if (currentTr) {
      renderTransBody(currentTr);
      const page = currentPageEl();
      if (page) paintOverlay(page, currentTr);
    }
    if (!done && fail) {
      setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${esc(lastMsg)}`);
      toast(lastMsg, 4200);
    } else {
      setTransStatus(esc(tf('trans.multiDone', { n: done, l: lines })));
      if (!lines) toast(t('trans.offlineBlankToast'), 4200);
      else toast(tf('trans.multiDoneToast', { n: done, l: lines }), 3200);
      if (fail) toast(tf('trans.multiFail', { n: fail, msg: lastMsg }), 4600);
    }
  } finally {
    S.translating = false;
    el.transRun.disabled = false;
    el.transRun.textContent = t('trans.run');
    hideTransProg(900);
  }
}

/* 本地核心：整页抹字 + 翻译 + 嵌字，回来一张成品图；可以一次处理多页 */
async function runLocal(indices) {
  if (S.localRunning || !S.comic) return;
  const seg0 = segAt(S.index).seg;
  const localNow = segAt(S.index).local;
  const list = Array.isArray(indices) && indices.length ? indices : [localNow];
  S.localRunning = true;
  el.localRun.disabled = true;
  el.localRun.textContent = t('trans.localWorking');
  setTransStatus(`<span class="spinner"></span> ${esc(t('trans.waking'))}`);
  setTransProg(2);

  const id = seg0.comic.id;
  let done = 0;
  let lines = 0;
  let fail = 0;
  let lastMsg = '';
  try {
    for (let n = 0; n < list.length; n++) {
      const idx = list[n];
      setTransStatus(`<span class="spinner"></span> ${esc(tf('trans.localPage', { i: n + 1, n: list.length }))}`);
      try {
        const result = await translatePageLocal(id, idx, {
          onStatus: (s) => {
            if (s.pct != null) setTransProg((n / list.length) * 96 + (s.pct / list.length));
            if (s.reason) setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${esc(s.text)}：${esc(s.reason)}`);
            else if (s.text) setTransStatus(`<span class="spinner"></span> ${esc(s.text)}`);
          },
        });
        S.trPages.add(seg0.offset + idx);
        lines += result.translated || 0;
        done++;
      } catch (err) {
        fail++;
        lastMsg = err.message || String(err);
      }
      setTransProg(((n + 1) / list.length) * 96 + 2);
    }
    S.showTr = true;
    if (list.includes(localNow)) {
      dropURLs();
      if (S.mode === 'vertical') renderVertical(true);
      else renderTrack();
      updateHud();
    }
    if (!done && fail) {
      setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${esc(lastMsg)}`);
      toast(lastMsg, 4600);
    } else {
      setTransStatus(esc(tf('trans.multiDone', { n: done, l: lines })));
      toast(tf('trans.multiDoneToast', { n: done, l: lines }), 3400);
      if (fail) toast(tf('trans.multiFail', { n: fail, msg: lastMsg }), 4800);
    }
  } finally {
    S.localRunning = false;
    el.localRun.disabled = false;
    el.localRun.textContent = t('trans.local');
    hideTransProg(900);
  }
}

/* 翻译前先选要处理的页面 */
async function pickAndTranslate(kind) {
  if (S.translating || S.localRunning || !S.comic) return;
  const pages = await openPagePicker({
    title: t(kind === 'local' ? 'trans.pickLocalPages' : 'trans.pickPages'),
    initial: [S.index],
    confirmText: t(kind === 'local' ? 'trans.local' : 'trans.run'),
  });
  if (!pages || !pages.length) return;
  if (kind === 'local') runLocal(pages);
  else runTranslate(pages);
}

function openTrans(open) {
  S.transOpen = open;
  el.trans.hidden = !open;
  if (open) {
    clearTimeout(S.chromeTimer);
    el.reader.classList.remove('is-idle');
    const cur = segAt(S.index);
    getTr(cur.seg.comic.id, cur.local).then((tr) => {
      if (tr && S.transOpen) {
        S.tr = tr; S.trIdx = S.index;
        updateTxToggle();
        renderTransBody(tr, true);
        const page = currentPageEl();
        if (page) paintOverlay(page, tr);
      } else if (S.transOpen) {
        el.transMeta.textContent = t('trans.sub');
        el.transBody.innerHTML = `<p class="trans-empty">${esc(t('trans.openEmpty'))}</p>`;
      }
    });
  } else {
    showChrome();
  }
}

/* ---------- 设置按钮 ---------- */
async function changeMode(mode) {
  if (mode === S.mode) return;
  // 翻页动画还没结束时，以目标页为准，避免切到滚动后页码落后一页
  if (S.flipTimer) {
    clearTimeout(S.flipTimer);
    S.flipTimer = 0;
    if (S.flipPending >= 0) S.index = S.flipPending;
    S.flipPending = -1;
  }
  S.flipLock = 0;
  const keep = S.index;
  S.mode = mode;
  resetZoom(false);
  pageCache.clear();
  anchor = null;
  S.index = keep;
  S.pendingOffset = 0;
  setSelector(el.modes, mode);
  el.hint.textContent = hintText();
  showHint();
  await renderMode(true);
  showChrome();
  if (S.comic) {
    // 手动改过就锁定这本书的翻页方式，不再被全局默认值覆盖
    S.comic.mode = mode;
    S.comic.modeLocked = true;
    S.comic.scrollOffset = 0;
    const fresh = await getComic(S.comic.id);
    if (fresh) {
      fresh.mode = mode;
      fresh.modeLocked = true;
      fresh.scrollOffset = 0;
      await putComic(fresh);
      S.comic = fresh;
    }
  }
}

/* ---------- 页码滑条 ---------- */
/* 直接跳卷内某一页：首/末页按钮和页码输入框都走这里 */
function jumpToLocalPage(local) {
  if (!S.pages) return;
  const { seg } = segAt(S.index);
  const idx = clamp((Number(local) - 1) + seg.offset, 0, S.pages - 1);
  if (idx === S.index) { updateHud(); return; }
  const prev = S.index;
  S.index = idx;
  if (S.mode === 'vertical') {
    const page = el.scroll.querySelector('.rd-page[data-idx="' + idx + '"]');
    if (page) {
      el.scroll.scrollTop = page.offsetTop;
      captureAnchor();
    }
  } else {
    resetZoom(false);
    renderTrack();
  }
  afterIndexChange(prev);
  updateHud();
}

function commitPageInput() {
  if (!el.page || !S.pages) return;
  const { seg } = segAt(S.index);
  const raw = String(el.page.value || '').replace(/\D/g, '');
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n < 1 || n > seg.count) {
    updateHud();
    el.page.blur();
    return;
  }
  jumpToLocalPage(n);
  el.page.blur();
}

function onSliderInput() {
  if (!el.slider || !S.pages) return;
  // 滑条走的是当前这一卷的页号，换算成整条页流的全局页号
  const { seg } = segAt(S.index);
  const idx = clamp((Number(el.slider.value) - 1) + seg.offset, 0, S.pages - 1);
  if (idx === S.index) return;
  S.sliderLock = Date.now() + 700;
  // 拖动时整体压暗 + 轻微虚化，翻页不再是硬切；松手后淡回原样
  if (!S.scrubbing) {
    S.scrubbing = true;
    el.stage.classList.add('is-scrubbing');
  }
  clearTimeout(S.scrubTimer);
  S.scrubTimer = setTimeout(endScrub, 700);
  const prev = S.index;
  S.index = idx;
  if (S.mode === 'vertical') {
    const page = el.scroll.querySelector(`.rd-page[data-idx="${idx}"]`);
    if (page) {
      el.scroll.scrollTop = page.offsetTop;
      captureAnchor();
    }
  } else {
    resetZoom(false);
    renderTrack();
  }
  afterIndexChange(prev);
}

function endScrub() {
  S.scrubbing = false;
  el.stage.classList.remove('is-scrubbing');
}

/* ---------- 页面工作台：排序 / 删除 / 压缩 / 清理缓存 ---------- */
const E = { open: false, io: null, urls: [], busy: false, sel: new Set(), dragIdx: null, bound: false, id: '', count: 0, lastIdx: null };

/* 例图操作：以工作台里选中的一页为样本，扫描全库字节级重复的页面 */
const SMP = {
  open: false,
  token: 0,
  scanning: false,
  finished: false,
  matches: [],
  sample: null,
  sourceTitle: '',
  sampleBuf: null,
};
const CHECK_SVG = '<svg viewBox="0 0 16 16" fill="none"><path d="m3.4 8.3 2.8 2.8 6.4-6.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function revokeEditorURLs() {
  E.urls.forEach((u) => URL.revokeObjectURL(u));
  E.urls = [];
}

function closePageEditor() {
  if (!E.open) return;
  E.open = false;
  if (el.edit) el.edit.hidden = true;
  if (E.io) { E.io.disconnect(); E.io = null; }
  revokeEditorURLs();
  E.sel.clear();
  E.lastIdx = null;
  closeEditMenu();
}

function closeEditMenu() {
  const menu = document.getElementById('rd-edit-menu');
  const btn = document.getElementById('rd-edit-clean-btn');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

async function openPageEditor() {
  if (!S.active || !S.comic || E.busy) return;
  // 工作台一次只编辑当前这一卷，索引都用这一卷里的页号
  const { seg } = segAt(S.index);
  E.id = seg.comic.id;
  E.count = seg.count;
  E.offset = seg.offset || 0;
  E.sel.clear();
  E.lastIdx = null;
  E.open = true;
  el.edit.hidden = false;
  showChrome();
  bindEditorUI();
  await renderEditor();
}

function bindEditorUI() {
  if (E.bound) return;
  E.bound = true;
  document.getElementById('rd-edit-close')?.addEventListener('click', closePageEditor);
  document.getElementById('rd-edit-selectall')?.addEventListener('click', () => {
    E.sel = new Set(Array.from({ length: E.count || S.pages }, (_, i) => i));
    paintEditorSelection();
  });
  document.getElementById('rd-edit-clearsel')?.addEventListener('click', () => {
    E.sel.clear();
    paintEditorSelection();
  });
  const cleanBtn = document.getElementById('rd-edit-clean-btn');
  const menu = document.getElementById('rd-edit-menu');
  cleanBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!menu) return;
    menu.hidden = !menu.hidden;
    cleanBtn.setAttribute('aria-expanded', menu.hidden ? 'false' : 'true');
  });
  menu?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-clean]');
    if (!btn) return;
    closeEditMenu();
    cleanPages(btn.dataset.clean, btn.dataset.scope);
  });
  document.addEventListener('pointerdown', (e) => {
    if (menu && !menu.hidden && !e.target.closest('.rd-edit-clean')) closeEditMenu();
  });
  document.querySelectorAll('[data-edit-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (btn.dataset.editAct === 'compress') compressPages(editorSelection('compress'));
      else if (btn.dataset.editAct === 'delete') deletePages(editorSelection('delete'));
    });
  });
  bindEditorReorder(el.editBody);
  bindSampleTools();
}

/* ---------- 例图操作：全库查找相同页面 ---------- */
function sampleNode(id) {
  return document.getElementById(id);
}

function bindSampleTools() {
  if (SMP.bound) return;
  SMP.bound = true;
  sampleNode('rd-edit-sample')?.addEventListener('click', openSampleTools);
  sampleNode('rd-sample-cancel')?.addEventListener('click', closeSampleTools);
  sampleNode('rd-sample-scrim')?.addEventListener('click', closeSampleTools);
  sampleNode('rd-sample-rescan')?.addEventListener('click', () => {
    if (SMP.sample) scanSampleDuplicates(SMP.sample);
  });
  sampleNode('rd-sample-ops')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-sample-act]');
    if (btn) runSampleOperation(btn.dataset.sampleAct);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !SMP.open || E.busy) return;
    if (document.getElementById('confirm') && !document.getElementById('confirm').hidden) return;
    closeSampleTools();
  });
}

function closeSampleTools() {
  if (!SMP.open) return;
  SMP.open = false;
  SMP.token += 1;
  SMP.scanning = false;
  const dlg = sampleNode('rd-sample-dlg');
  const scrim = sampleNode('rd-sample-scrim');
  dlg?.classList.remove('is-open');
  scrim?.classList.remove('is-open');
  if (dlg) dlg.hidden = true;
  if (scrim) scrim.hidden = true;
  document.body.classList.remove('is-dialog');
}

function showSampleDialog() {
  const dlg = sampleNode('rd-sample-dlg');
  const scrim = sampleNode('rd-sample-scrim');
  if (!dlg || !scrim) return;
  SMP.open = true;
  scrim.hidden = false;
  dlg.hidden = false;
  document.body.classList.add('is-dialog');
  void dlg.offsetWidth;
  scrim.classList.add('is-open');
  dlg.classList.add('is-open');
}

function sampleProgress(done, total) {
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  const bar = sampleNode('rd-sample-bar');
  const label = sampleNode('rd-sample-scan-text');
  const number = sampleNode('rd-sample-pct');
  if (bar) bar.style.width = `${pct}%`;
  if (number) number.textContent = `${pct}%`;
  if (label) label.textContent = tf('sample.scanning', { i: Math.min(done, total || done), n: total || done });
}

function paintSampleResult() {
  const summary = sampleNode('rd-sample-summary');
  const ops = sampleNode('rd-sample-ops');
  const hint = sampleNode('rd-sample-hint');
  const count = sampleNode('rd-sample-count');
  const comics = sampleNode('rd-sample-comics');
  const list = sampleNode('rd-sample-list');
  const total = SMP.matches.length;
  if (summary) summary.hidden = false;
  if (ops) ops.hidden = !total;
  if (count) count.textContent = String(total);
  const books = new Set(SMP.matches.map((m) => m.comicId)).size;
  if (comics) comics.textContent = tf('sample.comics', { n: books });
  if (list) {
    const preview = SMP.matches.slice(0, 6);
    list.innerHTML = preview.map((m) => `<span>${esc(m.comicTitle || t('common.untitled'))} · P.${m.idx + 1}</span>`).join('')
      + (total > preview.length ? `<span>${esc(tf('sample.listMore', { n: total - preview.length }))}</span>` : '');
  }
  if (hint) hint.textContent = total ? t('sample.ready') : t('sample.none');
}

async function sameBytes(buf, blob) {
  if (!blob || buf.byteLength !== (blob.size || 0)) return false;
  const other = new Uint8Array(await blob.arrayBuffer());
  if (other.length !== buf.length) return false;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] !== other[i]) return false;
  }
  return true;
}

/* 画面指纹：缩到 24×24 比较 RGB。重新压缩的同一张图平均色差通常
   不到 1，构图相似但内容不同的页会明显更高，比只比字节靠谱。 */
const imageSigCache = new Map();
async function imageSignature(blob) {
  if (!blob || typeof createImageBitmap !== 'function') return null;
  let bmp = null;
  try {
    bmp = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = 24;
    canvas.height = 24;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0, 24, 24);
    return { rgb: ctx.getImageData(0, 0, 24, 24).data, w: bmp.width, h: bmp.height };
  } catch (e) {
    return null;
  } finally {
    if (bmp && bmp.close) bmp.close();
  }
}

function colorMAD(a, b) {
  if (!a || !b || a.length !== b.length) return 999;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < a.length; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    n += 3;
  }
  return sum / Math.max(1, n);
}

async function looksVisuallySame(comic, idx, page, sample, sampleSig) {
  if (!page || !sampleSig) return false;
  // 文件大小差太多的页直接跳过，避免整库都做图片解码
  const ratio = page.size / Math.max(1, sample.blob.size);
  if (ratio < 0.35 || ratio > 2.8) return false;
  const key = `${comic.id}:${idx}:${page.size}`;
  let sig = imageSigCache.get(key);
  if (sig === undefined) {
    sig = await imageSignature(page);
    imageSigCache.set(key, sig);
  }
  if (!sig) return false;
  const sampleAspect = sampleSig.w / Math.max(1, sampleSig.h);
  const pageAspect = sig.w / Math.max(1, sig.h);
  if (Math.abs(sampleAspect - pageAspect) > 0.02) return false;
  return colorMAD(sig.rgb, sampleSig.rgb) <= 2.5;
}

async function openSampleTools() {
  if (!S.active || !E.open || E.busy) return;
  const picked = [...E.sel];
  if (picked.length !== 1) {
    toast(t('sample.pickOne'), 3000);
    return;
  }
  const idx = picked[0];
  const comic = await getComic(E.id).catch(() => null);
  const blob = await getPage(E.id, idx).catch(() => null);
  if (!comic || !blob) {
    toast(t('edit2.pickEmpty'), 2400);
    return;
  }
  SMP.sample = { comicId: E.id, idx, blob, title: comic.title || t('common.untitled'), page: idx + 1 };
  SMP.sourceTitle = comic.title || t('common.untitled');
  SMP.matches = [];
  SMP.sampleBuf = new Uint8Array(await blob.arrayBuffer());
  SMP.finished = false;
  const title = sampleNode('rd-sample-title');
  const sub = sampleNode('rd-sample-sub');
  if (title) title.textContent = t('sample.title');
  if (sub) sub.textContent = tf('sample.sub', { book: SMP.sourceTitle, page: idx + 1 });
  const summary = sampleNode('rd-sample-summary');
  if (summary) summary.hidden = true;
  const ops = sampleNode('rd-sample-ops');
  if (ops) ops.hidden = true;
  const hint = sampleNode('rd-sample-hint');
  if (hint) hint.textContent = t('sample.scanHint');
  const prog = sampleNode('rd-sample-progress');
  if (prog) prog.hidden = false;
  sampleProgress(0, 0);
  showSampleDialog();
  scanSampleDuplicates(SMP.sample);
}

async function scanSampleDuplicates(sample) {
  const token = ++SMP.token;
  SMP.scanning = true;
  SMP.finished = false;
  SMP.matches = [];
  const summary = sampleNode('rd-sample-summary');
  if (summary) summary.hidden = true;
  const ops = sampleNode('rd-sample-ops');
  if (ops) ops.hidden = true;
  const hint = sampleNode('rd-sample-hint');
  if (hint) hint.textContent = t('sample.scanHint');
  const prog = sampleNode('rd-sample-progress');
  if (prog) prog.hidden = false;
  const rescan = sampleNode('rd-sample-rescan');
  if (rescan) rescan.disabled = true;
  sampleProgress(0, 0);
  let processed = 0;
  let total = 0;
  try {
    const sampleSig = await imageSignature(sample.blob);
    SMP.sampleSig = sampleSig;
    const comics = await listComics();
    if (token !== SMP.token) return;
    total = comics.reduce((sum, c) => sum + Math.max(0, c.pageCount || 0), 0);
    for (const comic of comics) {
      if (token !== SMP.token) return;
      const keys = await listPageKeys(comic.id).catch(() => []);
      for (const idx of keys) {
        if (token !== SMP.token) return;
        if (comic.id === sample.comicId && idx === sample.idx) {
          processed += 1;
          if (processed % 3 === 0) sampleProgress(processed, Math.max(total, processed));
          continue;
        }
        const page = await getPage(comic.id, idx).catch(() => null);
        processed += 1;
        let hit = !!(page && page.size === sample.blob.size && await sameBytes(SMP.sampleBuf, page));
        if (!hit && page) hit = await looksVisuallySame(comic, idx, page, sample, sampleSig);
        if (hit) {
          SMP.matches.push({
            comicId: comic.id,
            comicTitle: comic.title || t('common.untitled'),
            idx,
          });
        }
        if (processed % 3 === 0 || SMP.matches.length) sampleProgress(processed, Math.max(total, processed));
        // 每几页让出一帧，扫描时关闭按钮、进度条都还能响应
        if (processed % 8 === 0) await sleep(0);
      }
    }
    if (token !== SMP.token) return;
    SMP.matches.sort((a, b) => String(a.comicTitle).localeCompare(String(b.comicTitle)) || a.idx - b.idx);
    sampleProgress(Math.max(total, processed), Math.max(total, processed));
    const doneLabel = sampleNode('rd-sample-scan-text');
    if (doneLabel) doneLabel.textContent = tf('sample.scanDone', { n: processed });
    SMP.finished = true;
    const sub = sampleNode('rd-sample-sub');
    if (sub) sub.textContent = tf('sample.subDone', { book: SMP.sourceTitle, page: sample.page, n: comics.length });
    paintSampleResult();
  } catch (err) {
    if (token === SMP.token && hint) hint.textContent = tf('sample.scanFail', { msg: err.message || String(err) });
  } finally {
    if (token === SMP.token) {
      SMP.scanning = false;
      if (rescan) rescan.disabled = false;
    }
  }
}

function sampleLabel(kind) {
  return t(`sample.${kind}`);
}

async function runSampleOperation(kind) {
  if (!SMP.open || SMP.scanning || E.busy || !SMP.matches.length) return;
  const sample = SMP.sample;
  if (!sample) return;
  // 删除时把例图本身也算进去：不能扫出别人，却把样本留在那里
  const matches = kind === 'delete'
    ? [{ comicId: sample.comicId, comicTitle: sample.title, idx: sample.idx }, ...SMP.matches]
    : SMP.matches.slice();
  let strokes = null;
  if (kind === 'watermark') {
    strokes = getLastWatermarkStrokes();
    if (!strokes) {
      toast(t('sample.wmMissing'), 4800);
      return;
    }
  }
  const label = sampleLabel(kind);
  const books = new Set(matches.map((m) => m.comicId)).size;
  const extra = kind === 'watermark' ? ` ${t('sample.wmConfirm')}` : '';
  const ok = await confirmDialog({
    title: tf('sample.applyTitle', { op: label }),
    message: tf(kind === 'delete' ? 'sample.deleteMsg' : 'sample.applyMsg', { n: matches.length, books }) + extra,
    confirmText: label,
    danger: kind === 'delete',
  });
  if (!ok) return;
  closeSampleTools();
  E.busy = true;
  const paint = (i, extraText = '') => editBusy(true, tf('sample.work', { op: label, i: Math.min(i, matches.length), n: matches.length }) + extraText);
  paint(0);
  try {
    let result;
    if (kind === 'replace') result = { ok: await sampleReplace(matches, sample) };
    else if (kind === 'color') result = await sampleColor(matches, paint);
    else if (kind === 'translate') result = await sampleTranslate(matches, paint);
    else if (kind === 'watermark') result = await sampleWatermark(matches, strokes, paint);
    else if (kind === 'delete') result = await sampleDelete(matches, paint, sample);
    if (!result) return;
    await refreshAfterSample(matches);
    if (kind === 'delete') {
      let msg = tf('sample.deleteDone', { n: result.deleted });
      if (result.kept) msg += ' ' + tf('sample.keepOne', { n: result.kept });
      toast(msg, 4200);
    } else if (result.fail) {
      toast(tf('sample.resultFail', { op: label, ok: result.ok, fail: result.fail }), 4600);
    } else {
      toast(tf('sample.resultOne', { op: label, n: result.ok }), 3200);
    }
  } catch (err) {
    toast(tf('sample.fail', { msg: err.message || String(err) }), 4600);
  } finally {
    E.busy = false;
    editBusy(false);
  }
}

async function sampleReplace(matches, sample) {
  let done = 0;
  const covers = new Set();
  for (const m of matches) {
    const old = await getPage(m.comicId, m.idx).catch(() => null);
    const comic = await getComic(m.comicId).catch(() => null);
    if (!old || !comic) continue;
    await putPage(m.comicId, m.idx, sample.blob);
    await deleteTr(m.comicId, m.idx).catch(() => {});
    await deleteTrPage(m.comicId, m.idx).catch(() => {});
    await deleteColorPage(m.comicId, m.idx).catch(() => {});
    await deleteWmBackup(m.comicId, m.idx).catch(() => {});
    comic.bytes = Math.max(0, (comic.bytes || 0) - (old.size || 0) + (sample.blob.size || 0));
    comic.updatedAt = Date.now();
    await putComic(comic);
    if (m.idx === 0) covers.add(m.comicId);
    done += 1;
    editBusy(true, tf('sample.work', { op: sampleLabel('replace'), i: done, n: matches.length }));
    await sleep(0);
  }
  for (const id of covers) await rebuildCover(id).catch(() => {});
  return done;
}

async function sampleColor(matches, paint) {
  let ok = 0;
  let fail = 0;
  const wanted = Number(prefs().colorLongSide);
  const longSide = [256, 384, 576].includes(wanted) ? wanted : 384;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    paint(i + 1);
    const blob = await getPage(m.comicId, m.idx).catch(() => null);
    if (!blob) { fail += 1; continue; }
    try {
      const out = await colorizeBlob(blob, { longSide });
      await putColorPage(m.comicId, m.idx, out, { longSide, engine: 'manga-colorizer-int8' });
      ok += 1;
    } catch (e) {
      fail += 1;
    }
    await sleep(0);
  }
  return { ok, fail };
}

async function sampleTranslate(matches, paint) {
  let ok = 0;
  let fail = 0;
  const base = tf('sample.work', { op: sampleLabel('translate'), i: 0, n: matches.length });
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    paint(i + 1);
    const blob = await getPage(m.comicId, m.idx).catch(() => null);
    if (!blob) { fail += 1; continue; }
    try {
      const tr = await translatePage(m.comicId, m.idx, blob, {
        onStatus: (s) => {
          if (s && s.msg) editBusy(true, `${base} · ${s.msg}`);
        },
      });
      await putTr(m.comicId, m.idx, tr);
      ok += 1;
    } catch (e) {
      fail += 1;
    }
    await sleep(0);
  }
  return { ok, fail };
}

async function sampleWatermark(matches, strokes, paint) {
  let ok = 0;
  let fail = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    paint(i + 1);
    try {
      const n = await applyWatermark(m.comicId, m.idx, strokes, { pages: [m.idx] });
      if (n) ok += 1;
      else fail += 1;
    } catch (e) {
      fail += 1;
    }
    await sleep(0);
  }
  return { ok, fail };
}

function sampleGroups(matches) {
  const groups = new Map();
  for (const m of matches) {
    if (!groups.has(m.comicId)) groups.set(m.comicId, []);
    groups.get(m.comicId).push(m.idx);
  }
  return groups;
}

async function sampleDelete(matches, paint, sample) {
  let deleted = 0;
  let kept = 0;
  let done = 0;
  for (const [comicId, raw] of sampleGroups(matches)) {
    const comic = await getComic(comicId).catch(() => null);
    if (!comic) continue;
    const total = comic.pageCount || 0;
    const list = [...new Set(raw)].filter((i) => i >= 0 && i < total).sort((a, b) => a - b);
    if (!list.length) continue;
    let targets = list;
    // 整本都命中时保留一张，但不要把用户选中的例图留下来
    if (targets.length >= total) {
      const keep = targets.find((i) => !(sample && sample.comicId === comicId && sample.idx === i)) ?? targets[0];
      targets = targets.filter((i) => i !== keep);
      kept += 1;
    }
    if (!targets.length) continue;
    let bytes = 0;
    for (const idx of targets) {
      const blob = await getPage(comicId, idx).catch(() => null);
      bytes += blob ? blob.size || 0 : 0;
    }
    let count = total;
    for (const idx of [...targets].sort((a, b) => b - a)) {
      for (let k = idx; k < count - 1; k++) {
        const next = await getPage(comicId, k + 1).catch(() => null);
        if (next) await putPage(comicId, k, next);
      }
      await deletePage(comicId, count - 1);
      count -= 1;
    }
    const fresh = await getComic(comicId);
    if (!fresh) continue;
    fresh.pageCount = count;
    fresh.bytes = Math.max(0, (fresh.bytes || 0) - bytes);
    fresh.aspects = {};
    fresh.updatedAt = Date.now();
    await putComic(fresh);
    await clearComicCaches(comicId).catch(() => {});
    await clearTrFor(comicId).catch(() => {});
    if (targets.includes(0)) await rebuildCover(comicId).catch(() => {});
    deleted += targets.length;
    done += targets.length;
    paint(done);
    window.dispatchEvent(new CustomEvent('manbox:library-changed', { detail: { soft: true, id: comicId } }));
    await sleep(0);
  }
  return { deleted, kept };
}

async function refreshAfterSample(matches) {
  const ids = new Set(matches.map((m) => m.comicId));
  window.dispatchEvent(new CustomEvent('manbox:library-changed', { detail: { soft: true, ids: [...ids] } }));
  if (!E.open) return;
  if (ids.has(E.id)) {
    const local = segAt(S.index).local;
    await reloadAfterEdit(local);
  } else {
    await renderEditor();
  }
}

async function renderEditor() {
  if (!E.open || !S.comic) return;
  if (E.io) { E.io.disconnect(); E.io = null; }
  revokeEditorURLs();
  const id = E.id || S.comic.id;
  const total = E.count || S.pages;
  const [trPages, trText, colorPages, wmPages] = await Promise.all([
    listTrPages(id).catch(() => []),
    listTr(id).catch(() => []),
    listColorPages(id).catch(() => []),
    listWmBackups(id).catch(() => []),
  ]);
  const trSet = new Set([...trPages, ...trText]);
  const colorSet = new Set(colorPages);
  const wmSet = new Set(wmPages);
  E.sel = new Set([...E.sel].filter((i) => i < total));
  E.lastIdx = null;
  if (el.editSub) el.editSub.textContent = tf('edit2.pages', { n: total });
  E.cards = [];
  const baseOffset = Number(E.offset) || 0;
  for (let i = 0; i < total; i++) {
    // 卡片按这一页的真实长宽比撑高；条漫太长时封顶，避免一张卡占满整屏
    const rawRatio = Number(S.aspects[baseOffset + i]) || 1.42;
    const ratio = clamp(rawRatio, 0.6, 2.2);
    const longPage = rawRatio > 2.2 ? ' data-long="1"' : '';
    E.cards.push(`
      <div class="rd-card${E.sel.has(i) ? ' is-on' : ''}" style="--ar:${ratio.toFixed(3)}"${longPage} data-pidx="${i}" data-thumb="${i}" draggable="true" role="checkbox" aria-checked="${E.sel.has(i)}" aria-label="${esc(tf('edit2.pageNo', { n: i + 1 }))}">
        <span class="rd-card-shade"></span>
        <span class="rd-card-no">P.${String(i + 1).padStart(2, '0')}</span>
        <span class="rd-card-mark">${CHECK_SVG}</span>
        <span class="rd-card-badges">
          <i data-badge="color" class="${colorSet.has(i) ? 'is-on' : ''}">${esc(t('edit2.badgeColor'))}</i>
          <i data-badge="tr" class="${trSet.has(i) ? 'is-on' : ''}">${esc(t('edit2.badgeTr'))}</i>
          <i data-badge="wm" class="${wmSet.has(i) ? 'is-on' : ''}">${esc(t('edit2.badgeWm'))}</i>
        </span>
        <span class="rd-card-foot">
          <span class="rd-card-size" data-size>—</span>
          <span class="rd-card-move">
            <button type="button" data-pact="left" data-pidx="${i}" ${i === 0 ? 'disabled' : ''} title="${esc(t('edit2.moveLeft'))}" aria-label="${esc(t('edit2.moveLeft'))}">‹</button>
            <button type="button" data-pact="right" data-pidx="${i}" ${i === total - 1 ? 'disabled' : ''} title="${esc(t('edit2.moveRight'))}" aria-label="${esc(t('edit2.moveRight'))}">›</button>
          </span>
        </span>
      </div>`);
  }
  el.editBody.innerHTML = E.cards.join('');
  paintEditorSelection();
  observeEditorThumbs(el.editBody, '.rd-card', '.rd-card-size');
}

/* 缩略图按需加载：几百页也不会一次把所有图片读进内存 */
function observeEditorThumbs(root, cardSel, sizeSel, urls = E.urls) {
  const fromEditor = root === el.editBody;
  if (fromEditor && !E.id && !(S.comic && S.comic.id)) return;
  const obs = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const node = en.target;
      obs.unobserve(node);
      const raw = Number(node.dataset.thumb);
      // 工作台用卷内页号；选页面板可能跨卷，要换算回对应的那一卷
      let id;
      let idx;
      if (fromEditor) {
        id = E.id || S.comic.id;
        idx = raw;
      } else {
        const g = P.chain ? raw : (P.base || 0) + raw;
        const t = segAt(g);
        id = t.seg.comic.id;
        idx = t.local;
      }
      getPage(id, idx).then((blob) => {
        if (!blob || !node.isConnected) return;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        node.style.backgroundImage = `url("${url}")`;
        const size = node.querySelector(sizeSel);
        if (size) size.textContent = `${Math.max(1, Math.round((blob.size || 0) / 1024))} KB`;
      }).catch(() => {});
    });
  }, { root, rootMargin: '320px 0px' });
  if (fromEditor) E.io = obs;
  else P.io = obs;
  root.querySelectorAll(cardSel).forEach((n) => obs.observe(n));
}

function editorSelection(action) {
  const list = [...E.sel].sort((a, b) => a - b);
  if (!list.length) {
    toast(t(action === 'delete' ? 'edit2.pickToDelete' : 'edit2.pickToAction'), 2800);
    return [];
  }
  return list;
}

function paintEditorSelection() {
  const total = E.count || S.pages;
  if (el.editBody) {
    el.editBody.querySelectorAll('.rd-card').forEach((card) => {
      const i = Number(card.dataset.pidx);
      card.classList.toggle('is-on', E.sel.has(i));
      card.setAttribute('aria-checked', E.sel.has(i) ? 'true' : 'false');
    });
  }
  const count = document.getElementById('rd-edit-count');
  if (count) {
    count.textContent = E.sel.size
      ? tf('edit2.selected', { n: E.sel.size })
      : t('edit2.noneSelected');
  }
  if (el.editSub && total) el.editSub.textContent = tf('edit2.pages', { n: total });
}

function bindEditorReorder(root) {
  root.addEventListener('click', async (e) => {
    if (E.busy) return;
    const move = e.target.closest('button[data-pact]');
    if (move) {
      e.stopPropagation();
      const i = Number(move.dataset.pidx);
      const to = move.dataset.pact === 'left' ? i - 1 : i + 1;
      await movePageAt(i, to);
      return;
    }
    const card = e.target.closest('.rd-card');
    if (!card) return;
    const i = Number(card.dataset.pidx);
    if (e.shiftKey && E.lastIdx != null) {
      // Shift + 左键：把两次点击之间的页整段选上（再按一次就整段取消）
      const on = !E.sel.has(i);
      const a = Math.min(E.lastIdx, i);
      const b = Math.max(E.lastIdx, i);
      for (let k = a; k <= b; k++) {
        if (on) E.sel.add(k);
        else E.sel.delete(k);
      }
    } else if (E.sel.has(i)) E.sel.delete(i);
    else E.sel.add(i);
    E.lastIdx = i;
    paintEditorSelection();
  });
  root.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.rd-card');
    if (!card || E.busy) { e.preventDefault(); return; }
    E.dragIdx = Number(card.dataset.pidx);
    card.classList.add('is-dragging');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(E.dragIdx)); } catch (err) { /* 忽略 */ }
  });
  root.addEventListener('dragover', (e) => {
    const card = e.target.closest('.rd-card');
    if (!card || E.dragIdx == null) return;
    e.preventDefault();
    root.querySelectorAll('.rd-card.is-drop').forEach((n) => { if (n !== card) n.classList.remove('is-drop'); });
    if (Number(card.dataset.pidx) !== E.dragIdx) card.classList.add('is-drop');
  });
  root.addEventListener('dragleave', (e) => {
    const card = e.target.closest('.rd-card');
    if (card && !card.contains(e.relatedTarget)) card.classList.remove('is-drop');
  });
  root.addEventListener('drop', async (e) => {
    const card = e.target.closest('.rd-card');
    if (!card || E.dragIdx == null) return;
    e.preventDefault();
    const from = E.dragIdx;
    const to = Number(card.dataset.pidx);
    E.dragIdx = null;
    root.querySelectorAll('.is-dragging, .is-drop').forEach((n) => n.classList.remove('is-dragging', 'is-drop'));
    if (Number.isFinite(to) && to !== from) await movePageAt(from, to);
  });
  root.addEventListener('dragend', () => {
    E.dragIdx = null;
    root.querySelectorAll('.is-dragging, .is-drop').forEach((n) => n.classList.remove('is-dragging', 'is-drop'));
  });
}

function editBusy(on, text) {
  if (el.editBusy) el.editBusy.hidden = !on;
  if (el.editBusyText) el.editBusyText.textContent = text || t('edit2.busy');
}

/* 把一页挪到另一个位置（中间页依次让位），写入数据库后清掉会错位的缓存 */
async function movePageAt(from, to) {
  const total = E.count || S.pages;
  if (from === to || from < 0 || to < 0 || from >= total || to >= total) return;
  E.busy = true;
  editBusy(true);
  try {
    const id = E.id || S.comic.id;
    const moving = await getPage(id, from);
    if (!moving) return;
    if (from < to) {
      for (let i = from; i < to; i++) {
        const next = await getPage(id, i + 1);
        if (next) await putPage(id, i, next);
      }
    } else {
      for (let i = from; i > to; i--) {
        const prev = await getPage(id, i - 1);
        if (prev) await putPage(id, i, prev);
      }
    }
    await putPage(id, to, moving);
    await afterPageEdit({ cover: from === 0 || to === 0 });
    await reloadAfterEdit(to);
    toast(t('edit2.moved'), 1600);
  } finally {
    E.busy = false;
    editBusy(false);
  }
}

/* 删除选中的页：从后往前挪，最后统一改页数 */
async function deletePages(indices) {
  const total = E.count || S.pages;
  if (!indices || !indices.length || total <= indices.length) {
    if (indices && indices.length >= total) toast(t('edit2.keepOne'), 2800);
    return;
  }
  const ok = await confirmDialog({
    title: t('edit2.deleteTitle'),
    message: tf('edit2.deleteMany', { n: indices.length }),
    confirmText: tf('edit2.deleteN', { n: indices.length }),
    danger: true,
  });
  if (!ok) return;
  E.busy = true;
  editBusy(true, t('edit2.busy'));
  try {
    const id = E.id || S.comic.id;
    let count = total;
    let bytesSaved = 0;
    const wanted = new Set(indices);
    const removedBytes = [];
    for (const i of indices) {
      const blob = await getPage(id, i).catch(() => null);
      removedBytes.push({ idx: i, size: blob ? blob.size || 0 : 0 });
    }
    // 从后往前删，避免下标错位
    for (const i of [...indices].sort((a, b) => b - a)) {
      for (let k = i; k < count - 1; k++) {
        const next = await getPage(id, k + 1).catch(() => null);
        if (next) await putPage(id, k, next);
      }
      await deletePage(id, count - 1);
      count -= 1;
      bytesSaved += removedBytes.find((x) => x.idx === i)?.size || 0;
    }
    const c = await getComic(id);
    if (!c) return;
    c.pageCount = count;
    c.bytes = Math.max(0, (c.bytes || 0) - bytesSaved);
    c.aspects = {};
    c.updatedAt = Date.now();
    await putComic(c);
    E.sel.clear();
    await afterPageEdit({ cover: wanted.has(0) });
    const nextCount = Math.max(1, count);
    await reloadAfterEdit(Math.min(Math.min(...indices), nextCount - 1));
    toast(tf('edit2.deletedMany', { n: indices.length }), 2400);
  } finally {
    E.busy = false;
    editBusy(false);
  }
}

/* 页内容变了：清缓存、重建封面、让书架更新这一本 */
async function afterPageEdit({ cover = false } = {}) {
  const id = E.id || S.comic.id;
  await clearComicCaches(id).catch(() => {});
  if (cover) await rebuildCover(id).catch(() => {});
  window.dispatchEvent(new CustomEvent('manbox:library-changed', { detail: { soft: true, id } }));
}

/* 原地刷新阅读器与工作台，不再重新 openReader，避免闪一下和滚动丢失 */
async function reloadAfterEdit(idx) {
  const id = E.id || S.comic.id;
  const wantEditor = E.open;
  const fresh = await getComic(id);
  if (!fresh) return;
  const local = clamp(Number(idx) || 0, 0, Math.max(0, (fresh.pageCount || 0) - 1));
  // 页数变了，整条页流的偏移要重算；同时把译文 / 上色页集合按新偏移重建
  await buildChain(fresh, local);
  E.id = segAt(S.index).seg.comic.id;
  E.count = segAt(S.index).seg.count;
  S.colorShown.clear();
  S.colorSkip.clear();
  S.colorFail.clear();
  S.colorGen = (S.colorGen || 0) + 1;
  S.colorPendingList = [];
  pageCache.clear();
  dropURLs();
  if (S.mode === 'vertical') {
    renderVertical(false);
    requestAnimationFrame(() => {
      const page = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
      if (page) el.scroll.scrollTop = page.offsetTop;
      captureAnchor();
    });
  } else {
    renderTrack();
  }
  updateHud();
  updateVolumeNav().catch(() => {});
  maybeCachedTranslation();
  el.name.textContent = S.comic.title || t('common.untitled');
  if (wantEditor) {
    E.open = true;
    el.edit.hidden = false;
    await renderEditor();
  }
}

/* 用 canvas 重新编码：长边 1800、JPEG 0.8，透明底铺白，GIF 跳过 */
async function compressBlob(blob) {
  if (!blob || /gif|svg|animated/i.test(blob.type || '')) return null;
  let bmp;
  try { bmp = await createImageBitmap(blob); } catch (e) { return null; }
  try {
    const scale = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const out = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
    if (!out) return null;
    return out.size < blob.size ? out : null;
  } finally {
    if (bmp.close) bmp.close();
  }
}

async function compressPages(indices) {
  if (!S.comic || E.busy) return;
  const total = E.count || S.pages;
  const list = Array.isArray(indices) ? indices : (indices == null ? Array.from({ length: total }, (_, i) => i) : [indices]);
  if (!list.length) return;
  E.busy = true;
  editBusy(true);
  const id = E.id || S.comic.id;
  let saved = 0;
  let changed = 0;
  try {
    for (let n = 0; n < list.length; n++) {
      const i = list[n];
      editBusy(true, tf('edit2.compressing', { i: n + 1, n: list.length }));
      const blob = await getPage(id, i).catch(() => null);
      if (!blob) continue;
      const out = await compressBlob(blob);
      if (!out) continue;
      await putPage(id, i, out);
      saved += (blob.size || 0) - (out.size || 0);
      changed++;
      await new Promise((r) => setTimeout(r, 0));
    }
    if (!changed) {
      toast(t('edit2.compressNone'), 2600);
      return;
    }
    const c = await getComic(id);
    if (c) {
      c.bytes = Math.max(0, (c.bytes || 0) - saved);
      c.updatedAt = Date.now();
      await putComic(c);
    }
    await afterPageEdit({ cover: list.includes(0) && segAt(S.index).seg.offset === 0 });
    await reloadAfterEdit(segAt(S.index).local);
    toast(tf('edit2.compressed', { size: `${Math.max(1, Math.round(saved / 1024))} KB` }), 2600);
  } finally {
    E.busy = false;
    editBusy(false);
  }
}

/* 清理上色 / 译文 / 去水印结果，可按选中页或整本 */
async function cleanPages(kind, scope) {
  if (!S.comic || E.busy) return;
  const total = E.count || S.pages;
  const all = scope === 'all';
  const list = all ? Array.from({ length: total }, (_, i) => i) : editorSelection('clean');
  if (!list.length) return;
  const id = E.id || S.comic.id;
  const label = kind === 'color' ? t('edit2.cleanColor') : kind === 'tr' ? t('edit2.cleanTr') : t('edit2.cleanWm');
  const ok = await confirmDialog({
    title: label,
    message: all ? tf('edit2.cleanAllConfirm', { what: label, n: total }) : tf('edit2.cleanSelConfirm', { what: label, n: list.length }),
    confirmText: label,
    danger: true,
  });
  if (!ok) return;
  E.busy = true;
  editBusy(true);
  const localNow = segAt(S.index).local;
  try {
    let done = 0;
    if (kind === 'wm') {
      done = await restoreWatermark(id, list);
      if (done) {
        S.colorShown.clear();
        S.colorSkip.clear();
      }
    } else {
      for (const raw of list) {
        const i = Number(raw);
        if (kind === 'color') await deleteColorPage(id, i).catch(() => {});
        else {
          await deleteTr(id, i).catch(() => {});
          await deleteTrPage(id, i).catch(() => {});
        }
        done++;
      }
      if (kind === 'color') {
        S.colorPages.clear();
        S.colorShown.clear();
        S.colorSkip.clear();
        S.colorFail.clear();
      } else {
        S.trPages = new Set(await listTrPages(id).catch(() => []));
        if (list.includes(localNow)) {
          S.tr = null;
          S.trIdx = -1;
          const page = currentPageEl();
          if (page) clearOverlay(page);
        }
      }
    }
    await reloadAfterEdit(localNow);
    toast(tf('edit2.cleaned', { what: label, n: done }), 2800);
  } finally {
    E.busy = false;
    editBusy(false);
  }
}

/* ---------- 选择页面：上色 / 翻译 / 去水印共用 ---------- */
const P = { open: false, io: null, urls: [], selected: new Set(), resolve: null, bound: false, id: '' };

function pickerRevoke() {
  P.urls.forEach((u) => URL.revokeObjectURL(u));
  P.urls = [];
  if (P.io) { P.io.disconnect(); P.io = null; }
}

function closePagePicker(value) {
  if (!P.open) return;
  P.open = false;
  const fn = P.resolve;
  P.resolve = null;
  pickerRevoke();
  const root = document.getElementById('rd-pick');
  if (root) root.hidden = true;
  if (fn) fn(value);
}

function paintPickerSelection() {
  const body = document.getElementById('rd-pick-body');
  if (body) {
    body.querySelectorAll('.rd-card').forEach((card) => {
      const i = Number(card.dataset.pidx);
      card.classList.toggle('is-on', P.selected.has(i));
      card.setAttribute('aria-checked', P.selected.has(i) ? 'true' : 'false');
    });
  }
  const count = document.getElementById('rd-pick-count');
  if (count) count.textContent = tf('edit2.picked', { n: P.selected.size, m: P.total || S.pages });
}

function openPagePicker({ title, initial = [], confirmText, scope = 'volume' } = {}) {
  return new Promise((resolve) => {
    if (!S.active || !S.pages) { resolve(null); return; }
    if (P.open) closePagePicker(null);
    P.bound = true;
    P.resolve = resolve;
    P.open = true;
    // volume：只列当前这一卷，返回卷内页号；chain：整条页流，返回全局页号
    const seg = segAt(S.index).seg;
    P.chain = scope === 'chain';
    P.base = P.chain ? 0 : seg.offset;
    P.total = P.chain ? S.pages : seg.count;
    P.id = P.chain ? '' : seg.comic.id;
    P.selected = new Set((initial || []).map(Number).map((n) => n - P.base).filter((i) => i >= 0 && i < P.total));
    const root = document.getElementById('rd-pick');
    const body = document.getElementById('rd-pick-body');
    const titleEl = document.getElementById('rd-pick-title');
    const sub = document.getElementById('rd-pick-sub');
    const ok = document.getElementById('rd-pick-ok');
    if (!root || !body) { resolve(null); return; }
    pickerRevoke();
    if (titleEl) titleEl.textContent = title || t('edit2.pickTitle');
    if (sub) sub.textContent = tf('edit2.pages', { n: P.total });
    if (ok) ok.textContent = confirmText || t('edit2.pickOk');
    body.innerHTML = Array.from({ length: P.total }, (_, i) => `
      <div class="rd-card${P.selected.has(i) ? ' is-on' : ''}" data-pidx="${i}" data-thumb="${i}" role="checkbox" aria-checked="${P.selected.has(i)}" aria-label="${esc(tf('edit2.pageNo', { n: i + 1 }))}">
        <span class="rd-card-shade"></span>
        <span class="rd-card-no">P.${String(i + 1).padStart(2, '0')}</span>
        <span class="rd-card-mark">${CHECK_SVG}</span>
      </div>`).join('');
    root.hidden = false;
    body.scrollTop = 0;
    paintPickerSelection();
    observeEditorThumbs(body, '.rd-card', '[data-size]', P.urls);
  });
}

function bindPagePicker() {
  if (P.bound) return;
  P.bound = true;
  const body = document.getElementById('rd-pick-body');
  body?.addEventListener('click', (e) => {
    const card = e.target.closest('.rd-card');
    if (!card) return;
    const i = Number(card.dataset.pidx);
    if (P.selected.has(i)) P.selected.delete(i);
    else P.selected.add(i);
    paintPickerSelection();
  });
  document.getElementById('rd-pick-close')?.addEventListener('click', () => closePagePicker(null));
  document.getElementById('rd-pick-cancel')?.addEventListener('click', () => closePagePicker(null));
  document.getElementById('rd-pick-all')?.addEventListener('click', () => {
    P.selected = new Set(Array.from({ length: P.total || S.pages }, (_, i) => i));
    paintPickerSelection();
  });
  document.getElementById('rd-pick-cur')?.addEventListener('click', () => {
    P.selected = new Set([clamp(S.index - (P.base || 0), 0, (P.total || S.pages) - 1)]);
    paintPickerSelection();
  });
  document.getElementById('rd-pick-none')?.addEventListener('click', () => {
    P.selected.clear();
    paintPickerSelection();
  });
  document.getElementById('rd-pick-ok')?.addEventListener('click', () => {
    const list = [...P.selected].sort((a, b) => a - b);
    if (!list.length) { toast(t('edit2.pickEmpty'), 2600); return; }
    const base = P.base || 0;
    closePagePicker(P.chain ? list : list.map((i) => i + base));
  });
}

/* ---------- 初始化 ---------- */
function bind() {
  // 返回书架：iOS 的 WKWebView 偶尔吞 click，这里 click / pointerup / touchend 都接一遍
  const leaveReader = (e) => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    closeReader();
  };
  el.back.addEventListener('click', leaveReader);
  el.back.addEventListener('pointerup', leaveReader);
  el.back.addEventListener('touchend', leaveReader, { passive: false });
  el.volPrev?.addEventListener('click', () => goVolume(-1));
  el.volNext?.addEventListener('click', () => goVolume(1));
  el.editBtn?.addEventListener('click', () => openPageEditor());
  bindPagePicker();
  setWatermarkPagePicker((opts) => {
    // 去水印用的是卷内页号，选页面板收的是整条页流的全局页号
    const seg = segAt(S.index).seg;
    const init = (opts && opts.initial) || [];
    return openPagePicker({ ...opts, initial: init.map((i) => seg.offset + Number(i)) });
  });
  el.slider?.addEventListener('change', endScrub);
  el.sheet.addEventListener('click', () => {
    if (!S.comic) return;
    window.dispatchEvent(new CustomEvent('manbox:reader-detail', { detail: { id: S.comic.id } }));
  });

  el.modes.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (btn) changeMode(btn.dataset.mode);
  });

  el.fit.addEventListener('click', () => {
    S.fit = S.fit === 'contain' ? 'width' : 'contain';
    updateFitLabel();
    const want = S.fit === 'width';
    if (S.mode === 'vertical') {
      const cur = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
      // 只量一次当前页位置；整条页流的高度交给容器 class 切换，
      // 不再对几千个页节点逐个改 class / min-height
      const before = cur ? cur.getBoundingClientRect().top : 0;
      el.scroll.classList.toggle('is-fit-width', want);
      requestAnimationFrame(() => {
        if (!cur || !cur.isConnected) return;
        el.scroll.scrollTop += cur.getBoundingClientRect().top - before;
        captureAnchor();
      });
    } else {
      $$('.rd-page', el.flip).forEach((p) => p.classList.toggle('fit-width', want));
    }
    resetZoom(false);
    if (S.comic) {
      S.comic.fit = S.fit;
      saveProgress();
    }
  });

  el.transBtn.addEventListener('click', () => openTrans(!S.transOpen));
  el.transClose.addEventListener('click', () => openTrans(false));
  el.transRun.addEventListener('click', () => pickAndTranslate('light'));
  el.localRun.addEventListener('click', () => pickAndTranslate('local'));
  el.trToggle.addEventListener('click', toggleShowTr);
  el.txToggle?.addEventListener('click', toggleTxLayer);
  el.transClear?.addEventListener('click', clearTxLayer);
  el.colorToggle?.addEventListener('click', toggleColorize);
  el.wmBtn?.addEventListener('click', () => {
    if (!S.comic || S.pages === 0) return;
    const { seg, local } = segAt(S.index);
    openWatermark(seg.comic.id, local);
  });
  window.addEventListener('manbox:page-cleaned', (e) => {
    const d = e.detail || {};
    if (!S.active || !S.comic) return;
    // 去水印回传的是卷内页号 + 那一卷的 id，换算回整条页流的全局页号
    const seg = S.segments.find((s) => s.comic && s.comic.id === d.comicId);
    if (!seg) return;
    refreshPagePixels(seg.offset + (Number(d.idx) || 0));
  });
  el.slider?.addEventListener('input', onSliderInput);

  // 页码可以直接输入，首/末页一键跳
  el.page?.addEventListener('focus', () => { try { el.page.select(); } catch (e) { /* 忽略 */ } });
  el.page?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commitPageInput(); }
    if (e.key === 'Escape') { e.preventDefault(); updateHud(); el.page.blur(); }
  });
  el.page?.addEventListener('blur', () => commitPageInput());
  $('#rd-first')?.addEventListener('click', () => jumpToLocalPage(1));
  $('#rd-last')?.addEventListener('click', () => {
    const { seg } = segAt(S.index);
    jumpToLocalPage(seg.count);
  });

  // 手机切后台 / 关掉应用前，把当前页与页内偏移记下来
  document.addEventListener('visibilitychange', () => {
    if (S.active && document.visibilityState === 'hidden') saveProgress(true);
  });
  window.addEventListener('pagehide', () => { if (S.active) saveProgress(true); });

  el.stage.addEventListener('pointerdown', onPointerDown);
  el.stage.addEventListener('pointermove', onPointerMove);
  el.stage.addEventListener('pointerup', onPointerUp);
  el.stage.addEventListener('pointercancel', (e) => {
    S.pointers.delete(e.pointerId);
    S.drag = null;
    S.pinch = null;
    if (S.mode !== 'vertical' && S.zoom <= 1) snapBack();
  });
  el.stage.addEventListener('wheel', onWheel, { passive: false });
  el.stage.addEventListener('dblclick', (e) => {
    e.preventDefault();
    if (S.zoom > 1) resetZoom();
    else {
      const p = stagePoint(e);
      zoomAt(2.2, p.x, p.y, true);
    }
  });
  el.stage.addEventListener('click', (e) => {
    if (e.target.closest('.rd-missing')) return;
    if (Date.now() - S.panAt < 320) return;
    if (S.mode !== 'vertical') return;
    if (e.target.closest('.tx-box')) return;
    toggleChrome();
    S.lastTap = Date.now();
  });

  el.scroll.addEventListener('scroll', onScroll, { passive: true });

  // 手机滚动模式：停在卷末继续上拉接下一话，停在卷首继续下拉回上一话
  let pullY = 0;
  let pullDownY = 0;
  el.scroll.addEventListener('touchstart', (e) => {
    pullY = 0;
    pullDownY = 0;
    if (!S.active || S.mode !== 'vertical') return;
    const box = el.scroll;
    if (nextVolume() && box.scrollTop + box.clientHeight >= box.scrollHeight - 8) {
      pullY = e.touches[0].clientY;
    } else if (prevVolume() && box.scrollTop <= 2) {
      pullDownY = e.touches[0].clientY;
    }
  }, { passive: true });
  el.scroll.addEventListener('touchmove', (e) => {
    if (pullY && pullY - e.touches[0].clientY > 64) {
      pullY = 0;
      goVolume(1);
      return;
    }
    if (pullDownY && e.touches[0].clientY - pullDownY > 64) {
      pullDownY = 0;
      goVolume(-1, true);
    }
  }, { passive: true });
  el.scroll.addEventListener('touchend', () => { pullY = 0; pullDownY = 0; }, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (!S.active) return;
    if (isWatermarkOpen()) return;
    if (e.key === 'Escape') {
      if (P.open) { closePagePicker(null); return; }
      if (E.open) { closePageEditor(); return; }
      closeReader();
      return;
    }
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
      e.preventDefault();
      go(S.mode === 'rtl' ? -1 : 1);
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      go(S.mode === 'rtl' ? 1 : -1);
    }
  });

  let resizeTimer = 0;
  let resizeFollow = 0;
  let resizeFollowUntil = 0;
  const followWidth = () => {
    resizeFollow = 0;
    if (!S.active) return;
    if (S.mode !== 'vertical' && el.flip) {
      // 布局每帧都会晚一点更新，逐帧把轨道位移贴到真实宽度上，动画中也不会露半截
      el.flip.style.transition = 'none';
      el.flip.style.transform = `translate3d(${-stageW()}px,0,0)`;
    }
    if (Date.now() < resizeFollowUntil) resizeFollow = requestAnimationFrame(followWidth);
  };
  window.addEventListener('resize', () => {
    if (!S.active) return;
    clearTimeout(resizeTimer);
    resizeFollowUntil = Date.now() + 480;
    if (!resizeFollow) resizeFollow = requestAnimationFrame(followWidth);
    resizeTimer = setTimeout(() => {
      clampPan();
      applyZoom(false);
      if (S.mode === 'vertical') { captureAnchor(); settleAfterLayout(); return; }
      const y = S.index;
      renderTrack();
      S.index = y;
      updateHud();
      if (S.tr && S.trIdx === S.index) {
        const page = currentPageEl();
        if (page) paintOverlay(page, S.tr);
      }
    }, 220);
  });

  window.addEventListener('manbox:comic-deleted', (e) => {
    if (S.active && S.comic && e.detail.id === S.comic.id) closeReader();
  });

  window.addEventListener('manbox:titles-changed', () => {
    if (S.active) paintHeader();
  });

  // 切换语言时更新阅读器里的动态文案
  window.addEventListener('manbox:lang', () => {
    if (!S.active || !S.comic) return;
    paintHeader();
    updateHud();
    if (S.transOpen) {
      if (S.tr && S.trIdx === S.index) renderTransBody(S.tr, true);
      else {
        el.transMeta.textContent = t('trans.sub');
        el.transBody.innerHTML = `<p class="trans-empty">${esc(t('trans.noTr'))}</p>`;
      }
    }
  });
}

export function initReader() {
  el = {
    reader: $('#reader'),
    stage: $('#rd-stage'),
    view: $('#rd-view'),
    flip: $('#rd-flip'),
    scroll: $('#rd-scroll'),
    hint: $('#rd-hint'),
    back: $('#rd-back'),
    sheet: $('#rd-sheet'),
    name: $('#rd-name'),
    sub: $('#rd-sub'),
    page: $('#rd-page'),
    total: $('#rd-total'),
    progress: $('#rd-progress-bar'),
    modes: $('#rd-modes'),
    fit: $('#rd-fit'),
    slider: $('#rd-slider'),
    colorToggle: $('#rd-color'),
    colorNote: $('#rd-color-note'),
    wmBtn: $('#rd-wmbtn'),
    transBtn: $('#rd-trans'),
    trToggle: $('#rd-trtoggle'),
    txToggle: $('#rd-txtoggle'),
    transClear: $('#trans-clear'),
    trans: $('#trans'),
    transBody: $('#trans-body'),
    transRun: $('#trans-run'),
    localRun: $('#trans-local'),
    transClose: $('#trans-close'),
    transMeta: $('#trans-meta'),
    transProg: $('#trans-prog'),
    transProgFill: $('#trans-prog-fill'),
    transProgPct: $('#trans-prog-pct'),
    clock: $('#rd-clock'),
    volNav: $('#rd-vol-nav'),
    volPrev: $('#rd-vol-prev'),
    volNext: $('#rd-vol-next'),
    editBtn: $('#rd-editbtn'),
    edit: $('#rd-edit'),
    editBody: $('#rd-edit-body'),
    editSub: $('#rd-edit-sub'),
    editClose: $('#rd-edit-close'),
    editCompress: $('#rd-edit-compress'),
    editBusy: $('#rd-edit-busy'),
    editBusyText: $('#rd-edit-busy-text'),
  };
  // 手机端没有核心，只读同步过来的译图
  if (!coreAvailable() && el.localRun) el.localRun.hidden = true;
  bind();
}
