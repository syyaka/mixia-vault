"use strict";

/**
 * 密匣 PWA 离线缓存 Service Worker
 * 策略：仅缓存前端静态应用外壳；严禁拦截或缓存任何外部云同步 API 请求。
 */
const CACHE_NAME = "mixia-shell-v1.4.0";
const REVALIDATE_TIMEOUT_MS = 6000;
const APP_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./sync-core.js",
  "./smart-content.js",
  "./app.js",
  "./manifest.json",
  "./icons/apple-touch-icon.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./build/icon.png",
  "./build/icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("mixia-shell-") && key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  // 仅处理同源 GET 请求，跳过所有同步 API 与跨源请求
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes("/api/") || url.pathname.endsWith("/api")) return;

  const isNavigation = request.mode === "navigate";
  const cacheKey = isNavigation ? "./index.html" : request;
  const cache = caches.open(CACHE_NAME);
  const cached = cache.then((current) => current.match(cacheKey)).catch(() => undefined);

  // 缓存命中时立即返回，网络更新及缓存写入在后台完成。
  const controller = new AbortController();
  let timer;
  const network = cached.then(() => {
    timer = setTimeout(() => controller.abort(), REVALIDATE_TIMEOUT_MS);
    return fetch(request, { cache: "no-cache", signal: controller.signal });
  });
  const refresh = network
    .then(async (response) => {
      if (response.ok) {
        const copy = response.clone();
        const current = await cache;
        await current.put(cacheKey, copy);
      }
    })
    .catch(() => {})
    .finally(() => clearTimeout(timer));

  event.waitUntil(refresh);
  event.respondWith(
    cached.then((response) => response || network).catch(async () => {
      if (isNavigation) {
        const fallback = await caches.match("./index.html");
        if (fallback) return fallback;
      }
      return Response.error();
    })
  );
});
