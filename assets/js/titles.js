/* 书名翻译：按当前界面语言把外文书名翻过来，译文缓存在本机 KV 里，下次直接用 */
import { getKV, setKV } from './db.js';
import { prefs } from './prefs.js';
import { currentLang } from './i18n.js';
import { translateTitlesTo } from './translate.js';

const CACHE_KEY = 'titleTr';
const cache = new Map();       // `${lang}\u0001${原文}` → 译文
const failed = new Set();      // 本次运行里翻不动的，别反复打接口
const queued = new Set();      // 已排队还没出结果的，避免同一书名重复请求
let loaded = false;
let loading = null;
let queue = [];
let running = false;
let saveTimer = 0;

function ck(text, lang) {
  return `${lang}\u0001${text}`;
}

/* 某个书名是否还在等翻译（书架据此显示灰色进度条） */
export function isTitlePending(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  return queued.has(ck(raw, currentLang()));
}

function emitStatus() {
  window.dispatchEvent(new CustomEvent('manbox:titles-status', {
    detail: { pending: queued.size, failed: failed.size },
  }));
}

export async function loadTitleCache() {
  if (loaded) return;
  if (loading) return loading;
  loading = (async () => {
    try {
      const raw = await getKV(CACHE_KEY, {});
      Object.keys(raw || {}).forEach((k) => {
        if (raw[k]) cache.set(k, String(raw[k]));
      });
    } catch (e) { /* 读不到就当没有缓存 */ }
    loaded = true;
  })();
  return loading;
}

function detectLang(text) {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh';
  if (/[A-Za-z]/.test(text)) return 'en';
  return '';
}

export function isForeignTitle(text) {
  const src = detectLang(String(text || ''));
  return !!src && src !== currentLang();
}

/* 展示用：开启翻译且命中缓存时返回译文，否则原样 */
export function displayTitle(text, fallback = '') {
  const raw = String(text || '').trim();
  if (!raw) return fallback;
  if (!prefs().translateTitles) return raw;
  return cache.get(ck(raw, currentLang())) || raw;
}

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const obj = {};
    cache.forEach((v, k) => { obj[k] = v; });
    setKV(CACHE_KEY, obj).catch(() => {});
  }, 700);
}

export function ensureTitles(texts) {
  if (!prefs().translateTitles) return;
  const lang = currentLang();
  const seen = new Set();
  (texts || []).forEach((raw) => {
    const text = String(raw || '').trim();
    if (!text || seen.has(text)) return;
    seen.add(text);
    const key = ck(text, lang);
    if (cache.has(key) || failed.has(key) || queued.has(key) || !isForeignTitle(text)) return;
    queued.add(key);
    queue.push({ text, lang });
  });
  emitStatus();
  run();
}

async function run() {
  if (running) return;
  running = true;
  try {
    while (queue.length) {
      const batch = queue.splice(0, 3);
      const lang = batch[0].lang;
      try {
        const out = await translateTitlesTo(batch.map((x) => x.text), lang);
        const list = Array.isArray(out) ? out : [];
        batch.forEach((x, i) => {
          const key = ck(x.text, lang);
          queued.delete(key);
          const text = list[i];
          if (text) cache.set(key, text);
          else failed.add(key);
        });
        persist();
        window.dispatchEvent(new CustomEvent('manbox:titles'));
      } catch (e) {
        batch.forEach((x) => {
          const key = ck(x.text, x.lang);
          queued.delete(key);
          failed.add(key);
        });
      }
      emitStatus();
      await new Promise((r) => setTimeout(r, 260));
    }
  } finally {
    running = false;
  }
}

/* 导出 / 导入时带上标题翻译缓存 */
export async function exportTitleCache() {
  await loadTitleCache();
  const obj = {};
  cache.forEach((v, k) => { obj[k] = v; });
  return obj;
}

export async function importTitleCache(obj) {
  if (!obj || typeof obj !== 'object') return;
  await loadTitleCache();
  Object.keys(obj).forEach((k) => { if (obj[k]) cache.set(k, String(obj[k])); });
  loaded = true;
  persist();
}
