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
import { fetchAlbumMeta } from './album.js';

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
  return c.title || '未命名';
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
      ? `共 ${comics.length} 本 · ${fmtNum(pages)} 页 · 已读 ${pages ? Math.round((read / pages) * 100) : 0}%`
      : '还没有漫画，导入一个 ZIP 开始';
  }
  const note = $('#shelf-note');
  if (note) note.textContent = `${filtered.length} 本`;
}

function applyFilter() {
  const q = ($('#search')?.value || '').trim().toLowerCase();
  const picked = (prefs().tagFilter || []).filter(Boolean);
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
  renderTagFilter();
  updateSortUi();
}

/* 标签筛选条：按使用次数取前几个，选中的一定保留 */
function renderTagFilter() {
  const box = $('#tag-filter');
  if (!box) return;
  const counts = new Map();
  comics.forEach((c) => (c.tags || []).forEach((t) => {
    const name = String(t || '').trim();
    if (name) counts.set(name, (counts.get(name) || 0) + 1);
  }));
  const selected = new Set(prefs().tagFilter || []);
  const tags = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]))
    .slice(0, 14)
    .map(([t]) => t);
  selected.forEach((t) => { if (!tags.includes(t)) tags.push(t); });
  box.hidden = !tags.length;
  box.innerHTML = `<button class="tag-chip ${selected.size ? '' : 'is-on'}" data-tag="" type="button">全部</button>`
    + tags.map((t) => `<button class="tag-chip ${selected.has(t) ? 'is-on' : ''}" data-tag="${esc(t)}" type="button">${esc(t)}</button>`).join('');
}

function updateSortUi() {
  const sel = $('#lib-sort');
  if (sel) sel.value = prefs().sortBy || 'created';
  const dir = $('#lib-sort-dir');
  if (dir) {
    const asc = prefs().sortDir === 'asc';
    dir.textContent = asc ? '↑' : '↓';
    dir.setAttribute('aria-label', asc ? '当前升序，点按切换为降序' : '当前降序，点按切换为升序');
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
    empty.querySelector('.empty-title').textContent = comics.length ? '没有找到匹配的书' : '书架还是空的';
    empty.querySelector('.empty-text').innerHTML = comics.length
      ? '换个关键词试试，或者清空搜索框。'
      : '把 .zip 漫画拖到窗口里，或者点「导入」。扫描版、汉化组打包、文件夹压缩包都可以。';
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
            ${progress > 0.001 ? '继续' : '阅读'}
          </button>
        </div>
        <div class="book-meta">
          <h3 title="${esc(shown)}">${esc(shown)}</h3>
          <p class="author">${esc(c.author || '佚名')}${c.pageCount ? ` · ${c.pageCount} 页` : ''}</p>
          ${tags.length ? `<div class="tags">${tags.map((t, idx) => `<span class="tag ${idx ? 'neutral' : ''}">${esc(t)}</span>`).join('')}</div>` : ''}
        </div>
      </article>`;
  }).join('') + (($('#search')?.value || '').trim() ? '' : `
    <button class="book-add" type="button" data-add style="--d:${Math.min(filtered.length, 12) * 26}ms">
      <svg viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      <b>导入 ZIP</b>
      <i>也可以直接拖进来</i>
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
  $('#hero-note').textContent = `${list.length} 本在等`;
  row.innerHTML = list.map((c) => {
    const raw = c.progress || ((c.lastPage || 0) + 1) / (c.pageCount || 1);
    const pct = Math.round(clamp(raw, 0, 1) * 100);
    return `
      <button class="cont-card" data-open="${c.id}" type="button">
        ${c.cover ? `<img src="${coverURL(c.cover)}" alt="" />` : ''}
        <span class="cont-txt">
          <b>${esc(bookTitle(c))}</b>
          <i>第 ${(c.lastPage || 0) + 1} 页 · ${pct}%</i>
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
    toast('请选择 .zip / .cbz 漫画，或图片文件');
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
    toast(err.message || '导入失败', 4000);
  }
}

export async function importZipBlob(blob, meta = {}) {
  const title = meta.title || cleanTitle(meta.name || '未命名漫画');
  busyStart('正在解包', title);
  const { images } = await readZipImages(blob, (done, total, name) => {
    busyProgress((done / Math.max(total, 1)) * 55, `${done} / ${total} · ${name}`);
  });
  busyProgress(56, `共 ${images.length} 页，正在放入书架…`);

  const id = (crypto.randomUUID && crypto.randomUUID()) || `c_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  const cover = await makeCover(images[0].blob);

  let bytes = 0;
  for (let i = 0; i < images.length; i++) {
    await putPage(id, i, images[i].blob);
    bytes += images[i].size || 0;
    if (i % 8 === 0 || i === images.length - 1) {
      busyProgress(56 + ((i + 1) / images.length) * 42, `写入第 ${i + 1} / ${images.length} 页`);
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
  busyProgress(100, '完成');
  setTimeout(busyEnd, 220);
  toast(`《${title}》已上架 · ${images.length} 页`);
  return comic;
}

async function importImageSet(files) {
  files.sort((a, b) => naturalCompare(a.name, b.name));
  const title = cleanTitle(files[0].name).replace(/\s*\d+$/, '') || '未命名漫画';
  busyStart('正在导入图片', `${files.length} 张`);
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
  toast(`《${title}》已上架 · ${files.length} 页`);
}

export async function importDemo() {
  try {
    busyStart('正在画样书', '生成两本示例漫画…');
    const list = await demoComics();
    for (let i = 0; i < list.length; i++) {
      busyProgress((i / list.length) * 100, list[i].meta.title);
      await importZipBlob(list[i].blob, { name: list[i].meta.title, ...list[i].meta });
    }
    await refresh();
    toast('两本样书已上架，试试「译」按钮');
  } catch (e) {
    busyEnd();
    toast(e.message || '样书生成失败');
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
  const tags = (c.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
  const shown = bookTitle(c);
  $('#sheet-body').innerHTML = `
    ${detailCoverURL ? `<img class="dt-cover" src="${detailCoverURL}" alt="${esc(shown)}" />` : ''}
    <p class="dt-kicker">VOL ${esc(c.serial || '—')}${c.publishedAt ? ` · 出版 ${esc(c.publishedAt)}` : ''} · ${fmtDate(c.createdAt)}</p>
    <h2 class="dt-title">${esc(shown)}</h2>
    <p class="dt-author">${esc(c.author || '佚名')}</p>
    ${tags ? `<div class="dt-tags">${tags}</div>` : ''}
    <div class="dt-stats">
      <div><b>${c.pageCount || 0}</b><i>页数</i></div>
      <div><b>${pct}%</b><i>已读</i></div>
      <div><b>${c.readAt ? (c.lastPage || 0) + 1 : '—'}</b><i>上次页码</i></div>
    </div>
    ${c.desc ? `<p class="dt-desc">${esc(c.desc)}</p>` : ''}
    <div class="dt-actions">
      <button class="btn accent" data-act="read">
        <svg viewBox="0 0 24 24" fill="none"><path d="M8 5.5v13l10-6.5z" fill="currentColor"/></svg>
        ${(c.progress || 0) > 0.001 ? '继续阅读' : '开始阅读'}
      </button>
      <button class="btn" data-act="edit">编辑信息</button>
    </div>
    <div class="dt-sub">书籍信息</div>
    <p class="hint">${fmtBytes(c.bytes)} · 导入于 ${fmtDate(c.createdAt)} · ${c.pageCount || 0} 页</p>
    <div class="dt-sub">危险操作</div>
    <button class="btn danger" data-act="delete">从书架删除这本书</button>
  `;
}

function renderEdit(c) {
  editTags = [...(c.tags || [])];
  $('#sheet-body').innerHTML = `
    <p class="dt-kicker">EDIT · 编辑元数据</p>
    <h2 class="dt-title">编辑信息</h2>
    <div class="form-grid" style="margin-top:18px">
      <div class="field album-fill">
        <label for="ed-album">一键填写信息</label>
        <div class="album-row">
          <input id="ed-album" type="url" placeholder="粘贴 18comic 相册链接" spellcheck="false" />
          <button class="btn sm" type="button" data-act="album-fill">识别</button>
        </div>
        <p class="album-hint" id="ed-album-hint">粘贴 18comic 相册链接，自动填作者、标签、出版日期和序列号。</p>
      </div>
      <div class="field">
        <label for="ed-title">书名</label>
        <input id="ed-title" type="text" value="${esc(c.title)}" maxlength="80" />
      </div>
      <div class="field-row gap">
        <div class="field">
          <label for="ed-author">作者</label>
          <input id="ed-author" type="text" value="${esc(c.author || '')}" maxlength="40" />
        </div>
        <div class="field">
          <label for="ed-serial">序列号 / 卷</label>
          <input id="ed-serial" type="text" value="${esc(c.serial || '')}" placeholder="03" maxlength="16" />
        </div>
      </div>
      <div class="field">
        <label for="ed-pub">出版日期</label>
        <input id="ed-pub" type="text" inputmode="numeric" maxlength="10" placeholder="YYYY-MM-DD" value="${esc(c.publishedAt || '')}" spellcheck="false" />
      </div>
      <div class="field">
        <label>标签</label>
        <div class="tag-editor" id="ed-tags">
          ${editTags.map((t, i) => `<span class="tag-pill">${esc(t)}<button type="button" data-tag-remove="${i}" aria-label="移除">×</button></span>`).join('')}
          <input id="ed-tag-input" type="text" placeholder="输入后回车添加" maxlength="16" />
        </div>
      </div>
      <div class="field">
        <label for="ed-desc">简介</label>
        <textarea id="ed-desc" maxlength="500" placeholder="写点什么，比如读这本书时的心情">${esc(c.desc || '')}</textarea>
      </div>
    </div>
    <div class="dt-actions">
      <button class="btn accent" data-act="save">保存</button>
      <button class="btn" data-act="cancel">取消</button>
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
  editTags.forEach((t, i) => {
    const pill = document.createElement('span');
    pill.className = 'tag-pill';
    pill.innerHTML = `${esc(t)}<button type="button" data-tag-remove="${i}" aria-label="移除">×</button>`;
    wrap.insertBefore(pill, input);
  });
}

async function fillAlbumMeta() {
  const input = $('#ed-album');
  const hint = $('#ed-album-hint');
  const btn = document.querySelector('[data-act="album-fill"]');
  const url = input ? input.value.trim() : '';
  if (!url) {
    toast('先粘贴 18comic 相册链接');
    input?.focus();
    return;
  }
  if (btn) { btn.disabled = true; btn.textContent = '识别中…'; }
  if (hint) { hint.classList.remove('is-error'); hint.textContent = '正在读取相册页……'; }
  try {
    const meta = await fetchAlbumMeta(url);
    if (meta.title && $('#ed-title')) $('#ed-title').value = meta.title;
    if (meta.serial && $('#ed-serial')) $('#ed-serial').value = meta.serial;
    if (meta.author && $('#ed-author')) $('#ed-author').value = meta.author;
    if (meta.publishedAt && $('#ed-pub')) $('#ed-pub').value = meta.publishedAt;
    if (meta.tags.length) {
      meta.tags.forEach((t) => {
        if (t && !editTags.includes(t) && editTags.length < 12) editTags.push(t);
      });
      renderTagPills();
    }
    if (hint) {
      hint.textContent = `已识别：${meta.title || '—'} · 作者 ${meta.author || '—'} · 标签 ${meta.tags.length} 个 · 出版 ${meta.publishedAt || '—'}`;
    }
    toast('信息已填入，确认后点保存');
  } catch (err) {
    if (hint) { hint.classList.add('is-error'); hint.textContent = `识别失败：${err.message}`; }
    toast(err.message, 4200);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '识别'; }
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
      toast('出版日期写成 2022-11-05 这种格式');
      return;
    }
    const [, mm, dd] = publishedAt.split('-').map(Number);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) {
      toast('出版日期不太对，检查一下月份和日期');
      return;
    }
  }
  Object.assign(c, { title, author, serial, publishedAt, desc, tags: [...editTags], updatedAt: Date.now() });
  await putComic(c);
  await refresh();
  toast('已保存');
  const fresh = await getComic(id);
  if (fresh) renderDetail(fresh);
}

async function removeComic(id) {
  const c = await getComic(id);
  if (!c) return;
  if (!window.confirm(`确定把《${c.title}》从书架删除吗？本机图片会被清除。`)) return;
  await deleteComic(id);
  const p = prefs();
  const tombstones = [...(p.tombstones || []).filter((t) => Date.now() - t.updatedAt < 90 * 864e5), { id, updatedAt: Date.now() }];
  await savePrefs({ tombstones });
  closeDetail();
  await refresh();
  window.dispatchEvent(new CustomEvent('manbox:comic-deleted', { detail: { id } }));
  toast('已删除');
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
  $('#tag-filter')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-tag]');
    if (!btn) return;
    const tag = btn.dataset.tag || '';
    const cur = [...(prefs().tagFilter || [])];
    if (!tag) savePrefs({ tagFilter: [] });
    else if (cur.includes(tag)) savePrefs({ tagFilter: cur.filter((t) => t !== tag) });
    else savePrefs({ tagFilter: [...cur, tag] });
    applyFilter();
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
}
