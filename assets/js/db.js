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
export async function listComics() {
  const store = await tx('comics');
  const all = await wrap(store.getAll());
  return all.filter((c) => !c.deleted);
}
export async function getComic(id) {
  const store = await tx('comics');
  return wrap(store.get(id));
}
export async function putComic(comic) {
  const store = await tx('comics', 'readwrite');
  await wrap(store.put(comic));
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
export async function putPage(comicId, idx, blob) {
  const store = await tx('pages', 'readwrite');
  await wrap(store.put({ comicId, idx, blob }));
}
export async function getPage(comicId, idx) {
  const store = await tx('pages');
  const row = await wrap(store.get([comicId, idx]));
  return row ? row.blob : null;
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
  return rows.sort((a, b) => a.idx - b.idx);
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
  return row || null;
}
export async function putTrPage(comicId, idx, blob, meta = {}) {
  const store = await tx('trpages', 'readwrite');
  await wrap(store.put({ comicId, idx, blob, ...meta, at: Date.now() }));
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

/* ---------- colorpages：AI 上色后的整页图 ---------- */
export async function getColorPage(comicId, idx) {
  const store = await tx('colorpages');
  const row = await wrap(store.get([comicId, idx]));
  return row || null;
}
export async function putColorPage(comicId, idx, blob, meta = {}) {
  const store = await tx('colorpages', 'readwrite');
  await wrap(store.put({ comicId, idx, blob, ...meta, at: Date.now() }));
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
  return row ? row.blob : null;
}
export async function putWmBackup(comicId, idx, blob) {
  const store = await tx('wmbackup', 'readwrite');
  await wrap(store.put({ comicId, idx, blob, at: Date.now() }));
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
