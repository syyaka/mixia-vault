import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import SyncCore from "../sync-core.js";
import SmartContent from "../smart-content.js";

const read = (name) => readFileSync(new URL("../" + name, import.meta.url), "utf8");
const base = "https://example.test/mixia-vault/";

test("两个文件输入框可交互，标签与空白区域各自只触发一次选择", () => {
  const html = read("index.html");
  const app = read("app.js");
  for (const id of ["editorFileInput", "backupFileInput"]) {
    const input = html.match(new RegExp('<input id="' + id + '"[^>]*>'))[0];
    assert.match(input, /class="visually-hidden"/);
    assert.doesNotMatch(input, /\shidden\b/);
    const start = app.indexOf("const picked = Array.from(dom." + id + ".files || []);");
    assert.ok(start >= 0);
    assert.match(app.slice(start).split("});")[0], /value = "";\s*(?:addFilesToEditor|importBackupFile)\(picked/);
  }
  assert.match(html, /<input id="editorFileInput"[^>]*>\s*<div id="editorDropzone"/);
  assert.match(html, /<label id="chooseFiles" for="editorFileInput" class="small-button" role="button" tabindex="0">选择文件<\/label>/);
  assert.doesNotMatch(app, /chooseFiles"\)\.addEventListener\("click"/);
  assert.match(app, /event.key !== "Enter" && event.key !== " "/);
  assert.match(app, /!event.target.closest\("label, button, a, input"\)\) dom.editorFileInput.click\(\)/);
  assert.match(app, /editorFileInput.addEventListener\("click", \(event\) => event.stopPropagation\(\)\)/);
  const style = read("styles.css").match(/\.visually-hidden\s*\{([^}]*)\}/)[1];
  assert.match(style, /clip-path: inset\(50%\)/);
  assert.doesNotMatch(style, /display:\s*none|visibility:\s*hidden/);
});

test("系统分享清单支持子目录、文字、网址和多个文件", () => {
  assert.deepEqual(JSON.parse(read("manifest.json")).share_target, {
    action: "./share-target", method: "POST", enctype: "multipart/form-data",
    params: { title: "title", text: "text", url: "url", files: [
      { name: "files", accept: ["*/*", "image/*", "video/*", "audio/*", "text/*", "application/*"] }
    ] }
  });
});

function workerHarness() {
  const handlers = new Map();
  const entries = new Map();
  const key = (input) => typeof input === "string" ? input : input.url;
  const cache = {
    async keys() { return [...entries.keys()].map((url) => new Request(url)); },
    async put(input, response) { entries.set(key(input), response); },
    async match(input) { return entries.get(key(input))?.clone(); },
    async delete(input) { return entries.delete(key(input)); }
  };
  const caches = { async open(name) {
    assert.equal(name, "mixia-share-inbox-v1");
    return cache;
  } };
  const context = createContext({ self: {
    location: new URL(base + "sw.js"),
    addEventListener: (type, callback) => handlers.set(type, callback),
    clients: { claim() {} }
  }, URL, Response, Blob, crypto, caches, importScripts: () => runInContext(read("share-inbox.js"), context) });
  runInContext(read("sw.js"), context);
  function dispatch(request) {
    let response;
    handlers.get("fetch")({ request, respondWith(promise) { response = promise; } });
    return response;
  }
  return { dispatch, cache, entries, caches, handlers };
}

function shareForm() {
  const body = new FormData();
  body.set("title", " 资料 ");
  body.set("text", " 请查收 ");
  body.set("url", " https://example.test/ ");
  body.append("files", new Blob([]), "空文件");
  body.append("files", "无效附件");
  for (const n of [1, 2]) {
    body.append("files", new Blob([Uint8Array.of(n, 0, 255)], { type: "application/octet-stream" }), n + ".bin");
  }
  return new Request(base + "share-target", { method: "POST", body });
}

test("分享写入二进制与索引，清理过期分享并保留有效分享", async () => {
  const { dispatch, cache, entries } = workerHarness();
  const root = base + "__share_inbox__/";
  await cache.put(root + "old/meta.json", Response.json({ createdAt: Date.now() - 1800001 }));
  await cache.put(root + "old/file-0", new Response("旧文件"));
  await cache.put(root + "fresh/meta.json", Response.json({ createdAt: Date.now() }));
  const response = await dispatch(shareForm());
  assert.equal(response.status, 303);
  const page = new URL(response.headers.get("location"));
  assert.equal(page.pathname, "/mixia-vault/index.html");
  const id = page.searchParams.get("share");
  assert.match(id, /^[a-f\d-]{36}$/);
  assert.ok(!entries.has(root + "old/meta.json") && !entries.has(root + "old/file-0"));
  assert.ok(entries.has(root + "fresh/meta.json"));
  const meta = await (await cache.match(root + id + "/meta.json")).json();
  assert.deepEqual([meta.id, meta.title, meta.text, meta.url], [id, "资料", "请查收", "https://example.test/"]);
  assert.equal(meta.files.length, 2);
  for (const [i, file] of meta.files.entries()) {
    assert.equal(file.key, root + id + "/file-" + i);
    assert.equal(file.name, (i + 1) + ".bin");
    assert.equal(file.size, 3);
    assert.deepEqual([...new Uint8Array(await (await cache.match(file.key)).arrayBuffer())], [i + 1, 0, 255]);
  }
});

test("损坏的表单和部分写入失败均重定向到错误提示并回滚", async () => {
  const { dispatch, cache, entries } = workerHarness();
  const put = cache.put;
  cache.put = async (key, response) => {
    if (key.endsWith("file-1")) throw new Error("空间不足");
    await put(key, response);
  };
  for (const request of [new Request(base + "share-target", { method: "POST", body: "损坏" }), shareForm()]) {
    const response = await dispatch(request);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), base + "index.html?share_error=1");
    assert.equal(entries.size, 0);
  }
  assert.equal(dispatch(new Request(base + "__share_inbox__/old/meta.json")), undefined);
  assert.equal(dispatch(new Request("https://other.test/share-target", { method: "POST" })), undefined);
});

test("锁屏保留分享，解锁或已解锁时预填并立即删除全部暂存", async () => {
  for (const unlocked of [false, true]) {
    const { dispatch, caches, entries } = workerHarness();
    const redirect = await dispatch(shareForm());
    const location = new URL(redirect.headers.get("location") + "&view=all#main");
    const elements = new Map();
    const document = { querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, {});
      return elements.get(selector);
    } };
    const context = createContext({ URL, File, location, self: { location }, caches, document,
      window: { MixiaSyncCore: SyncCore, MixiaSmartContent: SmartContent },
      history: { replaceState(_state, _unused, url) { location.href = url; } }
    });
    runInContext(read("share-inbox.js"), context);
    runInContext(read("app.js").split("\nbootstrap().catch(")[0], context);
    const run = (code) => runInContext(code, context);
    run("toast = () => {}; openEditor = (id, files, preset) => { state.editor = { id, files, preset }; };");
    if (unlocked) run("state.key = {}");
    await run("captureShareQuery()");
    assert.equal(location.search + location.hash, "?view=all#main");
    if (!unlocked) {
      assert.equal(document.querySelector("#pendingShareBanner").hidden, false);
      assert.equal(entries.size, 3);
      await run("state.key = {}; consumePendingShare()");
    }
    assert.equal(entries.size, 0);
    assert.equal(run("state.editorDirty"), true);
    const { id, files, preset } = run("state.editor");
    assert.equal(id, null);
    assert.equal(files.length, 2);
    assert.equal(files[1].name, "2.bin");
    assert.deepEqual(JSON.parse(JSON.stringify(preset)), {
      title: "资料", content: "请查收", links: [{ url: "https://example.test/" }]
    });
    assert.equal(document.querySelector("#pendingShareBanner").hidden, true);
  }
});

test("仅回收已同步且无待推送引用的附件，共享引用与旧记录优先保留", () => {
  const attachments = ["可回收", "共享", "未上传", "旧附件"].map((id, i) => ({
    id, syncStatus: ["synced", "synced", "pending_upload", undefined][i]
  }));
  const items = [
    { dirty: false, attachmentIds: ["共享", "可回收"] },
    { dirty: true, attachmentIds: ["共享"] }
  ];
  assert.deepEqual(SyncCore.collectEvictableAttachmentIds(attachments, items), ["可回收"]);
  assert.deepEqual(SyncCore.collectEvictableAttachmentIds(attachments, [{ dirty: true }]), []);
  assert.deepEqual(SyncCore.collectEvictableAttachmentIds([], []), []);
});

test("激活只移除旧外壳与过期暂存，中断写入留下的孤立文件也会过期", async () => {
  const { caches, cache, handlers, entries } = workerHarness();
  const deleted = [];
  caches.keys = async () => ["mixia-shell-v1.4.0", "mixia-shell-v1.5.0", "mixia-share-inbox-v1", "其他缓存"];
  caches.delete = async (name) => deleted.push(name);
  const root = base + "__share_inbox__/";
  for (const [id, age] of [["old", 1800010], ["fresh", 0]]) {
    await cache.put(root + id + "/file-0", new Response("文件", {
      headers: { "X-Mixia-Created-At": String(Date.now() - age) }
    }));
  }
  let done;
  handlers.get("activate")({ waitUntil(value) { done = value; } });
  await done;
  assert.deepEqual(deleted, ["mixia-shell-v1.4.0"]);
  assert.deepEqual([...entries.keys()], [root + "fresh/file-0"]);
});

test("仅存云端设置默认关闭并可持久化，开启后下载仍可解密且跳过密文落盘", async () => {
  const storage = new Map();
  const writes = [];
  const key = await SyncCore.importAesKey(new Uint8Array(32));
  const encrypted = await SyncCore.encryptBytes(Uint8Array.of(0, 1, 255), key, "attachment:附件");
  const frame = SyncCore.packEncryptedAttachment(encrypted.iv, encrypted.ciphertext);
  const context = createContext({
    document: { querySelector: () => ({}) }, window: { MixiaSyncCore: SyncCore },
    localStorage: { getItem: (id) => storage.get(id), setItem: (id, value) => storage.set(id, value) },
    Blob, Uint8Array, key, frame, writes
  });
  const run = (code) => runInContext(code, context);
  run(read("app.js").split("\nbootstrap().catch(")[0]);
  assert.equal(run("loadSettings(); state.cloudOnlyAttachments"), false);
  run(`
    state.key = key;
    state.syncConfig = { url: "https://example.test", token: "密钥" };
    getSyncClient = () => ({ downloadAttachment: async () => frame });
    getRecord = async () => null;
    openDatabase = async () => ({ transaction: () => ({ objectStore: () => ({ put: (rec) => writes.push(rec) }) }) });
    transactionDone = async () => {};
    state.cloudOnlyAttachments = true;
    saveSettings();
    state.cloudOnlyAttachments = false;
    loadSettings();
  `);
  assert.equal(run("state.cloudOnlyAttachments"), true);
  const download = () => run('loadAttachmentBlob("附件", { allowCloud: true })');
  const { blob } = await download();
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [0, 1, 255]);
  assert.equal(writes.length, 0);
  assert.equal(run("state.attachmentCache.size + state.localAttachmentIds.size"), 0);
  run("state.cloudOnlyAttachments = false");
  await download();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].syncStatus, "synced");
  assert.ok(run('state.localAttachmentIds.has("附件")'));
});

test("推送缺少确认或中断时保留副本，完整确认后才进入自动清理", async () => {
  const item = { id: "备忘", dirty: true, attachmentIds: ["附件"], iv: Uint8Array.of(1), ciphertext: Uint8Array.of(2) };
  const store = { get: () => item, put: (record) => Object.assign(item, record) };
  const client = {
    getMeta: async () => ({ exists: true, vaultId: "密匣", keyVersion: 1 }),
    pullSync: async () => ({ items: [], hasMore: false }),
    getStats: async () => ({}),
    pushSync: async () => ({ accepted: [] })
  };
  const context = createContext({
    document: { querySelector: () => ({}) }, window: { MixiaSyncCore: SyncCore },
    client, store, item
  });
  const run = (code) => runInContext(code, context);
  run(read("app.js").split("\nbootstrap().catch(")[0]);
  run(`
    state.key = {};
    state.meta = { version: 2, vaultId: "密匣", keyVersion: 1 };
    state.syncConfig = { url: "https://example.test", token: "密钥" };
    state.cloudOnlyAttachments = true;
    state.localAttachmentIds.add("附件");
    getSyncClient = () => client;
    getSyncCursor = async () => ({});
    getAllRecords = async (name) => name === "items" ? [item] : [];
    openDatabase = async () => ({ transaction: () => ({ objectStore: () => store }) });
    requestResult = async (value) => value;
    saveSyncCursor = transactionDone = loadItems = async () => {};
    updateSyncUi = updateStorageEstimate = renderAll = toast = () => {};
    evictSyncedAttachments = async () => {
      if (item.dirty) throw new Error("过早清理");
      state.localAttachmentIds.delete("附件");
    };
  `);
  const sync = () => run("runCloudSync({ manual: true })");
  await sync();
  assert.match(run("state.syncError"), /未确认/);
  assert.equal(item.dirty, true);
  assert.ok(run('state.localAttachmentIds.has("附件")'));
  client.pushSync = async () => { throw new Error("连接中断"); };
  await sync();
  assert.equal(item.dirty, true);
  assert.ok(run('state.localAttachmentIds.has("附件")'));
  client.pushSync = async () => ({ accepted: [{ id: item.id, rev: 1 }] });
  await sync();
  assert.equal(item.dirty, false);
  assert.equal(run("state.syncError"), "");
  assert.equal(run("state.localAttachmentIds.size"), 0);
});
