import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import worker from "../src/index.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
const token = "sync-token-for-test";
const binaryType = "application/octet-stream";
const maxAttachmentBytes = 99_614_720;
const defaultMeta = { vaultId: "vault-1", version: 2, keyVersion: 1, meta: { salt: "encrypted" } };

/** 用内存 SQLite 执行真实 SQL，并模拟 D1 的绑定、查询结果与事务回滚。 */
class D1Mock {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    this.sqlite.exec("PRAGMA temp_store = MEMORY");
    this.sqlite.exec(schema);
  }

  prepare(sql) {
    const sqlite = this.sqlite;
    const execute = (params) => {
      const statement = sqlite.prepare(sql);
      if (statement.columns().length) {
        return { success: true, results: statement.all(...params), meta: { changes: 0 } };
      }
      const { changes } = statement.run(...params);
      return { success: true, results: [], meta: { changes } };
    };
    const prepared = (params) => ({
      bind: (...values) => prepared(values),
      run: async () => {
        const result = execute(params);
        this.afterRun?.(sql, result);
        return result;
      },
      all: async () => execute(params),
      first: async () => execute(params).results[0] ?? null,
      execute: () => execute(params)
    });
    return prepared([]);
  }

  async batch(statements) {
    await this.beforeBatch?.(statements);
    this.sqlite.exec("BEGIN");
    try {
      const results = statements.map((statement) => statement.execute());
      this.sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }
}

/** 模拟 R2 流接口、对象元数据及删除期间仍可继续使用的分页游标。 */
class R2Mock {
  objects = new Map();
  listCalls = [];
  deleteCalls = [];
  getCalls = [];
  headCalls = [];
  pageSize = 1000;

  seed(key, data = Uint8Array.of(1), options = {}) {
    const { httpMetadata, customMetadata } = options;
    const etag = createHash("md5").update(data).digest("hex");
    const metadata = { key, size: data.byteLength, etag, httpEtag: '"' + etag + '"', uploaded: new Date(), httpMetadata, customMetadata };
    this.objects.set(key, { metadata, data });
    return metadata;
  }

  async put(key, body, options) {
    assert.ok(body instanceof ReadableStream);
    this.lastPutBody = body;
    await this.beforePut?.(key);
    const chunks = [];
    for await (const chunk of body) chunks.push(chunk);
    return this.seed(key, Buffer.concat(chunks), options);
  }

  async head(key) {
    this.headCalls.push(key);
    return this.objects.get(key)?.metadata ?? null;
  }

  async get(key) {
    this.getCalls.push(key);
    const object = this.objects.get(key);
    if (!object) return null;
    this.lastGetBody = new ReadableStream({
      start(controller) {
        controller.enqueue(object.data);
        controller.close();
      }
    });
    return { ...object.metadata, body: this.lastGetBody };
  }

  async delete(keyOrKeys) {
    const keys = [keyOrKeys].flat();
    assert.ok(keys.length <= 1000);
    this.deleteCalls.push(keys);
    await this.beforeDelete?.(keys);
    for (const key of keys) this.objects.delete(key);
  }

  async list({ prefix, limit, cursor }) {
    this.listCalls.push({ prefix, limit, cursor });
    const keys = [...this.objects.keys()].sort().filter((key) => key.startsWith(prefix) && (cursor === undefined || key > cursor));
    const page = keys.slice(0, Math.min(limit, this.pageSize));
    const truncated = page.length < keys.length;
    return {
      objects: page.map((key) => this.objects.get(key).metadata),
      truncated,
      cursor: truncated ? page.at(-1) : undefined
    };
  }
}

function setup(t, vars = {}) {
  const env = { DB: new D1Mock(), BUCKET: new R2Mock(), SYNC_TOKEN: token, ...vars };
  t.after(() => env.DB.sqlite.close());
  return env;
}

function request(path, { method = "GET", json, body, headers, authorize = true } = {}) {
  const requestHeaders = new Headers(headers);
  if (authorize && !requestHeaders.has("Authorization")) requestHeaders.set("Authorization", "Bearer " + token);
  if (json !== undefined) {
    requestHeaders.set("Content-Type", "application/json");
    body = JSON.stringify(json);
  }
  return new Request("https://sync.example" + path, {
    method,
    body,
    headers: requestHeaders,
    ...(body instanceof ReadableStream ? { duplex: "half" } : {})
  });
}

function call(env, path, options) {
  return worker.fetch(request(path, options), env);
}

async function readJson(response, status = 200) {
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result).slice(0, 500));
  return result;
}

async function expectError(response, status, code) {
  const { error } = await readJson(response, status);
  assert.equal(error.code, code);
  assert.match(error.message, /\p{Script=Han}/u);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
}

function putMeta(env, overrides = {}) {
  return call(env, "/api/meta", { method: "PUT", json: { ...defaultMeta, ...overrides } });
}

async function initialize(env) {
  return readJson(await putMeta(env, { expectedKeyVersion: 0 }));
}

function change(id, options = {}) {
  return { id, baseRev: 0, clientUpdatedAt: 1_700_000_000_000, iv: "aXY=", ciphertext: "Y2lwaGVy", attachmentIds: [], ...options };
}

function push(env, changes, options = {}) {
  return call(env, "/api/sync", { method: "POST", json: { vaultId: "vault-1", keyVersion: 1, changes, ...options } });
}

function upload(env, id, itemId, bytes = Uint8Array.of(1, 2, 3), headers = {}) {
  return call(env, "/api/attachments/" + id, {
    method: "PUT",
    body: bytes,
    headers: { "X-Mixia-Item-Id": itemId, "Content-Length": String(bytes.byteLength), ...headers }
  });
}

test("健康检查无需令牌，返回默认或自定义的附件上限", async () => {
  const result = await call({}, "/api/health", { authorize: false });
  assert.deepEqual(await readJson(result), { ok: true, service: "mixia-sync", version: "1.2.0", maxAttachmentBytes });
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal((await readJson(await call({ MAX_ATTACHMENT_BYTES: "2048" }, "/api/health"))).maxAttachmentBytes, 2048);
  assert.equal((await readJson(await call({ MAX_ATTACHMENT_BYTES: "abc" }, "/api/health"))).maxAttachmentBytes, maxAttachmentBytes);
});

test("所有受保护方法验证令牌，未配置返回 503，错误令牌返回 401", async (t) => {
  const env = setup(t);
  const routes = [
    ["GET", "/api/meta"], ["PUT", "/api/meta"], ["GET", "/api/sync"], ["POST", "/api/sync"],
    ["PUT", "/api/attachments/a"], ["GET", "/api/attachments/a"], ["HEAD", "/api/attachments/a"],
    ["GET", "/api/stats"], ["GET", "/api/unknown"]
  ];
  for (const [method, path] of routes) {
    await expectError(await call({ SYNC_TOKEN: "" }, path, { method, authorize: false }), 503, "SYNC_TOKEN_NOT_CONFIGURED");
    await expectError(await call(env, path, { method, authorize: false }), 401, "UNAUTHORIZED");
  }
  for (const authorization of ["Basic abc", "Bearer", "Bearer " + token + "x", "Bearer " + token.slice(1), "Bearer " + token.toUpperCase()]) {
    await expectError(await call(env, "/api/meta", { headers: { Authorization: authorization } }), 401, "UNAUTHORIZED");
  }
  assert.equal((await call(env, "/api/meta", { headers: { Authorization: "bearer  " + token } })).status, 200);
  await expectError(await call(env, "/api/unknown"), 404, "NOT_FOUND");
  await expectError(await call(env, "/api/meta", { method: "DELETE" }), 404, "NOT_FOUND");
});

test("所有响应统一携带 CORS 与安全头，预检无需令牌且无响应体", async () => {
  const origin = "mixia://app";
  const env = { ALLOWED_ORIGIN: "https://user.github.io, mixia://app " };
  const result = await call(env, "/api/unknown", { method: "OPTIONS", headers: { Origin: origin }, authorize: false });
  assert.equal(result.status, 204);
  assert.equal(await result.text(), "");
  for (const [name, value] of Object.entries({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, HEAD, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Mixia-Item-Id, X-Mixia-Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, ETag",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin"
  })) assert.equal(result.headers.get(name), value);

  for (const headers of [{ Origin: "https://user.github.io.evil" }, { Origin: "Mixia://app" }, {}]) {
    const unmatched = await call(env, "/api/meta", { headers });
    await expectError(unmatched, 503, "SYNC_TOKEN_NOT_CONFIGURED");
    assert.equal(unmatched.headers.get("Access-Control-Allow-Origin"), null);
    assert.equal(unmatched.headers.get("Vary"), "Origin");
  }
  const failed = await call(env, "/api/meta", { headers: { Origin: origin } });
  assert.equal(failed.headers.get("Access-Control-Allow-Origin"), origin);
  const wildcard = await call({ ALLOWED_ORIGIN: "*" }, "/api/health", { headers: { Origin: origin } });
  assert.equal(wildcard.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(wildcard.headers.get("Vary"), null);
});

test("空密匣查询、初始化与主密码包装更新保持同步游标", async (t) => {
  const env = setup(t);
  assert.deepEqual(await readJson(await call(env, "/api/meta")), {
    exists: false, vaultId: null, version: null, keyVersion: null, meta: null, updatedAt: null, currentRev: 0
  });
  assert.deepEqual(await readJson(await call(env, "/api/stats")), {
    exists: false, vaultId: null, keyVersion: null, currentRev: 0, activeItems: 0, attachmentCount: 0, attachmentBytes: 0
  });
  assert.deepEqual(await readJson(await call(env, "/api/sync?vaultId=any")), {
    vaultId: null, keyVersion: null, currentRev: 0, hasMore: false, nextSince: 0, items: []
  });
  await expectError(await push(env, []), 409, "VAULT_NOT_INITIALIZED");
  const initialized = await initialize(env);
  assert.equal(initialized.ok, true);
  assert.equal(initialized.vaultId, "vault-1");
  assert.equal(initialized.version, 2);
  assert.equal(initialized.keyVersion, 1);
  assert.equal(initialized.currentRev, 0);
  assert.ok(initialized.updatedAt > 0);
  assert.deepEqual(await readJson(await call(env, "/api/meta")), {
    exists: true, ...defaultMeta, updatedAt: initialized.updatedAt, currentRev: 0
  });
  await readJson(await push(env, [change("a")]));
  await expectError(await putMeta(env, { vaultId: "other", keyVersion: 2 }), 409, "VAULT_MISMATCH");
  await expectError(await putMeta(env, { keyVersion: 2, expectedKeyVersion: 0 }), 409, "KEY_VERSION_CONFLICT");
  await expectError(await putMeta(env, { keyVersion: 1, expectedKeyVersion: 1 }), 409, "KEY_VERSION_CONFLICT");
  const updated = await readJson(await putMeta(env, { keyVersion: 3, expectedKeyVersion: 1, meta: { wrappedDek: "new" } }));
  assert.equal(updated.currentRev, 1);
  assert.equal(updated.keyVersion, 3);
  const withoutExpected = await readJson(await putMeta(env, { keyVersion: 4 }));
  assert.equal(withoutExpected.keyVersion, 4);
  assert.equal((await readJson(await call(env, "/api/meta"))).keyVersion, 4);
  assert.equal((await readJson(await call(env, "/api/sync"))).items.length, 1);
});

test("元数据验证语法、对象、标识、版本与 UTF-8 字节上限", async (t) => {
  const env = setup(t);
  for (const body of [undefined, "{", "[]", "null", new Uint8Array([0xff])]) {
    await expectError(await call(env, "/api/meta", { method: "PUT", body }), 400, "INVALID_JSON");
  }
  for (const vaultId of [null, "x/y", "x.y", "a".repeat(129), ""]) {
    await expectError(await putMeta(env, { vaultId }), 400, "INVALID_ID");
  }
  for (const fields of [{ version: 1 }, { version: "2" }, { keyVersion: 0 }, { keyVersion: 1.1 },
    { keyVersion: "1" }, { meta: {} }, { meta: [] }, { meta: null }]) {
    await expectError(await putMeta(env, fields), 400, "INVALID_META");
  }
  await expectError(await putMeta(env, { meta: { value: "密".repeat(22_000) } }), 413, "PAYLOAD_TOO_LARGE");
  await expectError(await call(env, "/api/meta", {
    method: "PUT", json: defaultMeta, headers: { "Content-Length": String(128 * 1024 + 1) }
  }), 413, "PAYLOAD_TOO_LARGE");
  const value = "a".repeat(64 * 1024 - '{"value":""}'.length);
  assert.equal((await readJson(await putMeta(env, { vaultId: "x".repeat(128), meta: { value } }))).ok, true);
});

test("增量拉取按版本排序，默认 200 条，能正确判断最后一页", async (t) => {
  const env = setup(t);
  await initialize(env);
  for (let start = 0; start <= 500; start += 100) {
    const changes = Array.from({ length: Math.min(100, 501 - start) }, (_, i) => change("id-" + (start + i)));
    const result = await readJson(await push(env, changes));
    assert.equal(result.currentRev, start + changes.length);
    assert.equal(result.accepted.length, changes.length);
  }
  const first = await readJson(await call(env, "/api/sync?vaultId=vault-1"));
  assert.equal(first.vaultId, "vault-1");
  assert.equal(first.keyVersion, 1);
  assert.equal(first.items.length, 200);
  assert.equal(first.currentRev, 501);
  assert.equal(first.nextSince, 200);
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.items.map(({ rev }) => rev), Array.from({ length: 200 }, (_, i) => i + 1));
  const full = await readJson(await call(env, "/api/sync?limit=500"));
  assert.equal(full.items.length, 500);
  assert.equal(full.hasMore, true);
  assert.equal(full.nextSince, 500);
  const last = await readJson(await call(env, "/api/sync?since=500&limit=1"));
  assert.equal(last.items[0].id, "id-500");
  assert.equal(last.hasMore, false);
  assert.equal(last.nextSince, 501);
  const empty = await readJson(await call(env, "/api/sync?since=501"));
  assert.deepEqual(empty.items, []);
  assert.equal(empty.hasMore, false);
  assert.equal(empty.nextSince, 501);
  for (const query of ["since=", "since=-1", "since=0.5", "since=1e2", "since=9007199254740992",
    "limit=0", "limit=501", "limit=1.2"]) {
    await expectError(await call(env, "/api/sync?" + query), 400, "INVALID_QUERY");
  }
  await expectError(await call(env, "/api/sync?vaultId="), 400, "INVALID_ID");
  await expectError(await call(env, "/api/sync?vaultId=other"), 409, "VAULT_MISMATCH");
});

test("推送校验批次、每项字段、密钥版本、附件个数、单条密文及请求体上限", async (t) => {
  const env = setup(t);
  await initialize(env);
  await expectError(await push(env, [], { vaultId: "a/b" }), 400, "INVALID_ID");
  await expectError(await push(env, [], { vaultId: "other" }), 409, "VAULT_MISMATCH");
  for (const keyVersion of [0, 2, "1", null, undefined]) {
    await expectError(await push(env, [], { keyVersion }), 409, "KEY_VERSION_CONFLICT");
  }
  for (const changes of [null, {}, Array(101).fill(change("a"))]) {
    await expectError(await push(env, changes), 400, "INVALID_CHANGES");
  }
  const invalidChanges = [null, [], change("a", { baseRev: -1 }), change("a", { baseRev: 0.5 }),
    change("a", { clientUpdatedAt: undefined }), change("a", { clientUpdatedAt: "1" }), change("a", { isDeleted: "true" }),
    change("a", { iv: "" }), change("a", { ciphertext: 1 }), change("a", { ciphertext: "" }),
    change("a", { attachmentIds: "a" }), change("a", { attachmentIds: Array(101).fill("a") })];
  for (const invalid of invalidChanges) {
    await expectError(await push(env, [change("must-not-write"), invalid]), 400, "INVALID_CHANGE");
  }
  await expectError(await push(env, [change("a/b")]), 400, "INVALID_ID");
  await expectError(await push(env, [change("a", { attachmentIds: ["a/b"] })]), 400, "INVALID_ID");
  await expectError(await push(env, [change("a", { ciphertext: "密".repeat(350_000) })]), 413, "PAYLOAD_TOO_LARGE");
  await expectError(await push(env, [change("a", { iv: "a".repeat(2_000_000) })]), 413, "PAYLOAD_TOO_LARGE");
  assert.equal((await readJson(await call(env, "/api/sync"))).currentRev, 0);

  const chunk = new Uint8Array(1024 * 1024).fill(32);
  let emitted = 0;
  let canceled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (emitted === 20) return controller.close();
      emitted += 1;
      controller.enqueue(chunk);
    },
    cancel() {
      canceled = true;
    }
  });
  await expectError(await call(env, "/api/sync", { method: "POST", body }), 413, "PAYLOAD_TOO_LARGE");
  assert.ok(canceled && emitted < 20);
  const ciphertext = "a".repeat(1024 * 1024);
  const accepted = await readJson(await push(env, [change("max", { baseRev: undefined, ciphertext })]));
  assert.equal(accepted.currentRev, 1);
  assert.deepEqual(await readJson(await push(env, [])), { currentRev: 1, accepted: [], conflicts: [] });
});

test("大密文超过单页字节预算时分页继续，游标不会跳过条目", async (t) => {
  const env = setup(t);
  await initialize(env);
  const ciphertext = "a".repeat(1024 * 1024);
  const changes = Array.from({ length: 5 }, (_, i) => change("big-" + i, { ciphertext }));
  assert.equal((await readJson(await push(env, changes))).currentRev, 5);
  const first = await readJson(await call(env, "/api/sync?limit=500"));
  assert.deepEqual(first.items.map((item) => item.rev), [1, 2, 3]);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextSince, 3);
  assert.equal(first.items[2].ciphertext.length, ciphertext.length);
  const last = await readJson(await call(env, "/api/sync?limit=500&since=3"));
  assert.deepEqual(last.items.map((item) => item.rev), [4, 5]);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextSince, 5);
});

test("首条历史记录超过分页预算时仍返回该条并给出下一页游标", async (t) => {
  const env = setup(t);
  await initialize(env);
  await readJson(await push(env, [change("oversized"), change("next")]));
  // 模拟绕过当前写入校验的历史数据，确保至少能拉取一条。
  env.DB.sqlite.prepare("UPDATE items SET iv = ? WHERE id = 'oversized'").run("a".repeat(4 * 1024 * 1024));
  const first = await readJson(await call(env, "/api/sync?limit=10"));
  assert.deepEqual(first.items.map(({ id }) => id), ["oversized"]);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextSince, 1);
  const next = await readJson(await call(env, "/api/sync?limit=10&since=1"));
  assert.deepEqual(next.items.map(({ id }) => id), ["next"]);
  assert.equal(next.hasMore, false);
  assert.equal(next.nextSince, 2);
});

test("同一批次按顺序处理重复标识，冲突保留服务端密文，删除保留永久墓碑", async (t) => {
  const env = setup(t);
  await initialize(env);
  const original = change("a", { attachmentIds: ["linked"] });
  const first = await readJson(await push(env, [original, change("b")]));
  assert.deepEqual(first.accepted.map(({ id, rev }) => ({ id, rev })), [{ id: "a", rev: 1 }, { id: "b", rev: 2 }]);
  const deletion = change("a", { baseRev: 1, isDeleted: true, iv: false, ciphertext: 1, attachmentIds: ["invalid!"] });
  const result = await readJson(await push(env, [change("a"), deletion, change("a", { baseRev: 1 })]));
  assert.equal(result.currentRev, 3);
  assert.deepEqual(result.accepted, [{ id: "a", rev: 3, updatedAt: result.accepted[0].updatedAt }]);
  const tombstone = {
    id: "a", rev: 3, clientUpdatedAt: original.clientUpdatedAt, isDeleted: true,
    iv: null, ciphertext: null, attachmentIds: [], updatedAt: result.accepted[0].updatedAt
  };
  assert.deepEqual(result.conflicts, [
    { id: "a", serverRecord: {
      id: "a", rev: 1, clientUpdatedAt: original.clientUpdatedAt, isDeleted: false,
      iv: original.iv, ciphertext: original.ciphertext, attachmentIds: ["linked"], updatedAt: first.accepted[0].updatedAt
    } },
    { id: "a", serverRecord: tombstone }
  ]);
  assert.deepEqual((await readJson(await call(env, "/api/sync?since=2"))).items, [tombstone]);
  assert.equal((await readJson(await call(env, "/api/stats"))).activeItems, 1);
});

test("并发推送基于同一版本更新时，恰有一个成功且版本只递增一次", { timeout: 3000 }, async (t) => {
  const env = setup(t);
  await initialize(env);
  await readJson(await push(env, [change("race")]));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const contested = Promise.withResolvers();
  env.DB.beforeBatch = async () => {
    env.DB.beforeBatch = undefined;
    entered.resolve();
    await release.promise;
  };
  env.DB.afterRun = (_sql, result) => {
    if (result.meta.changes === 0) contested.resolve();
  };
  const first = push(env, [change("race", { baseRev: 1, ciphertext: "first" })]);
  await entered.promise;
  const second = push(env, [change("race", { baseRev: 1, ciphertext: "second" })]);
  await contested.promise;
  release.resolve();
  const results = await Promise.all([first, second].map(async (result) => readJson(await result)));
  const winner = results.find((result) => result.accepted.length);
  const loser = results.find((result) => result.conflicts.length);
  assert.ok(winner && loser);
  assert.equal(winner.currentRev, 2);
  assert.equal(loser.currentRev, 2);
  assert.equal(winner.accepted.length, 1);
  assert.equal(loser.accepted.length, 0);
  assert.equal(loser.conflicts[0].serverRecord.rev, 2);
  const pulled = await readJson(await call(env, "/api/sync"));
  assert.deepEqual(pulled.items, [loser.conflicts[0].serverRecord]);
});

test("附件流式写入并登记 D1，HEAD 只读元数据，GET 直接返回 R2 流", async (t) => {
  const env = setup(t);
  await initialize(env);
  const chunks = [Uint8Array.of(0, 1), Uint8Array.of(2, 255)];
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
  const incoming = request("/api/attachments/att%2D1", {
    method: "PUT",
    body,
    headers: { "Content-Length": "4", "X-Mixia-Item-Id": "item_1", "X-Mixia-Content-Type": "image/png" }
  });
  let bufferReads = 0;
  for (const method of ["arrayBuffer", "bytes"]) {
    incoming[method] = () => {
      bufferReads += 1;
      assert.fail("上传不得把请求体整包读入内存。");
    };
  }
  assert.deepEqual(await readJson(await worker.fetch(incoming, env)), {
    ok: true, id: "att-1", itemId: "item_1", size: 4, contentType: "image/png"
  });
  assert.equal(bufferReads, 0);
  assert.equal(env.BUCKET.lastPutBody, incoming.body);
  const object = env.BUCKET.objects.get("att/att-1");
  assert.deepEqual(object.metadata.httpMetadata, { contentType: binaryType });
  assert.equal(object.metadata.customMetadata.itemId, "item_1");
  assert.equal(object.metadata.customMetadata.originalContentType, "image/png");
  const row = env.DB.sqlite.prepare("SELECT * FROM attachments WHERE id = 'att-1'").get();
  assert.equal(row.item_id, "item_1");
  assert.equal(row.size, 4);
  assert.equal(row.content_type, "image/png");
  assert.ok(row.created_at > 0);

  const head = await call(env, "/api/attachments/att-1", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get("Content-Length"), "4");
  assert.equal(head.headers.get("ETag"), object.metadata.httpEtag);
  assert.deepEqual(env.BUCKET.headCalls, ["att/att-1"]);
  assert.deepEqual(env.BUCKET.getCalls, []);

  const downloaded = await call(env, "/api/attachments/att-1");
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("Content-Type"), binaryType);
  assert.equal(downloaded.headers.get("Content-Length"), "4");
  assert.equal(downloaded.headers.get("ETag"), object.metadata.httpEtag);
  assert.equal(downloaded.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(downloaded.body, env.BUCKET.lastGetBody);
  assert.deepEqual(await downloaded.bytes(), Uint8Array.of(0, 1, 2, 255));
  assert.deepEqual(env.BUCKET.getCalls, ["att/att-1"]);

  const replacement = await readJson(await upload(env, "att-1", "item_2", Uint8Array.of(3)));
  assert.equal(replacement.contentType, binaryType);
  assert.equal(replacement.size, 1);
  assert.deepEqual(await readJson(await call(env, "/api/stats")), {
    exists: true, vaultId: "vault-1", keyVersion: 1, currentRev: 0, activeItems: 0, attachmentCount: 1, attachmentBytes: 1
  });
  const oversizedType = "application/" + "x".repeat(260);
  const sanitized = await readJson(await upload(env, "att-1", "item_2", Uint8Array.of(5), {
    "X-Mixia-Content-Type": "  " + oversizedType + "  "
  }));
  assert.equal(sanitized.contentType, oversizedType.slice(0, 256));
  assert.equal(env.BUCKET.objects.get("att/att-1").metadata.customMetadata.originalContentType, sanitized.contentType);
  assert.equal(env.DB.sqlite.prepare("SELECT content_type FROM attachments WHERE id = 'att-1'").get().content_type, sanitized.contentType);
});

test("附件标识、所属条目、长度及空请求体校验，缺失对象返回 404", async (t) => {
  const env = setup(t, { MAX_ATTACHMENT_BYTES: "3" });
  for (const method of ["GET", "HEAD", "PUT"]) {
    for (const id of ["", "a.b", "a%2Fb", "a%00", "a/b", "%ff", "a".repeat(129)]) {
      await expectError(await call(env, "/api/attachments/" + id, { method }), 400, "INVALID_ID");
    }
  }
  for (const method of ["GET", "HEAD"]) {
    await expectError(await call(env, "/api/attachments/missing", { method }), 404, "ATTACHMENT_NOT_FOUND");
  }
  const uploadRequest = (itemId, length, body = null) => call(env, "/api/attachments/att", {
    method: "PUT",
    body,
    headers: { ...(itemId === null ? {} : { "X-Mixia-Item-Id": itemId }), ...(length === null ? {} : { "Content-Length": length }) }
  });
  await expectError(await uploadRequest(null, "1"), 400, "INVALID_ID");
  await expectError(await uploadRequest("item/1", "1"), 400, "INVALID_ID");
  for (const length of [null, "", "0", "-1", "1.2", "1e1", "+1", "1, 1", "abc"]) {
    await expectError(await uploadRequest("item", length), 411, "LENGTH_REQUIRED");
  }
  for (const length of ["4", "9".repeat(400)]) {
    await expectError(await uploadRequest("item", length), 413, "PAYLOAD_TOO_LARGE");
  }
  await expectError(await uploadRequest("item", "1"), 400, "INVALID_BODY");
  assert.equal(env.BUCKET.objects.size, 0);
  assert.equal((await readJson(await upload(env, "att", "item"))).size, 3);
});

test("R2 已写入但 D1 登记事务失败时，下次写入通过 R2 元数据补登记", async (t) => {
  const env = setup(t);
  await initialize(env);
  env.DB.sqlite.exec(`
    CREATE TRIGGER reject_registration BEFORE INSERT ON attachments
    WHEN NEW.id = 'recover'
    BEGIN SELECT RAISE(ABORT, '模拟登记故障'); END;
  `);
  await expectError(await upload(env, "recover", "owner", Uint8Array.of(9, 8), { "X-Mixia-Content-Type": "image/png" }), 500, "INTERNAL_ERROR");
  assert.ok(env.BUCKET.objects.has("att/recover"));
  assert.equal((await readJson(await call(env, "/api/stats"))).attachmentCount, 0);
  env.DB.sqlite.exec("DROP TRIGGER reject_registration");
  await readJson(await push(env, []));
  const rows = env.DB.sqlite.prepare("SELECT id, item_id, size, content_type FROM attachments").all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [{ id: "recover", item_id: "owner", size: 2, content_type: "image/png" }]);
  assert.deepEqual(env.BUCKET.headCalls, ["att/recover"]);
});

test("孤立附件同时从 R2 和 D1 回收，仍被活动条目引用的对象保留", async (t) => {
  const env = setup(t);
  await initialize(env);
  for (const id of ["shared", "lone", "lone-extra"]) {
    await readJson(await upload(env, id, "a"));
  }
  env.BUCKET.seed("att/unregistered");
  await readJson(await push(env, [
    change("a", { attachmentIds: ["shared", "lone", "unregistered"] }),
    change("b", { attachmentIds: ["shared", "lone-extra"] })
  ]));
  await readJson(await push(env, [change("a", { baseRev: 1, isDeleted: true })]));
  assert.deepEqual([...env.BUCKET.objects.keys()], ["att/shared", "att/lone-extra"]);
  assert.equal((await readJson(await call(env, "/api/stats"))).attachmentCount, 2);
  assert.equal((await readJson(await call(env, "/api/stats"))).activeItems, 1);
  await readJson(await push(env, [change("b", { baseRev: 2, attachmentIds: ["lone-extra"] })]));
  assert.deepEqual([...env.BUCKET.objects.keys()], ["att/lone-extra"]);
  assert.deepEqual(env.DB.sqlite.prepare("SELECT id FROM attachments").all().map(({ id }) => id), ["lone-extra"]);
  assert.equal((await readJson(await call(env, "/api/stats"))).attachmentBytes, 3);
});

test("同一批次转移附件关联时保留原对象，R2 删除失败后可恢复孤立回收", async (t) => {
  const env = setup(t);
  await initialize(env);
  await readJson(await upload(env, "moving", "a"));
  await readJson(await push(env, [change("a", { attachmentIds: ["moving"] })]));
  await readJson(await push(env, [change("a", { baseRev: 1 }), change("b", { attachmentIds: ["moving"] })]));
  assert.deepEqual(env.BUCKET.deleteCalls, []);

  const changeToRetry = [change("b", { baseRev: 3, isDeleted: true })];
  env.BUCKET.beforeDelete = () => { throw new Error("模拟 R2 临时故障"); };
  await expectError(await push(env, changeToRetry), 500, "INTERNAL_ERROR");
  assert.ok(env.BUCKET.objects.has("att/moving"));
  assert.equal((await readJson(await call(env, "/api/stats"))).currentRev, 4);
  assert.equal((await readJson(await call(env, "/api/stats"))).attachmentCount, 0);
  env.BUCKET.beforeDelete = undefined;
  const retry = await readJson(await push(env, changeToRetry));
  assert.equal(retry.currentRev, 4);
  assert.equal(retry.conflicts[0].serverRecord.isDeleted, true);
  assert.deepEqual(retry.accepted, []);
  assert.equal(env.BUCKET.objects.size, 0);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS count FROM attachments").get().count, 0);
});

test("强制重置清理多页 R2 前缀及 D1 数据，并给新密匣保留递增游标", async (t) => {
  const env = setup(t);
  await initialize(env);
  await readJson(await push(env, [change("active"), change("deleted", { isDeleted: true })]));
  await readJson(await upload(env, "registered", "active"));
  env.DB.sqlite.exec("INSERT INTO attachments (id, item_id, size, created_at) VALUES ('missing', 'active', 42, 1)");
  env.BUCKET.seed("att/no-row-a");
  env.BUCKET.seed("att/no-row-b");
  env.BUCKET.seed("att/no-row-c");
  env.BUCKET.seed("other/keep");
  env.BUCKET.pageSize = 2;
  const reset = await readJson(await putMeta(env, { forceReset: true, vaultId: "vault-2", expectedKeyVersion: 0 }));
  assert.equal(reset.currentRev, 3);
  assert.equal(reset.vaultId, "vault-2");
  assert.deepEqual(env.BUCKET.listCalls, [
    { prefix: "att/", limit: 1000, cursor: undefined },
    { prefix: "att/", limit: 1000, cursor: "att/no-row-b" }
  ]);
  assert.deepEqual([...env.BUCKET.objects.keys()], ["other/keep"]);
  for (const table of ["items", "attachments"]) {
    assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS count FROM " + table).get().count, 0);
  }
  const metaIds = env.DB.sqlite.prepare("SELECT id FROM vault_meta ORDER BY id").all().map(({ id }) => id);
  assert.deepEqual(metaIds, ["vault", "worker-reset-generation"]);
  await expectError(await call(env, "/api/sync?vaultId=vault-1&since=2"), 409, "VAULT_MISMATCH");
  assert.deepEqual(await readJson(await call(env, "/api/sync?vaultId=vault-2&since=2")), {
    vaultId: "vault-2", keyVersion: 1, currentRev: 3, hasMore: false, nextSince: 3, items: []
  });
  const next = await readJson(await push(env, [change("new")], { vaultId: "vault-2" }));
  assert.equal(next.accepted[0].rev, 4);
});

test("重置部分失败时保留待清理标记，重试完成后游标只递增一次", async (t) => {
  const env = setup(t);
  await initialize(env);
  await readJson(await push(env, [change("old")]));
  env.BUCKET.pageSize = 1;
  env.BUCKET.seed("att/a");
  env.BUCKET.seed("att/b");
  env.BUCKET.beforeDelete = (keys) => { if (keys.includes("att/b")) throw new Error("模拟第二页故障"); };
  await expectError(await putMeta(env, { forceReset: true }), 500, "INTERNAL_ERROR");
  assert.deepEqual([...env.BUCKET.objects.keys()], ["att/b"]);
  assert.equal((await readJson(await call(env, "/api/meta"))).currentRev, 1);
  await expectError(await push(env, [change("new")]), 503, "SYNC_RESET_PENDING");
  await expectError(await upload(env, "new", "old"), 503, "SYNC_RESET_PENDING");
  await expectError(await putMeta(env, { keyVersion: 2 }), 503, "SYNC_RESET_PENDING");
  env.BUCKET.beforeDelete = undefined;
  assert.equal((await readJson(await putMeta(env, { forceReset: true }))).currentRev, 2);
  assert.equal(env.BUCKET.objects.size, 0);
});

test("大附件暂停流式上传时，文字推送和另一个附件上传均能完成", { timeout: 6000 }, async (t) => {
  const env = setup(t);
  await initialize(env);
  const paused = Promise.withResolvers();
  const release = Promise.withResolvers();
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const body = new ReadableStream({
    async pull(controller) {
      if (sent === 1) {
        paused.resolve();
        await release.promise;
      }
      controller.enqueue(chunk);
      if (++sent === 20) controller.close();
    }
  }, { highWaterMark: 0 });
  const uploading = call(env, "/api/attachments/large", {
    method: "PUT",
    body,
    headers: { "Content-Length": String(20 * chunk.length), "X-Mixia-Item-Id": "a" }
  });

  await paused.promise;
  try {
    assert.equal(env.DB.sqlite.prepare("SELECT 1 FROM vault_meta WHERE id = 'worker-write-lock'").get(), undefined);
    const [pushed, uploaded] = await Promise.all([
      push(env, [change("a")]).then((response) => readJson(response)),
      upload(env, "other", "a").then((response) => readJson(response))
    ]);
    assert.equal(pushed.currentRev, 1);
    assert.equal(uploaded.ok, true);
    assert.equal(env.BUCKET.objects.has("att/large"), false);
    assert.equal((await readJson(await putMeta(env, { keyVersion: 2 }))).keyVersion, 2);
  } finally {
    release.resolve();
  }
  assert.equal((await readJson(await uploading)).size, 20 * chunk.length);
  assert.equal((await readJson(await call(env, "/api/stats"))).attachmentCount, 2);
});

test("同密匣重置可先于上传结束，旧上传返回 503 并清理 R2 对象", { timeout: 5000 }, async (t) => {
  const env = setup(t);
  await initialize(env);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  env.BUCKET.beforePut = async (key) => {
    if (key !== "att/overlap") return;
    entered.resolve();
    await release.promise;
  };
  const uploading = upload(env, "overlap", "a");
  await entered.promise;
  try {
    const reset = await readJson(await putMeta(env, { forceReset: true }));
    assert.equal(reset.vaultId, "vault-1");
    assert.equal(reset.currentRev, 1);
    await expectError(await upload(env, "overlap", "new-item"), 503, "SYNC_WRITE_BUSY");
  } finally {
    release.resolve();
  }
  await expectError(await uploading, 503, "SYNC_RESET_PENDING");
  assert.deepEqual(env.BUCKET.deleteCalls, [["att/overlap"]]);
  assert.equal(env.BUCKET.objects.size, 0);
  assert.equal((await readJson(await call(env, "/api/stats"))).attachmentCount, 0);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS count FROM attachments").get().count, 0);
  assert.equal((await readJson(await upload(env, "overlap", "new-item"))).ok, true);
});

test("重置仍持有全局锁时，先前开始的上传可立即清理迟到对象", { timeout: 5000 }, async (t) => {
  const env = setup(t);
  await initialize(env);
  env.BUCKET.seed("att/old");
  const uploading = Promise.withResolvers();
  const finishUpload = Promise.withResolvers();
  const resetting = Promise.withResolvers();
  const finishReset = Promise.withResolvers();
  env.BUCKET.beforePut = async (key) => {
    assert.equal(key, "att/late");
    uploading.resolve();
    await finishUpload.promise;
  };
  env.BUCKET.beforeDelete = async (keys) => {
    if (keys.includes("att/old")) {
      resetting.resolve();
      await finishReset.promise;
    }
  };
  const uploadResponse = upload(env, "late", "a");
  await uploading.promise;
  const resetResponse = putMeta(env, { forceReset: true });
  try {
    await resetting.promise;
    await expectError(await upload(env, "blocked", "b"), 503, "SYNC_RESET_PENDING");
    finishUpload.resolve();
    await expectError(await uploadResponse, 503, "SYNC_RESET_PENDING");
    assert.equal(env.BUCKET.objects.has("att/late"), false);
    assert.ok(env.BUCKET.objects.has("att/old"));
  } finally {
    finishUpload.resolve();
    finishReset.resolve();
  }
  assert.equal((await readJson(await resetResponse)).currentRev, 1);
  assert.equal(env.BUCKET.objects.size, 0);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS count FROM attachments").get().count, 0);
});
