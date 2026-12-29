/* AI 上色：lookx2/manga-colorization 的 ONNX INT8 模型，ONNX Runtime Web（WASM）多端运行
   模型不随安装包分发：首次使用时从 Hugging Face 下载，校验 SHA-256 后缓存在本机 IndexedDB。 */
import { getKV, setKV, deleteKV } from './db.js';
import { t, tf } from './i18n.js';

const MODEL_BYTES = 32536990;
const MODEL_SHA256 = 'cbf5f19c289107f37de2add52b03c6ed713800a33ac2baf80ad3188c22c152f3';
const MODEL_KEY = 'colorModel';
const MODEL_META_KEY = 'colorModelMeta';
const MODEL_URLS = [
  'https://huggingface.co/lookx2/manga-colorization/resolve/main/manga-colorizer-int8.onnx',
  'https://hf-mirror.com/lookx2/manga-colorization/resolve/main/manga-colorizer-int8.onnx',
];
const ORT_VERSION = '1.31.1';
const ORT_BASE = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
const ORT_URLS = [
  `${ORT_BASE}ort.min.js`,
  `https://unpkg.com/onnxruntime-web@${ORT_VERSION}/dist/ort.min.js`,
];
const MAX_PIXELS = 12_000_000;

let ortPromise = null;
let sessionPromise = null;
let modelMemo = null;

/* 备份 / 迁移：把上色模型原样带走，新设备导入后不用重新下载 */
export async function exportColorModel() {
  const buf = await getKV(MODEL_KEY, null).catch(() => null);
  if (!buf || buf.byteLength !== MODEL_BYTES) return null;
  return buf;
}

export async function importColorModel(buf) {
  if (!buf || buf.byteLength !== MODEL_BYTES) return false;
  await setKV(MODEL_KEY, buf);
  await setKV(MODEL_META_KEY, { bytes: buf.byteLength, sha: MODEL_SHA256, at: Date.now(), url: 'manbox-backup' });
  modelMemo = buf;
  sessionPromise = null;
  return true;
}

/* ---------- 运行时 ---------- */
function loadScript(url) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`script: ${url}`));
    document.head.appendChild(s);
  });
}

export async function loadOrt() {
  if (window.ort) return window.ort;
  if (!ortPromise) {
    ortPromise = (async () => {
      let lastError = null;
      for (const url of ORT_URLS) {
        try {
          await loadScript(url);
          if (window.ort) break;
        } catch (e) { lastError = e; }
      }
      if (!window.ort) throw new Error(t('color.ortFail'));
      const ort = window.ort;
      if (ort.env && ort.env.wasm) {
        ort.env.wasm.wasmPaths = ORT_BASE;
        // 有 SharedArrayBuffer（桌面版）就多线程；手机 WebView 退回单线程
        const hasSab = typeof SharedArrayBuffer !== 'undefined';
        ort.env.wasm.numThreads = hasSab
          ? Math.max(2, Math.min(8, navigator.hardwareConcurrency || 4))
          : 1;
        // 推理放到 ORT 自己的 worker 里，界面不会卡住
        ort.env.wasm.proxy = true;
      }
      return ort;
    })();
  }
  try {
    return await ortPromise;
  } catch (e) {
    ortPromise = null;
    throw e;
  }
}

/* ---------- 模型下载 / 校验 / 缓存 ---------- */
function fmtMB(n) {
  return `${(n / 1048576).toFixed(1)} MB`;
}

async function sha256(buffer) {
  if (!(window.crypto && crypto.subtle && crypto.subtle.digest)) return '';
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function download(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || MODEL_BYTES;
  if (!res.body || !res.body.getReader) {
    onProgress && onProgress({ stage: 'download', pct: 40 });
    const buffer = await res.arrayBuffer();
    onProgress && onProgress({ stage: 'download', pct: 100 });
    return buffer;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (onProgress) onProgress({ stage: 'download', pct: Math.min(99, (loaded / total) * 100) });
  }
  const out = new Uint8Array(loaded);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  if (onProgress) onProgress({ stage: 'download', pct: 100 });
  return out.buffer;
}

export async function modelStatus() {
  const meta = await getKV(MODEL_META_KEY, null).catch(() => null);
  if (meta && Number(meta.bytes) === MODEL_BYTES) return { cached: true, ...meta };
  return { cached: false, bytes: 0, at: 0, sha: '' };
}

export async function ensureModel(onProgress) {
  if (modelMemo) return modelMemo;
  const cached = await getKV(MODEL_KEY, null).catch(() => null);
  if (cached && cached.byteLength === MODEL_BYTES) {
    modelMemo = cached;
    return cached;
  }
  let lastError = null;
  for (const url of MODEL_URLS) {
    try {
      const buffer = await download(url, onProgress);
      if (buffer.byteLength !== MODEL_BYTES) {
        throw new Error(tf('color.modelSize', { n: buffer.byteLength }));
      }
      const sha = await sha256(buffer);
      if (sha && sha !== MODEL_SHA256) {
        throw new Error(t('color.modelSha'));
      }
      await setKV(MODEL_KEY, buffer);
      await setKV(MODEL_META_KEY, { bytes: buffer.byteLength, sha: sha || MODEL_SHA256, at: Date.now(), url });
      modelMemo = buffer;
      return buffer;
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(tf('color.modelFail', { msg: (lastError && lastError.message) || '' }));
}

export async function clearModel() {
  modelMemo = null;
  sessionPromise = null;
  await deleteKV(MODEL_KEY);
  await deleteKV(MODEL_META_KEY);
}

export function modelSizeLabel(bytes) {
  return fmtMB(bytes || MODEL_BYTES);
}

async function getSession(onProgress) {
  if (sessionPromise) return sessionPromise;
  sessionPromise = (async () => {
    const ort = await loadOrt();
    const model = await ensureModel(onProgress);
    if (onProgress) onProgress({ stage: 'load', pct: 4 });
    const session = await ort.InferenceSession.create(new Uint8Array(model), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    return { ort, session };
  })();
  try {
    return await sessionPromise;
  } catch (e) {
    sessionPromise = null;
    throw e;
  }
}

/* ---------- 图像处理工具 ---------- */
function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

async function bitmapOf(blob) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob); } catch (e) { /* 走下面的兜底 */ }
  }
  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image decode failed')); };
    img.src = url;
  });
}

/* 判断一页是不是本来就是彩色的：缩略图里统计色度，避免给彩漫重复上色 */
export async function looksColored(blob) {
  try {
    const bmp = await bitmapOf(blob);
    const w = bmp.width || bmp.naturalWidth;
    const h = bmp.height || bmp.naturalHeight;
    if (!w || !h) return false;
    const scale = 64 / Math.max(w, h);
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = makeCanvas(cw, ch);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0, cw, ch);
    const data = ctx.getImageData(0, 0, cw, ch).data;
    if (bmp.close) bmp.close();
    let sum = 0;
    let vivid = 0;
    let n = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]; const g = data[i + 1]; const b = data[i + 2];
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      if (mx > 246 && mn > 236) continue; // 白纸
      if (mx < 10) continue; // 纯黑线稿
      n++;
      const chroma = mx - mn;
      const sat = mx ? chroma / mx : 0;
      sum += sat;
      // 只看明显有彩度的像素；泛黄扫描件（低饱和）仍按黑白处理
      if (sat > 0.26 && chroma > 18) vivid++;
    }
    if (!n) return false;
    const avg = sum / n;
    const ratio = vivid / n;
    return avg > 0.17 || ratio > 0.1;
  } catch (e) {
    return false;
  }
}

/* 模型输出：RGB 在 [-1,1]，按参考实现先裁掉 padding 再放大 */
function outputToCanvas(rgb, dims, contentW, contentH) {
  const data = rgb;
  const plane = dims[2] * dims[3];
  const low = makeCanvas(contentW, contentH);
  const ctx = low.getContext('2d');
  const image = ctx.createImageData(contentW, contentH);
  const px = image.data;
  for (let y = 0; y < contentH; y++) {
    const row = y * dims[3];
    for (let x = 0; x < contentW; x++) {
      const si = row + x;
      const di = (y * contentW + x) * 4;
      px[di] = (data[si] * 0.5 + 0.5) * 255;
      px[di + 1] = (data[plane + si] * 0.5 + 0.5) * 255;
      px[di + 2] = (data[plane * 2 + si] * 0.5 + 0.5) * 255;
      px[di + 3] = 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  return low;
}

/* 用原图亮度保线稿：参考 reference_colorize.py 的 retain_ink */
function retainInk(bitmap, prediction, W, H) {
  // 原图灰度
  const grayCanvas = makeCanvas(W, H);
  const gctx = grayCanvas.getContext('2d', { willReadFrequently: true });
  gctx.drawImage(bitmap, 0, 0, W, H);
  const src = gctx.getImageData(0, 0, W, H);
  const sp = src.data;
  const gray = new Float32Array(W * H);
  const grayImage = gctx.createImageData(W, H);
  const gp = grayImage.data;
  for (let i = 0, j = 0; i < sp.length; i += 4, j++) {
    const v = (0.299 * sp[i] + 0.587 * sp[i + 1] + 0.114 * sp[i + 2]) / 255;
    gray[j] = v;
    const g = v * 255;
    gp[i] = g; gp[i + 1] = g; gp[i + 2] = g; gp[i + 3] = 255;
  }
  gctx.putImageData(grayImage, 0, 0);

  // 低分辨率灰度再拉回来，近似参考实现的 resize 两连
  const small = prediction;
  const graySmall = makeCanvas(small.width, small.height);
  graySmall.getContext('2d').drawImage(grayCanvas, 0, 0, small.width, small.height);
  const lowCanvas = makeCanvas(W, H);
  const lctx = lowCanvas.getContext('2d', { willReadFrequently: true });
  lctx.imageSmoothingEnabled = true;
  lctx.imageSmoothingQuality = 'high';
  lctx.drawImage(graySmall, 0, 0, W, H);
  const low = lctx.getImageData(0, 0, W, H).data;

  // 预测图放大到原尺寸
  const predCanvas = makeCanvas(W, H);
  const pctx = predCanvas.getContext('2d', { willReadFrequently: true });
  pctx.imageSmoothingEnabled = true;
  pctx.imageSmoothingQuality = 'high';
  pctx.drawImage(small, 0, 0, W, H);
  const pred = pctx.getImageData(0, 0, W, H);

  const pp = pred.data;
  for (let i = 0, j = 0; i < pp.length; i += 4, j++) {
    const g = gray[j];
    if (g < 0.07) {
      const v = g * 255;
      pp[i] = v; pp[i + 1] = v; pp[i + 2] = v;
      continue;
    }
    const l = low[i] / 255;
    let ratio = (g + 0.02) / (l + 0.02);
    if (ratio > 2) ratio = 2;
    pp[i] = pp[i] * ratio;
    pp[i + 1] = pp[i + 1] * ratio;
    pp[i + 2] = pp[i + 2] * ratio;
  }
  pctx.putImageData(pred, 0, 0);
  return predCanvas;
}

function canvasBlob(canvas) {
  return new Promise((resolve) => {
    if (canvas.toBlob) {
      canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.92);
    } else {
      resolve(null);
    }
  });
}

/* ---------- 主流程 ---------- */
export async function colorizeBlob(blob, { longSide = 384, onProgress } = {}) {
  const { ort, session } = await getSession((p) => {
    if (onProgress) onProgress({ stage: p.stage === 'load' ? 'load' : 'download', pct: p.pct * 0.45 });
  });

  const bitmap = await bitmapOf(blob);
  const naturalW = bitmap.width || bitmap.naturalWidth;
  const naturalH = bitmap.height || bitmap.naturalHeight;
  if (!naturalW || !naturalH) throw new Error(t('color.decodeFail'));

  // 超大图先缩到可控尺寸，避免手机内存吃紧
  let W = naturalW;
  let H = naturalH;
  const pixels = W * H;
  if (pixels > MAX_PIXELS) {
    const k = Math.sqrt(MAX_PIXELS / pixels);
    W = Math.max(1, Math.round(W * k));
    H = Math.max(1, Math.round(H * k));
  }

  const wanted = Number(longSide);
  const side = [256, 384, 576].includes(wanted) ? wanted : 384;
  const scale = side / Math.max(W, H);
  const contentW = Math.max(1, Math.round(W * scale));
  const contentH = Math.max(1, Math.round(H * scale));
  const padW = contentW + ((32 - (contentW % 32)) % 32);
  const padH = contentH + ((32 - (contentH % 32)) % 32);

  // 灰度画布：白底补齐到 32 的倍数
  const canvas = makeCanvas(padW, padH);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, padW, padH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, contentW, contentH);
  const image = ctx.getImageData(0, 0, padW, padH);
  const px = image.data;
  const plane = padW * padH;
  const input = new Float32Array(plane * 5);
  for (let i = 0, j = 0; i < px.length; i += 4, j++) {
    input[j] = (0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]) / 255;
  }
  if (onProgress) onProgress({ stage: 'infer', pct: 50 });

  const tensor = new ort.Tensor('float32', input, [1, 5, padH, padW]);
  const feeds = {};
  const inputName = session.inputNames && session.inputNames.includes('sketch_and_hints')
    ? 'sketch_and_hints'
    : session.inputNames[0];
  feeds[inputName] = tensor;
  const results = await session.run(feeds);
  const outputName = session.outputNames && session.outputNames.includes('rgb')
    ? 'rgb'
    : session.outputNames[0];
  const rgb = results[outputName];
  if (!rgb || !rgb.data || !rgb.dims) throw new Error(t('color.badOutput'));

  if (onProgress) onProgress({ stage: 'post', pct: 82 });
  const low = outputToCanvas(rgb.data, rgb.dims, contentW, contentH);
  const output = retainInk(bitmap, low, W, H);
  if (onProgress) onProgress({ stage: 'post', pct: 96 });

  const outBlob = await canvasBlob(output);
  if (bitmap.close) bitmap.close();
  if (!outBlob) throw new Error(t('color.encodeFail'));
  return outBlob;
}

export function colorRuntimeInfo() {
  return {
    bytes: MODEL_BYTES,
    sha: MODEL_SHA256,
    ort: ORT_VERSION,
    modelSize: fmtMB(MODEL_BYTES),
  };
}
