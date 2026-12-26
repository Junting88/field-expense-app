/**
 * Service Worker — v1.5.0（雙平台內建掃碼＋臨時密碼加密＋多標案版）
 * 有網路時優先取得最新版並更新快取；無網路（飛航模式／山區工地）立刻讀取本機離線快取。
 */
const CACHE_NAME = 'field-expense-pwa-v1.5.0';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './db.js',
  './security.js',
  './jsqr.js',
  './app.js',
  './manifest.json',
  './icon.svg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Network-First：有網路立即拿最新版並刷新本機快取；斷網秒讀快取確保離線可用
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() =>
        caches.match(req).then((cached) => cached || caches.match('./index.html'))
      )
  );
});
