/* 18comic 相册信息：只解析浏览器另存下来的相册网页（.htm / .html），不联网 */
import { t2s } from './t2s.js';
import { t } from './i18n.js';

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

/* 书名里的 [汉化组] / [作者] 之类方括号内容自动去掉；【】不动 */
function stripBrackets(s) {
  const raw = clean(s);
  const out = raw.replace(/\[[^\]]*\]/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return out || raw;
}

/* 浏览器端解析：原生 DOM 选择器 */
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

function normalize(data, info) {
  const tags = [...new Set((Array.isArray(data.tags) ? data.tags : [])
    .map((tag) => t2s(clean(tag)))
    .filter(Boolean))].slice(0, 12);
  const author = t2s(clean(data.author));
  const date = String(data.publishedAt || '').trim().slice(0, 10);
  const title = stripBrackets(t2s(clean(data.title)));
  return {
    url: data.url || info.url,
    serial: String(data.serial || info.serial || ''),
    title,
    author,
    tags,
    publishedAt: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
  };
}

/* 读浏览器另存下来的相册网页（.htm / .html），完全不联网 */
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
