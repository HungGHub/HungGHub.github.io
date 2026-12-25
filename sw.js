// 振馨畜牧場管理系統 — Service Worker（正式版 v344，Neon 後端）
// App shell 快取優先；API 請求一律走網路（離線由頁面佇列處理）
// 快取隔離：只清自有前綴 zx-farm-v*（含舊正式版 zx-farm-v216），
// 不刪同 origin 的 neon-test 測試版 zx-farm-mirror-* 快取；
// 讀寫亦只用自有 cache，不以 caches.match 跨快取命中測試版 shell。
const CACHE_NAME = 'zx-farm-v344';
const CACHE_PREFIX = 'zx-farm-v';
// 核心 shell 缺一不可；圖示等非核心資源失敗不讓 install 整體失敗（F-05）
const CORE_SHELL = ['./', './index.html', './i18n.js', './manifest.json'];
const OPTIONAL_SHELL = ['./icon.svg', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // cache:'reload' 繞過 HTTP 快取，避免新版 SW 裝入舊 shell（F-04）
    const putFresh = async url => {
      const res = await fetch(new Request(url, { cache: 'reload' }));
      if (!res || !res.ok) throw new Error('shell fetch failed: ' + url);
      await cache.put(url, res);
    };
    await Promise.all(CORE_SHELL.map(putFresh));
    await Promise.allSettled(OPTIONAL_SHELL.map(putFresh));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
        .map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  // API（Apps Script / Workers）與天氣（Open-Meteo）不快取：一律走網路
  // （network-only），天氣不顯示上一輪快取卻標示剛更新
  if (url.hostname.endsWith('script.google.com') ||
      url.hostname === 'zx-farm-api.h-kuofeng.workers.dev' ||
      url.hostname === 'api.open-meteo.com' ||
      event.request.method !== 'GET') {
    return;
  }
  event.respondWith((async () => {
    // ignoreSearch：帶 query string 的入口（如 /?api=neon）也命中 app shell
    const ownCache = await caches.open(CACHE_NAME);
    const cached = await ownCache.match(event.request,
      { ignoreSearch: true });
    // 背景更新以 no-cache 重新驗證，避免 HTTP 快取舊 shell 回填（F-04）
    const network = fetch(event.request.url, { cache: 'no-cache' })
      .then(async response => {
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
        const shell = await ownCache.match('./index.html',
          { ignoreSearch: true });
        if (shell) return shell;
      }
      return response;
    }).catch(async () => {
      if (cached) return cached;
      // 離線且未快取：導覽回 app shell；其他資源回明確 504，
      // 不以 undefined 結案造成載入失敗無訊息
      if (event.request.mode === 'navigate') {
        const shell = await ownCache.match('./index.html',
          { ignoreSearch: true }) ||
          await ownCache.match('./', { ignoreSearch: true });
        if (shell) return shell;
      }
      return new Response('', { status: 504, statusText: 'Offline' });
    });
    if (event.request.mode === 'navigate') {
      // 導覽 network-first（3 秒逾時回快取）：重開即拿新版，不被舊 shell 卡住
      return Promise.race([network,
        new Promise(r => setTimeout(() => r(cached), 3000))])
        .then(r => r || network);
    }
    return cached || network;
  })());
});
