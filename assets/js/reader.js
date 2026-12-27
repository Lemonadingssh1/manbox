/* 阅读器：左滑 / 右滑 / 上下滚动，双指缩放，整页译制 */
import { $, $$, clamp, toast, debounce, setSelector } from './ui.js';
import { getComic, getPage, putComic, getTr, putTr, getTrPage } from './db.js';
import { prefs } from './prefs.js';
import { paintOverlay, clearOverlay, translatePage } from './translate.js';
import { translatePageLocal, coreAvailable } from './core.js';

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
  zoomPage: null,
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
  trPages: new Set(),
  scrollSettle: 0,
};

let el = {};

export function isReaderOpen() {
  return S.active;
}

/* ---------- 打开 / 关闭 ---------- */
export async function openReader(comicId, startPage) {
  const comic = await getComic(comicId);
  if (!comic) { toast('这本漫画不在了'); return; }
  S.comic = comic;
  S.pages = comic.pageCount || 0;
  if (!S.pages) { toast('这本书没有可读的页面'); return; }
  S.mode = comic.mode || prefs().mode || 'ltr';
  S.fit = comic.fit || prefs().fit || 'contain';
  S.index = clamp(startPage != null ? startPage : (comic.lastPage || 0), 0, S.pages - 1);
  S.active = true;
  S.zoom = 1; S.panX = 0; S.panY = 0;
  S.tr = null; S.trIdx = -1;
  S.transOpen = false;
  S.localRunning = false;
  S.trPages = new Set();
  S.showTr = true;

  el.reader.hidden = false;
  document.body.classList.add('is-locked', 'reader-open');
  el.name.textContent = comic.title || '未命名';
  el.sub.textContent = [comic.author || '佚名', comic.serial ? `第 ${comic.serial} 卷` : `${S.pages} 页`].join(' · ');
  el.total.textContent = S.pages;
  setSelector(el.modes, S.mode);
  updateFitLabel();
  el.trans.hidden = true;
  el.hint.textContent = S.mode === 'vertical' ? '上下滚动 · 轻点中间呼出工具栏' : (S.mode === 'rtl' ? '向右滑 · 翻到下一页' : '向左滑 · 翻到下一页');

  await renderMode(true);
  updateHud();
  showChrome();
  showHint();
}

export async function closeReader() {
  if (!S.active) return;
  await saveProgress(true);
  S.active = false;
  el.reader.hidden = true;
  document.body.classList.remove('is-locked', 'reader-open');
  if (S.io) { S.io.disconnect(); S.io = null; }
  el.flip.innerHTML = '';
  el.scroll.innerHTML = '';
  dropURLs();
  S.tr = null;
  S.transOpen = false;
  window.dispatchEvent(new CustomEvent('manbox:library-changed'));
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

/* 优先用本地核心的成品图，没有才用原图 */
async function pageBlob(idx) {
  if (S.showTr) {
    const row = await getTrPage(S.comic.id, idx).catch(() => null);
    if (row && row.blob) {
      S.trPages.add(idx);
      return row.blob;
    }
  }
  S.trPages.delete(idx);
  return getPage(S.comic.id, idx);
}

function dropURLs() {
  S.urls.forEach((rec) => { if (rec.url) URL.revokeObjectURL(rec.url); });
  S.urls.clear();
}

function cleanupURLs(keep) {
  const keepSet = new Set(keep);
  for (const [idx, rec] of S.urls) {
    if (keepSet.has(idx)) continue;
    if (rec.url) URL.revokeObjectURL(rec.url);
    S.urls.delete(idx);
  }
}

function makePage(idx, { lazy = false } = {}) {
  const page = document.createElement('div');
  page.className = 'rd-page';
  page.dataset.idx = String(idx);
  if (S.fit === 'width' && S.mode !== 'vertical') page.classList.add('fit-width');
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
  if (!lazy) loadPage(page, idx);
  return page;
}

function renderMissing(page, idx) {
  page.classList.add('is-missing');
  page.innerHTML = `<div class="rd-missing">
    <b>第 ${idx + 1} 页还没有到手</b>
    <p>开启「同步漫画文件」后再同步一次，或重新导入这本书。</p>
    <button type="button">重试</button>
  </div>`;
  page.querySelector('button').addEventListener('click', (e) => {
    e.stopPropagation();
    page.classList.remove('is-missing');
    page.innerHTML = '';
    const fresh = makePage(idx);
    page.replaceWith(fresh);
  });
}

function loadPage(page, idx) {
  if (page.dataset.loaded === '1') return;
  page.dataset.loaded = '1';
  pageURL(idx).then((url) => {
    const img = page.querySelector('img');
    if (!img) return;
    img.src = url;
    img.addEventListener('load', () => {
      img.classList.add('is-ready');
      // 只把缩放应用在正在放大的那一页
      if (S.zoomPage === page) applyZoom(page);
      if (S.tr && S.trIdx === idx) paintOverlay(page, S.tr);
    }, { once: true });
    img.addEventListener('error', () => {
      img.classList.remove('is-ready');
    }, { once: true });
  }).catch(() => {
    page.dataset.loaded = '0';
    renderMissing(page, idx);
  });
}

/* ---------- 缩放：只作用于当前页 ---------- */
function currentPage() {
  return currentPageEl();
}

function applyZoom(page) {
  const target = page || S.zoomPage || currentPage();
  if (!target) return;
  if (!page) S.zoomPage = target;
  const z = target.querySelector('.rd-zoom');
  if (!z) return;
  z.style.transition = 'none';
  z.style.transform = `translate(${S.panX}px, ${S.panY}px) scale(${S.zoom})`;
}

function clampPan() {
  const maxX = (stageW() * (S.zoom - 1)) / 2;
  const maxY = (window.innerHeight * (S.zoom - 1)) / 2;
  S.panX = clamp(S.panX, -maxX, maxX);
  S.panY = clamp(S.panY, -maxY, maxY);
}

function resetZoom(animate = true) {
  S.zoom = 1; S.panX = 0; S.panY = 0;
  const page = S.zoomPage;
  S.zoomPage = null;
  const z = page ? page.querySelector('.rd-zoom') : null;
  if (!z) return;
  z.style.transition = animate ? 'transform .24s var(--ease)' : 'none';
  z.style.transform = 'translate(0px,0px) scale(1)';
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
  cleanupURLs(order.filter((i) => i >= 0 && i < S.pages));
  resetZoom(false);
}

function snapBack() {
  const w = stageW();
  el.flip.style.transition = 'transform .24s var(--ease)';
  el.flip.style.transform = `translate3d(${-w}px,0,0)`;
}

function commitFlip(visualSign) {
  const w = stageW();
  const newIndex = S.mode === 'rtl' ? S.index + visualSign : S.index - visualSign;
  if (newIndex < 0 || newIndex >= S.pages) {
    snapBack();
    return;
  }
  el.flip.style.transition = 'transform .3s cubic-bezier(.2,0,0,1)';
  el.flip.style.transform = `translate3d(${-w + visualSign * w}px,0,0)`;
  const prev = S.index;
  setTimeout(() => {
    if (!S.active) return;
    S.index = newIndex;
    renderTrack();
    afterIndexChange(prev);
  }, 310);
}

function go(delta) {
  if (S.mode === 'vertical') {
    const target = clamp(S.index + delta, 0, S.pages - 1);
    scrollToIndex(target);
    return;
  }
  if (S.zoom > 1) return;
  commitFlip(S.mode === 'rtl' ? delta : -delta);
}

/* ---------- 滚动模式 ---------- */
function renderVertical(restore = true) {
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
    const ratio = S.pages > 1 ? S.index / S.pages : 0;
    let tries = 0;
    const jump = () => {
      if (!S.active) return;
      const max = el.scroll.scrollHeight - el.scroll.clientHeight;
      if (max > 0) el.scroll.scrollTop = ratio * max;
      if (++tries < 14) setTimeout(jump, 90);
    };
    jump();
  }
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
  updateProgressOnly();
  updateFitLabel();
  updateTrToggle();
  setSelector(el.modes, S.mode);
}

/* 原图 / 本地译图 开关：只有这一页有成品图时才可用 */
function updateTrToggle() {
  if (!el.trToggle) return;
  const has = S.trPages.has(S.index);
  el.trToggle.disabled = !has;
  el.trToggle.classList.toggle('is-on', has && S.showTr);
  el.trToggle.textContent = has && S.showTr ? '译图' : '原图';
  el.trToggle.title = has ? '切换原图 / 本地译图' : '这一页还没有本地译图';
}

function toggleShowTr() {
  if (!S.trPages.has(S.index)) {
    toast('这一页还没有本地译图，先在「译」面板里点「本地精修」');
    return;
  }
  S.showTr = !S.showTr;
  dropURLs();
  if (S.mode === 'vertical') {
    const page = el.scroll.querySelector(`.rd-page[data-idx="${S.index}"]`);
    if (page) {
      page.dataset.loaded = '0';
      const img = page.querySelector('img');
      if (img) img.removeAttribute('src');
      loadPage(page, S.index);
    }
  } else {
    renderTrack();
  }
  updateHud();
  showChrome();
}

function updateProgressOnly() {
  let pct;
  if (S.mode === 'vertical') {
    const max = el.scroll.scrollHeight - el.scroll.clientHeight;
    const ratio = max > 0 ? clamp(el.scroll.scrollTop / max, 0, 1) : 0;
    pct = clamp(((S.index + ratio) / S.pages) * 100, 0.5, 100);
  } else {
    pct = ((S.index + 1) / S.pages) * 100;
  }
  el.progress.style.width = `${pct}%`;
}

function updateFitLabel() {
  el.fit.textContent = S.fit === 'width' ? '适宽' : '整页';
}

function afterIndexChange() {
  resetZoom(false);
  updateHud();
  el.hint.classList.remove('is-on');
  clearAllOverlays();
  maybeCachedTranslation();
  saveProgressDebounced();
  preloadNeighbors();
}

function preloadNeighbors() {
  if (S.mode === 'vertical') return;
  [S.index + 1, S.index - 1].forEach((i) => {
    if (i >= 0 && i < S.pages) pageURL(i).catch(() => {});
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
  el.hint.textContent = S.mode === 'vertical'
    ? '上下滚动'
    : (S.mode === 'rtl' ? '向右滑 · 下一页' : '向左滑 · 下一页');
  el.hint.classList.add('is-on');
  setTimeout(() => el.hint.classList.remove('is-on'), 1400);
}

/* ---------- 进度保存 ---------- */
async function saveProgress(immediate = false) {
  if (!S.comic) return;
  const fresh = await getComic(S.comic.id);
  if (!fresh) return;
  fresh.lastPage = S.index;
  fresh.progress = S.pages ? (S.index + 1) / S.pages : 0;
  fresh.readAt = Date.now();
  fresh.mode = S.mode;
  fresh.fit = S.fit;
  await putComic(fresh);
  S.comic = fresh;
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
  if (e.target.closest('.tx-box')) return;
  S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  try { el.stage.setPointerCapture?.(e.pointerId); } catch (err) { /* 合成事件或指针已释放 */ }

  if (S.mode === 'vertical') return;

  if (S.pointers.size === 1) {
    S.drag = {
      x0: e.clientX, y0: e.clientY,
      time: Date.now(),
      moved: false,
      panX0: S.panX, panY0: S.panY,
    };
    el.flip.style.transition = 'none';
  } else if (S.pointers.size === 2) {
    S.drag = null;
    const pts = [...S.pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    S.pinch = { startDist: dist || 1, startZoom: S.zoom };
  }
}

function onPointerMove(e) {
  if (!S.active) return;
  if (!S.pointers.has(e.pointerId)) return;
  S.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (S.mode === 'vertical') return;

  if (S.pointers.size >= 2 && S.pinch) {
    const pts = [...S.pointers.values()];
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const ratio = dist / S.pinch.startDist;
    S.zoom = clamp(S.pinch.startZoom * ratio, 1, 4);
    clampPan();
    applyZoom();
    S.drag = null;
    return;
  }

  if (!S.drag) return;
  const dx = e.clientX - S.drag.x0;
  const dy = e.clientY - S.drag.y0;
  if (Math.abs(dx) > 6 || Math.abs(dy) > 6) S.drag.moved = true;

  if (S.zoom > 1) {
    S.panX = S.drag.panX0 + dx;
    S.panY = S.drag.panY0 + dy;
    clampPan();
    applyZoom();
    return;
  }

  if (Math.abs(dx) > Math.abs(dy)) {
    const w = stageW();
    const atStart = S.index <= 0;
    const canPrev = S.mode === 'rtl' ? S.index < S.pages - 1 : S.index > 0;
    const canNext = S.mode === 'rtl' ? S.index > 0 : S.index < S.pages - 1;
    let move = dx;
    if ((dx > 0 && !canPrev) || (dx < 0 && !canNext)) move *= 0.28;
    void atStart;
    el.flip.style.transform = `translate3d(${-w + move}px,0,0)`;
  }
}

function onPointerUp(e) {
  if (!S.active) return;
  const start = S.drag;
  S.pointers.delete(e.pointerId);
  if (S.pointers.size < 2) S.pinch = null;

  if (S.mode === 'vertical') {
    if (S.pointers.size === 0 && start === null) {
      // 轻点由 click 处理
    }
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
  if (S.zoom > 1) return;

  const threshold = Math.max(56, w * 0.15);
  if (dx <= -threshold) commitFlip(-1);
  else if (dx >= threshold) commitFlip(1);
  else snapBack();
}

function onWheel(e) {
  if (!S.active || S.mode === 'vertical') return;
  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    S.zoom = clamp(S.zoom + (e.deltaY > 0 ? -0.2 : 0.2), 1, 4);
    clampPan();
    applyZoom();
    return;
  }
  if (S.zoom > 1) return;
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
      if (S.transOpen) {
        el.transMeta.textContent = '识别 → 翻译 → 悬浮显示';
        el.transBody.innerHTML = '<p class="trans-empty">这一页还没有译文。点「识别并翻译本页」，结果会缓存在本机。</p>';
      }
      return;
    }
    S.tr = tr;
    S.trIdx = S.index;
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
    body.innerHTML = '<p class="trans-empty">这一页没有识别到文字。换个语言设置，或换一页试试。</p>';
    return;
  }
  const engineName = { online: '在线引擎', ai: 'AI 接口', offline: '离线词表', none: '未翻译' }[tr.engine] || '自动';
  el.transMeta.textContent = `${tr.lines.length} 句 · ${engineName}${cached ? ' · 来自缓存' : ''}`;
  const rows = tr.lines.map((l, i) => `
    <div class="trans-item">
      <span class="ti-index">${String(i + 1).padStart(2, '0')}</span>
      <div class="ti-txt">
        <div class="ti-src">${escapeHtml(l.src)}</div>
        <div class="ti-dst" style="${l.dst ? '' : 'opacity:.5'}">${escapeHtml(l.dst || '（未译）')}</div>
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

async function runTranslate() {
  if (S.translating) return;
  if (!S.comic) return;
  S.translating = true;
  el.transRun.disabled = true;
  el.transRun.textContent = '译制中…';
  setTransStatus('<span class="spinner"></span> 正在准备……');

  const idx = S.index;
  try {
    const blob = await getPage(S.comic.id, idx);
    if (!blob) throw new Error('这一页的图片还没有同步到本机');
    const tr = await translatePage(S.comic.id, idx, blob, {
      onStatus: (s) => {
        if (s.msg) setTransStatus(`<span class="spinner"></span> ${s.msg}`);
      },
    });
    await putTr(S.comic.id, idx, tr);
    S.tr = tr;
    S.trIdx = idx;
    if (S.index !== idx) return;
    renderTransBody(tr);
    toast(tr.lines.length ? `译制完成 · ${tr.lines.length} 句` : '这一页没有识别到文字');
  } catch (err) {
    if (err.partial) {
      await putTr(S.comic.id, idx, err.partial);
      S.tr = err.partial;
      S.trIdx = idx;
      renderTransBody(err.partial);
    }
    setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${escapeHtml(err.message)}`);
    if (!err.partial) toast(err.message, 4200);
  } finally {
    S.translating = false;
    el.transRun.disabled = false;
    el.transRun.textContent = '识别并翻译本页';
  }
}

/* 本地核心：整页抹字 + 翻译 + 嵌字，回来一张成品图 */
async function runLocal() {
  if (S.localRunning || !S.comic) return;
  S.localRunning = true;
  el.localRun.disabled = true;
  el.localRun.textContent = '本地译制中…';
  setTransStatus('<span class="spinner"></span> 正在唤醒本地核心（首次会加载模型）……');

  const idx = S.index;
  try {
    const result = await translatePageLocal(S.comic.id, idx, {
      onStatus: (s) => {
        if (S.index !== idx) return;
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
        const page = el.scroll.querySelector(`.rd-page[data-idx="${idx}"]`);
        if (page) {
          page.dataset.loaded = '0';
          const img = page.querySelector('img');
          if (img) img.removeAttribute('src');
          loadPage(page, idx);
        }
      } else {
        renderTrack();
      }
      updateHud();
    }
    setTransStatus(result.translated
      ? `成品图已缓存 · ${result.translated} 句嵌字完成。底部工具栏可切换原图 / 译图。`
      : '本地核心完成：这一页没有识别到文字。');
    toast(result.translated ? `本地译制完成 · ${result.translated} 句` : '本地核心完成，这一页没有文字');
  } catch (err) {
    setTransStatus(`<span style="color:#ff8f7a">⚠</span> ${escapeHtml(err.message)}`);
    toast(err.message, 4600);
  } finally {
    S.localRunning = false;
    el.localRun.disabled = false;
    el.localRun.textContent = '本地精修（核心）';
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
        renderTransBody(tr, true);
        const page = currentPageEl();
        if (page) paintOverlay(page, tr);
      } else if (S.transOpen) {
        el.transMeta.textContent = '识别 → 翻译 → 悬浮显示';
        el.transBody.innerHTML = '<p class="trans-empty">点「识别并翻译本页」，漫匣会识别这一页的外语原文，再把中文气泡浮在原图上。结果缓存在本机，再翻回来就不必重算。</p>';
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
  S.zoom = 1; S.panX = 0; S.panY = 0;
  S.index = keep;
  setSelector(el.modes, mode);
  el.hint.textContent = mode === 'vertical' ? '上下滚动' : (mode === 'rtl' ? '向右滑 · 下一页' : '向左滑 · 下一页');
  showHint();
  await renderMode(true);
  showChrome();
  if (S.comic) {
    S.comic.mode = mode;
    putComic(S.comic);
  }
}

/* ---------- 初始化 ---------- */
function bind() {
  el.back.addEventListener('click', closeReader);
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
    if (S.mode !== 'vertical') {
      $$('.rd-page', el.flip).forEach((p) => p.classList.toggle('fit-width', S.fit === 'width'));
      resetZoom(false);
    }
    if (S.comic) { S.comic.fit = S.fit; putComic(S.comic); }
  });

  el.transBtn.addEventListener('click', () => openTrans(!S.transOpen));
  el.transClose.addEventListener('click', () => openTrans(false));
  el.transRun.addEventListener('click', runTranslate);
  el.localRun.addEventListener('click', runLocal);
  el.trToggle.addEventListener('click', toggleShowTr);

  el.stage.addEventListener('pointerdown', onPointerDown);
  el.stage.addEventListener('pointermove', onPointerMove);
  el.stage.addEventListener('pointerup', onPointerUp);
  el.stage.addEventListener('pointercancel', (e) => {
    S.pointers.delete(e.pointerId);
    S.drag = null;
    S.pinch = null;
    if (S.mode !== 'vertical') snapBack();
  });
  el.stage.addEventListener('wheel', onWheel, { passive: false });
  el.stage.addEventListener('dblclick', (e) => {
    e.preventDefault();
    if (S.zoom > 1) resetZoom();
    else {
      S.zoom = 2.2;
      clampPan();
      applyZoom();
    }
  });
  el.stage.addEventListener('click', (e) => {
    if (e.target.closest('.rd-missing')) return;
    if (S.mode !== 'vertical') return;
    if (e.target.closest('.tx-box')) return;
    toggleChrome();
    S.lastTap = Date.now();
  });

  el.scroll.addEventListener('scroll', onScroll, { passive: true });

  document.addEventListener('keydown', (e) => {
    if (!S.active) return;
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
      if (S.mode === 'vertical') { resetZoom(false); return; }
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
}

export function initReader() {
  el = {
    reader: $('#reader'),
    stage: $('#rd-stage'),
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
    transBtn: $('#rd-trans'),
    trToggle: $('#rd-trtoggle'),
    trans: $('#trans'),
    transBody: $('#trans-body'),
    transRun: $('#trans-run'),
    localRun: $('#trans-local'),
    transClose: $('#trans-close'),
    transMeta: $('#trans-meta'),
  };
  // 手机端没有核心，只读同步过来的译图
  if (!coreAvailable() && el.localRun) el.localRun.hidden = true;
  bind();
}
