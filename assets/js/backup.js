/* .manbox 备份：单个加密文件，装下漫画、元数据、进度、设置、译文 / 彩漫缓存与上色模型。
   文件不是 ZIP，外层看不到任何文件名或内容；图片按原字节存放，不做二次压缩，画质不损失。
   结构：MAGIC + 头部 JSON（盐 / IV / 长度）+ 加密的清单 + 逐条加密的数据块（每条独立 IV）。 */
import {
  listComics, listAllComics, putComic, getAllPages, putPage, getAllTr, putTr,
  listTrPages, getTrPage, putTrPage, listColorPages, getColorPage, putColorPage,
} from './db.js';
import { prefs, savePrefs } from './prefs.js';
import { t } from './i18n.js';
import { exportTitleCache, importTitleCache } from './titles.js';
import { exportColorModel, importColorModel } from './colorize.js';

const MAGIC = new Uint8Array([0x4d, 0x41, 0x4e, 0x42, 0x4f, 0x58, 0x31, 0x0a]); // "MANBOX1\n"
const ITER = 210000;
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64(buf) {
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

function unb64(str) {
  const raw = atob(String(str || ''));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function deriveKey(password, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function gzipBytes(bytes) {
  if (typeof CompressionStream === 'undefined') return { bytes, gz: false };
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    const buf = await new Response(stream).arrayBuffer();
    return { bytes: new Uint8Array(buf), gz: true };
  } catch (e) {
    return { bytes, gz: false };
  }
}

async function gunzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/* ---------- 写 .manbox ---------- */
export async function writeManbox(manifest, entries, password, onProgress) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(password, salt);
  const packed = await gzipBytes(enc.encode(JSON.stringify(manifest)));
  const manIv = crypto.getRandomValues(new Uint8Array(12));
  const manCipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: manIv }, key, packed.bytes);
  const headerBytes = enc.encode(JSON.stringify({
    v: 1,
    iter: ITER,
    salt: b64(salt),
    iv: b64(manIv),
    mlen: manCipher.byteLength,
    gz: packed.gz,
  }));
  const lenBuf = new Uint8Array(4);
  new DataView(lenBuf.buffer).setUint32(0, headerBytes.length, true);
  const parts = [MAGIC, lenBuf, headerBytes, manCipher];
  let done = 0;
  for (const item of entries) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, item.bytes);
    parts.push(iv, new Uint8Array(cipher));
    done++;
    if (onProgress) onProgress(done, entries.length);
  }
  return new Blob(parts, { type: 'application/octet-stream' });
}

/* ---------- 读 .manbox ---------- */
export async function openManbox(file, password, onProgress) {
  const head = new Uint8Array(await file.slice(0, MAGIC.length).arrayBuffer());
  if (head.length !== MAGIC.length || MAGIC.some((b, i) => head[i] !== b)) {
    throw new Error(t('manbox.badFile'));
  }
  let at = MAGIC.length;
  const lenBuf = new DataView(await file.slice(at, at + 4).arrayBuffer());
  const headerLen = lenBuf.getUint32(0, true);
  at += 4;
  const header = JSON.parse(dec.decode(await file.slice(at, at + headerLen).arrayBuffer()));
  at += headerLen;
  const key = await deriveKey(password, unb64(header.salt));
  const manCipher = await file.slice(at, at + header.mlen).arrayBuffer();
  at += header.mlen;
  let manBytes;
  try {
    manBytes = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(header.iv) }, key, manCipher));
  } catch (e) {
    throw new Error(t('manbox.badPass'));
  }
  if (header.gz) manBytes = await gunzipBytes(manBytes);
  const manifest = JSON.parse(dec.decode(manBytes));
  if (!manifest || manifest.app !== 'manbox' || manifest.kind !== 'library') {
    throw new Error(t('manbox.badFile'));
  }
  const list = Array.isArray(manifest.entries) ? manifest.entries : [];
  return {
    manifest,
    async each(cb) {
      let n = 0;
      for (const item of list) {
        const iv = new Uint8Array(await file.slice(at, at + 12).arrayBuffer());
        at += 12;
        const cipherLen = Number(item.size || 0) + 16;
        const cipher = await file.slice(at, at + cipherLen).arrayBuffer();
        at += cipherLen;
        let plain;
        try {
          plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher));
        } catch (e) {
          throw new Error(t('manbox.badPass'));
        }
        await cb(item, plain);
        n++;
        if (onProgress) onProgress(n, list.length);
      }
    },
  };
}

/* ---------- 导出书库 ---------- */
function exportablePrefs() {
  const p = { ...prefs() };
  delete p.lanHost;
  delete p.lanSubnet;
  delete p.lastSyncAt;
  return p;
}

async function blobBytes(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

export async function exportLibrary({ password, options = {}, appVersion = '', onProgress }) {
  const list = options.includePrivate ? await listAllComics() : await listComics();
  const manifest = {
    app: 'manbox',
    kind: 'library',
    format: 1,
    exportedAt: Date.now(),
    appVersion,
    options,
    settings: options.settings ? exportablePrefs() : null,
    titleCache: options.titles ? await exportTitleCache() : null,
    comics: [],
    entries: [],
  };
  const entries = [];
  const total = list.reduce((n, c) => n + (c.pageCount || 0) + 1, 0) + (options.model ? 1 : 0) + (options.caches ? 1 : 0);
  let done = 0;
  const bump = () => { done++; if (onProgress) onProgress(done, total); };

  for (const comic of list) {
    const meta = { ...comic };
    delete meta.coverBuf;
    delete meta.coverType;
    const cover = comic.cover;
    delete meta.cover;
    if (!options.progress) {
      meta.lastPage = 0;
      meta.progress = 0;
      meta.readAt = 0;
    }
    if (cover) {
      const item = {
        name: `cover/${comic.id}`,
        kind: 'cover',
        comicId: comic.id,
        type: cover.type || 'image/jpeg',
        bytes: await blobBytes(cover),
      };
      entries.push(item);
      meta.coverEntry = item.name;
      meta.coverType = item.type;
    }
    const pages = await getAllPages(comic.id);
    for (const row of pages) {
      if (!row.blob) continue;
      entries.push({
        name: `page/${comic.id}/${row.idx}`,
        kind: 'page',
        comicId: comic.id,
        idx: Number(row.idx) || 0,
        type: row.blob.type || 'image/jpeg',
        bytes: await blobBytes(row.blob),
      });
      bump();
    }
    if (options.caches) {
      const trs = await getAllTr(comic.id);
      trs.forEach((row) => {
        const data = { ...row };
        delete data.comicId;
        delete data.idx;
        entries.push({
          name: `tr/${comic.id}/${row.idx}`,
          kind: 'tr',
          comicId: comic.id,
          idx: row.idx,
          type: 'application/json',
          data,
          bytes: enc.encode(JSON.stringify(data)),
        });
      });
      const trPages = await listTrPages(comic.id);
      for (const idx of trPages) {
        const row = await getTrPage(comic.id, idx).catch(() => null);
        if (!row || !row.blob) continue;
        const meta2 = { ...row };
        delete meta2.blob;
        delete meta2.buf;
        delete meta2.comicId;
        delete meta2.idx;
        entries.push({
          name: `trpage/${comic.id}/${idx}`,
          kind: 'trpage',
          comicId: comic.id,
          idx,
          type: row.blob.type || 'image/jpeg',
          meta: meta2,
          bytes: await blobBytes(row.blob),
        });
      }
      const colorPages = await listColorPages(comic.id);
      for (const idx of colorPages) {
        const row = await getColorPage(comic.id, idx).catch(() => null);
        if (!row || !row.blob) continue;
        const meta2 = { ...row };
        delete meta2.blob;
        delete meta2.buf;
        delete meta2.comicId;
        delete meta2.idx;
        entries.push({
          name: `color/${comic.id}/${idx}`,
          kind: 'colorpage',
          comicId: comic.id,
          idx,
          type: row.blob.type || 'image/jpeg',
          meta: meta2,
          bytes: await blobBytes(row.blob),
        });
      }
    }
    manifest.comics.push(meta);
    bump();
  }

  if (options.model) {
    const model = await exportColorModel().catch(() => null);
    if (model) {
      entries.push({ name: 'model/colorizer.onnx', kind: 'model', type: 'application/octet-stream', bytes: new Uint8Array(model) });
    }
    bump();
  }

  manifest.entries = entries.map((item) => {
    const copy = { name: item.name, kind: item.kind, size: item.bytes.length, type: item.type };
    if (item.comicId) copy.comicId = item.comicId;
    if (item.idx != null) copy.idx = item.idx;
    if (item.data) copy.data = item.data;
    if (item.meta) copy.meta = item.meta;
    return copy;
  });

  const blob = await writeManbox(manifest, entries, password, onProgress);
  return { blob, bytes: blob.size, comics: list.length, pages: entries.filter((e) => e.kind === 'page').length };
}

/* ---------- 导入书库 ---------- */
export async function importLibrary(file, password, { onProgress } = {}) {
  const opened = await openManbox(file, password, onProgress);
  const { manifest } = opened;
  const existing = new Set((await listAllComics()).map((c) => c.id));
  const importIds = new Set((manifest.comics || []).map((c) => c.id).filter((id) => id && !existing.has(id)));
  const covers = new Map();
  let imported = 0;
  let skipped = 0;
  await opened.each(async (item, bytes) => {
    if (item.kind === 'model') {
      await importColorModel(bytes.buffer).catch(() => {});
      return;
    }
    if (item.comicId && !importIds.has(item.comicId)) return;
    const type = item.type || 'image/jpeg';
    if (item.kind === 'cover') {
      covers.set(item.comicId, new Blob([bytes], { type }));
    } else if (item.kind === 'page') {
      await putPage(item.comicId, Number(item.idx) || 0, new Blob([bytes], { type }));
    } else if (item.kind === 'tr') {
      await putTr(item.comicId, Number(item.idx) || 0, item.data || JSON.parse(dec.decode(bytes)));
    } else if (item.kind === 'trpage') {
      await putTrPage(item.comicId, Number(item.idx) || 0, new Blob([bytes], { type }), item.meta || {});
    } else if (item.kind === 'colorpage') {
      await putColorPage(item.comicId, Number(item.idx) || 0, new Blob([bytes], { type }), item.meta || {});
    }
  });

  for (const meta of manifest.comics || []) {
    if (!importIds.has(meta.id)) { skipped++; continue; }
    const comic = { ...meta };
    delete comic.coverEntry;
    const coverBlob = covers.get(meta.id);
    if (coverBlob) comic.cover = coverBlob;
    else delete comic.cover;
    await putComic(comic);
    imported++;
    if (onProgress) onProgress(imported + skipped, (manifest.comics || []).length);
  }

  if (manifest.settings) {
    try { await savePrefs(manifest.settings); } catch (e) { /* 设置写入失败不影响漫画 */ }
  }
  if (manifest.titleCache) {
    try { await importTitleCache(manifest.titleCache); } catch (e) { /* 忽略 */ }
  }

  return { imported, skipped, hasSettings: !!manifest.settings, exportedAt: manifest.exportedAt || 0 };
}
