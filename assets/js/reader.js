/* 阅读器：左滑 / 右滑 / 上下滚动，双指缩放，整页译制 */
import { $, $$, clamp, toast, debounce, setSelector, confirmDialog } from './ui.js';
import { getComic, getPage, putPage, putComic, getTr, putTr, deleteTr, getTrPage, getColorPage, putColorPage, listTrPages, listComics, deletePage, clearComicCaches } from './db.js';
import { prefs, savePrefs } from './prefs.js';
import { paintOverlay, clearOverlay, translatePage } from './translate.js';
import { translatePageLocal, coreAvailable } from './core.js';
import { colorizeBlob, looksColored } from './colorize.js';
import { openWatermark, closeWatermark, isWatermarkOpen } from './watermark.js';
import { rebuildCover } from './cover.js';
import { t, tf } from './i18n.js';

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
  // 后台上色队列：开着上色时把本卷剩下的页排队算完
  colorQueueRun: false,
  colorPendingList: [],
  colorAutoDone: 0,
  colorGen: 0,
  // 多卷系列里的上一话 / 下一话
  vols: [],
  volPos: -1,
  // 滚动模式页内偏移，用于恢复上次停下的位置
  pendingOffset: 0,
  // 拖动页码滑条后短暂锁定，避免滚动居中计算把页码抢回去
  sliderLock: 0,
  scrubbing: false,
  scrubTimer: 0,
  // 翻页动画进行中时锁住，避免连点时多次重排把页面节点弄丢
  flipLock: 0,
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
export async function openReader(comicId, startPage) {
  const comic = await getComic(comicId);
  if (!comic) { toast(t('reader.gone')); return; }
  S.comic = comic;
  S.pages = comic.pageCount || 0;
  S.aspects = { ...(comic.aspects || {}) };
  if (!S.pages) { toast(t('reader.noPages')); return; }
  // 手动在阅读器里改过翻页方式的书记住自己的选择；没改过的书跟随设置里的默认值
  S.mode = comic.modeLocked ? (comic.mode || 'ltr') : (prefs().mode || comic.mode || 'ltr');
  S.fit = comic.fit || prefs().fit || 'contain';
  S.index = clamp(startPage != null ? startPage : (comic.lastPage || 0), 0, S.pages - 1);
  S.pendingOffset = Number(comic.scrollOffset) || 0;
  S.active = true;
  S.zoom = 1; S.panX = 0; S.panY = 0;
  S.tr = null; S.trIdx = -1;
  S.showTx = prefs().trText !== false;
  S.transOpen = false;
  S.localRunning = false;
  // 先记下哪些页有 Koharu 成品图：切回原图后「译图」按钮仍然要能切回去
  S.trPages = new Set(await listTrPages(comic.id).catch(() => []));
  S.showTr = true;
  S.colorPages = new Set();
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
  S.colorGen = (S.colorGen || 0) + 1;
  closePageEditor();
  S.colorize = comic.colorize != null ? !!comic.colorize : !!prefs().colorizeOn;
  paintColorToggle();

  el.reader.hidden = false;
  el.reader.classList.toggle('tx-off', !S.showTx);
  document.body.classList.add('is-locked', 'reader-open');
  el.name.textContent = comic.title || t('common.untitled');
  el.sub.textContent = [comic.author || t('common.anonymous'), comic.serial ? tf('common.volume', { n: comic.serial }) : tf('common.pages', { n: S.pages })].join(' · ');
  el.total.textContent = S.pages;
  setSelector(el.modes, S.mode);
  updateFitLabel();
  el.trans.hidden = true;
  if (el.colorNote) el.colorNote.hidden = true;
  hideTransProg();
  el.hint.textContent = hintText();

  await renderMode(true);
  updateHud();
  queueColorPages(S.index);
  // 打开时就把这一页缓存过的译文铺上，不必等翻页
  maybeCachedTranslation();
  showChrome();
  showHint();
  startClock();
  enterReaderFullscreen();
  updateVolumeNav().catch(() => {});
}

/* ---------- 上一话 / 下一话 ---------- */
async function updateVolumeNav() {
  const c = S.comic;
  S.vols = [];
  S.volPos = -1;
  if (c && c.seriesId) {
    const all = await listComics().catch(() => []);
    S.vols = all
      .filter((x) => x.seriesId === c.seriesId)
      .sort((a, b) => (Number(a.volumeNo) || 0) - (Number(b.volumeNo) || 0));
    S.volPos = S.vols.findIndex((x) => x.id === c.id);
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
  dropURLs();
  const start = atEnd ? Math.max(0, (target.pageCount || 1) - 1) : 0;
  await openReader(target.id, start);
}

/* ---------- 无缝阅读：读到本卷最后一页继续翻，自动进下一话 ---------- */
function nextVolume() {
  if (!prefs().seamless) return null;
  return S.vols[S.volPos + 1] || null;
}

function prevVolume() {
  if (!prefs().seamless) return null;
  return S.vols[S.volPos - 1] || null;
}

/* 滚动模式：在最后加一个「下一话」的接续按钮，滚到底就能点（或再拉一把） */
function paintVolSentinel() {
  if (!el.scroll) return;
  const old = el.scroll.querySelector('.rd-next-vol');
  if (old) old.remove();
  const next = nextVolume();
  if (S.mode !== 'vertical' || !next) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'rd-next-vol';
  btn.innerHTML = `<span>${escapeHtml(t('reader.nextVolume'))}</span><b>${escapeHtml(String(next.serial || next.title || ''))}</b>`;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    goVolume(1);
  });
  el.scroll.appendChild(btn);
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
  let offset = 0;
  if (S.mode === 'vertical') {
    const page = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
    offset = page ? Math.max(0, el.scroll.scrollTop - page.offsetTop) : 0;
  }
  return { id: S.comic.id, index: S.index, pages: S.pages, mode: S.mode, fit: S.fit, offset };
}

async function persistSnapshot(snap) {
  if (!snap) return;
  const fresh = await getComic(snap.id);
  if (!fresh) return;
  fresh.lastPage = snap.index;
  fresh.progress = snap.pages ? (snap.index + 1) / snap.pages : 0;
  fresh.readAt = Date.now();
  fresh.mode = snap.mode;
  fresh.fit = snap.fit;
  fresh.scrollOffset = snap.mode === 'vertical' ? snap.offset : 0;
  await putComic(fresh);
  if (S.comic && S.comic.id === snap.id) S.comic = fresh;
}

export async function closeReader() {
  if (!S.active) return;
  if (isWatermarkOpen()) closeWatermark();
  closePageEditor();
  const snap = progressSnapshot();
  S.colorPendingList = [];
  S.active = false;
  stopClock();
  exitReaderFullscreen();
  resetZoom(false);
  clearTimeout(S.colorNoteTimer);
  if (el.colorNote) el.colorNote.hidden = true;
  hideTransProg();
  el.reader.hidden = true;
  document.body.classList.remove('is-locked', 'reader-open');
  if (S.io) { S.io.disconnect(); S.io = null; }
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
function pageURL(idx) {
  let rec = S.urls.get(idx);
  if (rec) return rec.promise;
  rec = { url: null, promise: null };
  rec.promise = pageBlob(idx).then((blob) => {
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
  if (S.showTr) {
    const row = await getTrPage(S.comic.id, idx).catch(() => null);
    if (row && row.blob) {
      S.trPages.add(idx);
      return row.blob;
    }
    // 只有确认这一页确实没有成品图时才从可用列表里去掉；
    // 切到原图时不查数据库，也就不能清，否则译图按钮会永久变灰
    S.trPages.delete(idx);
  }
  if (S.colorize && !S.colorBroken && !S.colorFail.has(idx)) {
    const colored = await getColorPage(S.comic.id, idx).catch(() => null);
    if (colored && colored.blob) {
      S.colorPages.add(idx);
      S.colorShown.add(idx);
      return colored.blob;
    }
  }
  S.colorShown.delete(idx);
  return getPage(S.comic.id, idx);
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
  busy.innerHTML = `<span class="spinner"></span><em>${escapeHtml(t('color.inferring'))}</em>`;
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
  if (S.colorShown.has(idx) || S.trPages.has(idx)) return;
  const cached = await getColorPage(S.comic.id, idx).catch(() => null);
  let blob = cached && cached.blob;
  if (!blob) {
    const base = await getPage(S.comic.id, idx).catch(() => null);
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
    const blob = await getPage(S.comic.id, idx);
    if (!blob) throw new Error(t('core.noPage'));
    const wanted = Number(prefs().colorLongSide);
    const longSide = [256, 384, 576].includes(wanted) ? wanted : 384;
    const out = await colorizeBlob(blob, {
      longSide,
      onProgress: (p) => { if (S.active) paintColorNote(p); },
    });
    if (S.active) {
      await putColorPage(S.comic.id, idx, out, { longSide, engine: 'manga-colorizer-int8' });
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
  for (let i = Math.max(0, from | 0); i < S.pages; i++) {
    if (S.colorPages.has(i) || S.colorSkip.has(i) || S.colorFail.has(i) || S.trPages.has(i)) continue;
    list.push(i);
  }
  S.colorPendingList = list;
  runColorQueue();
}

async function runColorQueue() {
  if (S.colorQueueRun || !autoColorEnabled() || !S.comic) return;
  S.colorQueueRun = true;
  const comicId = S.comic.id;
  const gen = S.colorGen || 0;
  try {
    while (S.active && S.colorize && !S.colorBroken && S.colorPendingList.length && (S.colorGen || 0) === gen) {
      if (!S.comic || S.comic.id !== comicId) break;
      const idx = S.colorPendingList.shift();
      if (S.colorPages.has(idx) || S.colorSkip.has(idx) || S.colorFail.has(idx)) continue;
      // 已经有本地译图的页不重画
      const trp = await getTrPage(comicId, idx).catch(() => null);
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
  S.colorize = !S.colorize;
  S.colorJob = null;
  S.colorFail = new Set();
  S.colorBroken = false;
  S.colorSkip = new Set();
  S.colorShown = new Set();
  const keepScroll = S.mode === 'vertical' ? el.scroll.scrollTop : 0;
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
  // 当前这一页用和「黑白刚变彩色」一样的溶解动画过渡，其余页面换新图源
  const idx = S.index;
  const pageEl = S.mode === 'vertical'
    ? el.scroll.querySelector(`.rd-page[data-idx="${idx}"]`)
    : currentPageEl();
  const img = pageEl ? pageEl.querySelector('.rd-zoom > img') : null;
  const old = S.urls.get(idx);
  S.urls.delete(idx);
  if (old && old.url) setTimeout(() => URL.revokeObjectURL(old.url), 4000);
  if (S.colorUrls.has(idx)) {
    const dead = S.colorUrls.get(idx);
    S.colorUrls.delete(idx);
    setTimeout(() => URL.revokeObjectURL(dead), 4000);
  }
  let nextUrl = null;
  try { nextUrl = await pageURL(idx); } catch (e) { nextUrl = null; }
  const dissolved = !!(img && nextUrl && dissolveLayer(img, nextUrl));
  if (dissolved) {
    await new Promise((r) => setTimeout(r, DISSOLVE_MS + 80));
  } else {
    await swapWithFade(() => {
      dropURLs();
      if (S.mode === 'vertical') {
        // 用 false 关掉「回到页面顶部」，再按切换前的 scrollTop 精确还原，
        // 否则彩色 ↔ 黑白切换会跳回开头。
        renderVertical(false);
        requestAnimationFrame(() => {
          el.scroll.scrollTop = keepScroll;
          captureAnchor();
          updateProgressOnly();
        });
      } else {
        renderTrack();
      }
    });
  }
  // 其它页丢掉旧图源，翻过去时会按切换后的状态重新取（当前页刚溶解完，保持不动）
  for (const [key, rec] of [...S.urls]) {
    if (key === idx) continue;
    if (rec.url) URL.revokeObjectURL(rec.url);
    S.urls.delete(key);
  }
  if (S.mode === 'vertical') {
    for (const node of el.scroll.querySelectorAll('.rd-page')) {
      if (Number(node.dataset.idx) === idx) continue;
      // 只标记为待换图，保留当前画面和高度；清了 src 会让整页塌陷，
      // 后面的页加载回来时位置全变，看起来就像被拽回去
      node.dataset.loaded = '0';
      if (S.io) S.io.observe(node);
    }
    // 溶解过程中用户可能已经往下滚了；只有整页重建（换图失败那条路）才需要还原位置，
    // 否则松手后会被拽回开始溶解时的那一行，看起来像回弹
    if (dissolved) {
      captureAnchor();
      updateProgressOnly();
    } else {
      requestAnimationFrame(() => {
        el.scroll.scrollTop = keepScroll;
        captureAnchor();
        updateProgressOnly();
      });
    }
  } else {
    for (const [key, node] of pageCache) {
      if (key === idx) continue;
      node.dataset.loaded = '0';
      const nodeImg = node.querySelector('img');
      if (nodeImg) {
        nodeImg.classList.remove('is-ready');
        nodeImg.removeAttribute('src');
      }
      pageCache.delete(key);
    }
  }
  updateHud();
  showChrome();
  if (S.colorize) {
    toast(t('color.onToast'), 2600);
    queueColorPages(S.index);
  } else {
    S.colorPendingList = [];
    toast(t('color.offToast'), 2000);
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

function placeholderH(idx) {
  const ratio = clamp(Number(S.aspects[idx]) || 1.42, 0.35, 4);
  const baseW = Math.min(880, (el.scroll && el.scroll.clientWidth) || stageW());
  const full = baseW * ratio;
  if (S.fit === 'width') return Math.round(full);
  const cap = (el.stage && el.stage.clientHeight) || window.innerHeight || full;
  return Math.round(Math.min(full, cap));
}

function makePage(idx, { lazy = false } = {}) {
  const cacheable = S.mode !== 'vertical';
  if (cacheable) {
    const cached = pageCache.get(idx);
    if (cached) {
      cached.classList.toggle('fit-width', S.fit === 'width');
      // 复用的节点如果地址已经被回收，就当没加载过，重新来一遍
      const img = cached.querySelector('img');
      const rec = S.urls.get(idx);
      if (cached.dataset.loaded === '1' && img && (!rec || (rec.url && img.dataset.srcUrl !== rec.url))) {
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
  if (S.fit === 'width') page.classList.add('fit-width');
  if (S.mode === 'vertical') {
    // 已知比例就先占好高度，图片加载完页面不会跳
    page.style.minHeight = `${placeholderH(idx)}px`;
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
    <b>${escapeHtml(tf('reader.missingTitle', { n: idx + 1 }))}</b>
    <p>${escapeHtml(t('reader.missingText'))}</p>
    <button type="button">${escapeHtml(t('reader.retry'))}</button>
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
  if (!S.comic || !Object.keys(aspectPending).length) return;
  const patch = aspectPending;
  aspectPending = {};
  try {
    const fresh = await getComic(S.comic.id);
    if (!fresh) return;
    fresh.aspects = { ...(fresh.aspects || {}), ...patch };
    await putComic(fresh);
    S.comic.aspects = fresh.aspects;
  } catch (e) { /* 记录失败不影响阅读 */ }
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
  pageURL(idx).then(async (url) => {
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
  }).catch(() => {
    page.dataset.loaded = '0';
    renderMissing(page, idx);
  });
}

/* 图片真正可画了：点亮这一页，顺便记下比例、铺译文、排上色 */
function paintPageReady(page, img, idx) {
  img.classList.add('is-ready');
  page.classList.add('is-ready');
  if (S.mode === 'vertical') {
    page.style.minHeight = '';
    const nw = img.naturalWidth;
    const nh = img.naturalHeight;
    if (nw > 0 && nh > 0) {
      const ratio = nh / nw;
      const old = Number(S.aspects[idx]);
      if (!old || Math.abs(old - ratio) > 0.012) {
        S.aspects[idx] = ratio;
        aspectPending[idx] = ratio;
        flushAspects();
      }
    }
    requestAnimationFrame(settleAfterLayout);
  }
  if (S.tr && S.trIdx === idx) paintOverlay(page, S.tr);
  if (!S.colorShown.has(idx)) maybeColorPage(page, img, idx).catch(() => {});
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
  setTimeout(() => {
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

function renderVertical(restore = true) {
  pageCache.clear();
  anchor = null;
  el.flip.hidden = true;
  el.flip.innerHTML = '';
  el.scroll.hidden = false;
  el.scroll.innerHTML = '';
  if (S.io) { S.io.disconnect(); S.io = null; }

  S.io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const page = en.target;
      S.io.unobserve(page);
      loadPage(page, Number(page.dataset.idx));
    });
  }, { root: el.scroll, rootMargin: '1600px 0px' });

  const frag = document.createDocumentFragment();
  for (let i = 0; i < S.pages; i++) {
    const page = makePage(i, { lazy: true });
    frag.appendChild(page);
    S.io.observe(page);
  }
  el.scroll.appendChild(frag);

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
  const pages = box.querySelectorAll('.rd-page');
  let idx = S.index;
  for (const p of pages) {
    const top = p.offsetTop;
    const bottom = top + p.offsetHeight;
    if (mid >= top && mid < bottom) { idx = Number(p.dataset.idx); break; }
  }
  if (idx !== S.index) {
    const prev = S.index;
    S.index = idx;
    afterIndexChange(prev);
    captureAnchor();
  } else {
    updateProgressOnly();
  }
  saveProgressDebounced();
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
  el.page.textContent = S.index + 1;
  el.total.textContent = S.pages;
  if (el.slider) {
    el.slider.max = String(Math.max(1, S.pages));
    el.slider.value = String(S.index + 1);
    el.slider.setAttribute('aria-valuetext', `${S.index + 1} / ${S.pages}`);
  }
  updateProgressOnly();
  updateFitLabel();
  updateTrToggle();
  updateTxToggle();
  setSelector(el.modes, S.mode);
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
  await deleteTr(S.comic.id, S.index).catch(() => {});
  S.tr = null;
  S.trIdx = -1;
  clearAllOverlays();
  updateTxToggle();
  if (S.transOpen) {
    el.transMeta.textContent = t('trans.sub');
    el.transBody.innerHTML = `<p class="trans-empty">${escapeHtml(t('trans.noTr'))}</p>`;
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
  let pct;
  if (S.mode === 'vertical') {
    // 只算当前页内的偏移，避免滚到很后面时整条直接变满
    const page = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
    const offset = page
      ? clamp((el.scroll.scrollTop - page.offsetTop) / Math.max(1, page.offsetHeight), 0, 1)
      : 0;
    pct = clamp(((S.index + offset) / S.pages) * 100, 0.5, 100);
  } else {
    pct = ((S.index + 1) / S.pages) * 100;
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
  if (S.mode !== 'vertical') resetZoom(false);
  updateHud();
  el.hint.classList.remove('is-on');
  clearAllOverlays();
  maybeCachedTranslation();
  saveProgressDebounced();
  preloadNeighbors();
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
    // 滚到最后一页还继续往下：无缝阅读直接进下一话
    if (e.deltaY > 0 && nextVolume()) {
      const box = el.scroll;
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) {
        const now = Date.now();
        if (now - S.wheelAt > 700) {
          S.wheelAt = now;
          goVolume(1);
        }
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
  getTr(S.comic.id, S.index).then((tr) => {
    if (!S.active) return;
    if (!tr) {
      S.tr = null;
      S.trIdx = -1;
      updateTxToggle();
      if (S.transOpen) {
        el.transMeta.textContent = t('trans.sub');
        el.transBody.innerHTML = `<p class="trans-empty">${escapeHtml(t('trans.noTr'))}</p>`;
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
    body.innerHTML = `<p class="trans-empty">${escapeHtml(t('trans.noLines'))}</p>`;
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
        <div class="ti-src">${escapeHtml(l.src)}</div>
        <div class="ti-dst" style="${l.dst ? '' : 'opacity:.5'}">${escapeHtml(l.dst || t('trans.untranslated'))}</div>
      </div>
    </div>`).join('');
  body.innerHTML = rows;
  requestAnimationFrame(() => {
    const page = currentPageEl();
    if (page) paintOverlay(page, tr);
  });
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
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

async function runTranslate() {
  if (S.translating) return;
  if (!S.comic) return;
  S.translating = true;
  el.transRun.disabled = true;
  el.transRun.textContent = t('trans.working');
  setTransStatus(`<span class="spinner"></span> ${escapeHtml(t('trans.preparing'))}`);
  setTransProg(2);

  const idx = S.index;
  try {
    const blob = await getPage(S.comic.id, idx);
    if (!blob) throw new Error(t('core.noPage'));
    const tr = await translatePage(S.comic.id, idx, blob, {
      onStatus: (s) => {
        if (s.msg) setTransStatus(`<span class="spinner"></span> ${escapeHtml(s.msg)}`);
        if (s.pct != null) setTransProg(s.pct);
      },
    });
    await putTr(S.comic.id, idx, tr);
    S.tr = tr;
    S.trIdx = idx;
    updateTxToggle();
    if (S.index !== idx) return;
    renderTransBody(tr);
    const real = tr.lines.filter((l) => l.dst).length;
    if (!tr.lines.length) toast(t('trans.noTextToast'));
    else if (!real) toast(t('trans.offlineBlankToast'), 4200);
    else toast(tf('trans.doneToast', { n: real }));
  } catch (err) {
    if (err.partial) {
      await putTr(S.comic.id, idx, err.partial);
      S.tr = err.partial;
      S.trIdx = idx;
      updateTxToggle();
      renderTransBody(err.partial);
    }
    setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${escapeHtml(err.message)}`);
    if (!err.partial) toast(err.message, 4200);
  } finally {
    S.translating = false;
    el.transRun.disabled = false;
    el.transRun.textContent = t('trans.run');
    hideTransProg(900);
  }
}

/* 本地核心：整页抹字 + 翻译 + 嵌字，回来一张成品图 */
async function runLocal() {
  if (S.localRunning || !S.comic) return;
  S.localRunning = true;
  el.localRun.disabled = true;
  el.localRun.textContent = t('trans.localWorking');
  setTransStatus(`<span class="spinner"></span> ${escapeHtml(t('trans.waking'))}`);
  setTransProg(2);

  const idx = S.index;
  try {
    const result = await translatePageLocal(S.comic.id, idx, {
      onStatus: (s) => {
        if (S.index !== idx) return;
        if (s.pct != null) setTransProg(s.pct);
        if (s.reason) {
          setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${escapeHtml(s.text)}：${escapeHtml(s.reason)}`);
        } else {
          setTransStatus(`<span class="spinner"></span> ${escapeHtml(s.text)}`);
        }
      },
    });

    S.trPages.add(idx);
    S.showTr = true;
    dropURLs();
    if (S.index === idx) {
      if (S.mode === 'vertical') {
        renderVertical(true);
      } else {
        renderTrack();
      }
      updateHud();
    }
    setTransStatus(result.translated
      ? escapeHtml(tf('trans.localDone', { n: result.translated }))
      : escapeHtml(t('trans.localNoText')));
    toast(result.translated ? tf('trans.localDoneToast', { n: result.translated }) : t('trans.localNoTextToast'));
  } catch (err) {
    setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${escapeHtml(err.message)}`);
    toast(err.message, 4600);
  } finally {
    S.localRunning = false;
    el.localRun.disabled = false;
    el.localRun.textContent = t('trans.local');
    hideTransProg(900);
  }
}

function openTrans(open) {
  S.transOpen = open;
  el.trans.hidden = !open;
  if (open) {
    clearTimeout(S.chromeTimer);
    el.reader.classList.remove('is-idle');
    getTr(S.comic.id, S.index).then((tr) => {
      if (tr && S.transOpen) {
        S.tr = tr; S.trIdx = S.index;
        updateTxToggle();
        renderTransBody(tr, true);
        const page = currentPageEl();
        if (page) paintOverlay(page, tr);
      } else if (S.transOpen) {
        el.transMeta.textContent = t('trans.sub');
        el.transBody.innerHTML = `<p class="trans-empty">${escapeHtml(t('trans.openEmpty'))}</p>`;
      }
    });
  } else {
    showChrome();
  }
}

/* ---------- 设置按钮 ---------- */
async function changeMode(mode) {
  if (mode === S.mode) return;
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
function onSliderInput() {
  if (!el.slider || !S.pages) return;
  const idx = clamp(Number(el.slider.value) - 1, 0, S.pages - 1);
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

/* ---------- 页面编辑：调顺序 / 删页 / 压缩 ---------- */
const E = { open: false, io: null, urls: [], busy: false };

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
}

async function openPageEditor() {
  if (!S.active || !S.comic) return;
  E.open = true;
  el.edit.hidden = false;
  showChrome();
  await renderEditor();
}

async function renderEditor() {
  if (!E.open || !S.comic) return;
  if (E.io) { E.io.disconnect(); E.io = null; }
  revokeEditorURLs();
  const id = S.comic.id;
  const total = S.pages;
  if (el.editSub) el.editSub.textContent = tf('edit2.pages', { n: total });
  const rows = [];
  for (let i = 0; i < total; i++) {
    rows.push(`
      <div class="rd-edit-row" data-pidx="${i}">
        <span class="rd-edit-no">${i + 1}</span>
        <span class="rd-edit-thumb" data-thumb="${i}"></span>
        <span class="rd-edit-meta"><b>${i + 1}</b><i>—</i></span>
        <span class="rd-edit-btns">
          <button type="button" data-pact="up" data-pidx="${i}" ${i === 0 ? 'disabled' : ''} title="${escapeHtml(t('edit2.up'))}" aria-label="${escapeHtml(t('edit2.up'))}">
            <svg viewBox="0 0 24 24" fill="none"><path d="M12 19V6m0 0-5 5m5-5 5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button type="button" data-pact="down" data-pidx="${i}" ${i === total - 1 ? 'disabled' : ''} title="${escapeHtml(t('edit2.down'))}" aria-label="${escapeHtml(t('edit2.down'))}">
            <svg viewBox="0 0 24 24" fill="none"><path d="M12 5v13m0 0 5-5m-5 5-5-5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button type="button" data-pact="compress" data-pidx="${i}" title="${escapeHtml(t('edit2.compressPage'))}" aria-label="${escapeHtml(t('edit2.compressPage'))}">
            <svg viewBox="0 0 24 24" fill="none"><path d="M9 4H4v5m11-5h5v5M9 20H4v-5m11 5h5v-5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
          <button type="button" data-pact="del" data-pidx="${i}" title="${escapeHtml(t('edit2.delete'))}" aria-label="${escapeHtml(t('edit2.delete'))}">
            <svg viewBox="0 0 24 24" fill="none"><path d="M5 7h14M9.5 7V5.2h5V7M7.2 7l.8 12h8l.8-12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
        </span>
      </div>`);
  }
  el.editBody.innerHTML = rows.join('');
  el.editBody.onclick = onEditorClick;
  // 缩略图按需加载，几百页也不会一次把所有图片读进内存
  E.io = new IntersectionObserver((entries) => {
    entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const node = en.target;
      E.io.unobserve(node);
      const idx = Number(node.dataset.thumb);
      getPage(id, idx).then((blob) => {
        if (!blob || !E.open || !node.isConnected) return;
        const url = URL.createObjectURL(blob);
        E.urls.push(url);
        node.style.backgroundImage = `url("${url}")`;
        const meta = node.parentElement?.querySelector('.rd-edit-meta i');
        if (meta) meta.textContent = `${Math.max(1, Math.round((blob.size || 0) / 1024))} KB`;
      }).catch(() => {});
    });
  }, { root: el.editBody, rootMargin: '300px 0px' });
  el.editBody.querySelectorAll('.rd-edit-thumb').forEach((n) => E.io.observe(n));
}

async function onEditorClick(e) {
  const btn = e.target.closest('button[data-pact]');
  if (!btn || E.busy) return;
  const idx = Number(btn.dataset.pidx);
  const act = btn.dataset.pact;
  if (act === 'del') {
    const ok = await confirmDialog({
      title: t('edit2.delete'),
      message: tf('edit2.deleteConfirm', { n: idx + 1 }),
      confirmText: t('detail.delete') || t('edit2.delete'),
      danger: true,
    });
    if (!ok) return;
  }
  if (act === 'compress') await compressPages(idx);
  else if (act === 'del') await deletePageAt(idx);
  else if (act === 'up') await swapPageAt(idx, idx - 1);
  else if (act === 'down') await swapPageAt(idx, idx + 1);
}

function editBusy(on, text) {
  if (el.editBusy) el.editBusy.hidden = !on;
  if (el.editBusyText) el.editBusyText.textContent = text || t('edit2.busy');
}

/* 交换两页（写入数据库后清掉会错位的译图 / 彩漫） */
async function swapPageAt(a, b) {
  if (a === b || a < 0 || b < 0 || a >= S.pages || b >= S.pages) return;
  E.busy = true;
  editBusy(true);
  try {
    const id = S.comic.id;
    const A = await getPage(id, a);
    const B = await getPage(id, b);
    if (!A || !B) return;
    await putPage(id, a, B);
    await putPage(id, b, A);
    await afterPageEdit({ cover: a === 0 || b === 0 });
    await reloadEditorAt(a < b ? a : b);
    toast(t('edit2.moved'), 1800);
  } finally {
    E.busy = false;
    editBusy(false);
  }
}

async function deletePageAt(idx) {
  if (S.pages <= 1) return;
  E.busy = true;
  editBusy(true, tf('edit2.busy'));
  try {
    const id = S.comic.id;
    const total = S.pages;
    const removed = await getPage(id, idx).catch(() => null);
    for (let i = idx; i < total - 1; i++) {
      const next = await getPage(id, i + 1).catch(() => null);
      if (next) await putPage(id, i, next);
    }
    await deletePage(id, total - 1);
    const c = await getComic(id);
    if (!c) return;
    c.pageCount = total - 1;
    c.bytes = Math.max(0, (c.bytes || 0) - (removed ? removed.size : 0));
    if (c.aspects) {
      const next = {};
      for (let i = 0; i < total - 1; i++) {
        const v = c.aspects[i < idx ? i : i + 1];
        if (v != null) next[i] = v;
      }
      c.aspects = next;
    }
    c.updatedAt = Date.now();
    await putComic(c);
    await afterPageEdit({ cover: idx === 0 });
    await reloadEditorAt(Math.min(idx, c.pageCount - 1));
    toast(tf('edit2.deleted', { n: idx + 1 }), 2200);
  } finally {
    E.busy = false;
    editBusy(false);
  }
}

function pageBytesChanged(saved) {}

/* 页内容 / 页数变了：清缓存、重建封面、刷新书架 */
async function afterPageEdit({ cover = false } = {}) {
  const id = S.comic.id;
  await clearComicCaches(id).catch(() => {});
  S.trPages.clear();
  S.colorPages.clear();
  S.colorShown.clear();
  S.colorSkip.clear();
  if (cover) await rebuildCover(id).catch(() => {});
  window.dispatchEvent(new CustomEvent('manbox:library-changed'));
}

async function reloadEditorAt(idx) {
  const id = S.comic.id;
  const wantEditor = E.open;
  S.colorGen = (S.colorGen || 0) + 1;
  S.colorPendingList = [];
  pageCache.clear();
  dropURLs();
  await openReader(id, Math.max(0, idx));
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

async function compressPages(onlyIdx) {
  if (!S.comic || E.busy) return;
  E.busy = true;
  editBusy(true);
  const id = S.comic.id;
  const total = S.pages;
  const indices = onlyIdx == null ? Array.from({ length: total }, (_, i) => i) : [onlyIdx];
  let saved = 0;
  let changed = 0;
  let firstChanged = -1;
  try {
    for (let n = 0; n < indices.length; n++) {
      const i = indices[n];
      editBusy(true, tf('edit2.compressing', { i: n + 1, n: indices.length }));
      const blob = await getPage(id, i).catch(() => null);
      if (!blob) continue;
      const out = await compressBlob(blob);
      if (!out) continue;
      await putPage(id, i, out);
      saved += (blob.size || 0) - (out.size || 0);
      changed++;
      if (firstChanged < 0 || i < firstChanged) firstChanged = i;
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
    await afterPageEdit({ cover: firstChanged === 0 || onlyIdx === 0 });
    await reloadEditorAt(S.index);
    toast(tf('edit2.compressed', { size: `${Math.max(1, Math.round(saved / 1024))} KB` }), 2600);
  } finally {
    E.busy = false;
    editBusy(false);
  }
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
  el.editClose?.addEventListener('click', closePageEditor);
  el.editCompress?.addEventListener('click', () => compressPages(null));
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
      $$('.rd-page', el.scroll).forEach((p) => {
        p.classList.toggle('fit-width', want);
        if (!p.classList.contains('is-ready')) {
          p.style.minHeight = `${placeholderH(Number(p.dataset.idx))}px`;
        }
      });
      // 换了适配方式高度会变，保持当前页还停在原位
      if (cur) {
        el.scroll.scrollTop = Math.max(0, cur.offsetTop);
        anchor = { el: cur, top: cur.offsetTop };
      }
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
  el.transRun.addEventListener('click', runTranslate);
  el.localRun.addEventListener('click', runLocal);
  el.trToggle.addEventListener('click', toggleShowTr);
  el.txToggle?.addEventListener('click', toggleTxLayer);
  el.transClear?.addEventListener('click', clearTxLayer);
  el.colorToggle?.addEventListener('click', toggleColorize);
  el.wmBtn?.addEventListener('click', () => {
    if (!S.comic || S.pages === 0) return;
    openWatermark(S.comic.id, S.index);
  });
  window.addEventListener('manbox:page-cleaned', (e) => {
    const d = e.detail || {};
    if (!S.active || !S.comic || d.comicId !== S.comic.id) return;
    refreshPagePixels(Number(d.idx) || 0);
  });
  el.slider?.addEventListener('input', onSliderInput);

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

  // 手机滚动模式：停在最后一页还继续上拉，接下一话
  let pullY = 0;
  el.scroll.addEventListener('touchstart', (e) => {
    if (!S.active || S.mode !== 'vertical' || !nextVolume()) { pullY = 0; return; }
    const box = el.scroll;
    pullY = box.scrollTop + box.clientHeight >= box.scrollHeight - 8 ? e.touches[0].clientY : 0;
  }, { passive: true });
  el.scroll.addEventListener('touchmove', (e) => {
    if (!pullY) return;
    if (pullY - e.touches[0].clientY > 64) {
      pullY = 0;
      goVolume(1);
    }
  }, { passive: true });
  el.scroll.addEventListener('touchend', () => { pullY = 0; }, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (!S.active) return;
    if (isWatermarkOpen()) return;
    if (e.key === 'Escape') { closeReader(); return; }
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') {
      e.preventDefault();
      go(S.mode === 'rtl' ? -1 : 1);
    } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
      e.preventDefault();
      go(S.mode === 'rtl' ? 1 : -1);
    }
  });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    if (!S.active) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      clampPan();
      applyZoom(false);
      if (S.mode === 'vertical') { captureAnchor(); return; }
      const y = S.index;
      renderTrack();
      S.index = y;
      updateHud();
      if (S.tr && S.trIdx === S.index) {
        const page = currentPageEl();
        if (page) paintOverlay(page, S.tr);
      }
    }, 200);
  });

  window.addEventListener('manbox:comic-deleted', (e) => {
    if (S.active && S.comic && e.detail.id === S.comic.id) closeReader();
  });

  // 切换语言时更新阅读器里的动态文案
  window.addEventListener('manbox:lang', () => {
    if (!S.active || !S.comic) return;
    el.name.textContent = S.comic.title || t('common.untitled');
    el.sub.textContent = [S.comic.author || t('common.anonymous'), S.comic.serial ? tf('common.volume', { n: S.comic.serial }) : tf('common.pages', { n: S.pages })].join(' · ');
    updateHud();
    if (S.transOpen) {
      if (S.tr && S.trIdx === S.index) renderTransBody(S.tr, true);
      else {
        el.transMeta.textContent = t('trans.sub');
        el.transBody.innerHTML = `<p class="trans-empty">${escapeHtml(t('trans.noTr'))}</p>`;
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
