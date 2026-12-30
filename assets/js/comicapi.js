/* Comic：连接自建 Comic API（多图源搜索 / 阅读 / 书库 / 收藏 / 下载）。
   入口默认隐藏，设置页连点标题解锁后出现。 */
import { esc, toast, debounce, download } from './ui.js';
import { getKV, setKV } from './db.js';
import { netJSON, netRequest } from './net.js';
import { openViewer, closeViewer, remoteImage, remoteEmpty, remoteError } from './remote-ui.js';

const CFG_KEY = 'comicapi.cfg';

const S = {
  cfg: { base: '', password: '' },
  sources: [],
  source: '',
  tab: 'search',
  mode: 'keyword',
  sort: '',
  q: '',
  page: 1,
  category: '',
  discover: 'latest',
  loading: false,
  list: [],
  libraryCats: [],
  opened: false,
};

const shell = () => document.getElementById('comic-shell');

function base() {
  return String(S.cfg.base || '').replace(/\/+$/, '');
}
function authHeaders(extra = {}) {
  return S.cfg.password ? { Authorization: 'Bearer ' + S.cfg.password, ...extra } : { ...extra };
}
function apiPath(path) { return base() + path; }
function api(path, opts = {}) {
  return netJSON(apiPath(path), { ...opts, headers: authHeaders(opts.headers || {}) });
}
function coverSrc(source, url) {
  if (!url) return '';
  if (url.startsWith('/api/')) return base() + url;
  return base() + '/api/image/proxy?' + new URLSearchParams({ source, url }).toString();
}
function tagList(item) {
  return (item.tags || []).map((t) => (typeof t === 'string' ? t : (t.label || t.value || ''))).filter(Boolean);
}
function sourceName(id) {
  const hit = S.sources.find((s) => s.id === id);
  return hit ? hit.name : id;
}

/* ---------- 骨架 ---------- */
function renderShell() {
  const el = shell();
  if (!el) return;
  el.innerHTML = `
    <header class="remote-head">
      <div class="remote-head-txt">
        <h1>Comic</h1>
        <p class="sub" id="comic-status">未连接</p>
      </div>
      <div class="page-actions">
        <button class="btn sm" type="button" data-c="cfg">接口设置</button>
        <button class="btn sm" type="button" data-c="reload">刷新</button>
      </div>
    </header>
    <div class="remote-cfg" id="comic-cfg" hidden>
      <div class="remote-cfg-grid">
        <label><span>服务地址</span><input id="comic-base" type="url" spellcheck="false" placeholder="http://192.168.1.10:34587" /></label>
        <label><span>访问密码</span><input id="comic-pass" type="password" spellcheck="false" autocomplete="off" placeholder="站点未开鉴权可留空" /></label>
      </div>
      <div class="remote-cfg-actions">
        <button class="btn sm accent" type="button" data-c="save">保存</button>
        <button class="btn sm" type="button" data-c="test">测试连接</button>
        <span class="hint" id="comic-cfg-hint">填 Comic API 的部署地址；站点鉴权开启时再填密码。</span>
      </div>
    </div>
    <div class="remote-tabs" id="comic-tabs">
      <button type="button" data-tab="search" class="is-on">搜索</button>
      <button type="button" data-tab="discover">发现</button>
      <button type="button" data-tab="library">书库</button>
      <button type="button" data-tab="reading">继续阅读</button>
      <button type="button" data-tab="downloads">下载</button>
    </div>
    <div class="remote-toolbar" id="comic-toolbar"></div>
    <div class="remote-body" id="comic-body"></div>
    <div class="remote-pager" id="comic-pager" hidden>
      <button class="btn sm" type="button" data-c="prev">上一页</button>
      <span id="comic-page">1</span>
      <button class="btn sm" type="button" data-c="next">下一页</button>
    </div>
    <div class="remote-detail" id="comic-detail" hidden></div>`;
  bindShell();
  fillConfig();
}

function bindShell() {
  const el = shell();
  el.addEventListener('click', async (e) => {
    const cfgBtn = e.target.closest('[data-c]');
    if (cfgBtn) {
      const act = cfgBtn.dataset.c;
      if (act === 'cfg') {
        const box = document.getElementById('comic-cfg');
        box.hidden = !box.hidden;
        if (!box.hidden) document.getElementById('comic-base').focus();
        return;
      }
      if (act === 'save') return saveConfig();
      if (act === 'test') return testConfig();
      if (act === 'reload') return reload(true);
      if (act === 'prev' && S.page > 1) { S.page -= 1; return loadList(); }
      if (act === 'next') { S.page += 1; return loadList(); }
    }
    const tab = e.target.closest('[data-tab]');
    if (tab) return switchTab(tab.dataset.tab);
    const card = e.target.closest('.remote-card[data-id]');
    if (card) return openDetail(card.dataset.source, card.dataset.id);
    const readRow = e.target.closest('[data-open-reading]');
    if (readRow) return openReading(readRow.dataset.source, readRow.dataset.id, readRow.dataset.chapter || '', Number(readRow.dataset.page) || 0);
    const dl = e.target.closest('[data-dl]');
    if (dl) return downloadAction(dl.dataset.dl, dl.dataset.id);
    const filter = e.target.closest('[data-cat]');
    if (filter) { S.category = filter.dataset.cat; return loadLibrary(); }
    const disc = e.target.closest('[data-disc]');
    if (disc) { S.discover = disc.dataset.disc; return loadDiscover(); }
    const empty = e.target.closest('[data-empty]');
    if (empty) return saveConfig(true);
  });
  el.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.id === 'comic-search-form') {
      S.q = document.getElementById('comic-q').value.trim();
      S.page = 1;
      loadList();
    }
  });
  el.addEventListener('change', (e) => {
    if (e.target.id === 'comic-source') { S.source = e.target.value; S.page = 1; syncSourceUi(); loadList(); }
    if (e.target.id === 'comic-mode') { S.mode = e.target.value; }
    if (e.target.id === 'comic-sort') { S.sort = e.target.value; }
    if (e.target.id === 'comic-disc-sort') { S.sort = e.target.value; }
  });
}

function fillConfig() {
  const b = document.getElementById('comic-base');
  const p = document.getElementById('comic-pass');
  if (b) b.value = S.cfg.base || '';
  if (p) p.value = S.cfg.password || '';
}

function status(text, bad = false) {
  const el = document.getElementById('comic-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', bad);
}

/* ---------- 配置 ---------- */
function readConfigInputs() {
  return {
    base: document.getElementById('comic-base').value.trim().replace(/\/+$/, ''),
    password: document.getElementById('comic-pass').value,
  };
}

async function saveConfig(forceTest = false) {
  const next = readConfigInputs();
  if (!/^https?:\/\//i.test(next.base)) {
    toast('请填写 http(s) 开头的服务地址');
    return;
  }
  S.cfg = next;
  await setKV(CFG_KEY, next);
  document.getElementById('comic-cfg').hidden = true;
  S.sources = [];
  S.source = '';
  await reload(forceTest);
}

async function testConfig() {
  const hint = document.getElementById('comic-cfg-hint');
  hint.textContent = '正在连接…';
  const old = S.cfg;
  S.cfg = readConfigInputs();
  try {
    const data = await api('/api/sources');
    const n = (data.sources || []).length;
    hint.textContent = `连接成功，服务端有 ${n} 个图源`;
  } catch (err) {
    hint.textContent = '连接失败：' + (err.message || err);
  } finally {
    if (!S.cfg.base) S.cfg = old;
  }
}

/* ---------- 加载 ---------- */
async function reload(showHint = false) {
  if (!S.cfg.base) {
    status('先填接口地址');
    document.getElementById('comic-cfg').hidden = false;
    renderBody(remoteEmpty('填好 Comic API 的服务地址后，这里会列出图源、搜索和阅读。'));
    return;
  }
  try {
    status('连接中…');
    const data = await api('/api/sources');
    S.sources = (data.sources || []).filter((s) => s.enabled !== false);
    if (!S.source || !S.sources.some((s) => s.id === S.source)) {
      S.source = S.sources[0] ? S.sources[0].id : '';
    }
    status(`已连接 · ${S.sources.length} 个图源`);
    S.opened = true;
    if (S.tab === 'search' && !S.q) {
      S.tab = 'discover';
      syncTabs();
    }
    renderToolbar();
    await loadList();
    if (showHint) toast('已刷新', 1400);
  } catch (err) {
    status('连接失败', true);
    renderBody(remoteError(err));
    if (showHint) document.getElementById('comic-cfg').hidden = false;
  }
}

function switchTab(tab) {
  S.tab = tab;
  S.page = 1;
  syncTabs();
  renderToolbar();
  loadList();
}

function syncTabs() {
  shell().querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('is-on', b.dataset.tab === S.tab));
}

function syncSourceUi() {
  const sel = document.getElementById('comic-source');
  if (sel && sel.value !== S.source) sel.value = S.source;
  renderToolbar();
}

function sourceOptions() {
  return S.sources.map((s) => `<option value="${esc(s.id)}"${s.id === S.source ? ' selected' : ''}>${esc(s.name)}</option>`).join('');
}

function currentSource() {
  return S.sources.find((s) => s.id === S.source) || null;
}

function renderToolbar() {
  const box = document.getElementById('comic-toolbar');
  if (!box) return;
  if (S.tab === 'library' || S.tab === 'reading' || S.tab === 'downloads') {
    if (S.tab === 'library' && S.libraryCats.length) {
      box.innerHTML = `<div class="remote-chips">
        <button type="button" class="remote-chip${S.category === '' ? ' is-on' : ''}" data-cat="">全部</button>
        ${S.libraryCats.map((c) => `<button type="button" class="remote-chip${S.category === c ? ' is-on' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('')}
      </div>`;
    } else {
      box.innerHTML = '';
    }
    return;
  }
  const src = currentSource();
  if (S.tab === 'search') {
    const sorts = (src && (S.mode === 'tag' ? src.tag_sorts : src.search_sorts)) || [];
    box.innerHTML = `
      <form class="remote-search" id="comic-search-form">
        <input id="comic-q" type="search" placeholder="搜索漫画" value="${esc(S.q)}" autocomplete="off" />
        <select id="comic-mode" aria-label="搜索方式">
          <option value="keyword"${S.mode === 'keyword' ? ' selected' : ''}>关键词</option>
          <option value="tag"${S.mode === 'tag' ? ' selected' : ''}>标签</option>
          <option value="author"${S.mode === 'author' ? ' selected' : ''}>作者</option>
        </select>
        <select id="comic-sort" aria-label="排序"${sorts.length ? '' : ' disabled'}>
          <option value="">默认排序</option>
          ${sorts.map((x) => `<option value="${esc(x.value)}"${S.sort === x.value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}
        </select>
        <select id="comic-source" aria-label="图源">
          <option value="">全部图源</option>${sourceOptions()}
        </select>
        <button class="btn sm accent" type="submit">搜索</button>
      </form>`;
    return;
  }
  const acts = [['latest', '最新'], ['category', '分类'], ['leaderboard', '榜单'], ['random', '随机']];
  const cats = (src && src.categories) || [];
  const isCategory = S.discover === 'category';
  box.innerHTML = `
    <div class="remote-chips">
      ${acts.map(([v, label]) => `<button type="button" class="remote-chip${S.discover === v ? ' is-on' : ''}" data-disc="${v}">${label}</button>`).join('')}
    </div>
    <div class="remote-search">
      <select id="comic-source" aria-label="图源">${sourceOptions()}</select>
      ${isCategory && cats.length ? `<select id="comic-cat" aria-label="分类">${cats.map((c) => `<option value="${esc(c.value || c.label)}">${esc(c.label)}</option>`).join('')}</select>` : ''}
      <select id="comic-disc-sort" aria-label="排序"${(src && src.latest_sorts && src.latest_sorts.length) ? '' : ' disabled'}>
        <option value="">默认排序</option>
        ${((src && src.latest_sorts) || []).map((x) => `<option value="${esc(x.value)}"${S.sort === x.value ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}
      </select>
      <button class="btn sm" type="button" data-c="reload">刷新</button>
    </div>`;
}

/* ---------- 列表 ---------- */
async function loadList() {
  if (!S.cfg.base || !S.opened) return;
  const body = document.getElementById('comic-body');
  if (!body) return;
  if (S.tab === 'downloads') return loadDownloads();
  if (S.tab === 'library') return loadLibrary();
  if (S.tab === 'reading') return loadReading();
  body.innerHTML = '<div class="remote-loading"><i></i></div>';
  const pager = document.getElementById('comic-pager');
  pager.hidden = true;
  try {
    let items = [];
    if (S.tab === 'search') {
      if (!S.q) { renderBody(remoteEmpty('输入关键词、标签或作者后搜索。')); return; }
      if (!S.source) {
        const data = await api('/api/search?' + new URLSearchParams({ keyword: S.q, page: S.page, mode: S.mode }));
        items = data.items || [];
      } else {
        const params = new URLSearchParams({ keyword: S.q, source: S.source, page: S.page, mode: S.mode });
        if (S.sort) params.set('sort', S.sort);
        if (S.category) params.set('category', S.category);
        const data = await api('/api/search?' + params.toString());
        items = data.items || [];
      }
    } else {
      if (!S.source) { renderBody(remoteEmpty('先选一个图源。')); return; }
      const params = new URLSearchParams({ page: S.page });
      if (S.sort) params.set('sort', S.sort);
      if (S.discover === 'category') {
        const sel = document.getElementById('comic-cat');
        if (sel) params.set('name', sel.value);
      }
      if (S.discover === 'leaderboard') params.set('mode', 'day');
      const data = await api(`/api/${encodeURIComponent(S.source)}/${S.discover}?` + params.toString());
      items = data.items || [];
    }
    S.list = items;
    renderCards(items);
    pager.hidden = !items.length;
    document.getElementById('comic-page').textContent = String(S.page);
  } catch (err) {
    renderBody(remoteError(err));
    pager.hidden = true;
  }
}

function renderCards(items, target = null) {
  const body = target || document.getElementById('comic-body');
  if (!body) return;
  if (!items.length) { body.innerHTML = remoteEmpty('没有结果。'); return; }
  body.innerHTML = `<div class="remote-grid">${items.map((item) => `
    <article class="remote-card" data-id="${esc(item.id)}" data-source="${esc(item.source || S.source)}" tabindex="0">
      <div class="remote-cover"><img alt="" /><span class="remote-badge">${esc(sourceName(item.source || S.source))}</span></div>
      <b>${esc(item.title || '未命名')}</b>
      <span>${esc(item.author || '')}</span>
    </article>`).join('')}</div>`;
  body.querySelectorAll('.remote-card').forEach((card, i) => {
    const item = items[i];
    remoteImage(card.querySelector('img'), coverSrc(item.source || S.source, item.cover), authHeaders(), `c:${item.source || S.source}:${item.id}`);
  });
}

function renderBody(html) {
  const body = document.getElementById('comic-body');
  if (body) body.innerHTML = html;
}

async function loadLibrary() {
  renderBody('<div class="remote-loading"><i></i></div>');
  try {
    const data = await api('/api/library');
    S.libraryCats = data.categories || [];
    renderToolbar();
    const items = (data.items || []).filter((x) => !S.category || (x.library_categories || []).includes(S.category));
    if (!items.length) { renderBody(remoteEmpty('书库是空的，先去搜索里收藏几本。')); return; }
    renderCards(items);
  } catch (err) { renderBody(remoteError(err)); }
}

async function loadReading() {
  renderBody('<div class="remote-loading"><i></i></div>');
  try {
    const data = await api('/api/reading');
    const items = data.items || [];
    if (!items.length) { renderBody(remoteEmpty('还没有阅读记录。')); return; }
    renderBody(`<div class="remote-rows">${items.map((item) => `
      <button class="remote-row" type="button" data-open-reading data-source="${esc(item.source)}" data-id="${esc(item.id)}" data-chapter="${esc(item.chapter_id || '')}" data-page="${Number(item.page) || 0}">
        <span class="remote-row-cover"><img alt="" /></span>
        <span class="remote-row-txt"><b>${esc(item.title || '未命名')}</b><i>${esc(item.chapter_name || '')} · 第 ${(Number(item.page) || 0) + 1} 页</i></span>
        <span class="remote-row-go">继续</span>
      </button>`).join('')}</div>`);
    const rows = document.querySelectorAll('#comic-body .remote-row');
    rows.forEach((row, i) => remoteImage(row.querySelector('img'), coverSrc(items[i].source, items[i].cover), authHeaders(), `c:${items[i].source}:${items[i].id}`));
  } catch (err) { renderBody(remoteError(err)); }
}

async function loadDownloads() {
  renderBody('<div class="remote-loading"><i></i></div>');
  try {
    const data = await api('/api/downloads');
    const tasks = data.tasks || [];
    if (!tasks.length) { renderBody(remoteEmpty('没有下载任务。在漫画详情里点「下载 PDF」。')); return; }
    renderBody(`<div class="remote-rows">${tasks.map((t) => {
      const done = t.status === 'completed';
      const failed = t.status === 'failed' || t.status === 'error';
      return `<div class="remote-row is-static">
        <span class="remote-row-txt"><b>${esc(t.title || t.comic_id)}</b><i>${esc(t.chapter || '')} · ${esc(t.status || '')} ${typeof t.progress === 'number' ? Math.round(t.progress) + '%' : ''} ${failed && t.error ? '· ' + esc(t.error) : ''}</i></span>
        <span class="remote-row-actions">
          ${done ? `<button class="btn sm" type="button" data-dl="open" data-id="${esc(t.id)}">保存</button>` : ''}
          ${failed ? `<button class="btn sm" type="button" data-dl="retry" data-id="${esc(t.id)}">重试</button>` : ''}
          ${!done && !failed ? `<button class="btn sm" type="button" data-dl="cancel" data-id="${esc(t.id)}">取消</button>` : ''}
          <button class="btn sm ghost" type="button" data-dl="delete" data-id="${esc(t.id)}">删除</button>
        </span>
      </div>`;
    }).join('')}</div>`);
    setTimeout(() => { if (S.tab === 'downloads') loadDownloads(); }, 4000);
  } catch (err) { renderBody(remoteError(err)); }
}

async function downloadAction(action, id) {
  try {
    if (action === 'open') {
      const res = await netRequest(`${base()}/api/downloads/${encodeURIComponent(id)}/file`, { headers: authHeaders() });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const blob = new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
      download(`comic-${id}.pdf`, blob);
      return;
    }
    if (action === 'delete') {
      await api(`/api/downloads/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } else {
      await api(`/api/downloads/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
    }
    loadDownloads();
  } catch (err) { toast(err.message || String(err)); }
}

/* ---------- 详情 ---------- */
async function openDetail(source, id) {
  if (!source || !id) return;
  const box = document.getElementById('comic-detail');
  box.hidden = false;
  box.innerHTML = '<div class="remote-loading"><i></i></div>';
  try {
    const [comic, progress] = await Promise.all([
      api(`/api/comic/${encodeURIComponent(source)}/${encodeURIComponent(id)}`),
      api(`/api/reading/${encodeURIComponent(source)}/${encodeURIComponent(id)}`).catch(() => null),
    ]);
    S.detail = { source, comic, progress };
    const chapters = comic.chapters || [];
    const readMap = (progress && progress.chapters) || {};
    const lastChapter = progress && progress.comic ? progress.comic.chapter_id : '';
    const isLib = await api(`/api/library`).then((d) => (d.items || []).some((b) => b.source === source && b.id === id)).catch(() => false);
    const canFavorite = source === 'jm' || source === 'bika';
    const fav = canFavorite ? await api(`/api/${source}/favorites/${encodeURIComponent(id)}`).then((d) => !!(d && (d.favorite || d.favorited))).catch(() => false) : false;
    box.innerHTML = `
      <div class="remote-detail-head">
        <button class="rv-icon" type="button" data-close-detail aria-label="关闭">✕</button>
        <div class="remote-detail-title"><b>${esc(comic.title || '未命名')}</b><span>${esc(comic.author || '')} · ${esc(sourceName(source))}</span></div>
      </div>
      <div class="remote-detail-body">
        <div class="remote-detail-top">
          <div class="remote-detail-cover"><img alt="" /></div>
          <div class="remote-detail-info">
            <p class="remote-detail-desc">${esc(comic.description || '没有简介。')}</p>
            <div class="remote-tags">${tagList(comic).slice(0, 12).map((x) => `<span>${esc(x)}</span>`).join('')}</div>
            <div class="remote-detail-actions">
              <button class="btn sm accent" type="button" data-act="read-first">开始阅读</button>
              ${lastChapter ? '<button class="btn sm" type="button" data-act="read-last">继续阅读</button>' : ''}
              <button class="btn sm" type="button" data-act="library">${isLib ? '移出书库' : '加入书库'}</button>
              ${canFavorite ? `<button class="btn sm" type="button" data-act="favorite">${fav ? '取消收藏' : '云端收藏'}</button>` : ''}
              ${isLib ? '<button class="btn sm" type="button" data-act="refresh">检查更新</button>' : ''}
            </div>
          </div>
        </div>
        <div class="remote-chapters">
          <div class="remote-chapters-head"><span>章节</span><em>${chapters.length}</em></div>
          ${chapters.length ? chapters.map((ch) => {
            const pos = readMap[ch.id];
            return `<button class="remote-chapter" type="button" data-chapter="${esc(ch.id)}">
              <b>${esc(ch.name || '第 ' + (ch.order || '') + ' 话')}</b>
              <span>${pos ? '读至 ' + ((Number(pos.page) || 0) + 1) + ' 页' : '未读'}</span>
            </button>`;
          }).join('') : remoteEmpty('这一本没有章节。')}
        </div>
      </div>`;
    remoteImage(box.querySelector('.remote-detail-cover img'), coverSrc(source, comic.cover), authHeaders(), `c:${source}:${id}`);
    box._data = { source, comic, readMap, isLib };
    box.querySelector('[data-close-detail]').addEventListener('click', closeDetail);
    box.querySelectorAll('[data-chapter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const chapter = chapters.find((c) => String(c.id) === btn.dataset.chapter);
        if (chapter) readChapter(source, comic, chapter, (readMap[chapter.id]?.page) || 0);
      });
    });
    box.querySelector('[data-act="read-first"]')?.addEventListener('click', () => {
      const first = chapters[0];
      if (first) readChapter(source, comic, first, 0);
    });
    box.querySelector('[data-act="read-last"]')?.addEventListener('click', () => {
      const chapter = chapters.find((c) => String(c.id) === String(lastChapter)) || chapters[0];
      const page = chapter && readMap[chapter.id] ? readMap[chapter.id].page : 0;
      if (chapter) readChapter(source, comic, chapter, page || 0);
    });
    box.querySelector('[data-act="library"]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try {
        if (isLib) await api(`/api/library/${source}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        else await api(`/api/library/${source}/${encodeURIComponent(id)}`, { method: 'PUT', body: { category: '' } });
        toast(isLib ? '已移出书库' : '已加入书库', 1600);
        openDetail(source, id);
      } catch (err) { toast(err.message || String(err)); e.target.disabled = false; }
    });
    box.querySelector('[data-act="favorite"]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try {
        await api(`/api/${source}/favorites/${encodeURIComponent(id)}`, { method: fav ? 'DELETE' : 'POST', body: {} });
        toast(fav ? '已取消收藏' : '已收藏', 1600);
        openDetail(source, id);
      } catch (err) { toast(err.message || String(err)); e.target.disabled = false; }
    });
    box.querySelector('[data-act="refresh"]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try {
        const out = await api(`/api/library/${source}/${encodeURIComponent(id)}/refresh`, { method: 'POST', body: {} });
        toast(`检查完成，新增 ${out.new_chapters || 0} 话`, 2000);
        openDetail(source, id);
      } catch (err) { toast(err.message || String(err)); e.target.disabled = false; }
    });
  } catch (err) {
    box.innerHTML = `<div class="remote-detail-head"><button class="rv-icon" type="button" data-close-detail>✕</button></div>` + remoteError(err);
    box.querySelector('[data-close-detail]').addEventListener('click', closeDetail);
  }
}

function closeDetail() {
  const box = document.getElementById('comic-detail');
  if (!box) return;
  box.hidden = true;
  box.innerHTML = '';
}

/* ---------- 阅读 ---------- */
async function readChapter(source, comic, chapter, page = 0) {
  try {
    const data = await api(`/api/chapter/${encodeURIComponent(source)}/${encodeURIComponent(comic.id)}/${encodeURIComponent(chapter.id)}`);
    const paths = data.images || [];
    if (!paths.length) { toast('这一话没有图片'); return; }
    const images = paths.map((p) => (p.startsWith('http') ? p : base() + p));
    const save = debounce((idx, total) => {
      api(`/api/reading/${encodeURIComponent(source)}/${encodeURIComponent(comic.id)}`, {
        method: 'PUT',
        body: {
          title: comic.title || '',
          cover: comic.cover || '',
          author: comic.author || '',
          chapter_id: String(chapter.id),
          chapter_name: chapter.name || '',
          page: idx,
          total,
        },
      }).catch(() => {});
    }, 700);
    const chapters = comic.chapters || [];
    const idx = chapters.findIndex((c) => String(c.id) === String(chapter.id));
    openViewer({
      title: comic.title || '',
      subtitle: chapter.name || '',
      images,
      start: Math.max(0, Math.min(page, images.length - 1)),
      headers: authHeaders(),
      onIndex: (i, total) => save(i, total),
      onPrev: idx > 0 ? () => { closeViewer(); readChapter(source, comic, chapters[idx - 1], 0); } : null,
      onNext: idx >= 0 && idx < chapters.length - 1 ? () => { closeViewer(); readChapter(source, comic, chapters[idx + 1], 0); } : null,
    });
  } catch (err) { toast(err.message || String(err)); }
}

async function openReading(source, id, chapterId, page) {
  try {
    const comic = await api(`/api/comic/${encodeURIComponent(source)}/${encodeURIComponent(id)}`);
    const chapters = comic.chapters || [];
    const chapter = chapters.find((c) => String(c.id) === String(chapterId)) || chapters[0];
    if (chapter) readChapter(source, comic, chapter, page || 0);
  } catch (err) { toast(err.message || String(err)); }
}

/* ---------- 入口 ---------- */
export async function initComicView() {
  if (!shell()) return;
  S.cfg = (await getKV(CFG_KEY, S.cfg).catch(() => S.cfg)) || S.cfg;
  renderShell();
  window.addEventListener('manbox:view', (e) => {
    if (e.detail && e.detail.view === 'comic' && !S.opened) reload();
  });
}


