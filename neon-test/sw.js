// 振馨畜牧場管理系統 — Service Worker
// App shell 快取優先；API 請求一律走網路（離線由頁面佇列處理）
const CACHE_NAME = 'zx-farm-mirror-v216-neon3';
const APP_SHELL = ['./', './index.html', './manifest.json', './icon.svg',
  '../icon-192.png', '../icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  // API（Apps Script）與天氣（Open-Meteo）不快取：一律走網路
  // （network-only），天氣不顯示上一輪快取卻標示剛更新
  if (url.hostname.endsWith('script.google.com') ||
      url.hostname === 'zx-farm-api.h-kuofeng.workers.dev' ||
      url.hostname === 'api.open-meteo.com' ||
      event.request.method !== 'GET') {
    return;
  }
  event.respondWith((async () => {
    // ignoreSearch：帶 query string 的入口（如 /?x=1）也命中 app shell
    const cached = await caches.match(event.request,
      { ignoreSearch: true });
    const network = fetch(event.request).then(async response => {
      if (response && response.ok &&
          url.origin === self.location.origin) {
        try {
          const cache = await caches.open(CACHE_NAME);
          // 以去 query 的路徑為 key，避免 query 變體塞滿快取
          await cache.put(url.origin + url.pathname, response.clone());
        } catch (e) { /* 快取寫入失敗不影響本次回應 */ }
      }
      // 未快取路徑導覽（如舊書籤/錯誤路徑）：回 app shell 而非 404 頁
      if (!response.ok && event.request.mode === 'navigate') {
        const shell = await caches.match('./index.html',
          { ignoreSearch: true });
        if (shell) return shell;
      }
      return response;
    }).catch(async () => {
      if (cached) return cached;
      // 離線且未快取：導覽回 app shell；其他資源回明確 504，
      // 不以 undefined 結案造成載入失敗無訊息
      if (event.request.mode === 'navigate') {
        const shell = await caches.match('./index.html',
          { ignoreSearch: true }) ||
          await caches.match('./', { ignoreSearch: true });
        if (shell) return shell;
      }
      return new Response('', { status: 504, statusText: 'Offline' });
    });
    return cached || network;
  })());
});
