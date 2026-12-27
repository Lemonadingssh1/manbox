/* 漫匣 Service Worker —— 外壳缓存，离线可用；优先取新版本，避免升级后还跑旧界面 */
const VERSION = 'manbox-v1.2.7';
const SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './assets/css/app.css',
  './assets/js/main.js',
  './assets/js/ui.js',
  './assets/js/db.js',
  './assets/js/prefs.js',
  './assets/js/i18n.js',
  './assets/js/zip.js',
  './assets/js/demo.js',
  './assets/js/library.js',
  './assets/js/reader.js',
  './assets/js/translate.js',
  './assets/js/core.js',
  './assets/js/sync.js',
  './assets/js/album.js',
  './assets/js/t2s.js',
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

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  event.respondWith(freshThenCache(req));
});
