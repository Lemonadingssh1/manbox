/* 书架：导入、书封/书脊视图、详情与元数据编辑 */
import {
  $, $$, esc, toast, busyStart, busyProgress, busyEnd,
  fmtNum, fmtDate, fmtBytes, debounce, setSelector, selectorValue, clamp, naturalCompare,
} from './ui.js';
import {
  listComics, getComic, putComic, deleteComic, putPage, getPage,
  usage, getKV, setKV,
} from './db.js';
import { readZipImages } from './zip.js';
import { demoComics } from './demo.js';
import { openReader, isReaderOpen } from './reader.js';
import { prefs, savePrefs } from './prefs.js';
import { fetchAlbumMeta, parseAlbumFile } from './album.js';
import { t, tf } from './i18n.js';

let comics = [];
let filtered = [];
let view = 'grid';
let coverURLs = [];
let detailCoverURL = null;
let currentDetailId = null;
let editTags = [];

const continueLimit = 8;
const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

/* ---------- 工具 ---------- */
function cleanTitle(name) {
  return String(name)
    .replace(/\.(zip|cbz)$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s*-\s*副本$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* 书架上显示的名字：隐私模式可以换成序列号 */
function bookTitle(c, index = 0) {
  if (prefs().serialAsTitle) {
    const s = String(c.serial || '').trim();
    return s || String(index + 1).padStart(2, '0');
  }
  return c.title || t('common.untitled');
}

function sortKey(c, key) {
  if (key === 'serial') return String(c.serial || '').trim();
  if (key === 'published') return String(c.publishedAt || '').trim();
  if (key === 'title') return String(c.title || '').trim();
  if (key === 'author') return String(c.author || '').trim();
  return '';
}

function orderComics(list) {
  const key = prefs().sortBy || 'created';
  const dir = prefs().sortDir === 'asc' ? 1 : -1;
  return list.sort((a, b) => {
    if (key === 'created') return ((a.createdAt || 0) - (b.createdAt || 0)) * dir;
    const av = sortKey(a, key);
    const bv = sortKey(b, key);
    if (!av && !bv) return (b.createdAt || 0) - (a.createdAt || 0);
    if (!av) return 1;
    if (!bv) return -1;
    if (key === 'serial') {
      const na = Number(av.replace(/[^\d.]/g, ''));
      const nb = Number(bv.replace(/[^\d.]/g, ''));
      if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return (na - nb) * dir;
    }
    return collator.compare(av, bv) * dir;
  });
}

async function makeCover(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const W = 480, H = 640;
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ececec';
    ctx.fillRect(0, 0, W, H);
    const scale = Math.min(W / bmp.width, H / bmp.height);
    const w = bmp.width * scale;
    const h = bmp.height * scale;
    ctx.drawImage(bmp, (W - w) / 2, (H - h) / 2, w, h);
    if (bmp.close) bmp.close();
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
  } catch (e) {
    return blob;
  }
}

function coverURL(blob) {
  if (!blob) return '';
  const url = URL.createObjectURL(blob);
  coverURLs.push(url);
  return url;
}

function revokeCovers() {
  coverURLs.forEach((u) => URL.revokeObjectURL(u));
  coverURLs = [];
}

/* ---------- 渲染 ---------- */
export async function refresh() {
  comics = await listComics();
  applyFilter();
  renderNavCount();
  renderSettingsData();
  repairBooks().then((fixed) => {
    if (!fixed) return;
    applyFilter();
    renderNavCount();
  }).catch(() => {});
}

/* 从别的设备同步过来的书可能缺封面与体积，这里补齐（只跑一次） */
let repairing = false;
async function repairBooks() {
  if (repairing) return 0;
  const need = comics.filter((c) => !c.cover || !c.bytes);
  if (!need.length) return 0;
  repairing = true;
  let fixed = 0;
  try {
    for (const c of need) {
      let changed = false;
      if (!c.bytes) {
        let bytes = 0;
        for (let i = 0; i < (c.pageCount || 0); i++) {
          const blob = await getPage(c.id, i).catch(() => null);
          if (blob) bytes += blob.size;
        }
        if (bytes) { c.bytes = bytes; changed = true; }
      }
      if (!c.cover) {
        const first = await getPage(c.id, 0).catch(() => null);
        if (first) { c.cover = await makeCover(first); changed = true; }
      }
      if (changed) {
        await putComic(c);
        fixed++;
      }
    }
  } finally {
    repairing = false;
  }
  return fixed;
}

function renderNavCount() {
  const el = $('#nav-count');
  if (el) el.textContent = comics.length || '';
  const stats = $('#stats');
  if (stats) {
    const pages = comics.reduce((s, c) => s + (c.pageCount || 0), 0);
    const read = comics.reduce((s, c) => s + (c.readAt ? Math.min((c.lastPage || 0) + 1, c.pageCount || 0) : 0), 0);
    stats.textContent = comics.length
      ? tf('library.stats', { n: comics.length, p: fmtNum(pages), r: pages ? Math.round((read / pages) * 100) : 0 })
      : t('library.statsEmpty');
  }
  const note = $('#shelf-note');
  if (note) note.textContent = tf('common.books', { n: filtered.length });
}

function applyFilter() {
  const q = ($('#search')?.value || '').trim().toLowerCase();
  // 隐私模式隐藏标签时，筛选也一并停用，避免书架莫名其妙变空
  const picked = prefs().privacyTags ? [] : (prefs().tagFilter || []).filter(Boolean);
  const base = comics.filter((c) => {
    if (picked.length && !picked.some((t) => (c.tags || []).includes(t))) return false;
    if (!q) return true;
    const hay = [c.title, c.author, (c.tags || []).join(' '), c.serial, c.publishedAt].filter(Boolean).join(' ').toLowerCase();
    return hay.includes(q);
  });
  filtered = orderComics(base);
  renderBooks();
  renderContinue();
  renderEmpty();
  renderTagPicker();
  updateSortUi();
}

/* 标签下拉：列出书库里所有标签，多选；选中的按使用次数排前面 */
function tagStats() {
  const counts = new Map();
  comics.forEach((c) => (c.tags || []).forEach((tag) => {
    const name = String(tag || '').trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }));
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
}

function renderTagPicker() {
  const picker = $('#tag-picker');
  const list = $('#tag-list');
  if (!picker || !list) return;
  const stats = tagStats();
  const selected = new Set(prefs().tagFilter || []);
  const visible = !prefs().privacyTags && stats.length > 0;
  picker.hidden = !visible;
  if (!visible) closeTagPop();
  const count = $('#tag-count');
  if (count) {
    count.hidden = !selected.size;
    count.textContent = String(selected.size);
  }
  const trigger = $('#tag-trigger');
  if (trigger) {
    trigger.classList.toggle('is-on', selected.size > 0);
    trigger.setAttribute('aria-label', selected.size ? tf('filter.selected', { n: selected.size }) : t('filter.tags'));
  }
  list.innerHTML = stats.length
    ? stats.map(([name, n]) => `
      <label class="tag-opt ${selected.has(name) ? 'is-on' : ''}" data-tag="${esc(name)}" role="option" tabindex="0" aria-selected="${selected.has(name)}">
        <span class="tag-box" aria-hidden="true"><svg viewBox="0 0 12 12" fill="none"><path d="m2.2 6.3 2.4 2.4 5-5.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
        <span class="tag-name">${esc(name)}</span>
        <em class="tag-num">${n}</em>
      </label>`).join('')
    : `<p class="tag-empty">${esc(t('filter.empty'))}</p>`;
}

function openTagPop(open) {
  const pop = $('#tag-pop');
  const trigger = $('#tag-trigger');
  if (!pop || !trigger) return;
  if (open) renderTagPicker();
  pop.hidden = !open;
  trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function closeTagPop() {
  const pop = $('#tag-pop');
  const trigger = $('#tag-trigger');
  if (pop) pop.hidden = true;
  if (trigger) trigger.setAttribute('aria-expanded', 'false');
}

function toggleTag(name) {
  const cur = [...(prefs().tagFilter || [])];
  const next = cur.includes(name) ? cur.filter((x) => x !== name) : [...cur, name];
  savePrefs({ tagFilter: next });
  applyFilter();
}

function updateSortUi() {
  const sel = $('#lib-sort');
  if (sel) sel.value = prefs().sortBy || 'created';
  const dir = $('#lib-sort-dir');
  if (dir) {
    const asc = prefs().sortDir === 'asc';
    dir.textContent = asc ? '↑' : '↓';
    dir.setAttribute('aria-label', t(asc ? 'filter.asc' : 'filter.desc'));
  }
}

function renderEmpty() {
  const empty = $('#empty');
  const grid = $('#grid');
  const shelf = $('#shelf');
  if (!empty) return;
  const none = !filtered.length;
  empty.hidden = !none;
  if (none) {
    empty.querySelector('.empty-title').textContent = t(comics.length ? 'library.emptyTitleFiltered' : 'library.emptyTitle');
    empty.querySelector('.empty-text').innerHTML = esc(t(comics.length ? 'library.emptyTextFiltered' : 'library.emptyText'));
    const demoBtn = $('#btn-demo');
    if (demoBtn) demoBtn.hidden = !!comics.length;
  }
  if (grid) grid.hidden = none || view !== 'grid';
  if (shelf) shelf.hidden = none || view !== 'shelf';
  const head = $('.lib-head');
  if (head) head.hidden = none;
}

function renderBooks() {
  revokeCovers();
  const grid = $('#grid');
  const shelf = $('#shelf');
  if (!grid || !shelf) return;

  grid.innerHTML = filtered.map((c, i) => {
    const progress = c.progress || 0;
    const vol = c.serial ? String(c.serial) : null;
    const tags = (c.tags || []).slice(0, 2);
    const shown = bookTitle(c, i);
    return `
      <article class="book ${progress > 0.001 ? 'has-progress' : ''}" data-id="${c.id}" tabindex="0" style="--d:${Math.min(i, 12) * 26}ms">
        <div class="book-cover">
          ${c.cover ? `<img src="${coverURL(c.cover)}" alt="${esc(shown)}" loading="lazy" />` : ''}
          ${vol ? `<span class="vol">VOL ${esc(vol)}</span>` : ''}
          ${progress > 0.001 ? `<span class="book-progress"><i style="width:${Math.min(100, progress * 100)}%"></i></span>` : ''}
          <button class="book-read" data-read="${c.id}" type="button">
            <svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
            ${progress > 0.001 ? t('library.continue') : t('library.read')}
          </button>
        </div>
        <div class="book-meta">
          <h3 title="${esc(shown)}">${esc(shown)}</h3>
          <p class="author">${esc(c.author || t('common.anonymous'))}${c.pageCount ? ` · ${tf('common.pages', { n: c.pageCount })}` : ''}</p>
          ${tags.length ? `<div class="tags">${tags.map((tag, idx) => `<span class="tag ${idx ? 'neutral' : ''}">${esc(tag)}</span>`).join('')}</div>` : ''}
        </div>
      </article>`;
  }).join('') + (($('#search')?.value || '').trim() ? '' : `
    <button class="book-add" type="button" data-add style="--d:${Math.min(filtered.length, 12) * 26}ms">
      <svg viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      <b>${esc(t('library.addTitle'))}</b>
      <i>${esc(t('library.addHint'))}</i>
    </button>`);

  shelf.innerHTML = filtered.map((c, i) => {
    const h = 236 + ((c.pageCount || 0) % 6) * 16;
    const w = 48 + ((c.pageCount || 0) % 4) * 6;
    const progress = clamp((c.progress || 0) * 100, 0, 100);
    const shown = bookTitle(c, i);
    return `
      <button class="spine" data-id="${c.id}" title="${esc(shown)}" type="button"
        style="--h:${h}px;--w:${w}px;animation-delay:${Math.min(i, 12) * 22}ms">
        ${c.cover ? `<span class="spine-img" style="background-image:url('${coverURL(c.cover)}')"></span>` : ''}
        <span class="spine-shade"></span>
        <span class="spine-title">${esc(shown)}</span>
        <span class="spine-vol">${esc(c.serial || String(i + 1).padStart(2, '0'))}</span>
        <span class="spine-prog" style="height:${progress}%"></span>
      </button>`;
  }).join('');
}

function renderContinue() {
  const wrap = $('#continue-wrap');
  const row = $('#continue-row');
  if (!wrap || !row) return;
  const list = comics
    .filter((c) => c.readAt && (c.progress || 0) < 0.995 && c.pageCount)
    .sort((a, b) => b.readAt - a.readAt)
    .slice(0, continueLimit);
  wrap.hidden = !list.length;
  if (!list.length) { row.innerHTML = ''; return; }
  $('#hero-note').textContent = tf('library.heroNote', { n: list.length });
  row.innerHTML = list.map((c) => {
    const raw = c.progress || ((c.lastPage || 0) + 1) / (c.pageCount || 1);
    const pct = Math.round(clamp(raw, 0, 1) * 100);
    return `
      <button class="cont-card" data-open="${c.id}" type="button">
        ${c.cover ? `<img src="${coverURL(c.cover)}" alt="" />` : ''}
        <span class="cont-txt">
          <b>${esc(bookTitle(c))}</b>
          <i>${esc(tf('library.continueMeta', { p: (c.lastPage || 0) + 1, r: pct }))}</i>
          <span class="cont-bar"><span class="cont-fill" style="width:${pct}%"></span></span>
        </span>
        <span class="cont-go">
          <svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
        </span>
      </button>`;
  }).join('');
}

async function renderSettingsData() {
  const u = await usage();
  const sizeEl = $('#data-size');
  if (sizeEl) sizeEl.textContent = fmtBytes(u.bytes);
  const booksEl = $('#data-books');
  if (booksEl) booksEl.textContent = fmtNum(u.books);
  const pagesEl = $('#data-pages');
  if (pagesEl) pagesEl.textContent = fmtNum(u.pages);
}

/* ---------- 导入 ---------- */
export async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  const zips = files.filter((f) => /\.(zip|cbz)$/i.test(f.name));
  const images = files.filter((f) => /^image\//.test(f.type));
  if (!zips.length && !images.length) {
    toast(t('import.pick'));
    return;
  }
  try {
    for (const z of zips) {
      await importZipBlob(z, { name: cleanTitle(z.name) });
    }
    if (images.length) {
      await importImageSet(images);
    }
    await refresh();
  } catch (err) {
    busyEnd();
    toast(err.message || t('import.fail'), 4000);
  }
}

export async function importZipBlob(blob, meta = {}) {
  const title = meta.title || cleanTitle(meta.name || t('import.untitled'));
  busyStart(t('import.unzip'), title);
  const { images } = await readZipImages(blob, (done, total, name) => {
    busyProgress((done / Math.max(total, 1)) * 55, `${done} / ${total} · ${name}`);
  });
  busyProgress(56, tf('import.unzipNote', { n: images.length }));

  const id = (crypto.randomUUID && crypto.randomUUID()) || `c_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const cover = await makeCover(images[0].blob);

  let bytes = 0;
  for (let i = 0; i < images.length; i++) {
    await putPage(id, i, images[i].blob);
    bytes += images[i].size || 0;
    if (i % 8 === 0 || i === images.length - 1) {
      busyProgress(56 + ((i + 1) / images.length) * 42, tf('import.write', { i: i + 1, n: images.length }));
    }
  }

  const now = Date.now();
  const comic = {
    id,
    title,
    author: meta.author || '',
    tags: meta.tags || [],
    serial: meta.serial || '',
    desc: meta.desc || '',
    cover,
    pageCount: images.length,
    bytes,
    createdAt: now,
    updatedAt: now,
    readAt: 0,
    lastPage: 0,
    progress: 0,
    mode: prefs().mode || 'ltr',
    fit: prefs().fit || 'contain',
  };
  await putComic(comic);
  busyProgress(100, t('import.done'));
  setTimeout(busyEnd, 220);
  toast(tf('import.added', { t: title, n: images.length }));
  return comic;
}

async function importImageSet(files) {
  files.sort((a, b) => naturalCompare(a.name, b.name));
  const title = cleanTitle(files[0].name).replace(/\s*\d+$/, '') || t('import.untitled');
  busyStart(t('import.images'), tf('common.pages', { n: files.length }));
  const id = (crypto.randomUUID && crypto.randomUUID()) || `c_${Date.now()}`;
  const cover = await makeCover(files[0]);
  let bytes = 0;
  for (let i = 0; i < files.length; i++) {
    await putPage(id, i, files[i]);
    bytes += files[i].size;
    if (i % 6 === 0) busyProgress(((i + 1) / files.length) * 96, `${i + 1} / ${files.length}`);
  }
  const now = Date.now();
  await putComic({
    id, title, author: '', tags: [], serial: '', desc: '', cover,
    pageCount: files.length, bytes, createdAt: now, updatedAt: now,
    readAt: 0, lastPage: 0, progress: 0, mode: prefs().mode, fit: prefs().fit,
  });
  busyEnd();
  toast(tf('import.added', { t: title, n: files.length }));
}

export async function importDemo() {
  try {
    busyStart(t('import.demo'), t('import.demoNote'));
    const list = await demoComics();
    for (let i = 0; i < list.length; i++) {
      busyProgress((i / list.length) * 100, list[i].meta.title);
      await importZipBlob(list[i].blob, { name: list[i].meta.title, ...list[i].meta });
    }
    await refresh();
    toast(t('import.demoDone'));
  } catch (e) {
    busyEnd();
    toast(e.message || t('import.demoFail'));
  }
}

/* ---------- 详情 ---------- */
export async function openDetail(id) {
  const c = await getComic(id);
  if (!c) return;
  currentDetailId = id;
  if (detailCoverURL) { URL.revokeObjectURL(detailCoverURL); detailCoverURL = null; }
  if (c.cover) detailCoverURL = URL.createObjectURL(c.cover);

  const sheet = $('#sheet');
  const scrim = $('#scrim');
  scrim.hidden = false;
  sheet.hidden = false;
  renderDetail(c);
  requestAnimationFrame(() => sheet.classList.add('is-open'));
}

export function isDetailOpen() {
  const sheet = $('#sheet');
  return !!(sheet && !sheet.hidden && currentDetailId);
}

export function closeDetail() {
  const sheet = $('#sheet');
  const scrim = $('#scrim');
  sheet.classList.remove('is-open');
  setTimeout(() => {
    sheet.hidden = true;
    scrim.hidden = true;
    if (detailCoverURL) { URL.revokeObjectURL(detailCoverURL); detailCoverURL = null; }
  }, 300);
  currentDetailId = null;
}

function renderDetail(c) {
  const pct = Math.round((c.progress || 0) * 100);
  const tags = (c.tags || []).map((tag) => `<span class="tag">${esc(tag)}</span>`).join('');
  const shown = bookTitle(c);
  $('#sheet-body').innerHTML = `
    ${detailCoverURL ? `<img class="dt-cover" src="${detailCoverURL}" alt="${esc(shown)}" />` : ''}
    <p class="dt-kicker">${esc(tf('detail.vol', { n: c.serial || '—' }))}${c.publishedAt ? ` · ${esc(tf('detail.published', { d: c.publishedAt }))}` : ''} · ${fmtDate(c.createdAt)}</p>
    <h2 class="dt-title">${esc(shown)}</h2>
    <p class="dt-author">${esc(c.author || t('common.anonymous'))}</p>
    ${tags ? `<div class="dt-tags">${tags}</div>` : ''}
    <div class="dt-stats">
      <div><b>${c.pageCount || 0}</b><i>${esc(t('detail.pages'))}</i></div>
      <div><b>${pct}%</b><i>${esc(t('detail.readPct'))}</i></div>
      <div><b>${c.readAt ? (c.lastPage || 0) + 1 : '—'}</b><i>${esc(t('detail.lastPage'))}</i></div>
    </div>
    ${c.desc ? `<p class="dt-desc">${esc(c.desc)}</p>` : ''}
    <div class="dt-actions">
      <button class="btn accent" data-act="read">
        <svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
        ${esc(t((c.progress || 0) > 0.001 ? 'detail.continue' : 'detail.read'))}
      </button>
      <button class="btn" data-act="edit">${esc(t('detail.edit'))}</button>
    </div>
    <div class="dt-sub">${esc(t('detail.info'))}</div>
    <p class="hint">${fmtBytes(c.bytes)} · ${esc(tf('detail.importedAt', { d: fmtDate(c.createdAt) }))} · ${esc(tf('common.pages', { n: c.pageCount || 0 }))}</p>
    <div class="dt-sub">${esc(t('detail.danger'))}</div>
    <button class="btn danger" data-act="delete">${esc(t('detail.delete'))}</button>
  `;
}

function renderEdit(c) {
  editTags = [...(c.tags || [])];
  $('#sheet-body').innerHTML = `
    <p class="dt-kicker">${esc(t('edit.kicker'))}</p>
    <h2 class="dt-title">${esc(t('edit.title'))}</h2>
    <div class="form-grid" style="margin-top:18px">
      <div class="field album-fill">
        <label for="ed-album">${esc(t('edit.album'))}</label>
        <div class="album-row">
          <input id="ed-album" type="url" placeholder="${esc(t('edit.albumPh'))}" spellcheck="false" />
          <button class="btn sm" type="button" data-act="album-fill">${esc(t('edit.recognize'))}</button>
        </div>
        <div class="album-row file-row">
          <button class="btn sm" type="button" data-act="album-file">${esc(t('edit.albumFile'))}</button>
          <span class="album-file-name" id="ed-album-file-name">${esc(t('edit.noFile'))}</span>
          <input id="ed-album-file" type="file" accept=".htm,.html,text/html" hidden />
        </div>
        <p class="album-hint" id="ed-album-hint">${esc(t('edit.albumHint'))}</p>
      </div>
      <div class="field">
        <label for="ed-title">${esc(t('edit.bookTitle'))}</label>
        <input id="ed-title" type="text" value="${esc(c.title)}" maxlength="80" />
      </div>
      <div class="field-row gap">
        <div class="field">
          <label for="ed-author">${esc(t('edit.author'))}</label>
          <input id="ed-author" type="text" value="${esc(c.author || '')}" maxlength="40" />
        </div>
        <div class="field">
          <label for="ed-serial">${esc(t('edit.serial'))}</label>
          <input id="ed-serial" type="text" value="${esc(c.serial || '')}" placeholder="03" maxlength="16" />
        </div>
      </div>
      <div class="field">
        <label for="ed-pub">${esc(t('edit.published'))}</label>
        <input id="ed-pub" type="text" inputmode="numeric" maxlength="10" placeholder="YYYY-MM-DD" value="${esc(c.publishedAt || '')}" spellcheck="false" />
      </div>
      <div class="field">
        <label>${esc(t('edit.tags'))}</label>
        <div class="tag-editor" id="ed-tags">
          ${editTags.map((tag, i) => `<span class="tag-pill">${esc(tag)}<button type="button" data-tag-remove="${i}" aria-label="${esc(t('edit.remove'))}">×</button></span>`).join('')}
          <input id="ed-tag-input" type="text" placeholder="${esc(t('edit.tagPh'))}" maxlength="16" />
        </div>
      </div>
      <div class="field">
        <label for="ed-desc">${esc(t('edit.desc'))}</label>
        <textarea id="ed-desc" maxlength="500" placeholder="${esc(t('edit.descPh'))}">${esc(c.desc || '')}</textarea>
      </div>
    </div>
    <div class="dt-actions">
      <button class="btn accent" data-act="save">${esc(t('edit.save'))}</button>
      <button class="btn" data-act="cancel">${esc(t('edit.cancel'))}</button>
    </div>
  `;

  const input = $('#ed-tag-input');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      const val = input.value.trim().replace(/^#/, '');
      if (val && !editTags.includes(val) && editTags.length < 12) {
        editTags.push(val);
        input.value = '';
        renderTagPills();
      }
    } else if (e.key === 'Backspace' && !input.value && editTags.length) {
      editTags.pop();
      renderTagPills();
    }
  });
  $('#ed-tags').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tag-remove]');
    if (!btn) return;
    editTags.splice(Number(btn.dataset.tagRemove), 1);
    renderTagPills();
  });
  setTimeout(() => $('#ed-title')?.focus(), 60);

  // 网页文件：选择或拖进来都能识别
  const fileInput = $('#ed-album-file');
  fileInput?.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) fillAlbumFile(file);
    fileInput.value = '';
  });
  const albumBox = $('.album-fill');
  if (albumBox) {
    albumBox.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    albumBox.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const file = e.dataTransfer?.files && e.dataTransfer.files[0];
      if (file) fillAlbumFile(file);
    });
  }
  // 出版日期只允许 YYYY-MM-DD，年份最多 4 位，输入时自动补横线
  const pub = $('#ed-pub');
  if (pub) {
    pub.addEventListener('input', () => {
      const digits = pub.value.replace(/\D/g, '').slice(0, 8);
      let out = digits;
      if (digits.length > 4) out = `${digits.slice(0, 4)}-${digits.slice(4)}`;
      if (digits.length > 6) out = `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6)}`;
      pub.value = out;
    });
  }
}

function renderTagPills() {
  const wrap = $('#ed-tags');
  if (!wrap) return;
  const input = $('#ed-tag-input');
  wrap.querySelectorAll('.tag-pill').forEach((n) => n.remove());
  editTags.forEach((tag, i) => {
    const pill = document.createElement('span');
    pill.className = 'tag-pill';
    pill.innerHTML = `${esc(tag)}<button type="button" data-tag-remove="${i}" aria-label="${esc(t('edit.remove'))}">×</button>`;
    wrap.insertBefore(pill, input);
  });
}

function applyAlbumMeta(meta) {
  if (meta.title && $('#ed-title')) $('#ed-title').value = meta.title;
  if (meta.serial && $('#ed-serial')) $('#ed-serial').value = meta.serial;
  if (meta.author && $('#ed-author')) $('#ed-author').value = meta.author;
  if (meta.publishedAt && $('#ed-pub')) $('#ed-pub').value = meta.publishedAt;
  if (meta.tags && meta.tags.length) {
    meta.tags.forEach((tag) => {
      if (tag && !editTags.includes(tag) && editTags.length < 12) editTags.push(tag);
    });
    renderTagPills();
  }
}

function albumMetaLine(meta) {
  return tf('edit.albumOk', {
    title: meta.title || '—',
    author: meta.author || '—',
    n: meta.tags.length,
    date: meta.publishedAt || '—',
  });
}

async function fillAlbumMeta() {
  const input = $('#ed-album');
  const hint = $('#ed-album-hint');
  const btn = document.querySelector('[data-act="album-fill"]');
  const url = input ? input.value.trim() : '';
  if (!url) {
    toast(t('edit.needUrl'));
    input?.focus();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = t('edit.recognizing'); }
  if (hint) { hint.classList.remove('is-error'); hint.textContent = t('edit.reading'); }
  try {
    const meta = await fetchAlbumMeta(url);
    applyAlbumMeta(meta);
    if (hint) hint.textContent = albumMetaLine(meta);
    toast(t('edit.albumDone'));
  } catch (err) {
    if (hint) { hint.classList.add('is-error'); hint.textContent = tf('edit.albumFail', { msg: err.message }); }
    toast(err.message, 4200);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('edit.recognize'); }
  }
}

/* 本地网页文件：完全不联网，直接读另存下来的相册页 */
async function fillAlbumFile(file) {
  const hint = $('#ed-album-hint');
  const nameEl = $('#ed-album-file-name');
  if (nameEl) nameEl.textContent = file.name;
  if (hint) { hint.classList.remove('is-error'); hint.textContent = t('edit.fileParsing'); }
  try {
    const meta = await parseAlbumFile(file);
    applyAlbumMeta(meta);
    if (hint) hint.textContent = albumMetaLine(meta);
    toast(t('edit.albumDone'));
  } catch (err) {
    if (hint) { hint.classList.add('is-error'); hint.textContent = tf('edit.fileFail', { msg: err.message }); }
    toast(err.message, 4200);
  }
}

async function saveDetail(id) {
  const c = await getComic(id);
  if (!c) return;
  const title = $('#ed-title')?.value.trim() || c.title;
  const author = $('#ed-author')?.value.trim() || '';
  const serial = $('#ed-serial')?.value.trim() || '';
  const publishedAt = $('#ed-pub')?.value.trim() || '';
  const desc = $('#ed-desc')?.value.trim() || '';
  if (publishedAt) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(publishedAt)) {
      toast(t('edit.dateFormat'));
      return;
    }
    const [, mm, dd] = publishedAt.split('-').map(Number);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) {
      toast(t('edit.dateInvalid'));
      return;
    }
  }
  Object.assign(c, { title, author, serial, publishedAt, desc, tags: [...editTags], updatedAt: Date.now() });
  await putComic(c);
  await refresh();
  toast(t('edit.saved'));
  const fresh = await getComic(id);
  if (fresh) renderDetail(fresh);
}

async function removeComic(id) {
  const c = await getComic(id);
  if (!c) return;
  if (!window.confirm(tf('detail.deleteConfirm', { t: c.title }))) return;
  await deleteComic(id);
  const p = prefs();
  const tombstones = [...(p.tombstones || []).filter((tm) => Date.now() - tm.updatedAt < 90 * 864e5), { id, updatedAt: Date.now() }];
  await savePrefs({ tombstones });
  closeDetail();
  await refresh();
  window.dispatchEvent(new CustomEvent('manbox:comic-deleted', { detail: { id } }));
  toast(t('detail.deleted'));
}

/* ---------- 事件 ---------- */
function bindSheet() {
  const sheet = $('#sheet');
  $('#sheet-close').addEventListener('click', closeDetail);
  $('#scrim').addEventListener('click', closeDetail);

  sheet.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = currentDetailId;
    if (!id) return;
    if (act === 'read') {
      const c = await getComic(id);
      closeDetail();
      openReader(id, c?.lastPage || 0);
    } else if (act === 'edit') {
      const c = await getComic(id);
      if (c) renderEdit(c);
    } else if (act === 'album-fill') {
      await fillAlbumMeta();
    } else if (act === 'album-file') {
      $('#ed-album-file')?.click();
    } else if (act === 'cancel') {
      const c = await getComic(id);
      if (c) renderDetail(c);
    } else if (act === 'save') {
      await saveDetail(id);
    } else if (act === 'delete') {
      await removeComic(id);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && currentDetailId && !isReaderOpen()) closeDetail();
  });
}

function bindBooks() {
  const onOpen = (e) => {
    const addBtn = e.target.closest('[data-add]');
    if (addBtn) {
      e.stopPropagation();
      $('#file-input').click();
      return;
    }
    const readBtn = e.target.closest('[data-read]');
    if (readBtn) {
      e.stopPropagation();
      const id = readBtn.dataset.read;
      getComic(id).then((c) => openReader(id, c?.lastPage || 0));
      return;
    }
    const book = e.target.closest('[data-id]');
    const cont = e.target.closest('[data-open]');
    if (cont) {
      openReader(cont.dataset.open);
      return;
    }
    if (book && !e.target.closest('[data-read]')) openDetail(book.dataset.id);
  };
  $('#grid').addEventListener('click', onOpen);
  $('#shelf').addEventListener('click', onOpen);
  $('#continue-row').addEventListener('click', onOpen);

  $('#grid').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const book = e.target.closest('[data-id]');
    if (!book) return;
    e.preventDefault();
    openDetail(book.dataset.id);
  });
}

function bindToolbar() {
  const triggerImport = () => $('#file-input').click();
  $('#nav-import').addEventListener('click', triggerImport);
  $('#btn-import').addEventListener('click', triggerImport);
  $('#btn-empty-import')?.addEventListener('click', triggerImport);
  $('#tab-import')?.addEventListener('click', triggerImport);

  $('#file-input').addEventListener('change', (e) => {
    const files = e.target.files;
    if (files && files.length) importFiles(files);
    e.target.value = '';
  });

  $('#search').addEventListener('input', debounce(() => applyFilter(), 140));

  $('#lib-sort')?.addEventListener('change', (e) => {
    savePrefs({ sortBy: e.target.value });
    applyFilter();
  });
  $('#lib-sort-dir')?.addEventListener('click', () => {
    savePrefs({ sortDir: prefs().sortDir === 'asc' ? 'desc' : 'asc' });
    applyFilter();
  });
  $('#tag-trigger')?.addEventListener('click', () => {
    const pop = $('#tag-pop');
    openTagPop(!!(pop && pop.hidden));
  });
  $('#tag-list')?.addEventListener('click', (e) => {
    const row = e.target.closest('.tag-opt');
    if (!row) return;
    toggleTag(row.dataset.tag);
  });
  $('#tag-list')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const row = e.target.closest('.tag-opt');
    if (!row) return;
    e.preventDefault();
    toggleTag(row.dataset.tag);
  });
  $('#tag-clear')?.addEventListener('click', () => {
    savePrefs({ tagFilter: [] });
    applyFilter();
  });
  document.addEventListener('pointerdown', (e) => {
    const pop = $('#tag-pop');
    if (!pop || pop.hidden) return;
    if (!e.target.closest('#tag-picker')) closeTagPop();
  });
  document.addEventListener('keydown', (e) => {
    const pop = $('#tag-pop');
    if (e.key === 'Escape' && pop && !pop.hidden) closeTagPop();
  });

  $('#view-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view]');
    if (!btn) return;
    view = btn.dataset.view;
    setSelector($('#view-seg'), view);
    $('#grid').hidden = view !== 'grid' || !filtered.length;
    $('#shelf').hidden = view !== 'shelf' || !filtered.length;
    try { localStorage.setItem('manbox:view', view); } catch (err) { /* 忽略 */ }
  });

  $('#btn-demo')?.addEventListener('click', importDemo);

  // 拖拽导入
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    dragDepth++;
    document.body.classList.add('is-dragging');
  });
  window.addEventListener('dragover', (e) => {
    if (Array.from(e.dataTransfer?.types || []).includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) document.body.classList.remove('is-dragging');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('is-dragging');
    if (e.dataTransfer?.files?.length) importFiles(e.dataTransfer.files);
  });

  window.addEventListener('manbox:reader-detail', (e) => {
    if (e.detail?.id) openDetail(e.detail.id);
  });
}

export async function initLibrary() {
  try { view = localStorage.getItem('manbox:view') || 'grid'; } catch (e) { view = 'grid'; }
  setSelector($('#view-seg'), view);
  $('#grid').hidden = view !== 'grid';
  $('#shelf').hidden = view !== 'shelf';

  bindToolbar();
  bindBooks();
  bindSheet();
  await refresh();
  if (!comics.length) {
    $('#empty').hidden = false;
  }

  // 切换语言：静态文案由 applyI18n 负责，这里补动态部分
  window.addEventListener('manbox:lang', async () => {
    applyFilter();
    renderNavCount();
    renderSettingsData();
    if (!currentDetailId || $('#ed-title')) return;
    const c = await getComic(currentDetailId).catch(() => null);
    if (c && currentDetailId) renderDetail(c);
  });
}
