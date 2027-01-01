/* 自制视频播放器。
   不用浏览器原生控件：原生 <video controls> 自带一个缓冲转圈，会和页面的加载动画叠成两个，
   而且各端样式不统一。这里只留一个 <video>，控件、加载、缓冲、出错重试全部自己画。
   任何时刻画面上最多只有一个转圈：加载中 / 缓冲中 / 出错三选一。 */

const SVG = {
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6a.6.6 0 0 0 .92.5l10.6-6.8a.6.6 0 0 0 0-1L8.92 4.7A.6.6 0 0 0 8 5.2z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.4v14H7zM13.6 5H17v14h-3.4z"/></svg>',
  volume: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L11.6 6v12l-4.4-3.5H4z"/><path d="M14.6 8.6a4.6 4.6 0 0 1 0 6.8l-1.1-1.1a3 3 0 0 0 0-4.6z"/><path d="M17 6.2a8 8 0 0 1 0 11.6l-1.1-1.1a6.4 6.4 0 0 0 0-9.4z"/></svg>',
  muted: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L11.6 6v12l-4.4-3.5H4z"/><path d="M14.2 9.3l1.1-1.1 2 2 2-2 1.1 1.1-2 2 2 2-1.1 1.1-2-2-2 2-1.1-1.1 2-2z"/></svg>',
  full: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9V5h4v1.8H6.8V9zM15 5h4v4h-1.8V6.8H15zM5 15h1.8v2.2H9V19H5zM17.2 15H19v4h-4v-1.8h2.2z"/></svg>',
  exitFull: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5v4H5V7.2h2.2V5zM15 5v2.2h2.2V9H15V5zM5 15h4v4H7.2v-2.2H5zM19 15v1.8h-2.2V19H15v-4z"/></svg>',
  retry: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5a7 7 0 1 1-6.6 4.7l1.7.6A5.2 5.2 0 1 0 12 6.8V9L8.4 5.9 12 2.8z"/></svg>',
};

const HIDE_MS = 2600;

/* 嗅探是不是视频：站点或本机存的 Blob 不一定带正确的 MIME，只看 type 会漏掉 */
export async function sniffVideoMime(blob) {
  if (!blob) return '';
  const type = String(blob.type || '').toLowerCase();
  if (type.startsWith('video/')) return type;
  try {
    const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
    /* mp4 / mov：第 4–7 字节是 ftyp */
    if (head.length >= 8 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) return 'video/mp4';
    /* webm / mkv：1A 45 DF A3 */
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'video/webm';
  } catch (e) { /* 读不到头部就当图片处理 */ }
  return '';
}

function clock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
}

/* 创建一个播放器。返回 { el, video, destroy }。
   onReady：第一帧可画（用来收起页面上的加载层、点亮这一页）
   onError：重试两次仍然播不了（调用方退回「页面缺失」） */
export function createVideoPlayer({ src, autoplay = true, loop = true, muted = true, onReady, onError } = {}) {
  const el = document.createElement('div');
  el.className = 'vp';
  el.dataset.state = 'loading';
  el.tabIndex = 0;
  el.innerHTML =
    '<video playsinline webkit-playsinline preload="auto"></video>'
    + '<div class="vp-spin" aria-hidden="true"><i></i></div>'
    + '<button class="vp-big" type="button" aria-label="播放">' + SVG.play + '</button>'
    + '<div class="vp-err"><b>视频播不了</b><button class="vp-retry" type="button">' + SVG.retry + '<span>重试</span></button></div>'
    + '<div class="vp-bar">'
    + '<button class="vp-btn vp-play" type="button" aria-label="播放 / 暂停">' + SVG.pause + '</button>'
    + '<span class="vp-time"><em>0:00</em> / <b>0:00</b></span>'
    + '<div class="vp-seek" role="slider" aria-label="进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" tabindex="-1">'
    + '<div class="vp-seek-track"><i class="vp-seek-buffer"></i><i class="vp-seek-fill"></i></div><i class="vp-seek-knob"></i>'
    + '</div>'
    + '<button class="vp-btn vp-mute" type="button" aria-label="静音">' + SVG.muted + '</button>'
    + '<button class="vp-btn vp-full" type="button" aria-label="全屏">' + SVG.full + '</button>'
    + '</div>';

  const video = el.querySelector('video');
  const big = el.querySelector('.vp-big');
  const bar = el.querySelector('.vp-bar');
  const playBtn = el.querySelector('.vp-play');
  const muteBtn = el.querySelector('.vp-mute');
  const fullBtn = el.querySelector('.vp-full');
  const retryBtn = el.querySelector('.vp-retry');
  const seek = el.querySelector('.vp-seek');
  const fill = el.querySelector('.vp-seek-fill');
  const buffer = el.querySelector('.vp-seek-buffer');
  const knob = el.querySelector('.vp-seek-knob');
  const cur = el.querySelector('.vp-time em');
  const dur = el.querySelector('.vp-time b');

  video.loop = !!loop;
  video.muted = !!muted;
  video.autoplay = !!autoplay;
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  /* 永远不给原生控件：原生缓冲转圈会和页面的加载动画叠成两个 */
  video.controls = false;
  video.removeAttribute('controls');

  let ready = false;
  let errored = false;
  let retries = 0;
  let hideTimer = 0;
  let raf = 0;
  let seeking = false;
  let destroyed = false;

  const state = (s) => { if (!destroyed) el.dataset.state = s; };
  const playing = () => !video.paused && !video.ended;

  function paintIcons() {
    playBtn.innerHTML = playing() ? SVG.pause : SVG.play;
    big.innerHTML = playing() ? SVG.pause : SVG.play;
    big.setAttribute('aria-label', playing() ? '暂停' : '播放');
    muteBtn.innerHTML = video.muted ? SVG.muted : SVG.volume;
    const fs = document.fullscreenElement === el || document.webkitFullscreenElement === el;
    fullBtn.innerHTML = fs ? SVG.exitFull : SVG.full;
  }

  function paintProgress() {
    const total = Number(video.duration) || 0;
    const now = Number(video.currentTime) || 0;
    const pct = total > 0 ? Math.min(100, (now / total) * 100) : 0;
    if (!seeking) {
      fill.style.width = pct + '%';
      knob.style.left = pct + '%';
      seek.setAttribute('aria-valuenow', String(Math.round(pct)));
    }
    cur.textContent = clock(now);
    dur.textContent = clock(total);
    try {
      const b = video.buffered;
      if (b && b.length && total > 0) {
        buffer.style.width = Math.min(100, (b.end(b.length - 1) / total) * 100) + '%';
      }
    } catch (e) { /* 缓冲区间偶尔读不到 */ }
  }

  function tick() {
    if (destroyed) return;
    paintProgress();
    raf = playing() ? requestAnimationFrame(tick) : 0;
  }

  function showControls() {
    el.classList.remove('is-idle');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (playing() && !seeking) el.classList.add('is-idle');
    }, HIDE_MS);
  }

  function tryPlay() {
    const p = video.play();
    if (p && typeof p.catch === 'function') p.catch(() => { paintIcons(); showControls(); });
  }

  function togglePlay() {
    if (errored) return;
    if (playing()) video.pause();
    else tryPlay();
    showControls();
  }

  function toggleMute() {
    video.muted = !video.muted;
    paintIcons();
    showControls();
  }

  function toggleFull() {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl === el) {
      (document.exitFullscreen || document.webkitExitFullscreen || (() => {})).call(document);
      return;
    }
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (req) {
      try { const p = req.call(el); if (p && p.catch) p.catch(() => {}); } catch (e) { /* 不支持就算了 */ }
      return;
    }
    /* iOS 没有元素全屏：退回到系统播放器全屏 */
    if (video.webkitEnterFullscreen) { try { video.webkitEnterFullscreen(); } catch (e) { /* 忽略 */ } }
  }

  function markReady() {
    if (ready || destroyed) return;
    ready = true;
    state(playing() ? 'playing' : 'paused');
    paintIcons();
    paintProgress();
    if (typeof onReady === 'function') { try { onReady(); } catch (e) { /* 回调出错不影响播放 */ } }
  }

  function markError() {
    if (destroyed) return;
    if (retries < 2) {
      retries += 1;
      state('loading');
      try { video.load(); } catch (e) { /* 忽略 */ }
      tryPlay();
      return;
    }
    errored = true;
    state('error');
    el.classList.remove('is-idle');
    if (typeof onError === 'function') { try { onError(); } catch (e) { /* 忽略 */ } }
  }

  /* ---------- 事件 ---------- */
  const offs = [];
  const listen = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    offs.push(() => target.removeEventListener(type, fn, opts));
  };

  listen(video, 'loadeddata', markReady);
  listen(video, 'canplay', () => { if (!ready) markReady(); if (el.dataset.state === 'buffering') state(playing() ? 'playing' : 'paused'); });
  listen(video, 'playing', () => { if (!ready) markReady(); state('playing'); paintIcons(); showControls(); if (!raf) raf = requestAnimationFrame(tick); });
  listen(video, 'play', () => { paintIcons(); if (!raf) raf = requestAnimationFrame(tick); });
  listen(video, 'pause', () => { state(ready ? 'paused' : 'loading'); paintIcons(); el.classList.remove('is-idle'); cancelAnimationFrame(raf); raf = 0; paintProgress(); });
  listen(video, 'waiting', () => { if (ready && playing()) state('buffering'); });
  listen(video, 'timeupdate', paintProgress);
  listen(video, 'durationchange', paintProgress);
  listen(video, 'volumechange', paintIcons);
  listen(video, 'error', markError);
  listen(video, 'click', (e) => { e.preventDefault(); togglePlay(); });

  listen(big, 'click', (e) => { e.stopPropagation(); togglePlay(); });
  listen(playBtn, 'click', (e) => { e.stopPropagation(); togglePlay(); });
  listen(muteBtn, 'click', (e) => { e.stopPropagation(); toggleMute(); });
  listen(fullBtn, 'click', (e) => { e.stopPropagation(); toggleFull(); });
  listen(retryBtn, 'click', (e) => {
    e.stopPropagation();
    errored = false;
    retries = 0;
    state('loading');
    try { video.load(); } catch (err) { /* 忽略 */ }
    tryPlay();
  });
  listen(bar, 'click', (e) => e.stopPropagation());
  listen(bar, 'pointerdown', (e) => e.stopPropagation());

  /* 进度条：按下就开始拖，拖动时实时预览，松手才真正跳 */
  const ratioOf = (clientX) => {
    const r = seek.getBoundingClientRect();
    if (!r.width) return 0;
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width));
  };
  const preview = (ratio) => {
    fill.style.width = ratio * 100 + '%';
    knob.style.left = ratio * 100 + '%';
    const total = Number(video.duration) || 0;
    cur.textContent = clock(total * ratio);
    seek.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
  };
  const onSeekDown = (e) => {
    e.stopPropagation();
    e.preventDefault();
    seeking = true;
    el.classList.add('is-seeking');
    try { seek.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
    preview(ratioOf(e.clientX));
  };
  const onSeekMove = (e) => {
    if (!seeking) return;
    e.stopPropagation();
    preview(ratioOf(e.clientX));
  };
  const onSeekUp = (e) => {
    if (!seeking) return;
    e.stopPropagation();
    seeking = false;
    el.classList.remove('is-seeking');
    const total = Number(video.duration) || 0;
    if (total > 0) { try { video.currentTime = total * ratioOf(e.clientX); } catch (err) { /* 忽略 */ } }
    paintProgress();
    showControls();
  };
  listen(seek, 'pointerdown', onSeekDown);
  listen(seek, 'pointermove', onSeekMove);
  listen(seek, 'pointerup', onSeekUp);
  listen(seek, 'pointercancel', onSeekUp);

  listen(el, 'pointermove', showControls);
  listen(el, 'pointerdown', showControls);
  listen(el, 'focus', showControls);
  listen(el, 'keydown', (e) => {
    const key = e.key;
    if (key === ' ' || key === 'k' || key === 'K') { e.preventDefault(); togglePlay(); return; }
    if (key === 'm' || key === 'M') { e.preventDefault(); toggleMute(); return; }
    if (key === 'f' || key === 'F') { e.preventDefault(); toggleFull(); return; }
    if (key === 'ArrowRight' || key === 'ArrowLeft') {
      e.preventDefault();
      const step = (Number(video.duration) || 0) > 60 ? 10 : 5;
      try { video.currentTime = Math.max(0, (Number(video.currentTime) || 0) + (key === 'ArrowRight' ? step : -step)); } catch (err) { /* 忽略 */ }
      showControls();
    }
  });
  const onFs = () => { paintIcons(); showControls(); };
  listen(document, 'fullscreenchange', onFs);
  listen(document, 'webkitfullscreenchange', onFs);

  video.src = src;
  paintIcons();
  paintProgress();
  showControls();
  tryPlay();

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearTimeout(hideTimer);
    cancelAnimationFrame(raf);
    offs.forEach((off) => { try { off(); } catch (e) { /* 忽略 */ } });
    try { video.pause(); } catch (e) { /* 忽略 */ }
    try { video.removeAttribute('src'); video.load(); } catch (e) { /* 忽略 */ }
    el.remove();
  }

  return { el, video, destroy, play: tryPlay, pause: () => { try { video.pause(); } catch (e) { /* 忽略 */ } } };
}
