/* 整页译制：Tesseract OCR（本地）+ 多引擎翻译 → 悬浮中文气泡 */
import { prefs } from './prefs.js';
import { t, tf } from './i18n.js';
import { t2s } from './t2s.js';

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

/* Tesseract 识别日文时会在每个词之间插空格（「今後 と も よろ し く …」），
   这里把 CJK / 假名两侧的空格清掉，英文单词之间的空格保留。 */
const CJK_RE = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;
function tidyOcrText(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!CJK_RE.test(s)) return s;
  s = s.replace(/([\u3000-\u30ff\u3400-\u9fff\uff00-\uffef])\s+/g, '$1');
  s = s.replace(/\s+([\u3000-\u30ff\u3400-\u9fff\uff00-\uffef])/g, '$1');
  return s.replace(/\s{2,}/g, ' ').trim();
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
      text: tidyOcrText(l.text),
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
  'おはよう': '早上好',
  'おはようございます': '早上好',
  'こんにちは': '你好',
  'こんばんは': '晚上好',
  'さようなら': '再见',
  'またね': '回头见',
  'ありがとう': '谢谢',
  'ありがとうございます': '谢谢',
  'どういたしまして': '不客气',
  'ごめん': '对不起',
  'ごめんなさい': '对不起',
  'すみません': '不好意思',
  '大丈夫': '没事吧',
  '大丈夫ですか': '你没事吧？',
  'お願いします': '拜托了',
  'お願いいたします': '拜托了',
  'よろしくお願いします': '请多关照',
  'よろしく': '请多关照',
  'いただきます': '我开动了',
  'ごちそうさま': '我吃好了',
  '頑張って': '加油',
  '頑張れ': '加油',
  '待って': '等等',
  'ちょっと待って': '等一下',
  '行こう': '走吧',
  '行くよ': '我走了',
  '帰ろう': '回去吧',
  'おかえり': '你回来了',
  'ただいま': '我回来了',
  'おやすみ': '晚安',
  'おめでとう': '恭喜',
  '愛してる': '我爱你',
  '好きです': '我喜欢你',
  '好き': '喜欢',
  '嫌い': '讨厌',
  '本当': '真的',
  '嘘': '骗人',
  'なんで': '为什么',
  'どうして': '为什么',
  '何': '什么',
  '誰': '谁',
  'どこ': '哪里',
  'いつ': '什么时候',
  'はい': '是',
  'いいえ': '不是',
  'うん': '嗯',
  'ええ': '嗯',
  'そう': '是啊',
  'そうか': '这样啊',
  'なるほど': '原来如此',
  'たしかに': '确实',
  'もちろん': '当然',
  'やめて': '住手',
  'やめろ': '住手',
  '危ない': '危险',
  '助けて': '救命',
  '痛い': '好痛',
  '怖い': '好可怕',
  'すごい': '好厉害',
  'かわいい': '好可爱',
  'きれい': '好漂亮',
  '楽しい': '好开心',
  '悲しい': '好难过',
  '寂しい': '好寂寞',
  '嬉しい': '好高兴',
  '疲れた': '好累',
  '眠い': '好困',
  'お腹すいた': '肚子饿了',
  '美味しい': '好吃',
  'まずい': '难吃',
  'もう一度': '再来一次',
  'もういい': '够了',
  'まだ': '还',
  'もう': '已经',
  'すぐ': '马上',
  'あとで': '待会儿',
  '今': '现在',
  '今日': '今天',
  '明日': '明天',
  '昨日': '昨天',
  '未来': '未来',
  '過去': '过去',
  '夏': '夏天',
  '冬': '冬天',
  '星': '星星',
  '夜': '夜晚',
  '朝': '早晨',
  '街': '街道',
  '手紙': '信',
  '写真': '照片',
  '駅': '车站',
  '電車': '电车',
  '学校': '学校',
  '先生': '老师',
  '友達': '朋友',
  '家族': '家人',
  'わたし': '我',
  '僕': '我',
  '俺': '我',
  'あなた': '你',
  '君': '你',
  'お前': '你',
  'みんな': '大家',
  'これ': '这个',
  'それ': '那个',
  'あれ': '那个',
  'ここ': '这里',
  'そこ': '那里',
  'でも': '但是',
  'だから': '所以',
  'そして': '然后',
  'じゃあ': '那么',
  'もし': '如果',
  'だって': '因为',
  'だめ': '不行',
  'いや': '不',
  'もう一度言って': '再说一遍',
  '気をつけて': '小心',
  'お大事に': '保重',
  'いってきます': '我出门了',
  'いってらっしゃい': '路上小心',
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

/* 离线兜底：短语命中才返回译文，查不到返回空字符串。
   以前这里把原句原样放回去，结果日文被“翻译”成日文，看起来像根本没翻。 */
function offlineTranslate(texts) {
  return texts.map((raw) => {
    const text = String(raw || '');
    if (!text) return '';
    const quote = text.replace(/["'“”]/g, '"');
    const bare = text.replace(/[。．.!！?？、,，…\s]+$/g, '');
    return OFFLINE_DICT[text]
      || OFFLINE_DICT[quote]
      || OFFLINE_DICT[bare]
      || OFFLINE_DICT[bare.replace(/["'“”]/g, '"')]
      || '';
  });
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
  if (provider === 'offline') {
    const local = offlineTranslate(texts);
    if (!local.some(Boolean)) throw new Error(t('tr.offlineMiss'));
    return local;
  }
  if (provider === 'ai') return aiTranslate(texts);

  const errors = [];
  if (onStatus) onStatus({ step: 'translate', pct: 62, msg: t('tr.translatingPublic') });
  try { return await googleTranslate(texts); } catch (e) { errors.push(e.message); }
  if (onStatus) onStatus({ step: 'translate', pct: 70, msg: t('tr.fallback') });
  try { return await myMemoryTranslate(texts); } catch (e) { errors.push(e.message); }
  const local = offlineTranslate(texts);
  // 离线词库只覆盖常见短语；一条都没命中就直说，不要把原文当译文
  if (local.some(Boolean)) return local;
  throw new Error(errors[0] || t('tr.offlineMiss'));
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
    // 明确选了 AI / 离线词库时，失败就直说，不要拿原文冒充译文
    const provider = prefs().mtProvider;
    if (provider === 'ai' || provider === 'offline') {
      const err = new Error(tf('tr.failHint', { msg: e.message }));
      err.partial = { lines: raw.map((l) => ({ ...l, dst: '' })), engine: 'none', at: Date.now() };
      throw err;
    }
    translated = offlineTranslate(raw.map((l) => l.text));
    engine = 'offline';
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

/* 取气泡外圈的平均颜色，让译文块看起来像盖在纸上，而不是贴一张白卡 */
function buildSampler(img) {
  try {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    return { w, h, data: ctx.getImageData(0, 0, w, h).data };
  } catch (e) {
    return null;
  }
}

function sampleColor(sampler, b) {
  if (!sampler) return { color: 'rgba(250, 250, 250, .97)', dark: false };
  const { w, h, data } = sampler;
  const bh = Math.max(1, b.y1 - b.y0);
  const pad = Math.max(2, Math.round(bh * 0.22));
  const x0 = Math.max(0, Math.floor(b.x0 - pad));
  const x1 = Math.min(w - 1, Math.ceil(b.x1 + pad));
  const y0 = Math.max(0, Math.floor(b.y0 - pad));
  const y1 = Math.min(h - 1, Math.ceil(b.y1 + pad));
  const xs = Math.max(1, Math.round((x1 - x0) / 16));
  const ys = Math.max(1, Math.round((y1 - y0) / 16));
  let r = 0; let g = 0; let bl = 0; let n = 0;
  const take = (x, y) => {
    const i = (y * w + x) * 4;
    r += data[i]; g += data[i + 1]; bl += data[i + 2]; n++;
  };
  for (let x = x0; x <= x1; x += xs) { take(x, y0); take(x, y1); }
  for (let y = y0; y <= y1; y += ys) { take(x0, y); take(x1, y); }
  if (!n) return { color: 'rgba(250, 250, 250, .97)', dark: false };
  r /= n; g /= n; bl /= n;
  const lum = (0.299 * r + 0.587 * g + 0.114 * bl) / 255;
  if (lum < 0.3) {
    return { color: `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(bl)})`, dark: true };
  }
  const lift = (v) => Math.round(v + (255 - v) * 0.55);
  return { color: `rgb(${lift(r)}, ${lift(g)}, ${lift(bl)})`, dark: false };
}

export function paintOverlay(pageEl, tr) {
  const layer = pageEl && pageEl.querySelector('.tx-layer');
  const img = pageEl && pageEl.querySelector('img');
  if (!layer || !img || !tr || !tr.lines) return;
  layer.innerHTML = '';
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (!w || !h) return;

  const cover = prefs().trCover !== false;
  const sampler = cover ? buildSampler(img) : null;

  tr.lines.forEach((line) => {
    if (!line.dst || !line.bbox) return;
    const b = line.bbox;
    const box = document.createElement('div');
    box.className = 'tx-box';
    const bw = Math.max(1, b.x1 - b.x0);
    const bh = Math.max(1, b.y1 - b.y0);
    const cx = (b.x0 + b.x1) / 2;
    const cy = (b.y0 + b.y1) / 2;
    // 气泡按文字内容自适应大小：最多比原文宽一点，短句就不会拖一条长底
    const maxW = Math.min(w * 0.88, Math.max(bw * 2.2, bh * 1.5, w * 0.1));
    const halfPct = (maxW / 2 / w) * 100;
    const leftPct = Math.min(100 - halfPct, Math.max(halfPct, (cx / w) * 100));
    const topPct = Math.min(96, Math.max(3, (cy / h) * 100));
    box.style.left = `${leftPct}%`;
    box.style.top = `${topPct}%`;
    box.style.transform = 'translate(-50%, -50%)';
    box.style.maxWidth = `${(maxW / w) * 100}%`;
    box.style.width = 'max-content';
    // 字号跟着原文字块的高度走；用页面实际显示高度换算，缩放后也协调
    const layerH = layer.clientHeight || img.clientHeight || 0;
    if (layerH) {
      const px = (bh / h) * layerH * 0.56;
      box.style.fontSize = `${Math.max(9, Math.min(20, px)).toFixed(1)}px`;
    }
    if (cover) {
      const bg = sampleColor(sampler, b);
      box.style.background = bg.color;
      box.style.borderColor = bg.dark ? 'rgba(255, 255, 255, .18)' : 'rgba(0, 0, 0, .08)';
      box.classList.toggle('is-dark', bg.dark);
    } else {
      box.classList.add('is-soft');
    }
    box.textContent = line.dst;
    layer.appendChild(box);
  });
}

/* ---------- 标题翻译（书架 / 详情 / 阅读器抬头） ---------- */
const TITLE_LANG_NAME = { zh: '简体中文', en: 'English', ja: '日本語' };

function titleTarget(lang) {
  return lang === 'en' ? 'en' : lang === 'ja' ? 'ja' : 'zh-CN';
}

/* MyMemory 不认 auto，得先按字面判断原文语言 */
function titleSource(text) {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
  return 'en';
}

let googleDownUntil = 0;

async function googleTitlesTo(texts, lang) {
  const tl = titleTarget(lang);
  const out = [];
  for (let i = 0; i < texts.length; i += 3) {
    const batch = texts.slice(i, i + 3);
    const got = await Promise.all(batch.map(async (text) => {
      const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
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

async function myMemoryTitlesTo(texts, lang) {
  const out = [];
  for (const text of texts) {
    const pair = `${titleSource(text)}|${titleTarget(lang)}`;
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(pair)}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(tf('tr.fail', { n: res.status }));
    const data = await res.json();
    const dst = data && data.responseData && data.responseData.translatedText;
    if (!dst || /MYMEMORY WARNING/i.test(String(dst))) throw new Error(t('tr.emptyResponse'));
    const value = String(dst).trim();
    out.push(lang === 'zh' ? t2s(value) : value);
  }
  return out;
}

async function aiTitlesTo(texts, lang) {
  const p = prefs();
  if (!p.aiBase || !p.aiKey) throw new Error(t('tr.needAi'));
  const base = p.aiBase.replace(/\/+$/, '');
  const name = TITLE_LANG_NAME[lang] || TITLE_LANG_NAME.zh;
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.aiKey}` },
    body: JSON.stringify({
      model: p.aiModel || 'deepseek-chat',
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: `你是资深漫画标题译者。输入是 JSON 字符串数组，每项是一个漫画标题。请逐条译成自然的${name}，保持数组长度与顺序不变，只输出 JSON 数组本身，不要任何解释或代码块。`,
        },
        { role: 'user', content: JSON.stringify(texts) },
      ],
    }),
  });
  if (!res.ok) throw new Error(tf('tr.aiStatus', { n: res.status }));
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || '';
  const start = content.indexOf('[');
  const end = content.lastIndexOf(']');
  if (start < 0 || end < 0) throw new Error(t('tr.aiParse'));
  const arr = JSON.parse(content.slice(start, end + 1));
  if (!Array.isArray(arr)) throw new Error(t('tr.aiNotArray'));
  return texts.map((_, i) => String(arr[i] || '').trim());
}

/* 把一批标题翻成目标语言；失败会抛错，由调用方决定是否下次再试 */
export async function translateTitlesTo(texts, lang) {
  const list = (texts || []).filter(Boolean);
  if (!list.length) return [];
  const provider = prefs().mtProvider || 'auto';
  const errors = [];
  // 页面翻译选 AI 且配置齐全时优先走 AI，其余情况都保证书名有一条在线通道
  if (provider === 'ai' && prefs().aiBase && prefs().aiKey) {
    try { return await aiTitlesTo(list, lang); } catch (e) { errors.push(e.message); }
  }
  // Google 429 后短时间内别反复撞，直接让 MyMemory 接手
  if (Date.now() > googleDownUntil) {
    try { return await googleTitlesTo(list, lang); } catch (e) {
      errors.push(e.message);
      if (/429|Too Many/i.test(e.message)) googleDownUntil = Date.now() + 5 * 60 * 1000;
    }
  }
  try { return await myMemoryTitlesTo(list, lang); } catch (e) { errors.push(e.message); }
  if (prefs().aiBase && prefs().aiKey) {
    try { return await aiTitlesTo(list, lang); } catch (e) { errors.push(e.message); }
  }
  throw new Error(errors[0] || t('tr.offlineMiss'));
}
