/* 远程内容通用 UI：懒加载图片 + 全屏看图器（Comic / Pixiv 共用） */
import { esc } from './ui.js';
import { netImageURL } from './net.js';

const imgQueue = new WeakMap();
const imgIO = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const img = entry.target;
    imgIO.unobserve(img);
    const job = imgQueue.get(img);
    if (!job) continue;
    netImageURL(job.src, job.headers, job.key)
      .then((url) => {
        if (!img.isConnected) return;
        img.src = url;
        img.classList.add('is-loaded');
        img.closest('.remote-card, .remote-row, .rv-page')?.classList.add('has-image');
      })
      .catch(() => { img.classList.add('is-failed'); });
  }
}, { rootMargin: '1400px 0px' });

/* 给 <img> 绑定延迟加载：见到才去取，失败留一个占位 */
export function remoteImage(img, src, headers = {}, key = '') {
  if (!img || !src) return;
  img.classList.add('is-remote-img');
  imgQueue.set(img, { src, headers, key });
  imgIO.observe(img);
}

/* 全屏看图：竖向滚动；可挂上一话 / 下一话 */
export function openViewer({ title = '', subtitle = '', images = [], start = 0, headers = {}, onIndex = null, onClose = null, onPrev = null, onNext = null, prevLabel = '上一话', nextLabel = '下一话' }) {
  closeViewer();
  const root = document.createElement('div');
  root.className = 'rv';
  root.innerHTML = `
    <header class="rv-bar">
      <button class="rv-icon rv-close" type="button" aria-label="关闭">✕</button>
      <div class="rv-title"><b>${esc(title)}</b><span>${esc(subtitle)}</span></div>
      <em class="rv-count"></em>
    </header>
    <div class="rv-scroll" id="rv-scroll">
      ${images.length
        ? images.map((src, i) => `<figure class="rv-page" data-i="${i}"><img alt="" /></figure>`).join('')
        : '<p class="rv-empty">这一话没有图片</p>'}
    </div>
    <footer class="rv-foot">
      <button class="btn sm" type="button" data-rv="prev" hidden>${esc(prevLabel)}</button>
      <span class="rv-pos">1 / ${Math.max(1, images.length)}</span>
      <button class="btn sm" type="button" data-rv="next" hidden>${esc(nextLabel)}</button>
    </footer>`;
  document.body.appendChild(root);
  document.body.classList.add('is-locked');

  const scroller = root.querySelector('.rv-scroll');
  const countEl = root.querySelector('.rv-count');
  const posEl = root.querySelector('.rv-pos');
  const figures = Array.from(root.querySelectorAll('.rv-page'));
  figures.forEach((fig, i) => remoteImage(fig.querySelector('img'), images[i], headers));
  if (onPrev) { const b = root.querySelector('[data-rv="prev"]'); b.hidden = false; b.addEventListener('click', () => onPrev()); }
  if (onNext) { const b = root.querySelector('[data-rv="next"]'); b.hidden = false; b.addEventListener('click', () => onNext()); }

  let current = -1;
  let raf = 0;
  const update = () => {
    raf = 0;
    if (!figures.length) return;
    const mid = scroller.scrollTop + scroller.clientHeight * 0.35;
    let idx = 0;
    for (let i = 0; i < figures.length; i++) {
      if (figures[i].offsetTop <= mid) idx = i; else break;
    }
    posEl.textContent = `${idx + 1} / ${figures.length}`;
    countEl.textContent = `${idx + 1} / ${figures.length}`;
    if (idx !== current) {
      current = idx;
      if (onIndex) onIndex(idx, figures.length);
    }
  };
  const onScroll = () => { if (!raf) raf = requestAnimationFrame(update); };
  scroller.addEventListener('scroll', onScroll, { passive: true });

  const close = () => {
    scroller.removeEventListener('scroll', onScroll);
    document.removeEventListener('keydown', onKey);
    root.remove();
    document.body.classList.remove('is-locked');
    if (rvCurrent && rvCurrent.root === root) rvCurrent = null;
    if (onClose) onClose();
  };
  root.querySelector('.rv-close').addEventListener('click', close);
  root._close = close;
  rvCurrent = { root, close };

  const onKey = (e) => {
    if (e.key === 'Escape') { close(); return; }
    if (e.key === 'ArrowLeft' && onPrev) onPrev();
    if (e.key === 'ArrowRight' && onNext) onNext();
    if (e.key === 'ArrowDown') { e.preventDefault(); scroller.scrollBy({ top: scroller.clientHeight * 0.9, behavior: 'smooth' }); }
    if (e.key === 'ArrowUp') { e.preventDefault(); scroller.scrollBy({ top: -scroller.clientHeight * 0.9, behavior: 'smooth' }); }
  };
  document.addEventListener('keydown', onKey);
  root._onKey = onKey;

  requestAnimationFrame(() => {
    const target = figures[Math.max(0, Math.min(start, figures.length - 1))];
    if (target) scroller.scrollTop = target.offsetTop;
    update();
  });
  return { close, root };
}

let rvCurrent = null;
export function closeViewer() {
  if (!rvCurrent) return false;
  const current = rvCurrent;
  rvCurrent = null;
  current.close();
  return true;
}
export function viewerOpen() { return !!rvCurrent; }

/* 轻量空状态 / 错误条 */
export function remoteEmpty(text) {
  return `<div class="remote-empty"><p>${esc(text)}</p></div>`;
}
export function remoteError(err) {
  return `<div class="remote-empty is-error"><p>${esc(err && err.message ? err.message : String(err))}</p></div>`;
}
