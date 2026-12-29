/* 相册网页信息：只解析浏览器另存下来的相册网页（.htm / .html），不联网 */
import { t2s } from './t2s.js';
import { t } from './i18n.js';

export function parseAlbumUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  const album = u.pathname.match(/\/album\/(\d+)/i);
  if (album) return { url: `${u.protocol}//${u.host}/album/${album[1]}`, host: u.hostname, serial: album[1], kind: 'album' };
  // pixiv 作品页：同一套「网页信息导入」也能识别简介、作者、标签和日期
  const art = u.pathname.match(/\/artworks\/(\d+)/i);
  if (art) return { url: `${u.protocol}//${u.host}/artworks/${art[1]}`, host: u.hostname, serial: art[1], kind: 'pixiv' };
  return null;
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

/* 简介保留换行，别把作者分好的段落压成一行 */
function descText(s) {
  return String(s || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u3000]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 4000);
}

/* pixiv 这类作品页把简介放在以「敘述：」开头的标题里，去掉重复前缀再保留正文 */
function pixivDesc(doc) {
  const nodes = doc.querySelectorAll('h1, h2, h3, p, [role="presentation"]');
  for (const node of nodes) {
    const raw = descText(node.textContent);
    if (!/^(?:敘述|叙述|描述|简介)\s*[:：]/.test(raw)) continue;
    const body = raw.replace(/^(?:(?:敘述|叙述|描述|简介)\s*[:：]\s*)+/g, '').trim();
    if (body) return body;
  }
  return '';
}

function pixivTitle(doc) {
  const h1 = textOf(doc.querySelector('h1'));
  if (h1 && !/^(?:pixiv|作品情報|作品信息)$/i.test(h1)) return h1;
  const og = clean(doc.querySelector('meta[property="og:title"]')?.getAttribute('content'));
  return og.replace(/\s*[-–—|]\s*pixiv(?:\s*$|.*$)/i, '').replace(/\s*[-–—]\s*[^-–—]{1,60}のイラスト\s*$/i, '').trim();
}

function pixivTags(doc) {
  const tags = [];
  doc.querySelectorAll('a[href*="/tags/"]').forEach((a) => {
    const tag = textOf(a).replace(/^#+/, '').trim();
    if (tag && tag.length < 40 && !tags.includes(tag)) tags.push(tag);
  });
  if (!tags.length) {
    const meta = clean(doc.querySelector('meta[name="keywords"]')?.getAttribute('content'));
    meta.split(/[,，]/).map((x) => x.trim()).filter(Boolean).forEach((tag) => {
      if (!tags.includes(tag)) tags.push(tag);
    });
  }
  return tags;
}

/* 浏览器端解析：原生 DOM 选择器 */
export function parseAlbumHTML(html, url) {
  const info = parseAlbumUrl(url) || { url: String(url || ''), serial: '', kind: '' };
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (info.kind === 'pixiv') {
    let publishedAt = '';
    const time = doc.querySelector('time[datetime]');
    if (time) publishedAt = time.getAttribute('datetime') || textOf(time);
    const desc = pixivDesc(doc);
    const author = textOf(doc.querySelector('a[href*="/users/"]'));
    return {
      url: info.url,
      serial: info.serial,
      title: pixivTitle(doc),
      author,
      tags: pixivTags(doc).slice(0, 24),
      publishedAt: String(publishedAt || '').slice(0, 10),
      desc,
      fetchedAt: Date.now(),
    };
  }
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
    desc: pixivDesc(doc),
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
  const desc = descText(t2s(data.desc || ''));
  return {
    url: data.url || info.url,
    serial: String(data.serial || info.serial || ''),
    title,
    author,
    tags,
    publishedAt: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
    desc,
  };
}

/* 读浏览器另存下来的相册网页（.htm / .html），完全不联网 */
export async function parseAlbumFile(file) {
  const html = await file.text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const hasMeta = doc.querySelector('#book-name, h1.book-name, [itemprop="genre"], [itemprop="author"], [itemprop="datePublished"], h2.p-t-5.p-b-5, meta[property="og:title"], meta[property="og:url"], link[rel="canonical"]');
  if (!hasMeta) throw new Error(t('album.fileNoInfo'));

  const canonical = doc.querySelector('link[rel="canonical"]')?.getAttribute('href')
    || doc.querySelector('meta[property="og:url"]')?.getAttribute('content')
    || '';
  let info = parseAlbumUrl(canonical);
  if (!info) {
    const m = html.match(/https?:\/\/[^"'\s<>]+\/(?:album|artworks)\/(\d+)/i);
    info = m ? parseAlbumUrl(m[0]) : null;
  }
  if (!info) {
    const idm = html.match(/favorite_album_(\d+)/i) || html.match(/album_download\/(\d+)/i) || html.match(/\/artworks\/(\d+)/i);
    info = { url: '', serial: idm ? idm[1] : '' };
  }
  return normalize(parseAlbumHTML(html, info.url || ''), info);
}
