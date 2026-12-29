/* 多端去水印：手动涂抹遮罩 + 本机扩散填充
   纯 JS 实现，不依赖 OpenCV / ONNX / GPU，六端（浏览器、Electron、Android、iOS、HarmonyOS）同一套代码，
   也不会额外下载十几 MB 的运行时；代价是大面积涂抹只能做平滑填充，适合站点角标这类小块水印。
   参考了 kiero（YOLO 检测 + LaMa 修补）的思路：检测换成人工涂抹，LaMa 换成本机的邻域扩散。 */
import { getPage, putPage, getComic, putComic, deleteTrPage, deleteColorPage, getWmBackup, putWmBackup, deleteWmBackup } from './db.js';
import { prefs, savePrefs } from './prefs.js';
import { t, tf } from './i18n.js';
import { toast } from './ui.js';
import { rebuildCover } from './cover.js';

const MAX_SIDE = 2400;      // 超大页先缩小，控制手机内存

const W = {
  open: false,
  busy: false,
  comicId: null,
  idx: 0,
  strokes: [],
  draft: null,
  imgW: 0,
  imgH: 0,
  rect: null,     // 图片在画布里的显示区域（CSS 像素）
  brush: 0.035,   // 笔刷半径，按图片短边归一化
  img: null,
  canvas: null,
  ctx: null,
  body: null,
};

/* 最近一次真正应用过的涂抹区域：例图操作复用它，给全库重复页去水印 */
const LAST_STROKES_KEY = 'manbox-last-watermark';
let lastStrokes = null;
try {
  const saved = JSON.parse(localStorage.getItem(LAST_STROKES_KEY) || 'null');
  if (Array.isArray(saved)) {
    const clean = saved.filter((s) => s && Array.isArray(s.pts) && s.pts.length);
    if (clean.length) lastStrokes = clean;
  }
} catch (e) { /* 隐私模式或旧数据损坏时忽略 */ }
export function getLastWatermarkStrokes() {
  return lastStrokes ? lastStrokes.map((s) => ({ r: s.r, pts: s.pts.map((p) => [p[0], p[1]]) })) : null;
}

/* ---------- 遮罩与修补 ---------- */
function paintMask(strokes, W0, H0) {
  const canvas = document.createElement('canvas');
  canvas.width = W0; canvas.height = H0;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W0, H0);
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#fff';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const base = Math.min(W0, H0);
  for (const stroke of strokes) {
    const w = Math.max(3, stroke.r * base * 2);
    ctx.lineWidth = w;
    const pts = stroke.pts || [];
    if (!pts.length) continue;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0] * W0, pts[0][1] * H0, w / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * W0, pts[0][1] * H0);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * W0, pts[i][1] * H0);
    ctx.stroke();
  }
  return canvas;
}

function canvasBlob(canvas, type = 'image/jpeg', quality = 0.94) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t('wm.encodeFail')))), type, quality);
  });
}

/* 邻域扩散填充：从遮罩边缘向内一圈圈用已知像素的平均色填进去，
   再在被涂抹的区域里做几轮平滑，去掉条纹感。纯 CPU、纯 JS，几十万像素也只要几十毫秒。 */
function fillMasked(img, mask, w, h) {
  const data = img.data;
  const total = w * h;
  const filled = new Uint8Array(total);
  const queued = new Uint8Array(total);
  for (let i = 0; i < total; i++) if (!mask[i]) filled[i] = 1;

  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;
  const push = (i) => {
    if (queued[i] || filled[i]) return;
    queued[i] = 1;
    queue[tail++] = i;
  };

  // 种子：紧贴已知像素的那些遮罩像素
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      let touches = false;
      for (let dy = -1; dy <= 1 && !touches; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          if (!mask[yy * w + xx]) { touches = true; break; }
        }
      }
      if (touches) push(i);
    }
  }

  while (head < tail) {
    const i = queue[head++];
    if (filled[i]) continue;
    const x = i % w;
    const y = (i - x) / w;
    let r = 0, g = 0, b = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const xx = x + dx;
        if (xx < 0 || xx >= w) continue;
        const j = yy * w + xx;
        if (!filled[j]) continue;
        const o = j * 4;
        r += data[o]; g += data[o + 1]; b += data[o + 2];
        n++;
      }
    }
    if (!n) continue;   // 周围还没有已填充的邻居，交给下一轮（它会被再次入队）
    const o = i * 4;
    data[o] = r / n;
    data[o + 1] = g / n;
    data[o + 2] = b / n;
    filled[i] = 1;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= w) continue;
        const j = yy * w + xx;
        if (mask[j] && !filled[j]) push(j);
      }
    }
  }

  // 只对遮罩区域做几轮 3×3 平滑，边缘会和周围自然衔接
  for (let pass = 0; pass < 4; pass++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (!mask[i]) continue;
        let r = 0, g = 0, b = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const o = (yy * w + xx) * 4;
            r += data[o]; g += data[o + 1]; b += data[o + 2];
            n++;
          }
        }
        const o = i * 4;
        data[o] = r / n;
        data[o + 1] = g / n;
        data[o + 2] = b / n;
      }
    }
  }
}

/* 用遮罩修补一张图，返回新的 Blob */
export async function inpaintBlob(blob, strokes) {
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch (e) {
    throw new Error(t('wm.decodeFail'));
  }
  const fullW = bmp.width;
  const fullH = bmp.height;
  if (!fullW || !fullH) throw new Error(t('wm.decodeFail'));
  const scale = Math.min(1, MAX_SIDE / Math.max(fullW, fullH));
  const w = Math.max(1, Math.round(fullW * scale));
  const h = Math.max(1, Math.round(fullH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0, w, h);
  if (bmp.close) bmp.close();

  const maskCanvas = paintMask(strokes, w, h);
  const maskData = maskCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);
  let picked = 0;
  for (let i = 0; i < w * h; i++) {
    if (maskData[i * 4] > 127) { mask[i] = 1; picked++; }
  }
  if (!picked) return blob;

  const img = ctx.getImageData(0, 0, w, h);
  try {
    fillMasked(img, mask, w, h);
  } catch (e) {
    throw new Error(tf('wm.fail', { msg: e.message || String(e) }));
  }
  ctx.putImageData(img, 0, 0);

  const mime = blob.type && blob.type.startsWith('image/png') ? 'image/png' : 'image/jpeg';
  return canvasBlob(canvas, mime, 0.94);
}

/* ---------- 写入数据库 ---------- */
/* 应用当前涂抹：单页、整本，或指定的页 */
export async function applyWatermark(comicId, idx, strokes, { all = false, pages = null, onProgress } = {}) {
  const comic = await getComic(comicId);
  if (!comic) return 0;
  if (Array.isArray(strokes) && strokes.length) {
    lastStrokes = strokes.map((s) => ({ r: s.r, pts: (s.pts || []).map((p) => [p[0], p[1]]) }));
    try { localStorage.setItem(LAST_STROKES_KEY, JSON.stringify(lastStrokes)); } catch (e) { /* 存不下就只保留本次会话 */ }
  }
  const totalPages = comic.pageCount || 0;
  const list = Array.isArray(pages) && pages.length
    ? pages.map((n) => Number(n)).filter((n) => n >= 0 && n < totalPages)
    : (all ? Array.from({ length: totalPages }, (_, i) => i) : [idx]);
  const total = list.length;
  let done = 0;
  for (let i = 0; i < total; i++) {
    const page = list[i];
    const source = await getPage(comicId, page).catch(() => null);
    if (!source) { done++; continue; }
    // 动图修成静态图就不好看了，整本处理时直接跳过
    if (/gif|animated/i.test(source.type || '')) { done++; continue; }
    if (onProgress) onProgress(done, total);
    const out = await inpaintBlob(source, strokes);
    const before = source.size || 0;
    // 第一次处理这一页时先留一份原图，之后可以按页 / 整本还原
    const existed = await getWmBackup(comicId, page).catch(() => null);
    if (!existed) await putWmBackup(comicId, page, source).catch(() => {});
    await putPage(comicId, page, out);
    await deleteTrPage(comicId, page).catch(() => {});
    await deleteColorPage(comicId, page).catch(() => {});
    const fresh = await getComic(comicId);
    if (fresh) {
      fresh.bytes = Math.max(0, (fresh.bytes || 0) - before + (out.size || 0));
      await putComic(fresh);
    }
    window.dispatchEvent(new CustomEvent('manbox:page-cleaned', { detail: { comicId, idx: page } }));
    done++;
    if (onProgress) onProgress(done, total);
  }
  const fresh = await getComic(comicId);
  if (fresh) fresh.watermarkAt = Date.now();
  if (fresh) await putComic(fresh);
  if (all || list.includes(0)) {
    await rebuildCover(comicId);
    window.dispatchEvent(new CustomEvent('manbox:library-changed'));
  }
  return total;
}

/* 用之前留的原图复原（去水印结果可以撤销） */
export async function restoreWatermark(comicId, indices) {
  const list = Array.isArray(indices) ? indices : [];
  let done = 0;
  for (const raw of list) {
    const page = Number(raw);
    const backup = await getWmBackup(comicId, page).catch(() => null);
    if (!backup) continue;
    const now = await getPage(comicId, page).catch(() => null);
    await putPage(comicId, page, backup);
    await deleteWmBackup(comicId, page).catch(() => {});
    await deleteTrPage(comicId, page).catch(() => {});
    await deleteColorPage(comicId, page).catch(() => {});
    const fresh = await getComic(comicId);
    if (fresh) {
      fresh.bytes = Math.max(0, (fresh.bytes || 0) - (now ? now.size || 0 : 0) + (backup.size || 0));
      await putComic(fresh);
    }
    window.dispatchEvent(new CustomEvent('manbox:page-cleaned', { detail: { comicId, idx: page } }));
    done++;
  }
  if (done && list.includes(0)) {
    await rebuildCover(comicId);
    window.dispatchEvent(new CustomEvent('manbox:library-changed'));
  }
  return done;
}

/* ---------- 涂抹界面 ---------- */
function el(id) {
  return document.getElementById(id);
}

function isOpen() {
  return W.open;
}

function paintCanvas() {
  if (!W.canvas || !W.ctx) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const body = W.body.getBoundingClientRect();
  const pad = 18;
  const availW = Math.max(80, body.width - pad * 2);
  const availH = Math.max(80, body.height - pad * 2);
  const ratio = W.imgH / W.imgW || 1.4;
  let dispW = availW;
  let dispH = dispW * ratio;
  if (dispH > availH) { dispH = availH; dispW = dispH / ratio; }
  const cssW = Math.round(dispW);
  const cssH = Math.round(dispH);
  W.canvas.style.width = `${cssW}px`;
  W.canvas.style.height = `${cssH}px`;
  W.canvas.width = Math.round(cssW * dpr);
  W.canvas.height = Math.round(cssH * dpr);
  W.rect = { w: cssW, h: cssH, dpr };
  redraw();
}

function redraw() {
  if (!W.canvas || !W.ctx || !W.img) return;
  const { dpr, w, h } = W.rect;
  const ctx = W.ctx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, W.canvas.width, W.canvas.height);
  ctx.drawImage(W.img, 0, 0, W.canvas.width, W.canvas.height);
  const base = Math.min(w, h);
  ctx.save();
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = '#60cdff';
  ctx.strokeStyle = '#60cdff';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const all = W.draft ? [...W.strokes, W.draft] : W.strokes;
  for (const stroke of all) {
    const lw = Math.max(2, stroke.r * base * 2) * dpr;
    ctx.lineWidth = lw;
    const pts = stroke.pts || [];
    if (!pts.length) continue;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0] * w * dpr, pts[0][1] * h * dpr, lw / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * w * dpr, pts[0][1] * h * dpr);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0] * w * dpr, pts[i][1] * h * dpr);
    ctx.stroke();
  }
  ctx.restore();
}

function pointAt(e) {
  const r = W.canvas.getBoundingClientRect();
  return [
    Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
    Math.max(0, Math.min(1, (e.clientY - r.top) / r.height)),
  ];
}

function bindCanvas() {
  const c = W.canvas;
  c.addEventListener('pointerdown', (e) => {
    if (W.busy) return;
    e.preventDefault();
    try { c.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件没有真实指针 */ }
    W.draft = { r: W.brush, pts: [pointAt(e)] };
    redraw();
  });
  c.addEventListener('pointermove', (e) => {
    if (!W.draft || W.busy) return;
    e.preventDefault();
    W.draft.pts.push(pointAt(e));
    redraw();
  });
  const end = (e) => {
    if (!W.draft) return;
    if (e && e.pointerId != null && c.hasPointerCapture?.(e.pointerId)) {
      try { c.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    }
    W.strokes.push(W.draft);
    W.draft = null;
    redraw();
    paintActions();
  };
  c.addEventListener('pointerup', end);
  c.addEventListener('pointercancel', end);
}

function paintActions() {
  const undo = el('rd-wm-undo');
  const clear = el('rd-wm-clear');
  const has = W.strokes.length > 0 && !W.busy;
  if (undo) undo.disabled = !has;
  if (clear) clear.disabled = !has;
  const pageBtn = el('rd-wm-page');
  const allBtn = el('rd-wm-all');
  if (pageBtn) pageBtn.disabled = W.busy;
  if (allBtn) allBtn.disabled = W.busy;
}

function setBusy(on, text) {
  W.busy = on;
  const box = el('rd-wm-busy');
  const label = el('rd-wm-busy-text');
  if (box) box.hidden = !on;
  if (label && text != null) label.textContent = text;
  document.body.classList.toggle('wm-busy', on);
  paintActions();
}

export async function openWatermark(comicId, idx) {
  if (!W.open) bindUi();
  W.comicId = comicId;
  W.idx = idx;
  W.strokes = [];
  W.draft = null;
  const root = el('rd-wm');
  if (!root) return;
  root.hidden = false;
  W.open = true;
  root.classList.add('is-on');
  document.body.classList.add('wm-open');
  const sub = el('rd-wm-sub');
  if (sub) sub.textContent = tf('wm.pick', { n: idx + 1 });
  paintActions();
  setBusy(true, t('wm.loading'));
  try {
    const blob = await getPage(comicId, idx).catch(() => null);
    if (!blob) throw new Error(t('wm.noPage'));
    if (/gif|animated/i.test(blob.type || '')) throw new Error(t('wm.gif'));
    const bmp = await createImageBitmap(blob);
    W.img = bmp;
    W.imgW = bmp.width;
    W.imgH = bmp.height;
    paintCanvas();
    setBusy(false);
  } catch (e) {
    setBusy(false);
    toast(e.message || t('wm.fail', { msg: '' }), 3600);
    closeWatermark();
  }
}

export function closeWatermark() {
  const root = el('rd-wm');
  if (root) {
    root.hidden = true;
    root.classList.remove('is-on');
  }
  W.open = false;
  W.busy = false;
  W.strokes = [];
  W.draft = null;
  if (W.img && W.img.close) W.img.close();
  W.img = null;
  document.body.classList.remove('wm-open', 'wm-busy');
  resetAllConfirm();
}

let allConfirmAt = 0;
function resetAllConfirm() {
  allConfirmAt = 0;
  const btn = el('rd-wm-all');
  if (btn) {
    btn.classList.remove('is-confirm');
    btn.textContent = t('wm.book');
  }
}

function strokeCopy() {
  return W.strokes.map((s) => ({ r: s.r, pts: s.pts.map((p) => [p[0], p[1]]) }));
}

async function runApply(all, pages = null) {
  if (W.busy || !W.comicId) return;
  if (!W.strokes.length) { toast(t('wm.needMask')); return; }
  const strokes = strokeCopy();
  const idx = W.idx;
  const comicId = W.comicId;
  setBusy(true, t('wm.running'));
  try {
    const total = await applyWatermark(comicId, idx, strokes, {
      all,
      pages,
      onProgress: (done, count) => {
        setBusy(true, all ? tf('wm.bookProgress', { i: done, n: count }) : t('wm.running'));
      },
    });
    toast(pages ? tf('wm.pagesDone', { n: total }) : (all ? tf('wm.bookDone', { n: total }) : tf('wm.pageDone', { n: idx + 1 })), 3200);
    setBusy(false);
    closeWatermark();
  } catch (e) {
    setBusy(false);
    toast(tf('wm.fail', { msg: e.message || String(e) }), 4200);
  }
}

/* 由阅读器注入「选择页面」弹层，去水印也能只处理部分页 */
let pickPages = null;
export function setWatermarkPagePicker(fn) {
  pickPages = fn;
}

function bindUi() {
  W.canvas = el('rd-wm-canvas');
  W.body = el('rd-wm-body');
  W.ctx = W.canvas && W.canvas.getContext('2d');
  if (W.canvas) bindCanvas();

  el('rd-wm-close')?.addEventListener('click', () => {
    if (W.busy) { toast(t('wm.notNow')); return; }
    closeWatermark();
  });
  el('rd-wm-undo')?.addEventListener('click', () => {
    if (W.busy) return;
    W.strokes.pop();
    redraw();
    paintActions();
  });
  el('rd-wm-clear')?.addEventListener('click', () => {
    if (W.busy) return;
    W.strokes = [];
    redraw();
    paintActions();
  });
  el('rd-wm-page')?.addEventListener('click', () => runApply(false));
  el('rd-wm-pick')?.addEventListener('click', async () => {
    if (W.busy || !pickPages) return;
    if (!W.strokes.length) { toast(t('wm.needMask')); return; }
    const pages = await pickPages({ title: t('wm.pickPages'), initial: [W.idx] });
    if (!pages || !pages.length) return;
    runApply(false, pages);
  });
  el('rd-wm-all')?.addEventListener('click', () => {
    if (W.busy) return;
    const btn = el('rd-wm-all');
    if (!W.strokes.length) { toast(t('wm.needMask')); return; }
    if (Date.now() - allConfirmAt > 3200) {
      allConfirmAt = Date.now();
      if (btn) {
        btn.classList.add('is-confirm');
        btn.textContent = t('wm.bookConfirm');
      }
      setTimeout(() => { if (Date.now() - allConfirmAt >= 3200) resetAllConfirm(); }, 3300);
      return;
    }
    resetAllConfirm();
    runApply(true);
  });
  const size = el('rd-wm-size');
  if (size) {
    const saved = Number(prefs().wmBrush);
    W.brush = saved > 0.004 && saved < 0.2 ? saved : W.brush;
    size.value = String(Math.round(W.brush * 1000));
    size.addEventListener('input', () => {
      W.brush = Math.max(0.004, Math.min(0.2, Number(size.value) / 1000));
      savePrefs({ wmBrush: W.brush });
    });
  }
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    if (!W.open) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(paintCanvas, 160);
  });
  document.addEventListener('keydown', (e) => {
    if (!W.open) return;
    if (e.key !== 'Escape') return;
    e.preventDefault();
    if (W.busy) { toast(t('wm.notNow')); return; }
    closeWatermark();
  });
}

export function isWatermarkOpen() {
  return isOpen();
}
