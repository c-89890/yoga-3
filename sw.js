const APP_CACHE = "yoga-app-v37";
const CDN_CACHE = "yoga-cdn-v1";

const ASSETS = [
  "./", "./index.html", "./login.html", "./cast.html", "./manifest.json",
  "./src/main.js", "./src/pose.js", "./src/angles.js",
  "./src/smoothing.js", "./src/poses.js", "./src/metrics.js", "./src/scorer.js",
  "./src/overlay.js", "./src/cast.js", "./src/ble.js",
  "./src/speech.js", "./src/history.js", "./src/voice.js", "./src/api.js", "./src/dbScore.js"
];

self.addEventListener("install", (e) => {
  e.waitUntil(
    caches.open(APP_CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== APP_CACHE && k !== CDN_CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  // 接口请求不走缓存：非 GET 请求 Cache API 也无法缓存
  if (e.request.method !== "GET" || url.pathname.startsWith("/api/")) return;

  // 后端 FastAPI（8000 端口）的 GET 接口同样不缓存，避免 /pose/all 读到旧标准
  if (url.port === "8000") return;

  if (url.origin !== location.origin) {
    // 跨域静态资源（MediaPipe CDN、字体等）：缓存优先
    e.respondWith((async () => {
      const cache = await caches.open(CDN_CACHE);
      const hit = await cache.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    })());
    return;
  }

  // 同源页面/脚本：网络优先，成功就更新缓存；断网才回退缓存。
  // 这样改完代码普通刷新就能拿到新版，不会再被旧 Service Worker 缓存卡住。
  e.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    try {
      const res = await fetch(e.request, { cache: "no-store" });
      if (res && res.ok) cache.put(e.request, res.clone());
      return res;
    } catch {
      const hit = await cache.match(e.request, { ignoreSearch: true });
      return hit || new Response("offline", { status: 503 });
    }
  })());
});
