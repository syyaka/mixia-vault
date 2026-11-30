"use strict";

/**
 * 密匣 PWA 离线缓存 Service Worker
 * 策略：仅缓存前端静态应用外壳；严禁拦截或缓存任何外部云同步 API 请求。
 */
importScripts("./share-inbox.js");
const CACHE_NAME = "mixia-shell-v1.5.0";
const REVALIDATE_TIMEOUT_MS = 6000;
const APP_SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./sync-core.js",
  "./smart-content.js",
  "./app.js",
  "./share-inbox.js",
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
      .then(async () => purgeExpiredShares(await caches.open(SHARE_INBOX_CACHE)))
      .then(() => self.clients.claim())
  );
});

async function receiveShare(request) {
  const page = new URL("./index.html", self.location.href);
  let cache;
  let id;
  try {
    const formData = await request.formData();
    cache = await caches.open(SHARE_INBOX_CACHE);
    await purgeExpiredShares(cache);
    id = crypto.randomUUID();
    const prefix = shareDirectory(id);
    const createdAt = Date.now();
    const field = (name) => {
      const value = formData.get(name);
      return typeof value === "string" ? value.trim() : "";
    };
    const files = [];
    for (const file of formData.getAll("files")) {
      if (!(file instanceof Blob) || !file.size) continue;
      const key = prefix + "file-" + files.length;
      await cache.put(key, new Response(file, { headers: { "X-Mixia-Created-At": String(createdAt) } }));
      files.push({ key, name: file.name || "分享文件", type: file.type, size: file.size,
        lastModified: file.lastModified || createdAt });
      if (files.length === 50) break;
    }
    const meta = { id, createdAt, title: field("title"), text: field("text"), url: field("url"), files };
    await cache.put(prefix + "meta.json", Response.json(meta));
    page.searchParams.set("share", id);
  } catch {
    if (cache && id) await removeShare(cache, id).catch(() => {});
    page.searchParams.set("share_error", "1");
  }
  return Response.redirect(page.href, 303);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.method === "POST" && url.pathname.endsWith("/share-target")) {
    event.respondWith(receiveShare(request));
    return;
  }
  if (request.method !== "GET" || url.pathname.includes("/__share_inbox__/")) return;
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
