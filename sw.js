// 振馨畜牧場管理系統 — Service Worker（正式版，Neon 後端；
// 版號以 CACHE_NAME 為準，本註解不寫死版號避免換版後陳舊）
// App shell 快取優先；API 請求一律走網路（離線由頁面佇列處理）
// 快取隔離：只清自有前綴 zx-farm-v*（含舊正式版 zx-farm-v216），
// 不刪同 origin 的 neon-test 測試版 zx-farm-mirror-* 快取；
// 讀寫亦只用自有 cache，不以 caches.match 跨快取命中測試版 shell。
const CACHE_NAME = 'zx-farm-v400';
let pruneChain = Promise.resolve(); // v398 低3 模組級修剪序列化鏈
let pruneScheduled = false; // v398 稽核後續 L5：修剪合併旗標（見 pruneNonShellCache）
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
    // v391 中：shell 原子安裝——index/i18n/manifest 全部抓齊且
    // 版號與 CACHE_NAME 一致後才一次寫入新快取；任一失敗/混版
    // （GitHub Pages 傳播未齊）中止安裝、保留舊版 SW 繼續服務，
    // 下次更新檢查再試。逐檔寫入曾造成新 index 配舊 i18n。
    const version = CACHE_NAME.replace('zx-farm-', '');
    const fetchFresh = async url => {
      const res = await fetch(new Request(url, { cache: 'reload' }));
      if (!res || !res.ok) throw new Error('shell fetch failed: ' + url);
      return res;
    };
    const [rootRes, indexRes, i18nRes, manifestRes] =
      await Promise.all(CORE_SHELL.map(fetchFresh));
    const rootText = await rootRes.clone().text();
    const indexText = await indexRes.clone().text();
    const i18nText = await i18nRes.clone().text();
    // v392 中4：根路徑 './' 一併驗版號——Pages 傳播未齊時 './'
    // 可能仍舊版、'./index.html' 已新版，未驗即整包寫入會
    // 導覽舊 APP 配新 i18n。manifest 驗 JSON 可解析。
    let manifestOk = false;
    try {
      const mf = JSON.parse(await manifestRes.clone().text());
      manifestOk = !!(mf && mf.name);
    } catch (e) { manifestOk = false; }
    if (!rootText.includes("APP_VERSION = '" + version + "'") ||
        !indexText.includes("APP_VERSION = '" + version + "'") ||
        !i18nText.includes("I18N_VERSION = '" + version + "'") ||
        !manifestOk) {
      throw new Error('shell version mismatch: ' + version);
    }
    // v392 中4：半套快取收斂——逐檔 put 中途失敗（配額等）時
    // 刪除整個新版快取並中止安裝，舊 SW 繼續服務完整舊版，
    // 下次 install 整包重寫，不留半套供 activate 誤用。
    const cache = await caches.open(CACHE_NAME);
    try {
      await cache.put('./', rootRes);
      await cache.put('./index.html', indexRes);
      await cache.put('./i18n.js', i18nRes);
      await cache.put('./manifest.json', manifestRes);
    } catch (e) {
      try { await caches.delete(CACHE_NAME); } catch (e2) {}
      throw e;
    }
    // 圖示非核心：失敗不中止安裝（頁面仍可用）
    await Promise.allSettled(OPTIONAL_SHELL.map(async url => {
      const res = await fetchFresh(url);
      await cache.put(url, res);
    }));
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
  // Range 請求（非 OCR）不進快取邏輯：直接走網路，避免部分
  // 內容或完整回應被存入一般快取鍵污染後續請求。
  if (event.request.headers.has('range')) return;
  event.respondWith((async () => {
    // M3：shell 只認 SW scope 根目錄三檔（index.html／i18n.js／
    // manifest.json）與根導覽（''／index.html）。子目錄同名檔
    // （如 sub/index.html）屬非 shell，走 SWR 更新，不再被
    // 路徑尾段正則誤判為 shell 而 cache-first 永不回填。
    let scopePath = '/';
    try {
      scopePath = new URL(self.registration.scope).pathname;
    } catch (e) { /* scope 不可得時以根路徑判定 */ }
    const relPath = url.pathname.startsWith(scopePath)
      ? url.pathname.slice(scopePath.length) : null;
    const sameOrigin = url.origin === self.location.origin;
    // v396 低1：shell 判定併 sameOrigin——跨源同名路徑
    // （/index.html）不得當 shell，改走一般網路/SWR 分支
    // v398 稽核後續 L5：根路徑（relPath ''）不論 navigate 與否
    // 皆為 shell（CORE_SHELL './'），非導覽 fetch 不得走
    // 非 shell 回填/修剪路徑把 shell 根鍵誤刪
    const isShellFile = sameOrigin && (relPath === '' ||
      relPath === 'index.html' ||
      relPath === 'i18n.js' || relPath === 'manifest.json');
    const isShellNavigate = sameOrigin &&
      event.request.mode === 'navigate' &&
      (relPath === '' || relPath === 'index.html');
    const isShell = isShellNavigate || isShellFile;
    // M3：非 shell 快取鍵含查詢字串（origin+pathname+search），
    // ?v=／?x 變體各自一鍵，不再 ignoreSearch 互相覆寫；shell
    // 維持 ignoreSearch 命中原子安裝的整包快取。
    const exactKey = url.origin + url.pathname + url.search;
    // M3：非 shell 回填前驗證，防 SPA fallback 錯頁入快取——
    // (1) 最終 URL 路徑須與請求路徑一致（redirect／rewrite 到
    //     別的路徑不存）；(2) content-type 須與副檔名相符
    //     （未知副檔名回 text/html 視為 fallback，不存）；
    // (3) 非 shell .html 內容若含 shell 的 APP_VERSION 標記，
    //     視為 fallback 供應的 shell 錯頁，不存。
    const expectedTypes = [
      [/\.html?$/i, ['text/html']],
      [/\.js$/i, ['text/javascript', 'application/javascript']],
      [/\.json$/i, ['application/json']],
      [/\.css$/i, ['text/css']],
      [/\.svg$/i, ['image/svg+xml']],
      [/\.png$/i, ['image/png']],
      [/\.jpe?g$/i, ['image/jpeg']],
      [/\.webp$/i, ['image/webp']],
      [/\.gif$/i, ['image/gif']],
      [/\.ico$/i, ['image/x-icon', 'image/vnd.microsoft.icon']],
      [/\.woff2$/i, ['font/woff2']],
      [/\.woff$/i, ['font/woff']],
      [/\.txt$/i, ['text/plain']]
    ];
    // v398 稽核後續 L5：shell 結構判定錨定實際 id/class 屬性，
    // 合法頁面內文提及 tabbar 字樣（或 class="tabbar-notes"）
    // 不得誤判錯頁；無副檔名路徑（如 /privacy）回 text/html
    // 是合法頁面型態，與 .html 同走 shell 錯頁內容檢查，
    // 不再一律視為 fallback 拒存/刪鍵。有副檔名資源回
    // text/html 才視為 fallback 錯頁。
    // v400 低5：shell 判定認單引號/等號空白/無引號屬性形狀
    const shellLikeRe = new RegExp(
      '\\bid\\s*=\\s*(?:"(?:banner|loginView|tabbar)"|' +
      "'(?:banner|loginView|tabbar)'|" +
      '(?:banner|loginView|tabbar)(?=[\\s>]))' +
      '|\\bclass\\s*=\\s*(?:"(?:[^"]*\\s)?tabbar(?:\\s[^"]*)?"|' +
      "'(?:[^']*\\s)?tabbar(?:\\s[^']*)?'|" +
      'tabbar(?=[\\s>]))');
    const isHtmlPath = /\.html?$/i.test(url.pathname);
    const lastSegment = url.pathname.split('/').pop() || '';
    // v400 低5：副檔名邊界——尾點（/privacy.）、純數字尾段
    // （/v1.2）、點開頭（/.hidden）、根路徑皆視無副檔名
    // 合法頁；字母開頭的尾段（.html/.js/.xyz）才算副檔名
    const dotIdx = lastSegment.lastIndexOf('.');
    const extPart = dotIdx > 0
      ? lastSegment.slice(dotIdx + 1) : '';
    const isExtensionless = dotIdx <= 0 ||
      !/^[A-Za-z][A-Za-z0-9]{0,9}$/.test(extPart);
    const isCacheableNonShell = async response => {
      if (!response || !response.ok) return false;
      try {
        const finalUrl = new URL(response.url || url.href);
        if (finalUrl.origin !== url.origin ||
            finalUrl.pathname !== url.pathname) return false;
      } catch (e) { return false; }
      const type = (response.headers.get('content-type') || '')
        .split(';')[0].trim().toLowerCase();
      const rule = expectedTypes.find(r => r[0].test(url.pathname));
      if (rule) {
        if (rule[1].indexOf(type) === -1) return false;
      } else if (type === 'text/html' && !isExtensionless) {
        return false;
      }
      if (isHtmlPath ||
          (isExtensionless && type === 'text/html')) {
        try {
          const text = await response.clone().text();
          const vm2 = /APP_VERSION\s*=\s*'(v\d+)'/.exec(text);
          const cur2 = /zx-farm-(v\d+)/.exec(CACHE_NAME);
          const shellLike2 = shellLikeRe.test(text);
          if (vm2 && (shellLike2 || !cur2 ||
              vm2[1] !== cur2[1])) return false;
        } catch (e) { return false; }
      }
      return true;
    };
    const isMovedOrFallback = async response => {
      if (!response || !response.ok) return false;
      if (response.redirected) return true;
      try {
        const finalUrl = new URL(response.url || url.href);
        if (finalUrl.origin !== url.origin ||
            finalUrl.pathname !== url.pathname) return true;
      } catch (e) { return false; }
      // rewrite fallback：非 shell .html 供應含不同版
      // APP_VERSION 標記的 shell 錯頁（v398 低3：同版合法
      // 頁面內文含標記字樣不刪快取）；非 .html 資源供應
      // text/html 錯頁（如 icon.svg 回 shell）亦刪舊鍵
      const ctype = (response.headers.get('content-type') || '')
        .split(';')[0].trim().toLowerCase();
      // v398 稽核後續 L5：無副檔名合法頁面回 text/html 不刪鍵，
      // 改走下方 shell 錯頁內容檢查；有副檔名非 .html 資源
      // 回 text/html 才判 fallback 刪舊鍵
      if (!isHtmlPath && !isExtensionless &&
          ctype === 'text/html') return true;
      if (isHtmlPath ||
          (isExtensionless && ctype === 'text/html')) {
        try {
          const text = await response.clone().text();
          const vm = /APP_VERSION\s*=\s*'(v\d+)'/.exec(text);
          const cur = /zx-farm-(v\d+)/.exec(CACHE_NAME);
          // 同版標記須伴隨 shell 結構（錨定 id/class）才判
          // 錯頁，合法頁內文提及標記/tabbar 字樣不刪快取
          const shellLike = shellLikeRe.test(text);
          if (vm && shellLike) return true;
          if (vm && cur && vm[1] !== cur[1]) return true;
          if (vm && !cur) return true;
        } catch (e) {}
      }
      return false;
    };
    const ownCache = await caches.open(CACHE_NAME);
    // v396 低2：非 shell query 變體快取上限——超過上限刪最舊
    // 非 shell 鍵（shell/圖示保留），異常參數灌入不無限膨脹
    const NON_SHELL_CACHE_MAX = 60;
    // v397 低1：修剪序列化——並行 fetch 兩路同時修剪不互相
    // 多刪；shell/圖示只認無 query 的正規鍵，icon-192.png?x=
    // 等 query 變體一律計入非 shell 上限，不得繞過灌爆快取
    const pruneNonShellCache = () => {
      // v398 低3：修剪鏈為模組級全域（見檔頭 pruneChain），
      // 並行 fetch 事件共用同一鏈真序列化。
      // v398 稽核後續 L5：修剪合併——已排程未執行時後續呼叫共用
      // 同一環（put 已完成、該環掃描看得到），執行中到來的
      // 呼叫只再排一環，鏈環不隨 put 次數累積全量掃描，
      // waitUntil 不被長鏈延長；鏈結算且無新環時重置鏈頭。
      if (pruneScheduled) return pruneChain;
      pruneScheduled = true;
      const run = pruneChain.then(async () => {
        pruneScheduled = false;
        try {
          if (!ownCache.keys) return;
          const reqs = await ownCache.keys();
          const shellPaths = ['/', '/index.html', '/i18n.js',
            '/manifest.json', '/icon.svg', '/icon-192.png',
            '/icon-512.png'];
          const nonShell = reqs.filter(r => {
            try {
              const u = new URL(typeof r === 'string' ? r : r.url);
              const rel = u.pathname.startsWith(scopePath)
                ? '/' + u.pathname.slice(scopePath.length)
                : u.pathname;
              return u.search !== '' ||
                shellPaths.indexOf(rel) === -1;
            } catch (e) { return false; }
          });
          while (nonShell.length > NON_SHELL_CACHE_MAX) {
            const old = nonShell.shift();
            await ownCache.delete(
              typeof old === 'string' ? old : old.url);
          }
        } catch (e) { /* 修剪失敗不影響回應 */ }
      }).catch(() => {});
      pruneChain = run;
      run.then(() => {
        if (pruneChain === run) pruneChain = Promise.resolve();
      });
      return run;
    };
    let cached = null;
    if (isShell) {
      cached = await ownCache.match(event.request,
        { ignoreSearch: true });
    } else if (sameOrigin && relPath !== null) {
      cached = await ownCache.match(exactKey);
      // 舊版已污染的快取（fallback 錯頁存入該鍵）先驗證：
      // 不合格即刪除並改走網路，不再供應錯頁。
      if (cached && !(await isCacheableNonShell(cached))) {
        try { await ownCache.delete(exactKey); } catch (e) {}
        cached = null;
      }
    }
    // shell cache-first 且不背景回填——更新只經新版 SW 原子
    // 安裝整包換版防混版；快取缺失才走網路且不寫回 shell。
    if (cached && isShell) return cached;
    // 非 shell 同源檔 stale-while-revalidate：先回快取、背景
    // 抓新版驗證後以含查詢字串的鍵回填；驗證不合格（疑似
    // fallback／暫時錯誤頁）保留舊快取，不覆寫、不刪除。
    if (cached && sameOrigin && relPath !== null) {
      const revalidate = fetch(event.request.url,
        { cache: 'no-cache' }).then(async response => {
          if (await isCacheableNonShell(response)) {
            try {
              await ownCache.put(exactKey, response.clone());
              await pruneNonShellCache();
            } catch (e) { /* 回填失敗保留舊快取 */ }
          } else if (response && response.ok &&
              await isMovedOrFallback(response)) {
            // v396 低2＋v397 低2：redirect 搬家、rewrite 型
            // fallback（200 無 redirect 但供應 shell 錯頁）、
            // 最終路徑不同，皆代表舊快取已失效——刪除舊鍵，
            // 下次造訪走網路取得新頁，不永遠供應舊頁。
            // 暫時錯誤頁（非 ok）不刪，保留可用舊快取。
            try { await ownCache.delete(exactKey); } catch (e) {}
          }
        }).catch(() => {});
      if (event.waitUntil) event.waitUntil(revalidate);
      return cached;
    }
    try {
      const response = await fetch(event.request.url,
        { cache: 'no-cache' });
      if (!response.ok && event.request.mode === 'navigate') {
        const shell = await ownCache.match('./index.html',
          { ignoreSearch: true });
        if (shell) return shell;
      }
      // 非 shell 同源（且在 scope 內）資源首次抓取可回填，
      // 含非 shell 頁面 navigate（只限 .html/.htm）；shell
      // 檔／shell 導覽不回填防混版。回填前經上方驗證，
      // SPA fallback 錯頁不入快取（本次回應仍照伺服器回覆）。
      const isNonShellPageNavigate =
        event.request.mode === 'navigate' && !isShellNavigate &&
        /\.html?$/i.test(url.pathname);
      if (!isShell && sameOrigin && relPath !== null &&
          (event.request.mode !== 'navigate' ||
            isNonShellPageNavigate) &&
          await isCacheableNonShell(response)) {
        try {
          await ownCache.put(exactKey, response.clone());
          await pruneNonShellCache();
        } catch (e) { /* 快取寫入失敗不影響本次回應 */ }
      }
      return response;
    } catch (e) {
      if (cached) return cached;
      if (event.request.mode === 'navigate') {
        const shell = await ownCache.match('./index.html',
          { ignoreSearch: true }) ||
          await ownCache.match('./', { ignoreSearch: true });
        if (shell) return shell;
      }
      return new Response('', { status: 504, statusText: 'Offline' });
    }
  })());
});

// 未填報提醒 Web Push（v364，v365 強提醒，v370 推播聲音修正）：
// requireInteraction 保持顯示直到點按；依 payload alertMode
// 決定 silent/vibrate（both 聲音+震動 silent:false＋長震動；
// sound 只有聲音 silent:false 無震動；vibrate 只有震動
// v376 中2：silent:true 與 vibrate 規格衝突，部分瀏覽器
// 直接拋錯或靜默不震，故 vibrate 模式改 silent:false＋
// 長震動，盡量保證顯示+震動；代價是手機可能依通知頻道
// 發出通知聲，無法在保證震動下同時保證無聲（誠實限制，
// 設定頁已明示）。Web Push 無法指定自訂通知聲音檔
// （Notification sound 選項 Android Chrome 不支援），系統
// 關閉時的聲音由手機通知頻道/通知設定決定，只能是手機
// 通知聲，不能播自選音樂；點推播開啟程式後才播自選音樂。
const PUSH_TEXT = {
  'zh-TW': { title: '振馨畜牧場未填報提醒',
    body: '今日產蛋填報尚未完成，請點開填報', action: '前往填報' },
  vi: { title: 'Nhắc nhở chưa báo cáo — Trang trại Zhenxin',
    body: 'Báo cáo trứng hôm nay chưa hoàn thành, hãy mở để điền',
    action: 'Đi điền báo cáo' },
  id: { title: 'Pengingat belum lapor — Peternakan Zhenxin',
    body: 'Laporan telur hari ini belum selesai, buka untuk mengisi',
    action: 'Isi laporan' },
  en: { title: 'Report reminder — Zhenxin Farm',
    body: "Today's egg report is not filed yet; tap to file it",
    action: 'File report' },
  th: { title: 'เตือนยังไม่รายงาน — ฟาร์มเจิ้นซิน',
    body: 'รายงานไข่วันนี้ยังไม่เสร็จ แตะเพื่อกรอก',
    action: 'ไปกรอกรายงาน' },
  fil: { title: 'Paalala sa report — Zhenxin Farm',
    body: 'Hindi pa nafi-file ang egg report ngayon; i-tap para i-file',
    action: 'I-file ang report' }
};
function pushTextFor(lang) {
  if (PUSH_TEXT[lang]) return PUSH_TEXT[lang];
  const nav = String((self.navigator &&
    self.navigator.language) || '').toLowerCase();
  if (nav.indexOf('vi') === 0) return PUSH_TEXT.vi;
  if (nav.indexOf('id') === 0 || nav.indexOf('in') === 0) {
    return PUSH_TEXT.id;
  }
  if (nav.indexOf('th') === 0) return PUSH_TEXT.th;
  if (nav.indexOf('fil') === 0 || nav.indexOf('tl') === 0) {
    return PUSH_TEXT.fil;
  }
  if (nav.indexOf('en') === 0) return PUSH_TEXT.en;
  return PUSH_TEXT['zh-TW'];
}
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }
  const fallbackText = pushTextFor(data.lang);
  const title = data.title || fallbackText.title;
  const mode = (data.alertMode === 'sound' ||
    data.alertMode === 'vibrate') ? data.alertMode : 'both';
  const options = {
    // v377 低8：通知語言依訂閱裝置語言標示
    lang: (data.lang === 'zh-TW' || data.lang === 'vi' ||
      data.lang === 'id' || data.lang === 'en' ||
      data.lang === 'th' || data.lang === 'fil')
      ? data.lang : 'zh-TW',
    body: data.body || fallbackText.body,
    icon: './icon-192.png',
    badge: './icon-192.png',
    // v370：Worker 每次連送給全新 tag（-r1/-r2/-r3），每則都
    // 是新通知，不靠同 tag renotify 替換（替換易被 Android
    // 抑制聲音）；renotify 保留作同 tag 意外重送時的保險。
    tag: data.tag || ('zx-report-reminder-' + Date.now()),
    renotify: true,
    requireInteraction: true,
    silent: false, // v376 中2：三種模式皆不設 silent，保震動
    timestamp: typeof data.timestamp === 'number'
      ? data.timestamp : Date.now(),
    data: { url: data.url || './?reminder=push#report' },
    actions: [{ action: 'report', title: data.actionTitle || fallbackText.action }]
  };
  if (mode !== 'sound') {
    options.vibrate = [600, 200, 600, 200, 900, 300, 600, 200,
      600, 200, 900];
  }
  event.waitUntil((async () => {
    try {
      await self.registration.showNotification(title, options);
    } catch (e) {
      // v376 中2：備援優先保留 vibrate（只有震動模式的
      // 核心），依序去 actions、renotify/requireInteraction，
      // 最後才去 vibrate，確保至少顯示且盡量震動。
      const fallbacks = [];
      const f1 = Object.assign({}, options); delete f1.actions;
      fallbacks.push(f1);
      const f2 = Object.assign({}, f1);
      delete f2.renotify; delete f2.requireInteraction;
      fallbacks.push(f2);
      const f3 = Object.assign({}, f2); delete f3.vibrate;
      fallbacks.push(f3);
      let shown = false;
      for (const fb of fallbacks) {
        try {
          await self.registration.showNotification(title, fb);
          shown = true; break;
        } catch (e2) {}
      }
      if (!shown) {
        await self.registration.showNotification(title,
          { body: options.body, icon: options.icon,
            tag: options.tag, data: options.data });
      }
    }
    // v370：先顯示新通知、延遲 2 秒後才關舊的提醒通知。
    // 舊做法顯示前先關舊通知，Android 可能把緊接著的新通知
    // 當替換而靜音（推播一直來但沒聲音）；先顯示確保新通知
    // 以全新通知出聲/震動，之後再清舊的避免堆積。
    await new Promise(r => setTimeout(r, 2000));
    try {
      const olds = await self.registration.getNotifications();
      olds.forEach(n => {
        if (n.tag && n.tag !== options.tag &&
            (n.tag.indexOf('zx-report-reminder') === 0 ||
             n.tag.indexOf('zx-test-push') === 0)) n.close();
      });
    } catch (e) {}
  })());
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = (event.notification.data &&
    event.notification.data.url) || './?reminder=push#report';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({
      type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      if ('focus' in client) {
        // v370：程式已開啟時通知頁面立即播放自選音樂
        // （推播點擊手勢不會傳遞到頁面，頁面先嘗試自動
        // 播放，被擋下時顯示大按鈕一鍵播放）
        try {
          client.postMessage({ type: 'zx-reminder-push',
            url: target });
        } catch (e) {}
        // v374 低9：已開啟也要切填報頁。頁面收到訊息切換；
        // 另嘗試 navigate 到目標網址作備援（同源才允許）。
        const focused = await client.focus();
        try {
          if (focused && 'navigate' in focused &&
              !String(focused.url || '').includes('reminder=push')) {
            // 不強制 navigate 重載（會中斷音樂/未儲存輸入），
            // 切頁由頁面訊息處理；此處只聚焦。
          }
        } catch (e) {}
        return focused;
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});
