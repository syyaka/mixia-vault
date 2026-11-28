"use strict";

/**
 * 密匣 PWA 离线缓存 Service Worker
 * 策略：仅缓存前端静态应用外壳；严禁拦截或缓存任何外部云同步 API 请求。
 */
const CACHE_NAME = "mixia-shell-v1.3.0";
const APP_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./sync-core.js",
  "./smart-content.js",
  "./app.js",
  "./manifest.json",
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
  if (url.pathname.includes("/api/")) return;

  // 页面导航采用网络优先，离线回退缓存中的 index.html
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("./index.html", copy));
          }
          return response;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // 静态资源采用网络优先并刷新缓存，保证推送更新后三端及时生效，离线可回退
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
