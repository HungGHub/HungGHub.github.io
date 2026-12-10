const CACHE_NAME = 'poultry-pwa-v2.3-auto';
const ASSETS = [
  './',
  './index.html',
  './admin.html',
  './manifest.json'
];

// 安裝時預先快取核心檔案，並立即啟用新版
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

// 清理舊版快取並立即接管所有開啟中的頁面
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// 網路優先策略（Network-First）：有網路抓最新網頁並更新快取；雞舍斷網時自動改讀本地快取
self.addEventListener('fetch', (event) => {
  // Google Apps Script API 請求直接走網路，不快取
  if (event.request.url.includes('script.google.com')) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        const responseClone = networkResponse.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, responseClone);
        });
        return networkResponse;
      })
      .catch(() => caches.match(event.request))
  );
});
