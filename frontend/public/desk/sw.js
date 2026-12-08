const prefix = `field-notebook:${self.registration.scope}:`;
// 缓存版本随资产清单更新而提升：新增台账迁移页及其核心脚本后，旧缓存会在 activate 时清退。
const cacheName = prefix + "migrate-archive-v1-7f3c9a21e6b4";
const assets = [
  "./index.html",
  "./desk.css",
  "./main.js",
  "./client.js",
  "./migrate.html",
  "./migrate.css",
  "./migrate.js",
  "./archive.js",
  "./manifest.webmanifest",
  "./icon-192.png",
  "./icon-512.png",
];
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(assets))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(prefix) && key !== cacheName)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});
const urls = new Set(
  assets.map((p) => new URL(p, self.registration.scope).href),
);
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  url.search = "";
  if (url.href === self.registration.scope) url.pathname += "index.html";
  if (!urls.has(url.href)) return;
  event.respondWith(
    caches
      .open(cacheName)
      .then(
        async (cache) => (await cache.match(url.href)) || fetch(event.request),
      ),
  );
});
