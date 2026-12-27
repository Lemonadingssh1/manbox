/* 18comic 相册信息：桌面走主进程 / 本机服务，手机原生端直连抓取 */
import { t2s } from './t2s.js';
import { t, tf } from './i18n.js';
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
    const tag = textOf(a);
    if (tag && !tags.includes(tag)) tags.push(tag);
  });
  // 页面上「作品」「登場人物」也用 itemprop=author，作者优先取 data-type=author
  const authorNode = doc.querySelector('[itemprop="author"][data-type="author"] a')
    || doc.querySelector('[itemprop="author"][data-type="author"]')
    || doc.querySelector('[itemprop="author"] a')
    || doc.querySelector('[itemprop="author"]');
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
    const err = new Error(t('album.noApi'));
    err.noApi = true;
    throw err;
  }
  if (!res.ok) {
    let msg = tf('album.localFail', { n: res.status });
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
  if (!ct.includes('application/json')) throw new Error(t('album.oldVersion'));
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || tf('album.hostFail', { n: res.status }));
  return data;
}

async function fetchDirect(url) {
  const res = await fetch(url, {
    headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error(tf('album.blocked', { n: res.status }));
  const html = await res.text();
  if (!/itemprop=["'](?:genre|author|datePublished)["']/i.test(html)) {
    throw new Error(t('album.noInfo'));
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
  if (!info) throw new Error(t('album.needUrl'));

  let data = null;
  try {
    if (window.manbox && typeof window.manbox.albumMeta === 'function') {
      const res = await window.manbox.albumMeta(info.url);
      if (!res || !res.ok) throw new Error((res && res.error) || t('album.fetchFail'));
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

/* 网络不通时的备用路线：读浏览器另存下来的相册网页（.htm / .html） */
export async function parseAlbumFile(file) {
  const html = await file.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const hasMeta = doc.querySelector('#book-name, h1.book-name, [itemprop="genre"], [itemprop="author"], [itemprop="datePublished"]');
  if (!hasMeta) throw new Error(t('album.fileNoInfo'));

  const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute('href')
    || doc.querySelector('meta[property="og:url"]')?.getAttribute('content')
    || '';
  let info = parseAlbumUrl(canonical);
  if (!info) {
    const m = html.match(/https?:\/\/(?:[a-z0-9-]+\.)*18comic\.[a-z.]+\/album\/(\d+)/i);
    info = m ? parseAlbumUrl(m[0]) : null;
  }
  if (!info) {
    const idm = html.match(/favorite_album_(\d+)/i) || html.match(/album_download\/(\d+)/i);
    info = { url: '', serial: idm ? idm[1] : '' };
  }
  return normalize(parseAlbumHTML(html, info.url || ''), info);
}
