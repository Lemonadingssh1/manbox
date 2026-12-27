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
