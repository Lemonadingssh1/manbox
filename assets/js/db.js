/* IndexedDB 数据层：comics / pages / translations / trpages / colorpages / kv */

const DB_NAME = 'manbox';
const DB_VER = 4;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('comics')) {
          const s = db.createObjectStore('comics', { keyPath: 'id' });
          s.createIndex('createdAt', 'createdAt');
        }
        if (!db.objectStoreNames.contains('pages')) {
          db.createObjectStore('pages', { keyPath: ['comicId', 'idx'] });
        }
        if (!db.objectStoreNames.contains('tr')) {
          db.createObjectStore('tr', { keyPath: ['comicId', 'idx'] });
        }
        // 本地核心出的成品图（已译、已嵌字的整页）
        if (!db.objectStoreNames.contains('trpages')) {
          db.createObjectStore('trpages', { keyPath: ['comicId', 'idx'] });
        }
        // AI 上色后的整页图
        if (!db.objectStoreNames.contains('colorpages')) {
          db.createObjectStore('colorpages', { keyPath: ['comicId', 'idx'] });
        }
        // 去水印前留一份原图，之后可以按页 / 整本还原
        if (!db.objectStoreNames.contains('wmbackup')) {
          db.createObjectStore('wmbackup', { keyPath: ['comicId', 'idx'] });
        }
        if (!db.objectStoreNames.contains('kv')) {
          db.createObjectStore('kv', { keyPath: 'k' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx(store, mode = 'readonly') {
  return open().then((db) => db.transaction(store, mode).objectStore(store));
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const pageRange = (comicId) =>
  IDBKeyRange.bound([comicId, 0], [comicId, Number.MAX_SAFE_INTEGER]);

/* ---------- kv ---------- */
export async function getKV(key, fallback = null) {
  const store = await tx('kv');
  const row = await wrap(store.get(key));
  return row ? row.v : fallback;
}
export async function setKV(key, value) {
  const store = await tx('kv', 'readwrite');
  await wrap(store.put({ k: key, v: value }));
}
export async function deleteKV(key) {
  const store = await tx('kv', 'readwrite');
  await wrap(store.delete(key));
}

/* ---------- comics ---------- */
function reviveComic(row) {
  if (!row) return row;
  if (row.coverBuf) {
    const c = { ...row, cover: new Blob([row.coverBuf], { type: row.coverType || 'image/jpeg' }) };
    delete c.coverBuf;
    return c;
  }
  return row;
}

export async function listComics() {
  const store = await tx('comics');
  const all = await wrap(store.getAll());
  return all.filter((c) => !c.deleted && !c.private).map(reviveComic);
}
/* 隐私空间单独取书：主书架、同步、统计默认都看不到这些书 */
export async function listPrivateComics() {
  const store = await tx('comics');
  const all = await wrap(store.getAll());
  return all.filter((c) => !c.deleted && c.private).map(reviveComic);
}
/* 备份 / 手动选择包含隐私内容时使用 */
export async function listAllComics() {
  const store = await tx('comics');
  const all = await wrap(store.getAll());
  return all.filter((c) => !c.deleted).map(reviveComic);
}
export async function getComic(id) {
  const store = await tx('comics');
  return reviveComic(await wrap(store.get(id)));
}
export async function putComic(comic) {
  // 封面同样是 Blob，Safari / iPad 存不进 IndexedDB，一起转成 ArrayBuffer
  const rec = { ...comic };
  if (rec.coverBuf) { delete rec.coverBuf; delete rec.coverType; }
  if (rec.cover && typeof rec.cover !== 'string') {
    const pack = await toBuf(rec.cover);
    rec.coverBuf = pack.buf;
    rec.coverType = pack.type;
    delete rec.cover;
  }
  // 事务要在所有 await 之后才开，否则会提前提交
  const store = await tx('comics', 'readwrite');
  await wrap(store.put(rec));
  return comic;
}
export async function deleteComic(id) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction(['comics', 'pages', 'tr', 'trpages', 'colorpages', 'wmbackup'], 'readwrite');
    t.objectStore('comics').delete(id);
    t.objectStore('pages').delete(pageRange(id));
    t.objectStore('tr').delete(pageRange(id));
    t.objectStore('trpages').delete(pageRange(id));
    t.objectStore('colorpages').delete(pageRange(id));
    t.objectStore('wmbackup').delete(pageRange(id));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

/* ---------- pages ---------- */
/* iPad / Safari 的 IndexedDB 直接存 Blob 会失败
   （Errors preparing Blob/File data to be stored in object store），
   统一拆成 ArrayBuffer + MIME 存，读出来再拼回 Blob。旧数据里的 blob 字段继续兼容。 */
async function toBuf(blob) {
  if (!blob) return null;
  if (blob instanceof ArrayBuffer) return { buf: blob, type: 'application/octet-stream' };
  const buf = await blob.arrayBuffer();
  return { buf, type: blob.type || 'image/jpeg' };
}

function toBlob(row) {
  if (!row) return null;
  if (row.buf) return new Blob([row.buf], { type: row.type || 'image/jpeg' });
  return row.blob || null;
}

function rowWithBlob(row) {
  if (!row) return null;
  return { ...row, blob: toBlob(row) };
}

export async function putPage(comicId, idx, blob) {
  const pack = await toBuf(blob);
  const store = await tx('pages', 'readwrite');
  await wrap(store.put({ comicId, idx, ...pack, size: blob ? (blob.size || 0) : 0, at: Date.now() }));
}
export async function getPage(comicId, idx) {
  const store = await tx('pages');
  const row = await wrap(store.get([comicId, idx]));
  return toBlob(row);
}
export async function deletePage(comicId, idx) {
  const store = await tx('pages', 'readwrite');
  await wrap(store.delete([comicId, idx]));
}
/* 页序 / 页数改了以后，旧的译文成品图和彩漫会错位，整本清掉重算 */
export async function clearComicCaches(comicId) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction(['trpages', 'colorpages', 'wmbackup'], 'readwrite');
    t.objectStore('trpages').delete(pageRange(comicId));
    t.objectStore('colorpages').delete(pageRange(comicId));
    t.objectStore('wmbackup').delete(pageRange(comicId));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}
export async function clearColorPagesFor(comicId) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction('colorpages', 'readwrite');
    t.objectStore('colorpages').delete(pageRange(comicId));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}
export async function clearTrPagesFor(comicId) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction('trpages', 'readwrite');
    t.objectStore('trpages').delete(pageRange(comicId));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}
export async function clearTrFor(comicId) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction('tr', 'readwrite');
    t.objectStore('tr').delete(pageRange(comicId));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}
export async function countPages(comicId) {
  const store = await tx('pages');
  return wrap(store.count(pageRange(comicId)));
}
export async function getAllPages(comicId) {
  const store = await tx('pages');
  const rows = await wrap(store.getAll(pageRange(comicId)));
  return rows.sort((a, b) => a.idx - b.idx).map((row) => rowWithBlob(row));
}
/* 只取页号，逐页读取时不会把整本书的图都拉进内存（例图全库扫描用） */
export async function listPageKeys(comicId) {
  const store = await tx('pages');
  const keys = await wrap(store.getAllKeys(pageRange(comicId)));
  return keys.map((k) => Number(k[1])).sort((a, b) => a - b);
}

/* ---------- translations ---------- */
export async function getTr(comicId, idx) {
  const store = await tx('tr');
  const row = await wrap(store.get([comicId, idx]));
  return row || null;
}
export async function putTr(comicId, idx, data) {
  const store = await tx('tr', 'readwrite');
  await wrap(store.put({ comicId, idx, ...data, at: Date.now() }));
}
export async function deleteTr(comicId, idx) {
  const store = await tx('tr', 'readwrite');
  await wrap(store.delete([comicId, idx]));
}

/* ---------- trpages：本地核心的成品图 ---------- */
export async function getTrPage(comicId, idx) {
  const store = await tx('trpages');
  const row = await wrap(store.get([comicId, idx]));
  return rowWithBlob(row);
}
export async function putTrPage(comicId, idx, blob, meta = {}) {
  const pack = await toBuf(blob);
  const store = await tx('trpages', 'readwrite');
  await wrap(store.put({ comicId, idx, ...pack, ...meta, at: Date.now() }));
}
export async function deleteTrPage(comicId, idx) {
  const store = await tx('trpages', 'readwrite');
  await wrap(store.delete([comicId, idx]));
}
export async function countTrPages(comicId) {
  const store = await tx('trpages');
  return wrap(store.count(pageRange(comicId)));
}
export async function listTrPages(comicId) {
  const store = await tx('trpages');
  const rows = await wrap(store.getAll(pageRange(comicId)));
  return rows.map((row) => row.idx).sort((a, b) => a - b);
}

export async function listTr(comicId) {
  const store = await tx('tr');
  const rows = await wrap(store.getAll(pageRange(comicId)));
  return rows.map((row) => row.idx).sort((a, b) => a - b);
}

/* 导出备份时要拿到整段译文，而不只是页号 */
export async function getAllTr(comicId) {
  const store = await tx('tr');
  const rows = await wrap(store.getAll(pageRange(comicId)));
  return rows.sort((a, b) => a.idx - b.idx);
}

/* ---------- colorpages：AI 上色后的整页图 ---------- */
export async function getColorPage(comicId, idx) {
  const store = await tx('colorpages');
  const row = await wrap(store.get([comicId, idx]));
  return rowWithBlob(row);
}
export async function putColorPage(comicId, idx, blob, meta = {}) {
  const pack = await toBuf(blob);
  const store = await tx('colorpages', 'readwrite');
  await wrap(store.put({ comicId, idx, ...pack, ...meta, at: Date.now() }));
}
export async function deleteColorPage(comicId, idx) {
  const store = await tx('colorpages', 'readwrite');
  await wrap(store.delete([comicId, idx]));
}
export async function countColorPages(comicId) {
  const store = await tx('colorpages');
  return wrap(store.count(pageRange(comicId)));
}
export async function listColorPages(comicId) {
  const store = await tx('colorpages');
  const rows = await wrap(store.getAll(pageRange(comicId)));
  return rows.map((row) => row.idx).sort((a, b) => a - b);
}
export async function clearColorPages() {
  const store = await tx('colorpages', 'readwrite');
  await wrap(store.clear());
}

/* ---------- wmbackup：去水印之前的原图 ---------- */
export async function getWmBackup(comicId, idx) {
  const store = await tx('wmbackup');
  const row = await wrap(store.get([comicId, idx]));
  return toBlob(row);
}
export async function putWmBackup(comicId, idx, blob) {
  const pack = await toBuf(blob);
  const store = await tx('wmbackup', 'readwrite');
  await wrap(store.put({ comicId, idx, ...pack, at: Date.now() }));
}
export async function deleteWmBackup(comicId, idx) {
  const store = await tx('wmbackup', 'readwrite');
  await wrap(store.delete([comicId, idx]));
}
export async function listWmBackups(comicId) {
  const store = await tx('wmbackup');
  const rows = await wrap(store.getAll(pageRange(comicId)));
  return rows.map((row) => row.idx).sort((a, b) => a - b);
}
export async function clearWmBackupsFor(comicId) {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction('wmbackup', 'readwrite');
    t.objectStore('wmbackup').delete(pageRange(comicId));
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}

/* ---------- 统计 ---------- */
export async function usage() {
  let bytes = 0;
  try {
    const est = await navigator.storage.estimate();
    bytes = est.usage || 0;
  } catch (e) { /* 忽略 */ }
  const comics = await listComics();
  return {
    bytes,
    books: comics.length,
    pages: comics.reduce((s, c) => s + (c.pageCount || 0), 0),
  };
}

export async function clearAll() {
  const db = await open();
  await new Promise((resolve, reject) => {
    const t = db.transaction(['comics', 'pages', 'tr', 'trpages', 'colorpages', 'wmbackup', 'kv'], 'readwrite');
    t.objectStore('comics').clear();
    t.objectStore('pages').clear();
    t.objectStore('tr').clear();
    t.objectStore('trpages').clear();
    t.objectStore('colorpages').clear();
    t.objectStore('wmbackup').clear();
    t.objectStore('kv').clear();
    t.oncomplete = resolve;
    t.onerror = () => reject(t.error);
  });
}
