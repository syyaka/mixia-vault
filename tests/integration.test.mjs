import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import worker from "../worker/src/index.js";

const require = createRequire(import.meta.url);
const SyncCore = require("../sync-core.js");
const schemaSql = readFileSync(new URL("../worker/schema.sql", import.meta.url), "utf8");

/**
 * 基于 Node.js 24 原生 SQLite 的真实 D1 + R2 环境模拟器
 * 确保前后端联调验收测试执行真实的 worker/schema.sql 与全部 SQL 语句
 */
function createRealSqliteEnv(t, overrides = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(schemaSql);
  t.after(() => sqlite.close());

  const r2Objects = new Map();

  function makeStatement(sql, params = []) {
    const execute = () => {
      const stmt = sqlite.prepare(sql);
      if (stmt.columns().length > 0) {
        return { success: true, results: stmt.all(...params), meta: { changes: 0 } };
      }
      const { changes } = stmt.run(...params);
      return { success: true, results: [], meta: { changes } };
    };
    return {
      bind: (...values) => makeStatement(sql, values),
      run: async () => execute(),
      all: async () => execute(),
      first: async () => execute().results[0] ?? null,
      _execute: execute
    };
  }

  const DB = {
    prepare: (sql) => makeStatement(sql),
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((stmt) => stmt._execute());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    }
  };

  async function readStreamToUint8Array(body) {
    if (body instanceof Uint8Array) return new Uint8Array(body);
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (typeof body === "string") return new TextEncoder().encode(body);
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const view = value instanceof Uint8Array ? value : new Uint8Array(value);
        chunks.push(view);
        total += view.byteLength;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }
      return merged;
    }
    return new Uint8Array(0);
  }

  const BUCKET = {
    async put(key, value, options = {}) {
      const bytes = await readStreamToUint8Array(value);
      const entry = {
        key,
        bytes,
        size: bytes.byteLength,
        httpEtag: `"etag-${key}-${bytes.byteLength}"`,
        uploaded: new Date(),
        httpMetadata: options.httpMetadata || {},
        customMetadata: options.customMetadata || {}
      };
      r2Objects.set(key, entry);
      return entry;
    },
    async head(key) {
      const entry = r2Objects.get(key);
      if (!entry) return null;
      return {
        key: entry.key,
        size: entry.size,
        httpEtag: entry.httpEtag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata
      };
    },
    async get(key) {
      const entry = r2Objects.get(key);
      if (!entry) return null;
      return {
        key: entry.key,
        size: entry.size,
        httpEtag: entry.httpEtag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(entry.bytes));
            controller.close();
          }
        })
      };
    },
    async delete(keys) {
      for (const k of [keys].flat()) r2Objects.delete(k);
    },
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const keys = [...r2Objects.keys()]
        .sort()
        .filter((k) => k.startsWith(prefix) && (cursor === undefined || k > cursor));
      const page = keys.slice(0, limit);
      const truncated = page.length < keys.length;
      return {
        objects: page.map((k) => {
          const obj = r2Objects.get(k);
          return { key: obj.key, size: obj.size, httpEtag: obj.httpEtag, uploaded: obj.uploaded };
        }),
        truncated,
        cursor: truncated ? page.at(-1) : undefined
      };
    }
  };

  return {
    env: {
      DB,
      BUCKET,
      SYNC_TOKEN: "test-super-secret-token-2026",
      ALLOWED_ORIGIN: "*",
      MAX_ATTACHMENT_BYTES: String(95 * 1024 * 1024),
      ...overrides
    },
    sqlite,
    r2Objects
  };
}

function createWorkerFetch(env) {
  return async (url, init = {}) => {
    const reqInit = {
      method: init.method || "GET",
      headers: init.headers || {}
    };
    if (init.body !== undefined) {
      reqInit.body = init.body;
      reqInit.duplex = "half";
    }
    const request = new Request(url, reqInit);
    return worker.fetch(request, env, { waitUntil() {} });
  };
}

test("端到端闭环 1：Windows 加密上传 2MB 附件与备忘 -> iPad 端接入解锁并按需流式解密还原", async (t) => {
  const { env, sqlite, r2Objects } = createRealSqliteEnv(t);
  const client = SyncCore.createSyncClient({
    baseUrl: "https://mixia-sync.example.workers.dev",
    token: env.SYNC_TOKEN,
    fetchImpl: createWorkerFetch(env)
  });

  const health = await client.health();
  assert.equal(health.ok, true);
  assert.equal(health.service, "mixia-sync");

  const password = "MyStrongPassword#2026";
  const winVault = await SyncCore.createVaultV2(password, "vault-main-001", 100000);
  const metaPut = await client.putMeta(SyncCore.serializeMetaForCloud(winVault.meta));
  assert.equal(metaPut.ok, true);

  // 构造 2 MB 模拟日常文件并在 Windows 端加密打包上传
  const rawAttachment = new Uint8Array(2 * 1024 * 1024);
  for (let i = 0; i < rawAttachment.length; i += 1) rawAttachment[i] = (i * 31) & 0xff;
  const itemId = "item-doc-001";
  const attId = "att-pdf-001";

  const encAtt = await SyncCore.encryptBytes(rawAttachment, winVault.key, `attachment:${attId}`);
  const framed = SyncCore.packEncryptedAttachment(encAtt.iv, encAtt.ciphertext);
  let uploadFinalLoaded = 0;
  const uploadResp = await client.uploadAttachment(attId, itemId, "application/pdf", framed, (loaded) => {
    uploadFinalLoaded = loaded;
  });
  assert.equal(uploadResp.ok, true);
  assert.equal(uploadFinalLoaded, framed.byteLength);

  // 核查 R2 中存储的是 MXA1 密文帧而非明文
  const r2Stored = r2Objects.get(`att/${attId}`);
  assert.ok(r2Stored);
  assert.equal(String.fromCharCode(...r2Stored.bytes.slice(0, 4)), "MXA1");

  // 加密备忘录并推送至云端
  const plainItem = {
    id: itemId,
    title: "宽带账号与路由器固件",
    content: "管理员密码见正文，附固件包",
    tags: ["日常", "网络"],
    pinned: true,
    createdAt: 1700000000000,
    updatedAt: 1700000000500,
    deletedAt: null,
    files: [{ id: attId, name: "router.bin", type: "application/octet-stream", size: rawAttachment.byteLength, lastModified: 1700000000000 }],
    links: [{ id: "link-router", title: "管理页面", url: "http://192.168.1.1:8080/" }],
    secrets: [{ id: "secret-router", label: "路由器", username: "admin", value: "  模拟密码#2026  " }]
  };
  const encItem = await SyncCore.encryptText(JSON.stringify(plainItem), winVault.key, `item:${itemId}`);
  const pushResp = await client.pushSync({
    vaultId: winVault.meta.vaultId,
    keyVersion: 1,
    changes: [
      {
        id: itemId,
        baseRev: 0,
        clientUpdatedAt: plainItem.updatedAt,
        isDeleted: false,
        iv: SyncCore.bytesToBase64(encItem.iv),
        ciphertext: SyncCore.bytesToBase64(encItem.ciphertext),
        attachmentIds: [attId]
      }
    ]
  });
  assert.equal(pushResp.accepted.length, 1);
  assert.equal(pushResp.conflicts.length, 0);

  // 核查真实 SQLite 中绝不泄露明文标题
  const dbRow = sqlite.prepare("SELECT ciphertext FROM items WHERE id = ?").get(itemId);
  assert.ok(!dbRow.ciphertext.includes("路由器"));

  // iPad 新设备连接云端拉取 Meta -> 输主密码解锁 -> 拉取记录 -> 按需流式下载附件解密
  const cloudMetaResp = await client.getMeta();
  assert.equal(cloudMetaResp.exists, true);
  const ipadMeta = SyncCore.deserializeMetaFromCloud(cloudMetaResp);
  const ipadUnlocked = await SyncCore.unlockVaultAny(password, ipadMeta);
  assert.equal(ipadUnlocked.isV1, false);

  const pullResp = await client.pullSync({ since: 0, vaultId: ipadMeta.vaultId });
  assert.equal(pullResp.items.length, 1);
  const pulled = pullResp.items[0];
  const decodedJson = await SyncCore.decryptText(
    SyncCore.base64ToBytes(pulled.ciphertext),
    SyncCore.base64ToBytes(pulled.iv),
    ipadUnlocked.key,
    `item:${pulled.id}`
  );
  assert.deepEqual(JSON.parse(decodedJson), plainItem);

  let downloadProgressHits = 0;
  const downloadedFrame = await client.downloadAttachment(attId, () => {
    downloadProgressHits += 1;
  });
  assert.ok(downloadProgressHits > 0);
  const unpacked = SyncCore.unpackEncryptedAttachment(downloadedFrame);
  const decryptedBytes = new Uint8Array(
    await SyncCore.decryptBytes(unpacked.ciphertext, unpacked.iv, ipadUnlocked.key, `attachment:${attId}`)
  );
  assert.deepEqual(decryptedBytes, rawAttachment);

  const stats = await client.getStats();
  assert.equal(stats.activeItems, 1);
  assert.equal(stats.attachmentCount, 1);
  assert.equal(stats.attachmentBytes, framed.byteLength);
});

test("端到端闭环 2：更改主密码无需重传历史附件，且旧 keyVersion 设备被安全拦截", async (t) => {
  const { env } = createRealSqliteEnv(t);
  const client = SyncCore.createSyncClient({
    baseUrl: "https://mixia-sync.example.workers.dev",
    token: env.SYNC_TOKEN,
    fetchImpl: createWorkerFetch(env)
  });

  const oldPass = "OldPassword123";
  const newPass = "NewPassword456!";
  const vault = await SyncCore.createVaultV2(oldPass, "vault-pwd-001", 100000);
  await client.putMeta(SyncCore.serializeMetaForCloud(vault.meta));

  // 上传一条加密附件（改密码期间全程不触碰 R2）
  const sample = new TextEncoder().encode("历史大文件内容不变");
  const encAtt = await SyncCore.encryptBytes(sample, vault.key, "attachment:att-old-1");
  await client.uploadAttachment("att-old-1", "item-1", "text/plain", SyncCore.packEncryptedAttachment(encAtt.iv, encAtt.ciphertext));

  const newMeta = await SyncCore.rewrapVaultPassword(vault.meta, vault.dekRaw, newPass, 100000);
  assert.equal(newMeta.keyVersion, 2);
  await client.putMeta({
    ...SyncCore.serializeMetaForCloud(newMeta),
    expectedKeyVersion: 1
  });

  // 旧 keyVersion=1 设备推送被 409 拦截
  await assert.rejects(
    () =>
      client.pushSync({
        vaultId: vault.meta.vaultId,
        keyVersion: 1,
        changes: [
          {
            id: "item-stale",
            baseRev: 0,
            clientUpdatedAt: Date.now(),
            isDeleted: false,
            iv: "AAAA",
            ciphertext: "BBBB",
            attachmentIds: []
          }
        ]
      }),
    (err) => err.status === 409 && err.code === "KEY_VERSION_CONFLICT"
  );

  // 新设备拉取最新 Meta：旧密码失效，新密码成功解锁并解密旧附件
  const latestMeta = SyncCore.deserializeMetaFromCloud(await client.getMeta());
  await assert.rejects(() => SyncCore.unlockVaultAny(oldPass, latestMeta), (err) => err.code === "WRONG_PASSWORD");
  const unlockedNew = await SyncCore.unlockVaultAny(newPass, latestMeta);

  const frame = await client.downloadAttachment("att-old-1");
  const { iv, ciphertext } = SyncCore.unpackEncryptedAttachment(frame);
  const plain = new TextDecoder().decode(await SyncCore.decryptBytes(ciphertext, iv, unlockedNew.key, "attachment:att-old-1"));
  assert.equal(plain, "历史大文件内容不变");
});

test("端到端闭环 3 & 4：离线并发冲突生成副本零丢失 + 永久删除自动清理 R2 孤立附件", async (t) => {
  const { env, sqlite } = createRealSqliteEnv(t);
  const client = SyncCore.createSyncClient({
    baseUrl: "https://mixia-sync.example.workers.dev",
    token: env.SYNC_TOKEN,
    fetchImpl: createWorkerFetch(env)
  });

  const vault = await SyncCore.createVaultV2("ConflictPass88", "vault-conflict-001", 100000);
  await client.putMeta(SyncCore.serializeMetaForCloud(vault.meta));

  const attBytes = new TextEncoder().encode("会被清理的孤立附件");
  const encAtt = await SyncCore.encryptBytes(attBytes, vault.key, "attachment:att-clean-1");
  await client.uploadAttachment("att-clean-1", "item-shared", "text/plain", SyncCore.packEncryptedAttachment(encAtt.iv, encAtt.ciphertext));
  assert.equal((await client.headAttachment("att-clean-1")).exists, true);

  const encV1 = await SyncCore.encryptText(JSON.stringify({ id: "item-shared", title: "初稿", content: "v1" }), vault.key, "item:item-shared");
  const r1 = await client.pushSync({
    vaultId: vault.meta.vaultId,
    keyVersion: 1,
    changes: [{ id: "item-shared", baseRev: 0, clientUpdatedAt: 100, isDeleted: false, iv: SyncCore.bytesToBase64(encV1.iv), ciphertext: SyncCore.bytesToBase64(encV1.ciphertext), attachmentIds: ["att-clean-1"] }]
  });
  const rev1 = r1.accepted[0].rev;

  // 设备 A 基于 rev1 推送 v2 成功
  const encA = await SyncCore.encryptText(JSON.stringify({ id: "item-shared", title: "设备A修改", content: "A" }), vault.key, "item:item-shared");
  const rA = await client.pushSync({
    vaultId: vault.meta.vaultId,
    keyVersion: 1,
    changes: [{ id: "item-shared", baseRev: rev1, clientUpdatedAt: 200, isDeleted: false, iv: SyncCore.bytesToBase64(encA.iv), ciphertext: SyncCore.bytesToBase64(encA.ciphertext), attachmentIds: ["att-clean-1"] }]
  });
  assert.equal(rA.accepted.length, 1);
  const rev2 = rA.accepted[0].rev;

  // 设备 B 离线也基于 rev1 推送 -> 乐观锁拒绝并返回 serverRecord
  const localItemB = { id: "item-shared", title: "设备B修改", content: "B", files: [] };
  const encB = await SyncCore.encryptText(JSON.stringify(localItemB), vault.key, "item:item-shared");
  const rB = await client.pushSync({
    vaultId: vault.meta.vaultId,
    keyVersion: 1,
    changes: [{ id: "item-shared", baseRev: rev1, clientUpdatedAt: 250, isDeleted: false, iv: SyncCore.bytesToBase64(encB.iv), ciphertext: SyncCore.bytesToBase64(encB.ciphertext), attachmentIds: [] }]
  });
  assert.equal(rB.accepted.length, 0);
  assert.equal(rB.conflicts.length, 1);
  assert.equal(rB.conflicts[0].serverRecord.rev, rev2);

  // 设备 B 构造冲突副本并补推
  const conflictCopy = SyncCore.buildConflictCopyItem(localItemB);
  assert.ok(conflictCopy.title.startsWith("[同步冲突副本] "));
  const encCopy = await SyncCore.encryptText(JSON.stringify(conflictCopy), vault.key, `item:${conflictCopy.id}`);
  const rCopy = await client.pushSync({
    vaultId: vault.meta.vaultId,
    keyVersion: 1,
    changes: [{ id: conflictCopy.id, baseRev: 0, clientUpdatedAt: conflictCopy.updatedAt, isDeleted: false, iv: SyncCore.bytesToBase64(encCopy.iv), ciphertext: SyncCore.bytesToBase64(encCopy.ciphertext), attachmentIds: [] }]
  });
  assert.equal(rCopy.accepted.length, 1);

  // 永久删除 item-shared -> 验证 R2 中 att-clean-1 与 D1 记录均被自动清理释放空间
  const rDel = await client.pushSync({
    vaultId: vault.meta.vaultId,
    keyVersion: 1,
    changes: [{ id: "item-shared", baseRev: rev2, clientUpdatedAt: 300, isDeleted: true, iv: null, ciphertext: null, attachmentIds: [] }]
  });
  assert.equal(rDel.accepted.length, 1);
  assert.equal((await client.headAttachment("att-clean-1")).exists, false);
  assert.equal(sqlite.prepare("SELECT id FROM attachments WHERE id = ?").get("att-clean-1"), undefined);
});

test("端到端闭环 5：向后兼容旧版 v1 单层密钥密匣解锁", async () => {
  const password = "LegacyV1Password";
  const salt = SyncCore.randomBytes(16);
  const v1Key = await SyncCore.derivePasswordKey(password, salt, 100000);
  const verifier = await SyncCore.encryptText(SyncCore.VERIFIER_TEXT, v1Key, "verifier");
  const v1Meta = { id: "vault", version: 1, salt, iterations: 100000, createdAt: Date.now(), verifier };

  const unlocked = await SyncCore.unlockVaultAny(password, v1Meta);
  assert.equal(unlocked.isV1, true);
  assert.equal(unlocked.dekRaw, null);
});
