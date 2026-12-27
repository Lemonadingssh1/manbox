/* 18comic 相册信息：桌面走主进程 / 本机服务，手机原生端直连抓取 */
import { t2s } from './t2s.js';
import { prefs } from './prefs.js';

const HOST_RE = /(^|\.)18comic\.[a-z.]+$/i;

export function parseAlbumUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (!HOST_RE.test(u.hostname)) return null;
  const m = u.pathname.match(/\/album\/(\d+)/i);
  if (!m) return null;
  return { url: `${u.protocol}//${u.host}/album/${m[1]}`, host: u.hostname, serial: m[1] };
}

function clean(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function textOf(node) {
  return clean(node ? node.textContent : '');
}

/* 浏览器端解析：原生 DOM 选择器，和主进程的正则版本结果一致 */
export function parseAlbumHTML(html, url) {
  const info = parseAlbumUrl(url) || { url: String(url || ''), serial: '' };
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const tags = [];
  doc.querySelectorAll('[itemprop="genre"] a').forEach((a) => {
    const t = textOf(a);
    if (t && !tags.includes(t)) tags.push(t);
  });
  const authorNode = doc.querySelector('[itemprop="author"] a') || doc.querySelector('[itemprop="author"]');
  const titleNode = doc.querySelector('#book-name') || doc.querySelector('h1.book-name') || doc.querySelector('h1');
  let publishedAt = '';
  const dateNode = doc.querySelector('[itemprop="datePublished"]');
  if (dateNode) publishedAt = dateNode.getAttribute('content') || textOf(dateNode);
  if (!publishedAt) {
    const body = clean(doc.body ? doc.body.textContent : '');
    const m = body.match(/(?:上架日期|出版日期|發行日期|发行日期)\s*[:：]?\s*(\d{4}-\d{2}-\d{2})/);
    if (m) publishedAt = m[1];
  }
  return {
    url: info.url,
    serial: info.serial,
    title: textOf(titleNode),
    author: textOf(authorNode),
    tags: tags.slice(0, 24),
    publishedAt: String(publishedAt || '').slice(0, 10),
    fetchedAt: Date.now(),
  };
}

async function fromLocalServer(url) {
  const res = await fetch(`/api/meta/album?url=${encodeURIComponent(url)}`, {
    headers: { accept: 'application/json' },
  });
  const ct = res.headers.get('content-type') || '';
  if (res.status === 404 || !ct.includes('application/json')) {
    const err = new Error('本机没有提供抓取接口');
    err.noApi = true;
    throw err;
  }
  if (!res.ok) {
    let msg = `本机服务返回 ${res.status}`;
    try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* 非 JSON */ }
    throw new Error(msg);
  }
  return res.json();
}

async function fromHost(base, url) {
  const res = await fetch(`${base.replace(/\/+$/, '')}/api/meta/album?url=${encodeURIComponent(url)}`, {
    headers: { accept: 'application/json' },
  });
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) throw new Error('这台电脑的漫匣版本还不支持识别');
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `电脑返回 ${res.status}`);
  return data;
}

async function fetchDirect(url) {
  const res = await fetch(url, {
    headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(`站点返回 ${res.status}，可能被防盗链或 Cloudflare 拦住了`);
  const html = await res.text();
  if (!/itemprop=["'](?:genre|author|datePublished)["']/i.test(html)) {
    throw new Error('没找到书籍信息，确认是相册页，或稍后再试');
  }
  return parseAlbumHTML(html, url);
}

function isNative() {
  const cap = window.Capacitor;
  return !!(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
}

function normalize(data, info) {
  const tags = [...new Set((Array.isArray(data.tags) ? data.tags : [])
    .map((t) => t2s(clean(t)))
    .filter(Boolean))].slice(0, 12);
  const author = t2s(clean(data.author));
  const date = String(data.publishedAt || '').trim().slice(0, 10);
  return {
    url: data.url || info.url,
    serial: String(data.serial || info.serial || ''),
    title: t2s(clean(data.title)),
    author,
    tags,
    publishedAt: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
  };
}

export async function fetchAlbumMeta(raw) {
  const info = parseAlbumUrl(raw);
  if (!info) throw new Error('请填写 18comic 的相册链接，例如 https://18comic.vip/album/394020');

  let data = null;
  try {
    if (window.manbox && typeof window.manbox.albumMeta === 'function') {
      const res = await window.manbox.albumMeta(info.url);
      if (!res || !res.ok) throw new Error((res && res.error) || '抓取失败');
      data = res.data;
    } else if (!isNative() && /^https?:$/.test(location.protocol)) {
      data = await fromLocalServer(info.url);
    } else {
      data = await fetchDirect(info.url);
    }
  } catch (err) {
    // 静态托管没有本机接口时直连；手机端直连失败时借用同一 Wi-Fi 上的电脑
    const host = String(prefs().lanHost || '').trim();
    if (err && err.noApi) data = await fetchDirect(info.url);
    else if (host) data = await fromHost(host, info.url);
    else throw err;
  }
  return normalize(data || {}, info);
}
