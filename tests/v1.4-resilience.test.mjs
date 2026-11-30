import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setImmediate as flushTasks } from "node:timers/promises";
import { createContext, runInContext, runInNewContext } from "node:vm";
import { crc32, inflateSync } from "node:zlib";

const require = createRequire(import.meta.url);
const SyncCore = require("../sync-core.js");
const {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_STALL_TIMEOUT_MS,
  SyncError,
  createAutoSyncCircuitBreaker,
  createSyncClient,
  isRetryableNetworkError
} = SyncCore;
const timeoutMs = 10;
const baseUrl = "https://mixia.example";
const deferred = () => Promise.withResolvers();
const readSource = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

function timedClient(t, options) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return createSyncClient({ baseUrl, requestTimeoutMs: timeoutMs, stallTimeoutMs: timeoutMs, ...options });
}

test("普通请求和附件使用规定的默认超时", () => {
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 15_000);
  assert.equal(DEFAULT_STALL_TIMEOUT_MS, 20_000);
});

test("全部普通同步请求超时后中止，未响应的自定义请求也立即返回超时错误", async (t) => {
  const signals = [];
  const client = timedClient(t, {
    fetchImpl: (_, { signal }) => {
      signals.push(signal);
      return deferred().promise;
    }
  });
  const requests = [
    client.health(),
    client.getMeta(),
    client.putMeta({}),
    client.pullSync(),
    client.pushSync({ changes: [] }),
    client.headAttachment("附件"),
    client.getStats()
  ];
  const results = Promise.all(requests.map((request) => assert.rejects(request, {
    code: "TIMEOUT",
    message: "同步请求超时，请检查网络连接。"
  })));
  t.mock.timers.tick(timeoutMs - 1);
  assert.equal(signals.length, requests.length);
  assert.ok(signals.every((signal) => !signal.aborted));
  t.mock.timers.tick(1);
  await results;
  assert.ok(signals.every((signal) => signal.aborted));
});

test("普通请求读取响应体期间仍计时，成功后清除计时器", async (t) => {
  const signals = [];
  const client = timedClient(t, {
    fetchImpl: (url, { signal }) => {
      signals.push(signal);
      if (url.endsWith("/health")) return Response.json({ ok: true });
      return new Response(new ReadableStream());
    }
  });
  assert.deepEqual(await client.health(), { ok: true });
  const rejected = assert.rejects(client.getMeta(), { code: "TIMEOUT" });
  await flushTasks();
  t.mock.timers.tick(timeoutMs);
  await rejected;
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
});

test("连接失败和读取响应体中断都归为网络异常，服务端业务错误保留原状态", async () => {
  const failedClient = createSyncClient({
    baseUrl,
    fetchImpl: () => Promise.reject(new TypeError("连接中断"))
  });
  await assert.rejects(failedClient.health(), { code: "NETWORK_ERROR" });
  const interruptedClient = createSyncClient({
    baseUrl,
    fetchImpl: () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("响应中断")); }
    }))
  });
  await assert.rejects(interruptedClient.getMeta(), { code: "NETWORK_ERROR" });
  const unauthorizedClient = createSyncClient({
    baseUrl,
    fetchImpl: () => Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 })
  });
  await assert.rejects(unauthorizedClient.getMeta(), { code: "UNAUTHORIZED", status: 401 });
});

function downloadStream(t) {
  let stream;
  let signal;
  let canceled = false;
  const client = timedClient(t, {
    fetchImpl: (_, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({
        start(controller) { stream = controller; },
        cancel() { canceled = true; }
      }), { headers: { "content-length": "3" } });
    }
  });
  return {
    client,
    enqueue: (...bytes) => stream.enqueue(Uint8Array.from(bytes)),
    close: () => stream.close(),
    wasAborted: () => signal.aborted,
    wasCanceled: () => canceled
  };
}

test("附件下载首包停滞时中止请求", async (t) => {
  let signal;
  const client = timedClient(t, {
    fetchImpl: (_, init) => {
      signal = init.signal;
      return deferred().promise;
    }
  });
  const rejected = assert.rejects(client.downloadAttachment("附件"), { code: "TIMEOUT" });
  t.mock.timers.tick(timeoutMs);
  await rejected;
  assert.equal(signal.aborted, true);
});

test("附件下载中途停滞时中止请求并取消读取，空分块不会续期", async (t) => {
  const transfer = downloadStream(t);
  const rejected = assert.rejects(transfer.client.downloadAttachment("附件"), {
    code: "TIMEOUT",
    message: "附件下载长时间无进展，已自动中止。"
  });
  t.mock.timers.tick(7);
  transfer.enqueue(1);
  await flushTasks();
  t.mock.timers.tick(7);
  transfer.enqueue();
  await flushTasks();
  assert.equal(transfer.wasAborted(), false);
  t.mock.timers.tick(3);
  await rejected;
  assert.equal(transfer.wasAborted(), true);
  assert.equal(transfer.wasCanceled(), true);
});

test("附件下载持续收到新字节时允许超过停滞时限，并完整交付附件", async (t) => {
  const transfer = downloadStream(t);
  const progress = [];
  const result = transfer.client.downloadAttachment("附件", (...values) => progress.push(values));
  for (const byte of [1, 2, 3]) {
    t.mock.timers.tick(7);
    transfer.enqueue(byte);
    await flushTasks();
  }
  transfer.close();
  assert.deepEqual(await result, Uint8Array.of(1, 2, 3));
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  t.mock.timers.tick(timeoutMs);
  assert.equal(transfer.wasAborted(), false);
  assert.equal(transfer.wasCanceled(), false);
});

function xhrUpload(t, onProgress) {
  let xhr;
  const client = timedClient(t, {
    xhrImpl: class {
      upload = {};
      abortCount = 0;
      constructor() { xhr = this; }
      open() {}
      setRequestHeader() {}
      send() {}
      abort() {
        this.abortCount++;
        this.onabort();
      }
    }
  });
  const result = client.uploadAttachment("附件", "条目", "text/plain", Uint8Array.of(1, 2, 3), onProgress);
  return {
    xhr,
    result,
    progress: (loaded) => xhr.upload.onprogress({ loaded, lengthComputable: true, total: 3 }),
    finish: () => {
      xhr.status = 200;
      xhr.responseText = '{"ok":true}';
      xhr.onload();
    }
  };
}

test("XHR 上传持续增加字节时允许超过停滞时限，完成后清除计时器", async (t) => {
  const progress = [];
  const transfer = xhrUpload(t, (...values) => progress.push(values));
  for (const loaded of [1, 2]) {
    t.mock.timers.tick(7);
    transfer.progress(loaded);
  }
  t.mock.timers.tick(7);
  transfer.finish();
  assert.deepEqual(await transfer.result, { ok: true });
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  t.mock.timers.tick(timeoutMs);
  assert.equal(transfer.xhr.abortCount, 0);
});

test("XHR 上传没有进度回调时仍追踪字节，重复进度无法阻止停滞中止", async (t) => {
  const transfer = xhrUpload(t);
  const rejected = assert.rejects(transfer.result, { code: "TIMEOUT" });
  t.mock.timers.tick(7);
  transfer.progress(1);
  t.mock.timers.tick(7);
  transfer.progress(1);
  assert.equal(transfer.xhr.abortCount, 0);
  t.mock.timers.tick(3);
  await rejected;
  assert.equal(transfer.xhr.abortCount, 1);
});

test("Fetch 上传超过停滞时限会中止，正常完成后清除计时器", async (t) => {
  const payload = Uint8Array.of(1, 2, 3);
  const signals = [];
  const client = timedClient(t, {
    fetchImpl: (url, { body, signal }) => {
      assert.deepEqual(body, payload);
      signals.push(signal);
      return url.endsWith("/ok") ? Response.json({ ok: true }) : new Response(new ReadableStream());
    }
  });
  assert.deepEqual(await client.uploadAttachment("ok", "条目", "text/plain", payload), { ok: true });
  const rejected = assert.rejects(
    client.uploadAttachment("blocked", "条目", "text/plain", payload),
    { code: "TIMEOUT" }
  );
  await flushTasks();
  t.mock.timers.tick(timeoutMs);
  await rejected;
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
});

test("熔断区分超时、网络异常与业务错误，仅手动同步成功或重置时解除", () => {
  const breaker = createAutoSyncCircuitBreaker();
  const timeout = new SyncError("请求超时", "TIMEOUT");
  const network = new SyncError("网络中断", "NETWORK_ERROR");
  for (const status of [401, 409]) {
    const error = new SyncError("服务端业务错误", `HTTP_${status}`, status);
    assert.equal(isRetryableNetworkError(error), false);
    breaker.onSyncFailure(error, { manual: false });
    assert.equal(breaker.canAutoSync(), true);
  }
  assert.equal(isRetryableNetworkError(new DOMException("请求中止", "AbortError")), true);
  assert.equal(isRetryableNetworkError(new TypeError("网络中断")), true);
  breaker.onSyncFailure(timeout, { manual: true });
  assert.equal(breaker.canAutoSync(), true);
  breaker.onSyncFailure(timeout, { manual: false });
  assert.equal(breaker.isPaused(), true);
  assert.equal(breaker.canAutoSync(), false);
  assert.equal(breaker.getReason(), "timeout");
  assert.match(breaker.getMessage(), /网络超时.*手动点击重试/);
  breaker.onSyncFailure(network, { manual: true });
  breaker.onSyncSuccess({ manual: false });
  assert.equal(breaker.getReason(), "timeout");
  breaker.onSyncSuccess({ manual: true });
  assert.equal(breaker.canAutoSync(), true);
  assert.equal(breaker.getReason(), "");
  assert.equal(breaker.getMessage(), "");
  breaker.onSyncFailure(network, { manual: false });
  assert.equal(breaker.getReason(), "network");
  assert.match(breaker.getMessage(), /网络异常/);
  breaker.reset();
  assert.equal(breaker.canAutoSync(), true);
});

test("页面熔断取消待执行同步，保存、回到页面和联网事件不再请求，手动成功后恢复", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  function eventTarget() {
    const listeners = new Map();
    return {
      addEventListener: (name, listener) => listeners.set(name, listener),
      emit: (name) => listeners.get(name)()
    };
  }

  const elements = new Map();
  const document = {
    ...eventTarget(),
    visibilityState: "visible",
    createTextNode: (text) => text,
    querySelectorAll: () => [],
    querySelector(selector) {
      if (!elements.has(selector)) {
        elements.set(selector, {
          ...eventTarget(),
          classList: { toggle() {} },
          style: {},
          append() {},
          replaceChildren() {}
        });
      }
      return elements.get(selector);
    }
  };
  const window = { ...eventTarget(), MixiaSyncCore: SyncCore };
  const messages = [];
  let requestCount = 0;
  let getMetaResult = deferred();
  const client = {
    getMeta() {
      requestCount++;
      return getMetaResult.promise;
    },
    pullSync: async () => ({ items: [], hasMore: false, nextSince: 0 }),
    getStats: async () => null
  };
  const context = createContext({ window, document, setTimeout, clearTimeout, client, messages });
  const source = readSource("app.js");
  const bootstrapCall = source.lastIndexOf("\nbootstrap().catch(");
  assert.ok(bootstrapCall >= 0);
  runInContext(source.slice(0, bootstrapCall), context);
  const run = (code) => runInContext(code, context);
  run(`
    state.key = {};
    state.meta = { version: 2, vaultId: "密匣", keyVersion: 1 };
    state.syncConfig = { url: "https://mixia.example", token: "密钥", autoSync: true };
    state.autoLockMinutes = 0;
    getSyncClient = () => client;
    getSyncCursor = async () => ({ vaultId: "密匣", lastRev: 0 });
    saveSyncCursor = loadItems = async () => {};
    getAllRecords = async () => [];
    createElement = createIcon = renderAll = updateStorageEstimate = () => {};
    toast = (text) => messages.push(text);
    setupEventListeners();
  `);

  window.emit("online");
  assert.equal(requestCount, 1);
  run("scheduleAutoSync()");
  assert.ok(run("state.autoSyncTimer"));
  getMetaResult.reject(new SyncError("请求超时", "TIMEOUT"));
  await flushTasks();
  assert.equal(run("state.autoSyncTimer"), null);
  assert.equal(document.querySelector("#syncCardTitle").textContent, "自动同步已暂停");
  assert.match(document.querySelector("#syncCardMeta").textContent, /网络超时.*手动点击重试/);
  assert.equal(document.querySelector("#syncNowBtn").disabled, false);
  run("scheduleAutoSync()");
  assert.equal(run("state.autoSyncTimer"), null);
  window.emit("online");
  document.emit("visibilitychange");
  t.mock.timers.tick(1200);
  assert.equal(requestCount, 1);

  await document.querySelector("#syncNowBtn").emit("click");
  assert.equal(requestCount, 2);
  assert.equal(run("autoSyncCircuitBreaker.isPaused()"), true);
  getMetaResult = deferred();
  getMetaResult.resolve({ exists: true, vaultId: "密匣", keyVersion: 1 });
  await document.querySelector("#headerSyncBtn").emit("click");
  assert.equal(requestCount, 3);
  assert.equal(run("autoSyncCircuitBreaker.isPaused()"), false);
  assert.ok(messages.includes("同步成功，已恢复自动同步"));
  window.emit("online");
  await flushTasks();
  assert.equal(requestCount, 4);
});

function setupServiceWorker(fetch, initialEntries = [], fallback) {
  const handlers = new Map();
  const storage = new Map(initialEntries);
  const installed = [];
  const cacheNames = new Set();
  const keyFor = (request) => typeof request === "string" ? request : request.url;
  const cache = {
    addAll: async (assets) => installed.push(...assets),
    match: async (request) => storage.get(keyFor(request)),
    put: async (request, response) => storage.set(keyFor(request), response)
  };
  runInNewContext(readSource("sw.js"), {
    importScripts() {},
    AbortController,
    Response,
    URL,
    fetch,
    setTimeout,
    clearTimeout,
    caches: {
      async open(name) {
        cacheNames.add(name);
        return cache;
      },
      match: async (key) => fallback || cache.match(key)
    },
    self: {
      addEventListener: (name, handler) => handlers.set(name, handler),
      location: { origin: baseUrl },
      skipWaiting() {}
    }
  });

  function dispatch(name, request) {
    const pending = {};
    handlers.get(name)({
      request,
      respondWith: (response) => { pending.response = response; },
      waitUntil: (update) => { pending.update = update; }
    });
    return pending;
  }

  return { dispatch, storage, installed, cacheNames };
}

test("导航和静态外壳立即返回命中缓存，后台更新分别写回正确缓存键", async () => {
  const asset = `${baseUrl}/styles.css?版本=14`;
  const requests = [
    { url: `${baseUrl}/`, mode: "navigate", method: "GET" },
    { url: asset, mode: "same-origin", method: "GET" }
  ];
  const gates = new Map(requests.map(({ url }) => [url, deferred()]));
  const cached = new Response("缓存内容");
  const sw = setupServiceWorker(
    (request, { signal }) => {
      assert.equal(signal.aborted, false);
      return gates.get(request.url).promise;
    },
    [["./index.html", cached], [asset, cached]]
  );
  await sw.dispatch("install").update;
  assert.deepEqual([...sw.cacheNames], ["mixia-shell-v1.5.0"]);
  for (const name of ["apple-touch-icon.png", "icon-192.png", "icon-512.png"]) {
    assert.ok(sw.installed.includes(`./icons/${name}`));
  }

  for (const request of requests) {
    const { response, update } = sw.dispatch("fetch", request);
    assert.ok(update);
    const first = await Promise.race([response, flushTasks("网络仍在等待")]);
    assert.equal(first, cached);
    gates.get(request.url).resolve(new Response(`新内容：${request.url}`));
    await update;
    const key = request.mode === "navigate" ? "./index.html" : asset;
    assert.equal(await sw.storage.get(key).text(), `新内容：${request.url}`);
  }
});

test("后台刷新超时后静默中止并保留缓存，跨源、接口和非查询请求直接跳过", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cached = new Response("离线页面");
  let refreshSignal;
  let callCount = 0;
  const sw = setupServiceWorker((_, { signal }) => {
    callCount++;
    refreshSignal = signal;
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("刷新中止")), { once: true });
    });
  }, [["./index.html", cached]]);

  const eligible = { url: baseUrl, method: "GET", mode: "navigate" };
  for (const request of [
    { ...eligible, url: "https://other.example/styles.css" },
    { ...eligible, url: `${baseUrl}/api` },
    { ...eligible, url: `${baseUrl}/api/health` },
    { ...eligible, url: `${baseUrl}/mixia/api/health` },
    { ...eligible, method: "POST" }
  ]) {
    assert.deepEqual(sw.dispatch("fetch", request), {});
  }
  const { response, update } = sw.dispatch("fetch", eligible);
  assert.equal(await response, cached);
  assert.equal(callCount, 1);
  t.mock.timers.tick(5999);
  assert.equal(refreshSignal.aborted, false);
  t.mock.timers.tick(1);
  await update;
  assert.equal(refreshSignal.aborted, true);
  assert.equal(sw.storage.get("./index.html"), cached);
});

test("缓存未命中时使用网络并写回，离线导航可回退到缓存页面", async () => {
  const asset = `${baseUrl}/app.js`;
  const fallback = new Response("回退页面");
  const sw = setupServiceWorker((request) => {
    if (request.mode === "navigate") throw new TypeError("当前离线");
    return Promise.resolve(new Response("首次获取"));
  }, [], fallback);
  const request = sw.dispatch("fetch", { url: asset, method: "GET", mode: "same-origin" });
  assert.equal(await (await request.response).text(), "首次获取");
  await request.update;
  assert.equal(await sw.storage.get(asset).text(), "首次获取");
  const navigation = sw.dispatch("fetch", { url: baseUrl, method: "GET", mode: "navigate" });
  assert.equal(await navigation.response, fallback);
  await navigation.update;
});

for (const [name, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
  test(`图标 ${name} 是 ${size}×${size} 的不透明 24 位真彩色 PNG`, () => {
    const png = readFileSync(new URL(`../icons/${name}`, import.meta.url));
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(png.readUInt32BE(8), 13);
    assert.equal(png.toString("ascii", 12, 16), "IHDR");
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    assert.deepEqual([...png.subarray(24, 29)], [8, 2, 0, 0, 0]);

    const pixels = [];
    let type;
    for (let offset = 8; offset < png.length;) {
      const dataStart = offset + 8;
      const dataEnd = dataStart + png.readUInt32BE(offset);
      type = png.toString("ascii", offset + 4, dataStart);
      assert.notEqual(type, "tRNS");
      assert.equal(crc32(png.subarray(offset + 4, dataEnd)), png.readUInt32BE(dataEnd));
      if (type === "IDAT") pixels.push(png.subarray(dataStart, dataEnd));
      offset = dataEnd + 4;
    }
    assert.equal(type, "IEND");
    assert.equal(inflateSync(Buffer.concat(pixels)).length, size * (1 + size * 3));
  });
}
