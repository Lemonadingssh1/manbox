/* 整页译制：Tesseract OCR（本地）+ 多引擎翻译 → 悬浮中文气泡 */
import { fitText } from './ui.js';
import { prefs } from './prefs.js';
import { t, tf } from './i18n.js';

/* ---------- OCR ---------- */
const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
let worker = null;
let workerLang = '';
let workerLoading = null;

function loadTesseract() {
  if (window.Tesseract) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = TESSERACT_CDN;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(t('tr.engineLoadFail')));
    document.head.appendChild(s);
  });
}

async function getWorker(lang, onStatus) {
  if (worker && workerLang === lang) return worker;
  if (workerLoading) await workerLoading.catch(() => {});
  await loadTesseract();
  if (worker && workerLang !== lang) {
    try { await worker.terminate(); } catch (e) { /* 忽略 */ }
    worker = null;
  }
  workerLoading = (async () => {
    worker = await window.Tesseract.createWorker(lang, 1, {
      logger: (m) => {
        if (m.status === 'recognizing text' && onStatus) onStatus({ step: 'ocr', pct: 10 + m.progress * 50 });
      },
    });
    workerLang = lang;
    return worker;
  })();
  try {
    return await workerLoading;
  } finally {
    workerLoading = null;
  }
}

function extractLines(data) {
  let lines = [];
  if (Array.isArray(data.lines) && data.lines.length) {
    lines = data.lines;
  } else if (Array.isArray(data.blocks)) {
    for (const b of data.blocks) {
      for (const p of b.paragraphs || []) {
        for (const l of p.lines || []) lines.push(l);
      }
    }
  }
  return lines
    .map((l) => ({
      text: String(l.text || '').replace(/\s+/g, ' ').trim(),
      conf: l.confidence || 0,
      bbox: l.bbox || null,
    }))
    .filter((l) => l.text && l.bbox && l.conf >= 25 && l.text.length >= 1);
}

/* ---------- 翻译引擎 ---------- */
const SL_MAP = { jpn: 'ja', eng: 'en', kor: 'ko', chi_sim: 'zh-CN' };
function sourceLang() {
  const l = prefs().ocrLang || 'jpn+eng';
  return SL_MAP[l.split('+')[0]] || 'auto';
}

const OFFLINE_DICT = {
  '今日もまた、': '今天也是，',
  '星が落ちてきた。': '星星又落了下来。',
  'この街には、夜だけ': '这条街上，只在夜里',
  '現れる郵便屋がいる。': '会出现一个邮差。',
  '届け先は——': '收件人是——',
  '十年前のわたし。': '十年前的我自己。',
  '「お届けものだ。」': '「有你的信。」',
  '「……えっ、わたし？」': '「……哎？我？」',
  '封筒の中には、': '信封里装着，',
  'まだ見ぬ夏の写真。': '还不曾见过的夏天的照片。',
  '「未来は、': '「未来啊，',
  'そんなに悪くないよ。」': '也没有那么糟哦。」',
  '星屑が、': '星屑，',
  '道しるべになってゆく。': '渐渐成了路标。',
  '第 1 話 了': '第 1 话 完',
  'つづく': '未完待续',
  'The station was empty,': '车站空无一人，',
  'except for one light.': '只亮着一盏灯。',
  '"You are late,"': '「你来晚了，」',
  'the attendant said.': '站务员说。',
  '"The last train left': '「末班车在',
  'eleven years ago."': '十一年前就开走了。」',
  'I bought a ticket': '我还是买了一张票',
  'anyway.': '。',
  'Somewhere above,': '在某处上空，',
  'a quiet orbit turned.': '一条安静的轨道在缓缓旋转。',
  'TO BE CONTINUED': '未完待续',
};

function offlineTranslate(texts) {
  return texts.map((t) => OFFLINE_DICT[t] || OFFLINE_DICT[t.replace(/["'“”]/g, '"')] || '');
}

async function googleTranslate(texts) {
  const sl = sourceLang();
  const out = [];
  for (let i = 0; i < texts.length; i += 3) {
    const batch = texts.slice(i, i + 3);
    const got = await Promise.all(batch.map(async (t) => {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${sl}&tl=zh-CN&dt=t&q=${encodeURIComponent(t)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(tf('tr.fail', { n: res.status }));
      const data = await res.json();
      if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error(t('tr.badResponse'));
      return data[0].map((seg) => (seg && seg[0]) || '').join('').trim();
    }));
    out.push(...got);
  }
  return out;
}

async function myMemoryTranslate(texts) {
  const pair = `${sourceLang()}|zh-CN`;
  const out = [];
  for (const t of texts) {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(t)}&langpair=${encodeURIComponent(pair)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(tf('tr.fail', { n: res.status }));
    const data = await res.json();
    const dst = data && data.responseData && data.responseData.translatedText;
    if (!dst) throw new Error(t('tr.emptyResponse'));
    out.push(dst);
  }
  return out;
}

async function aiTranslate(texts) {
  const p = prefs();
  if (!p.aiBase || !p.aiKey) throw new Error(t('tr.needAi'));
  const base = p.aiBase.replace(/\/+$/, '');
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.aiKey}` },
    body: JSON.stringify({
      model: p.aiModel || 'deepseek-chat',
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: '你是资深的漫画汉化译者。输入是 JSON 字符串数组，每项是一句漫画台词。请逐条译成自然、口语化的简体中文，保持数组长度与顺序不变，只输出 JSON 数组本身，不要任何解释或代码块。',
        },
        { role: 'user', content: JSON.stringify(texts) },
      ],
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`${tf('tr.aiStatus', { n: res.status })}${body ? '：' + body.slice(0, 80) : ''}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || '';
  const start = content.indexOf('[');
  const end = content.lastIndexOf(']');
  if (start < 0 || end < 0) throw new Error(t('tr.aiParse'));
  const arr = JSON.parse(content.slice(start, end + 1));
  if (!Array.isArray(arr)) throw new Error(t('tr.aiNotArray'));
  return texts.map((_, i) => String(arr[i] || '').trim());
}

async function translateTexts(texts, onStatus) {
  const provider = prefs().mtProvider || 'auto';
  if (onStatus) onStatus({ step: 'translate', pct: 64, msg: t('tr.translating') });
  if (provider === 'offline') return offlineTranslate(texts);
  if (provider === 'ai') return aiTranslate(texts);

  const errors = [];
  if (onStatus) onStatus({ step: 'translate', pct: 62, msg: t('tr.translatingPublic') });
  try { return await googleTranslate(texts); } catch (e) { errors.push(e.message); }
  if (onStatus) onStatus({ step: 'translate', pct: 70, msg: t('tr.fallback') });
  try { return await myMemoryTranslate(texts); } catch (e) { errors.push(e.message); }
  const local = offlineTranslate(texts);
  if (local.some(Boolean)) return local;
  throw new Error(errors[0] || t('tr.unreachable'));
}

/* ---------- 主流程 ---------- */
export async function translatePage(comicId, pageIndex, blob, { onStatus } = {}) {
  const status = (s) => onStatus && onStatus(s);
  const lang = prefs().ocrLang || 'jpn+eng';
  status({ step: 'ocr', pct: 4, msg: t('tr.prepare') });
  const w = await getWorker(lang, onStatus);
  status({ step: 'ocr', pct: 14, msg: t('tr.recognizing') });
  const { data } = await w.recognize(blob);
  const raw = extractLines(data);
  status({ step: 'ocr', pct: 58, msg: tf('tr.found', { n: raw.length }) });

  if (!raw.length) {
    const empty = { lines: [], engine: 'none', at: Date.now() };
    return empty;
  }

  let translated = [];
  let engine = 'offline';
  try {
    translated = await translateTexts(raw.map((l) => l.text), onStatus);
    engine = prefs().mtProvider === 'ai' ? 'ai' : prefs().mtProvider === 'offline' ? 'offline' : 'online';
  } catch (e) {
    translated = offlineTranslate(raw.map((l) => l.text));
    engine = 'offline';
    if (!translated.some(Boolean)) {
      const err = new Error(tf('tr.failHint', { msg: e.message }));
      err.partial = { lines: raw.map((l) => ({ ...l, dst: '' })), engine: 'none', at: Date.now() };
      throw err;
    }
  }

  const lines = raw.map((l, i) => ({ src: l.text, dst: translated[i] || '', bbox: l.bbox }));
  status({ step: 'done', pct: 100, msg: t('tr.done') });
  return { lines, engine, at: Date.now() };
}

/* ---------- 悬浮层 ---------- */
export function clearOverlay(pageEl) {
  const layer = pageEl && pageEl.querySelector('.tx-layer');
  if (layer) layer.innerHTML = '';
}

export function paintOverlay(pageEl, tr) {
  const layer = pageEl && pageEl.querySelector('.tx-layer');
  const img = pageEl && pageEl.querySelector('img');
  if (!layer || !img || !tr || !tr.lines) return;
  layer.innerHTML = '';
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return;

  tr.lines.forEach((line) => {
    if (!line.dst || !line.bbox) return;
    const b = line.bbox;
    const box = document.createElement('div');
    box.className = 'tx-box';
    let bw = (b.x1 - b.x0);
    const bh = (b.y1 - b.y0);
    if (bw < bh * 0.55) bw = bh * 0.55; // 竖排文字给中文留横向空间
    const cx = (b.x0 + b.x1) / 2;
    const left = Math.max(0, cx - bw / 2);
    box.style.left = `${(left / w) * 100}%`;
    box.style.top = `${(Math.max(0, b.y0 - bh * 0.05) / h) * 100}%`;
    box.style.width = `${(Math.min(w - left, bw * 1.05) / w) * 100}%`;
    box.style.height = `${(Math.min(h - b.y0, bh * 1.1) / h) * 100}%`;
    box.textContent = line.dst;
    layer.appendChild(box);
  });

  requestAnimationFrame(() => {
    layer.querySelectorAll('.tx-box').forEach((box) => {
      const hpx = box.clientHeight;
      fitText(box, { max: Math.max(10, Math.min(18, hpx * 0.42)), min: 7 });
    });
  });
}
