/* 18comic 相册信息抓取：Electron 主进程与本地同步服务共用
   返回原始文本（繁体），繁转简交给前端统一处理 */
const ALLOW_HOST = /(^|\.)18comic\.[a-z.]+$/i;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function parseAlbumUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (e) { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (!ALLOW_HOST.test(u.hostname)) return null;
  const m = u.pathname.match(/\/album\/(\d+)/i);
  if (!m) return null;
  return { url: `${u.protocol}//${u.host}/album/${m[1]}`, host: u.hostname, serial: m[1] };
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function stripTags(html) {
  return decodeEntities(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function textsOf(block) {
  const out = [];
  const re = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(block))) {
    const t = stripTags(m[1]);
    if (t) out.push(t);
  }
  return out;
}

function blockByItemprop(html, prop) {
  const re = new RegExp(`<span[^>]*itemprop=["']${prop}["'][^>]*>([\\s\\S]*?)<\\/span>`, 'i');
  const m = html.match(re);
  return m ? m[1] : '';
}

function parseAlbumHTML(html, url) {
  const info = parseAlbumUrl(url) || { url: String(url || ''), serial: '' };
  const text = String(html || '');
  const tags = [...new Set(textsOf(blockByItemprop(text, 'genre')))].slice(0, 24);
  const author = textsOf(blockByItemprop(text, 'author'))[0] || '';
  let title = '';
  const nameTag = text.match(/<h1[^>]*(?:id=["']book-name["']|class=["'][^"']*book-name[^"']*["'])[^>]*>([\s\S]*?)<\/h1>/i)
    || text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (nameTag) title = stripTags(nameTag[1]);
  let publishedAt = '';
  const dateTag = text.match(/<span[^>]*itemprop=["']datePublished["'][^>]*>/i);
  if (dateTag) {
    const c = dateTag[0].match(/content=["']([^"']+)["']/i);
    if (c) publishedAt = c[1];
  }
  if (!publishedAt) {
    const t = stripTags(text).match(/(?:上架日期|出版日期|發行日期|发行日期)\s*[:：]?\s*(\d{4}-\d{2}-\d{2})/);
    if (t) publishedAt = t[1];
  }
  publishedAt = String(publishedAt).slice(0, 10);
  return {
    url: info.url,
    serial: info.serial,
    title,
    author,
    tags,
    publishedAt,
    fetchedAt: Date.now(),
  };
}

async function fetchAlbum(raw, { timeout = 15000, fetchImpl = null } = {}) {
  const info = parseAlbumUrl(raw);
  if (!info) throw new Error('链接要是 18comic 的相册地址，例如 https://18comic.vip/album/394020');
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const opts = {
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,ja;q=0.8',
      },
      redirect: 'follow',
    };
    if (!fetchImpl) opts.signal = ctrl.signal;
    const res = await doFetch(info.url, opts);
    if (!res.ok) throw new Error(`站点返回 ${res.status}，可能被防盗链或 Cloudflare 拦住了`);
    const html = await res.text();
    if (!/itemprop=["'](?:genre|author|datePublished)["']/i.test(html)) {
      throw new Error('没有在页面里找到书籍信息，确认链接是相册页，或稍后再试');
    }
    return parseAlbumHTML(html, info.url);
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('抓取超时，检查网络或稍后再试');
    if (/fetch failed|failed to fetch|network|ENOTFOUND|ECONN/i.test(err.message || '')) {
      throw new Error('连不上 18comic：检查网络；如果电脑要走代理，开着代理再试');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { parseAlbumUrl, parseAlbumHTML, fetchAlbum };
