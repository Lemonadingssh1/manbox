/* 漫匣 Service Worker —— 外壳缓存，离线可用；优先取新版本，避免升级后还跑旧界面 */
const VERSION = 'manbox-v1.7.4';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/css/app.css',
  './assets/css/boss.css',
  './assets/css/remote.css',
  './assets/css/comic.css',
  './assets/css/pixiv.css',
  './assets/css/booru.css',
  './assets/css/kumo.css',
  './assets/css/tour.css',
  './assets/js/main.js',
  './assets/js/boss-ui.js',
  './assets/js/keepawake.js',
  './assets/js/net.js',
  './assets/js/remote-ui.js',
  './assets/js/secret.js',
  './assets/js/comicapi.js',
  './assets/js/pixiv.js',
  './assets/js/booru.js',
  './assets/js/kumo.js',
  './assets/js/kumo-parse.js',
  './assets/js/ui.js',
  './assets/js/db.js',
  './assets/js/prefs.js',
  './assets/js/i18n.js',
  './assets/js/i18n.ja.js',
  './assets/js/zip.js',
  './assets/js/demo.js',
  './assets/js/library.js',
  './assets/js/reader.js',
  './assets/js/vplayer.js',
  './assets/js/searchhistory.js',
  './assets/js/titles.js',
  './assets/js/backup.js',
  './assets/js/update.js',
  './assets/js/translate.js',
  './assets/js/colorize.js',
  './assets/js/watermark.js',
  './assets/js/cover.js',
  './assets/js/core.js',
  './assets/js/sync.js',
  './assets/js/privacy.js',
  './assets/js/boss.js',
  './assets/js/album.js',
  './assets/js/t2s.js',
  './assets/js/tour.js',
  './assets/js/secretsync.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* 先走网络，拿到新文件就顺手更新缓存；断网时退回缓存 */
async function freshThenCache(req) {
  const cache = await caches.open(VERSION);
  try {
    const res = await fetch(req, { cache: 'no-store' });
    if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
    return res;
  } catch (e) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    if (req.mode === 'navigate') {
      const shell = await cache.match('./index.html');
      if (shell) return shell;
    }
    throw e;
  }
}

/* ONNX Runtime 这类 CDN 大文件缓存起来：上色功能第一次联网用过后，离线也能跑 */
const CDN_CACHE = 'manbox-cdn';
async function cacheFirst(req) {
  const cache = await caches.open(CDN_CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  // 脚本标签发的是 no-cors 请求，拿到的是 opaque 响应（status 0），同样要缓存
  if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.startsWith('/npm/onnxruntime-web')) {
    event.respondWith(cacheFirst(req));
    return;
  }
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  event.respondWith(freshThenCache(req));
});
