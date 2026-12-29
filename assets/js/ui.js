/* 通用 UI 工具 */
import { t, currentLang } from './i18n.js';

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let toastTimer = 0;
export function toast(msg, ms = 2600) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-on'), ms);
}

const busyEls = {};
export function busyStart(title = t('busy.title'), text = '') {
  const wrap = $('#busy');
  $('#busy-title').textContent = title;
  $('#busy-text').textContent = text;
  $('#busy-bar').style.width = '0%';
  wrap.hidden = false;
}
export function busyProgress(pct, text) {
  const bar = $('#busy-bar');
  if (bar) bar.style.width = `${clamp(pct, 0, 100)}%`;
  if (text != null) $('#busy-text').textContent = text;
}
export function busyEnd() {
  const wrap = $('#busy');
  if (wrap) wrap.hidden = true;
}

export function fmtNum(n) {
  return (n || 0).toLocaleString(currentLang() === 'en' ? 'en-US' : 'zh-CN');
}
export function fmtBytes(n) {
  if (!n) return '0 MB';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}
export function fmtDate(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
}
export function debounce(fn, wait = 400) {
  let t = 0;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
  wrapped.flush = (...args) => { clearTimeout(t); fn(...args); };
  return wrapped;
}

export const naturalCompare = (a, b) =>
  new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' }).compare(a, b);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 让元素内容自适应容器高度：逐步缩小字号 */
export function fitText(el, { max = 16, min = 8 } = {}) {
  let size = max;
  el.style.fontSize = `${size}px`;
  let guard = 0;
  while ((el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) && size > min && guard < 24) {
    size -= 1;
    el.style.fontSize = `${size}px`;
    guard++;
  }
}

/* 滑块按选中按钮的真实位置与宽度摆放：几个按钮宽度不一样时也能对齐 */
function placePill(sel) {
  const on = $('button.is-on', sel) || $('button', sel);
  if (!on || !on.offsetWidth) return;
  sel.style.setProperty('--x', `${on.offsetLeft}px`);
  sel.style.setProperty('--w', `${on.offsetWidth}px`);
}

const pillWatches = new WeakSet();

/* 分段控件：更新选中项与滑动指示块 */
export function setSelector(sel, value, attr = 'data-value') {
  if (!sel) return;
  const buttons = $$('button', sel);
  let index = buttons.findIndex((b) => b.dataset.value === value || b.dataset.mode === value || b.dataset.fit === value || b.dataset.view === value);
  if (index < 0) index = 0;
  buttons.forEach((b, i) => b.classList.toggle('is-on', i === index));
  sel.style.setProperty('--n', buttons.length);
  sel.style.setProperty('--i', index);
  placePill(sel);
  // 控件在隐藏的页面里初始化时量不到宽度，等它显示出来再量一次
  if (!pillWatches.has(sel) && typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => placePill(sel));
    ro.observe(sel);
    buttons.forEach((b) => ro.observe(b));
    pillWatches.add(sel);
  }
}

export function selectorValue(sel) {
  const on = $('button.is-on', sel);
  if (!on) return null;
  return on.dataset.mode || on.dataset.fit || on.dataset.view || on.dataset.value || null;
}

export function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

export async function dataURLToBlob(dataURL) {
  const res = await fetch(dataURL);
  return res.blob();
}

export function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

/* ---------- 自绘下拉：原生 select 只当状态存储，界面上不再出现系统白色列表 ---------- */
const cselWraps = new WeakMap();
let cselOpen = null;

function cselSheetMode() {
  return window.matchMedia('(max-width: 760px)').matches;
}

function cselOptionText(opt) {
  if (!opt) return '';
  const key = opt.dataset.i18n;
  return key ? t(key) : opt.textContent.trim();
}

function paintCsel(sel) {
  const wrap = cselWraps.get(sel);
  if (!wrap) return;
  const label = wrap.querySelector('.csel-label');
  if (label) label.textContent = cselOptionText(sel.options[sel.selectedIndex]);
}

function cselPop(sel) {
  if (sel._cselPop) return sel._cselPop;
  const pop = document.createElement('div');
  pop.className = 'sortsel-pop csel-pop';
  pop.hidden = true;
  pop.setAttribute('role', 'listbox');
  document.body.appendChild(pop);
  sel._cselPop = pop;
  pop.addEventListener('click', (e) => {
    const opt = e.target.closest('[data-idx]');
    if (!opt) return;
    sel.selectedIndex = Number(opt.dataset.idx);
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    paintCsel(sel);
    closeCsel();
  });
  return pop;
}

export function closeCsel() {
  if (!cselOpen) return;
  const { wrap, pop } = cselOpen;
  pop.hidden = true;
  pop.classList.remove('is-sheet');
  const btn = wrap && wrap.querySelector('.csel-btn');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  const veil = $('#csel-veil');
  if (veil) veil.hidden = true;
  cselOpen = null;
}

function openCsel(sel) {
  const wrap = cselWraps.get(sel);
  if (!wrap) return;
  if (cselOpen && cselOpen.sel === sel) { closeCsel(); return; }
  closeCsel();
  const pop = cselPop(sel);
  const btn = wrap.querySelector('.csel-btn');
  const titleEl = sel.id ? document.querySelector(`label[for="${sel.id}"]`) : null;
  const title = titleEl ? titleEl.textContent.trim() : '';
  pop.innerHTML = `<div class="sortsel-head">${esc(title)}</div>`
    + Array.from(sel.options).map((opt, i) => `
      <button class="sortsel-opt${i === sel.selectedIndex ? ' is-on' : ''}" type="button" role="option" aria-selected="${i === sel.selectedIndex}" data-idx="${i}">
        <span>${esc(cselOptionText(opt))}</span>
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.4 8.3 2.8 2.8 6.4-6.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>`).join('');
  const sheet = cselSheetMode();
  pop.classList.toggle('is-sheet', sheet);
  const veil = $('#csel-veil');
  if (veil) veil.hidden = !sheet;
  pop.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  if (sheet) {
    pop.style.left = '';
    pop.style.top = '';
  } else {
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const w = pop.offsetWidth || 220;
    pop.style.left = `${clamp(r.left, 8, Math.max(8, vw - w - 8))}px`;
    const h = pop.offsetHeight || 0;
    const below = r.bottom + 6;
    const above = r.top - h - 6;
    pop.style.top = `${below + h > window.innerHeight - 8 && above > 8 ? above : below}px`;
  }
  cselOpen = { sel, wrap, pop };
}

/* 把所有原生 select 换成自绘按钮，原来的 select 隐藏但继续保存值 */
export function enhanceSelects() {
  if (!$('#csel-veil')) {
    const veil = document.createElement('div');
    veil.id = 'csel-veil';
    veil.className = 'sort-veil';
    veil.hidden = true;
    document.body.appendChild(veil);
    veil.addEventListener('click', closeCsel);
  }
  $$('select').forEach((sel) => {
    if (cselWraps.has(sel)) return;
    sel.classList.add('csel-native');
    const wrap = document.createElement('div');
    wrap.className = 'csel';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'csel-btn';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    btn.innerHTML = `<span class="csel-label"></span><svg class="csel-caret" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m4 6 4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    wrap.appendChild(btn);
    sel.parentNode.insertBefore(wrap, sel.nextSibling);
    cselWraps.set(sel, wrap);
    paintCsel(sel);
    btn.addEventListener('click', () => openCsel(sel));
    sel.addEventListener('change', () => paintCsel(sel));
  });
  if (!enhanceSelects.bound) {
    enhanceSelects.bound = true;
    document.addEventListener('pointerdown', (e) => {
      if (!cselOpen) return;
      if (e.target.closest('.csel-pop') || e.target.closest('.csel')) return;
      closeCsel();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeCsel();
    });
    window.addEventListener('resize', closeCsel);
    window.addEventListener('manbox:lang', () => {
      closeCsel();
      $$('select').forEach(paintCsel);
    });
  }
}

/* ---------- 自定义确认弹窗：替代系统 confirm ---------- */
let activeConfirm = null;

export function confirmDialog(opts = {}) {
  const wrap = $('#confirm');
  const scrim = $('#confirm-scrim');
  if (!wrap || !scrim) return Promise.resolve(false);
  if (activeConfirm) activeConfirm(false);

  const {
    kicker = t('dlg.kicker'),
    title = t('dlg.title'),
    message = '',
    confirmText = t('dlg.ok'),
    cancelText = t('dlg.cancel'),
    danger = true,
  } = opts;

  const prevFocus = document.activeElement;
  const kickerEl = $('#confirm-kicker');
  const titleEl = $('#confirm-title');
  const textEl = $('#confirm-text');
  const okBtn = $('#confirm-ok');
  const cancelBtn = $('#confirm-cancel');
  if (kickerEl) kickerEl.textContent = kicker;
  if (titleEl) titleEl.textContent = title;
  if (textEl) textEl.textContent = message;
  if (okBtn) {
    okBtn.textContent = confirmText;
    okBtn.classList.toggle('danger', !!danger);
    okBtn.classList.toggle('accent', !danger);
  }
  if (cancelBtn) cancelBtn.textContent = cancelText;

  wrap.hidden = false;
  scrim.hidden = false;
  document.body.classList.add('is-dialog');
  // 同步触发一次重排再加 is-open：后台标签页里 rAF 会被节流，动画状态不能靠它
  void wrap.offsetWidth;
  wrap.classList.add('is-open');
  scrim.classList.add('is-open');

  return new Promise((resolve) => {
    let done = false;
    const close = (value) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      wrap.classList.remove('is-open');
      scrim.classList.remove('is-open');
      document.body.classList.remove('is-dialog');
      setTimeout(() => {
        if (!wrap.classList.contains('is-open')) {
          wrap.hidden = true;
          scrim.hidden = true;
        }
      }, 190);
      activeConfirm = null;
      if (prevFocus && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus(); } catch (e) { /* 原节点可能已移除 */ }
      }
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close(false);
        return;
      }
      // 焦点圈在两个按钮之间，别跑到背后的书架
      if (e.key === 'Tab') {
        const first = cancelBtn;
        const last = okBtn;
        if (!first || !last) return;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    activeConfirm = close;
    if (okBtn) okBtn.onclick = () => close(true);
    if (cancelBtn) cancelBtn.onclick = () => close(false);
    scrim.onclick = () => close(false);
    document.addEventListener('keydown', onKey, true);
    setTimeout(() => { if (cancelBtn) cancelBtn.focus(); }, 40);
  });
}
