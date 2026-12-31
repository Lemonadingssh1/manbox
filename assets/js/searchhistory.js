/* 搜索历史：各页面共用一套，按 scope 分开存，输入框聚焦时列出最近搜过的词。
   存的是查询词本身，不含任何作品数据。 */
import { getKV, setKV } from './db.js';

const KEY = 'search.recent';
const MAX = 12;

let cache = null;
let pop = null;
let popInput = null;
let popScope = '';
let popPick = null;

const ICO = {
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="7.4"/><path d="M12 7.8v4.4l2.9 1.8" stroke-linecap="round"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="11" cy="11" r="6.4"/><path d="m15.8 15.8 4.2 4.2" stroke-linecap="round"/></svg>',
};

async function loadAll() {
  if (cache) return cache;
  const raw = await getKV(KEY, null).catch(() => null);
  cache = raw && typeof raw === 'object' ? raw : {};
  return cache;
}

export async function rememberSearch(scope, q) {
  const text = String(q || '').trim();
  if (!text) return;
  const all = await loadAll();
  const list = Array.isArray(all[scope]) ? all[scope] : [];
  all[scope] = [text].concat(list.filter((x) => x !== text)).slice(0, MAX);
  try { await setKV(KEY, all); } catch (e) { /* 存不下不影响搜索 */ }
  if (pop && popScope === scope && !pop.hidden) paint();
}

function ensurePop() {
  if (pop) return pop;
  pop = document.createElement('div');
  pop.className = 'sh-pop';
  pop.hidden = true;
  pop.addEventListener('pointerdown', (e) => { e.preventDefault(); });
  pop.addEventListener('click', (e) => {
    const clear = e.target.closest('[data-sh="clear"]');
    if (clear) {
      const all = cache || {};
      all[popScope] = [];
      setKV(KEY, all).catch(() => {});
      hide();
      return;
    }
    const item = e.target.closest('.sh-item');
    if (!item) return;
    const q = item.dataset.q || '';
    if (popInput) {
      popInput.value = q;
      popInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
    hide();
    if (typeof popPick === 'function') { try { popPick(q); } catch (err) { /* 忽略 */ } }
  });
  document.body.appendChild(pop);
  document.addEventListener('pointerdown', (e) => {
    if (!pop || pop.hidden) return;
    if (pop.contains(e.target) || (popInput && popInput === e.target)) return;
    hide();
  }, true);
  window.addEventListener('resize', () => { if (pop && !pop.hidden) place(); });
  window.addEventListener('scroll', () => { if (pop && !pop.hidden) place(); }, true);
  return pop;
}

function place() {
  if (!pop || !popInput) return;
  const r = popInput.getBoundingClientRect();
  const width = Math.max(Math.round(r.width), 260);
  pop.style.width = width + 'px';
  pop.style.left = Math.max(8, Math.min(Math.round(r.left), window.innerWidth - width - 8)) + 'px';
  const below = window.innerHeight - r.bottom;
  const openUp = below < 220 && r.top > below;
  pop.style.top = openUp ? '' : Math.round(r.bottom + 6) + 'px';
  pop.style.bottom = openUp ? Math.round(window.innerHeight - r.top + 6) + 'px' : '';
}

async function paint() {
  if (!pop) return;
  const all = await loadAll();
  const list = Array.isArray(all[popScope]) ? all[popScope] : [];
  if (!list.length) { pop.hidden = true; return; }
  pop.innerHTML = '<div class="sh-head"><span>搜索历史</span><button type="button" data-sh="clear">清空</button></div>'
    + list.map((q) => '<button type="button" class="sh-item" data-q="' + escapeAttr(q) + '">' + ICO.clock + '<span>' + escapeHtml(q) + '</span></button>').join('');
  pop.hidden = false;
  place();
}

function escapeHtml(t) {
  return String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(t) { return escapeHtml(t); }

function hide() { if (pop) pop.hidden = true; }

/* 给输入框挂上历史：聚焦 / 点击列出，回车或提交时记下来 */
export function bindSearchHistory(input, scope, onPick) {
  if (!input) return;
  ensurePop();
  const show = () => {
    popInput = input;
    popScope = scope;
    popPick = onPick;
    paint();
  };
  input.addEventListener('focus', show);
  input.addEventListener('click', show);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { hide(); return; }
    if (e.key === 'ArrowDown' && pop && !pop.hidden) {
      const first = pop.querySelector('.sh-item');
      if (first) { e.preventDefault(); first.focus(); }
    }
  });
  input.addEventListener('blur', () => { setTimeout(() => { if (pop && !pop.contains(document.activeElement)) hide(); }, 120); });
  const form = input.form;
  if (form) form.addEventListener('submit', () => { rememberSearch(scope, input.value); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !form) rememberSearch(scope, input.value); });
}
