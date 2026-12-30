// 振馨畜牧場管理系統 — Service Worker（正式版 v367，Neon 後端）
// App shell 快取優先；API 請求一律走網路（離線由頁面佇列處理）
// 快取隔離：只清自有前綴 zx-farm-v*（含舊正式版 zx-farm-v216），
// 不刪同 origin 的 neon-test 測試版 zx-farm-mirror-* 快取；
// 讀寫亦只用自有 cache，不以 caches.match 跨快取命中測試版 shell。
const CACHE_NAME = 'zx-farm-v367';
const CACHE_PREFIX = 'zx-farm-v';
// 自架 OCR（v346）實際供應鏈：repo 的 ocr/ 目錄只是資產母本
// （來源／hash／授權紀錄），不是手機下載來源——GitHub Pages 上
// 的 ./ocr/ 檔案手機不會去抓。資產本體存 Neon 物件儲存
// zx-documents bucket 的 ocr-v1/ 前綴，由自家 Worker
// GET /ocr/* 白名單逐檔供應；前端以 API origin 載入
// （index.html 的 DOC_OCR_BASE = new URL(API_URL).origin + '/ocr/'）。
// SDK/wasm/模型共約 76MB，不進 CORE_SHELL（首次安裝不下載
// 大檔，維持省流量不預載邏輯）；首次使用時 runtime cache-first
// 存入獨立快取，app 換版（CACHE_NAME 變更）不清它，離線辨識
// 與省流量不受換版影響。
// 更新資產時三件事必須同步（見 ocr/README.md「更新方式」）：
// (1) 新資產上傳 Neon 新前綴版號（如 ocr-v2/），不要原地覆寫
//     ocr-v1/（回應為 immutable 長快取，覆寫會讓非 SW 路徑的
//     瀏覽器續用舊 HTTP 快取）；
// (2) Worker /ocr/* 白名單同步改指新前綴；
// (3) bump 下方 OCR_CACHE_NAME，舊快取於 activate 清除、首次
//     使用重新下載。只改 repo ocr/ 母本不會更新手機上的資產。
// 前綴 zx-farm-ocr- 不被 CACHE_PREFIX（zx-farm-v）命中。
const OCR_CACHE_NAME = 'zx-farm-ocr-v1';
const OCR_CACHE_PREFIX = 'zx-farm-ocr-';
// 已知 API host 清單：OCR 資產與 API 都由自家 Worker 供應，
// 以「hostname 在清單內 + pathname 以 /ocr/ 開頭」判定 OCR
// 資產（不只看 pathname，避免同路徑的其他來源被誤快取）。
// 日後更換 API 網域時必須同步：本清單、index.html 的 API_URL
// 與 CSP 放行的 Worker origin；漏改本清單的後果是 OCR 不再
// 進 SW 快取（功能仍可用，但每次重下載、離線不可辨識）。
const API_HOSTS = ['zx-farm-api.h-kuofeng.workers.dev'];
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
        .filter(k => (k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME) ||
          (k.startsWith(OCR_CACHE_PREFIX) && k !== OCR_CACHE_NAME))
        .map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  // API（Workers）與天氣（Open-Meteo）不快取：一律走網路
  // （network-only），天氣不顯示上一輪快取卻標示剛更新。
  // 舊 Apps Script 後端已於 v363 停用，不再列 network-only 例外。
  const isOcrAsset = API_HOSTS.includes(url.hostname) &&
    url.pathname.startsWith('/ocr/');
  if (!isOcrAsset && (API_HOSTS.includes(url.hostname) ||
      url.hostname === 'api.open-meteo.com' ||
      event.request.method !== 'GET')) {
    return;
  }
  // 自架 OCR 資產：獨立快取 cache-first，不做背景更新（檔案
  // 版本釘選、內容不變；更新靠 bump OCR_CACHE_NAME）。命中即
  // 回、不打網路，離線可辨識；未命中才下載並存入。Range 請求
  // 不快取（避免存入部分內容），直接走網路。
  if (isOcrAsset) {
    if (event.request.headers.has('range')) return;
    event.respondWith((async () => {
      const ocrCache = await caches.open(OCR_CACHE_NAME);
      const hit = await ocrCache.match(url.origin + url.pathname);
      if (hit) return hit;
      try {
        // no-cache 重新驗證，避免 HTTP 快取舊檔存入新 OCR 快取
        const response = await fetch(event.request.url,
          { cache: 'no-cache' });
        if (response && response.ok) {
          try {
            await ocrCache.put(url.origin + url.pathname,
              response.clone());
          } catch (e) { /* 快取寫入失敗不影響本次回應 */ }
        }
        return response;
      } catch (e) {
        return new Response('', { status: 504, statusText: 'Offline' });
      }
    })());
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

// 未填報提醒 Web Push（v364，v365 強提醒）：requireInteraction
// 保持顯示直到點按、silent:false 明示出聲、長震動 pattern、
// 同 tag renotify 連送時每次重新提醒；actions 不支援時退回無
// actions 版本（不讓通知整則失敗）。系統關閉時聲音為手機
// 推播通知聲（受通知音量/勿擾控制），無法播自訂音樂。
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    data = { title: '振馨畜牧場未填報提醒',
      body: event.data ? event.data.text() : '' };
  }
  const title = data.title || '振馨畜牧場未填報提醒';
  const options = {
    body: data.body || '今日產蛋填報尚未完成，請點開填報',
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: data.tag || 'zx-report-reminder',
    renotify: true,
    requireInteraction: true,
    silent: false,
    vibrate: [600, 200, 600, 200, 900, 300, 600, 200, 600, 200, 900],
    data: { url: data.url || './#report' },
    actions: [{ action: 'report', title: '前往填報' }]
  };
  event.waitUntil((async () => {
    // v367：顯示前先關閉舊的提醒通知再顯示新的。只靠同 tag
    // renotify 時，部分 Android 在舊通知未被點掉時會抑制
    // 後續提醒的聲音/震動（第一次之後沒聲音）；先關後開
    // 讓每一槽、每一次連送都是全新通知，必出聲/震動。
    try {
      const olds = await self.registration.getNotifications();
      olds.forEach(n => {
        if (n.tag && (n.tag.indexOf('zx-report-reminder') === 0 ||
            n.tag.indexOf('zx-test-push') === 0)) n.close();
      });
    } catch (e) {}
    try {
      await self.registration.showNotification(title, options);
    } catch (e) {
      const fallback = Object.assign({}, options);
      delete fallback.actions;
      await self.registration.showNotification(title, fallback);
    }
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = (event.notification.data &&
    event.notification.data.url) || './#report';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({
      type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        try { await client.navigate(target); } catch (e) {}
        return client.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});
