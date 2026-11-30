(function (globalScope) {
  "use strict";

  const PBKDF2_ITERATIONS = 310000;
  const VERIFIER_TEXT = "MIXIA_VERIFIER_V1";
  const META_ID = "vault";
  const VAULT_VERSION_V2 = 2;
  // 留足 IV/魔数/GCM Tag 余量，稳妥控制在 Cloudflare Workers 100 MB 免费单请求上限之内
  const MAX_SYNC_ATTACHMENT_BYTES = 95 * 1024 * 1024;
  // 加密附件二进制封装魔数 "MXA1" (4 字节) + IV (12 字节) + 密文
  const ATTACHMENT_MAGIC = new Uint8Array([0x4d, 0x58, 0x41, 0x31]);
  const ATTACHMENT_HEADER_BYTES = 16;
  const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
  const DEFAULT_STALL_TIMEOUT_MS = 20000;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true });

  /**
   * 同步与加密专用错误类，保留结构化错误码和 HTTP 状态码
   */
  class SyncError extends Error {
    constructor(message, code = "SYNC_ERROR", status = 0, details = null) {
      super(message);
      this.name = "SyncError";
      this.code = code;
      this.status = status;
      this.details = details;
    }
  }

  function randomBytes(length) {
    return crypto.getRandomValues(new Uint8Array(length));
  }

  function bytesToBase64(bytes) {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== "undefined" && typeof btoa !== "function") {
      return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64");
    }
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < view.length; offset += chunkSize) {
      binary += String.fromCharCode(...view.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  }

  function base64ToBytes(value) {
    if (typeof value !== "string") {
      throw new SyncError("Base64 数据格式无效。", "INVALID_BASE64");
    }
    if (typeof Buffer !== "undefined" && typeof atob !== "function") {
      const buf = Buffer.from(value, "base64");
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  }

  function toUint8Array(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    throw new SyncError("二进制数据格式无效。", "INVALID_BYTES");
  }

  function toArrayBuffer(value) {
    const view = toUint8Array(value);
    return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
  }

  /**
   * 通过 PBKDF2-SHA-256 从主密码派生 256 位 AES-GCM 密钥（v1 主密钥 / v2 KEK）
   */
  async function derivePasswordKey(password, salt, iterations = PBKDF2_ITERATIONS) {
    const material = await crypto.subtle.importKey(
      "raw",
      encoder.encode(password),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: toUint8Array(salt),
        iterations,
        hash: "SHA-256"
      },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function importAesKey(rawBytes) {
    return crypto.subtle.importKey(
      "raw",
      toUint8Array(rawBytes),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function encryptBytes(bytes, key, additionalData = "") {
    const iv = randomBytes(12);
    const algorithm = { name: "AES-GCM", iv };
    if (additionalData) algorithm.additionalData = encoder.encode(additionalData);
    const ciphertext = await crypto.subtle.encrypt(algorithm, key, toUint8Array(bytes));
    return { iv, ciphertext };
  }

  async function decryptBytes(ciphertext, iv, key, additionalData = "") {
    const algorithm = { name: "AES-GCM", iv: toUint8Array(iv) };
    if (additionalData) algorithm.additionalData = encoder.encode(additionalData);
    return crypto.subtle.decrypt(algorithm, key, toUint8Array(ciphertext));
  }

  async function encryptText(value, key, additionalData = "") {
    return encryptBytes(encoder.encode(value), key, additionalData);
  }

  async function decryptText(ciphertext, iv, key, additionalData = "") {
    const plaintext = await decryptBytes(ciphertext, iv, key, additionalData);
    return decoder.decode(plaintext);
  }

  /**
   * 创建 v2 双层密钥密匣：随机 DEK 加密数据，主密码派生 KEK 包裹 DEK
   */
  async function createVaultV2(password, vaultId = crypto.randomUUID(), iterations = PBKDF2_ITERATIONS) {
    const salt = randomBytes(16);
    const kek = await derivePasswordKey(password, salt, iterations);
    const dekRaw = randomBytes(32);
    const key = await importAesKey(dekRaw);
    const wrappedDek = await encryptBytes(dekRaw, kek, "wrapped-dek");
    const verifier = await encryptText(VERIFIER_TEXT, key, "verifier");
    const meta = {
      id: META_ID,
      vaultId,
      version: VAULT_VERSION_V2,
      keyVersion: 1,
      salt,
      iterations,
      createdAt: Date.now(),
      wrappedDek,
      verifier
    };
    return { meta, key, dekRaw };
  }

  /**
   * 兼容解锁 v1（单层密钥）与 v2（双层 DEK/KEK）密匣
   */
  async function unlockVaultAny(password, meta) {
    if (!meta || !meta.salt || !meta.verifier) {
      throw new SyncError("密匣元数据不完整。", "INVALID_META");
    }
    const iterations = Number(meta.iterations) || PBKDF2_ITERATIONS;
    const kek = await derivePasswordKey(password, meta.salt, iterations);

    if (meta.version === VAULT_VERSION_V2 && meta.wrappedDek) {
      let dekRawBuffer;
      try {
        dekRawBuffer = await decryptBytes(
          meta.wrappedDek.ciphertext,
          meta.wrappedDek.iv,
          kek,
          "wrapped-dek"
        );
      } catch {
        throw new SyncError("主密码不正确。", "WRONG_PASSWORD");
      }
      const dekRaw = new Uint8Array(dekRawBuffer);
      const key = await importAesKey(dekRaw);
      try {
        const plain = await decryptText(meta.verifier.ciphertext, meta.verifier.iv, key, "verifier");
        if (plain !== VERIFIER_TEXT) throw new Error("verifier mismatch");
      } catch {
        dekRaw.fill(0);
        throw new SyncError("主密码不正确或密匣校验失败。", "WRONG_PASSWORD");
      }
      return { key, dekRaw, isV1: false };
    }

    // 兼容旧版 v1：主密码派生密钥直接用于加解密
    let plain;
    try {
      plain = await decryptText(meta.verifier.ciphertext, meta.verifier.iv, kek, "verifier");
    } catch {
      throw new SyncError("主密码不正确。", "WRONG_PASSWORD");
    }
    if (plain !== VERIFIER_TEXT) {
      throw new SyncError("主密码不正确。", "WRONG_PASSWORD");
    }
    return { key: kek, dekRaw: null, isV1: true };
  }

  /**
   * v2 更改主密码：保持 DEK 不变，仅用新密码重新包裹 DEK，无需重传所有历史附件
   */
  async function rewrapVaultPassword(meta, dekRaw, newPassword, iterations = PBKDF2_ITERATIONS) {
    if (!meta || meta.version !== VAULT_VERSION_V2 || !(dekRaw instanceof Uint8Array) || dekRaw.length !== 32) {
      throw new SyncError("当前密匣未启用双层密钥，无法直接更换密钥包装。", "INVALID_VAULT_VERSION");
    }
    const salt = randomBytes(16);
    const newKek = await derivePasswordKey(newPassword, salt, iterations);
    const wrappedDek = await encryptBytes(dekRaw, newKek, "wrapped-dek");
    const newMeta = {
      ...meta,
      id: META_ID,
      vaultId: meta.vaultId || crypto.randomUUID(),
      version: VAULT_VERSION_V2,
      keyVersion: Number(meta.keyVersion || 1) + 1,
      salt,
      iterations,
      changedAt: Date.now(),
      wrappedDek
    };
    return newMeta;
  }

  /**
   * 序列化 v2 元数据用于上传云端（全部二进制字段转 Base64，不含任何明文秘密）
   */
  function serializeMetaForCloud(meta) {
    if (!meta || meta.version !== VAULT_VERSION_V2 || !meta.wrappedDek) {
      throw new SyncError("仅支持同步 v2 双层密钥密匣元数据。", "UNSUPPORTED_META");
    }
    return {
      vaultId: meta.vaultId,
      version: VAULT_VERSION_V2,
      keyVersion: Number(meta.keyVersion || 1),
      meta: {
        id: META_ID,
        vaultId: meta.vaultId,
        version: VAULT_VERSION_V2,
        keyVersion: Number(meta.keyVersion || 1),
        salt: bytesToBase64(meta.salt),
        iterations: Number(meta.iterations || PBKDF2_ITERATIONS),
        createdAt: Number(meta.createdAt || Date.now()),
        changedAt: meta.changedAt ? Number(meta.changedAt) : undefined,
        wrappedDek: {
          iv: bytesToBase64(meta.wrappedDek.iv),
          ciphertext: bytesToBase64(meta.wrappedDek.ciphertext)
        },
        verifier: {
          iv: bytesToBase64(meta.verifier.iv),
          ciphertext: bytesToBase64(meta.verifier.ciphertext)
        }
      }
    };
  }

  /**
   * 反序列化云端返回的 v2 元数据为本地 IndexedDB 结构
   */
  function deserializeMetaFromCloud(payload) {
    const raw = payload?.meta;
    if (!raw || raw.version !== VAULT_VERSION_V2 || !raw.salt || !raw.wrappedDek || !raw.verifier) {
      throw new SyncError("云端密匣元数据格式不受支持或已损坏。", "INVALID_CLOUD_META");
    }
    const iterations = Number(raw.iterations) || PBKDF2_ITERATIONS;
    if (iterations < 100000 || iterations > 2000000) {
      throw new SyncError("云端密钥派生参数异常。", "INVALID_CLOUD_META");
    }
    return {
      id: META_ID,
      vaultId: String(payload.vaultId || raw.vaultId),
      version: VAULT_VERSION_V2,
      keyVersion: Number(payload.keyVersion || raw.keyVersion || 1),
      salt: base64ToBytes(raw.salt),
      iterations,
      createdAt: Number(raw.createdAt) || Date.now(),
      changedAt: raw.changedAt ? Number(raw.changedAt) : undefined,
      wrappedDek: {
        iv: base64ToBytes(raw.wrappedDek.iv),
        ciphertext: toArrayBuffer(base64ToBytes(raw.wrappedDek.ciphertext))
      },
      verifier: {
        iv: base64ToBytes(raw.verifier.iv),
        ciphertext: toArrayBuffer(base64ToBytes(raw.verifier.ciphertext))
      }
    };
  }

  /**
   * 打包加密附件为紧凑二进制帧：[MXA1 (4B)][IV (12B)][Ciphertext]
   */
  function packEncryptedAttachment(iv, ciphertext) {
    const ivBytes = toUint8Array(iv);
    const cipherBytes = toUint8Array(ciphertext);
    if (ivBytes.length !== 12) {
      throw new SyncError("附件加密 IV 长度必须为 12 字节。", "INVALID_IV");
    }
    const framed = new Uint8Array(ATTACHMENT_HEADER_BYTES + cipherBytes.length);
    framed.set(ATTACHMENT_MAGIC, 0);
    framed.set(ivBytes, 4);
    framed.set(cipherBytes, ATTACHMENT_HEADER_BYTES);
    return framed;
  }

  /**
   * 解包加密附件二进制帧
   */
  function unpackEncryptedAttachment(buffer) {
    const bytes = toUint8Array(buffer);
    if (bytes.length <= ATTACHMENT_HEADER_BYTES) {
      throw new SyncError("云端附件数据长度异常。", "INVALID_ATTACHMENT_FRAME");
    }
    for (let i = 0; i < ATTACHMENT_MAGIC.length; i += 1) {
      if (bytes[i] !== ATTACHMENT_MAGIC[i]) {
        throw new SyncError("云端附件文件头校验失败。", "INVALID_ATTACHMENT_FRAME");
      }
    }
    const iv = bytes.slice(4, ATTACHMENT_HEADER_BYTES);
    const ciphertext = bytes.slice(ATTACHMENT_HEADER_BYTES).buffer;
    return { iv, ciphertext };
  }

  function normalizeBaseUrl(rawUrl) {
    const trimmed = String(rawUrl || "").trim();
    if (!trimmed) throw new SyncError("请填写同步服务地址。", "INVALID_CONFIG");
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new SyncError("同步服务地址格式无效，请以 https:// 开头。", "INVALID_CONFIG");
    }
    if (!["https:", "http:"].includes(parsed.protocol)) {
      throw new SyncError("同步服务地址仅支持 http 或 https 协议。", "INVALID_CONFIG");
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  }

  async function parseJsonSafe(response) {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  function buildHttpError(status, payload, fallbackMessage) {
    const code = payload?.error?.code || `HTTP_${status}`;
    const message = payload?.error?.message || fallbackMessage || `云端同步请求失败（HTTP ${status}）。`;
    return new SyncError(message, code, status, payload?.error || null);
  }

  function isRetryableNetworkError(error) {
    return error?.code === "TIMEOUT" || error?.code === "NETWORK_ERROR" ||
      error?.name === "AbortError" || error?.name === "TypeError";
  }

  function createAutoSyncCircuitBreaker() {
    let reason = "";

    function reset() {
      reason = "";
    }

    return {
      isPaused: () => Boolean(reason),
      getReason: () => reason,
      getMessage: () => reason
        ? `已暂停自动同步（${reason === "timeout" ? "网络超时" : "网络异常"}），请手动点击重试。`
        : "",
      canAutoSync: () => !reason,
      onSyncFailure(error, { manual = false } = {}) {
        if (!manual && isRetryableNetworkError(error)) {
          reason = error.code === "TIMEOUT" ? "timeout" : "network";
        }
      },
      onSyncSuccess({ manual = false } = {}) {
        if (manual === true) reset();
      },
      reset
    };
  }

  async function withFetchTimeout(timeoutMs, timeoutMessage, networkMessage, operation) {
    const controller = new AbortController();
    let timer;
    let rejectTimeout;
    const timeout = new Promise((_, reject) => {
      rejectTimeout = reject;
    });

    function resetTimer() {
      clearTimeout(timer);
      timer = setTimeout(() => {
        rejectTimeout(new SyncError(timeoutMessage, "TIMEOUT"));
        controller.abort();
      }, timeoutMs);
    }

    resetTimer();
    try {
      return await Promise.race([timeout, operation(controller.signal, resetTimer)]);
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError(networkMessage, "NETWORK_ERROR");
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 创建云同步 HTTP 客户端（兼容浏览器与 Node.js 测试环境）
   */
  function createSyncClient({
    baseUrl,
    token,
    fetchImpl = null,
    xhrImpl = null,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS
  }) {
    const normalizedBase = normalizeBaseUrl(baseUrl);
    const authToken = String(token || "").trim();
    const doFetch = fetchImpl || globalScope.fetch?.bind(globalScope);
    if (!doFetch) {
      throw new SyncError("当前环境不支持网络请求（fetch 不可用）。", "NO_FETCH");
    }

    function authHeaders(extra = {}) {
      const headers = { ...extra };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      return headers;
    }

    function withRequestTimeout(networkMessage, operation) {
      return withFetchTimeout(
        requestTimeoutMs, "同步请求超时，请检查网络连接。", networkMessage, operation
      );
    }

    async function requestJson(path, { method = "GET", body = undefined, requireAuth = true } = {}) {
      const headers = requireAuth ? authHeaders() : {};
      let payloadBody;
      if (body !== undefined) {
        headers["Content-Type"] = "application/json; charset=utf-8";
        payloadBody = JSON.stringify(body);
      }
      return withRequestTimeout("无法连接到同步服务，请检查网络连接。", async (signal) => {
        const response = await doFetch(`${normalizedBase}${path}`, {
          method,
          headers,
          body: payloadBody,
          cache: "no-store",
          signal
        });
        const data = await parseJsonSafe(response);
        if (!response.ok) throw buildHttpError(response.status, data);
        return data;
      });
    }

    async function health() {
      return requestJson("/api/health", { requireAuth: false });
    }

    async function getMeta() {
      return requestJson("/api/meta");
    }

    async function putMeta(body) {
      return requestJson("/api/meta", { method: "PUT", body });
    }

    async function pullSync({ since = 0, limit = 200, vaultId = "" } = {}) {
      const params = new URLSearchParams({
        since: String(Math.max(0, Number(since) || 0)),
        limit: String(Math.min(500, Math.max(1, Number(limit) || 200)))
      });
      if (vaultId) params.set("vaultId", vaultId);
      return requestJson(`/api/sync?${params.toString()}`);
    }

    async function pushSync({ vaultId, keyVersion, changes }) {
      return requestJson("/api/sync", {
        method: "POST",
        body: { vaultId, keyVersion, changes }
      });
    }

    async function getStats() {
      return requestJson("/api/stats");
    }

    async function headAttachment(attachmentId) {
      return withRequestTimeout("检查云端附件失败，请检查网络连接。", async (signal) => {
        const response = await doFetch(`${normalizedBase}/api/attachments/${encodeURIComponent(attachmentId)}`, {
          method: "HEAD",
          headers: authHeaders(),
          cache: "no-store",
          signal
        });
        if (response.status === 404) return { exists: false, size: 0 };
        if (!response.ok) {
          throw buildHttpError(response.status, null, `检查云端附件失败（HTTP ${response.status}）。`);
        }
        return { exists: true, size: Number(response.headers.get("content-length") || 0) };
      });
    }

    /**
     * 上传加密附件帧，浏览器环境优先使用 XMLHttpRequest 上报精确上传进度
     */
    async function uploadAttachment(attachmentId, itemId, contentType, framedBytes, onProgress = null) {
      const payload = toUint8Array(framedBytes);
      if (payload.byteLength > MAX_SYNC_ATTACHMENT_BYTES + ATTACHMENT_HEADER_BYTES + 64) {
        throw new SyncError("加密附件体积超过云同步上限（95 MB）。", "PAYLOAD_TOO_LARGE", 413);
      }
      const url = `${normalizedBase}/api/attachments/${encodeURIComponent(attachmentId)}`;
      const XhrCtor = xhrImpl || (!fetchImpl && typeof globalScope.XMLHttpRequest === "function" ? globalScope.XMLHttpRequest : null);
      const timeoutMessage = "附件上传长时间无进展，已自动中止。";
      const networkMessage = "附件上传网络中断，请稍后重试。";

      if (XhrCtor) {
        let timer;
        return new Promise((resolve, reject) => {
          const xhr = new XhrCtor();
          xhr.open("PUT", url, true);
          if (authToken) xhr.setRequestHeader("Authorization", `Bearer ${authToken}`);
          xhr.setRequestHeader("Content-Type", "application/octet-stream");
          xhr.setRequestHeader("X-Mixia-Item-Id", String(itemId));
          xhr.setRequestHeader("X-Mixia-Content-Type", String(contentType || "application/octet-stream"));
          let lastLoaded = 0;
          function resetTimer() {
            clearTimeout(timer);
            timer = setTimeout(() => {
              reject(new SyncError(timeoutMessage, "TIMEOUT"));
              xhr.abort();
            }, stallTimeoutMs);
          }

          if (xhr.upload) {
            xhr.upload.onprogress = (event) => {
              if (event.loaded <= lastLoaded) return;
              lastLoaded = event.loaded;
              resetTimer();
              const total = event.lengthComputable ? event.total : payload.byteLength;
              if (typeof onProgress === "function") onProgress(event.loaded, total);
            };
          }
          xhr.onerror = () => reject(new SyncError(networkMessage, "NETWORK_ERROR"));
          xhr.onabort = () => reject(new SyncError("附件上传已取消。", "ABORTED"));
          xhr.onload = () => {
            let parsed = null;
            try {
              parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
            } catch {
              parsed = null;
            }
            if (xhr.status >= 200 && xhr.status < 300) {
              if (typeof onProgress === "function") onProgress(payload.byteLength, payload.byteLength);
              resolve(parsed || { ok: true, id: attachmentId, size: payload.byteLength });
            } else {
              reject(buildHttpError(xhr.status, parsed, `附件上传失败（HTTP ${xhr.status}）。`));
            }
          };
          resetTimer();
          try {
            xhr.send(new Blob([payload], { type: "application/octet-stream" }));
          } catch {
            reject(new SyncError(networkMessage, "NETWORK_ERROR"));
          }
        }).finally(() => clearTimeout(timer));
      }

      // Fetch 不提供上传字节进度，等待服务端响应期间使用停滞时限。
      const data = await withFetchTimeout(stallTimeoutMs, timeoutMessage, networkMessage, async (signal) => {
        const response = await doFetch(url, {
          method: "PUT",
          headers: authHeaders({
            "Content-Type": "application/octet-stream",
            "Content-Length": String(payload.byteLength),
            "X-Mixia-Item-Id": String(itemId),
            "X-Mixia-Content-Type": String(contentType || "application/octet-stream")
          }),
          body: payload,
          cache: "no-store",
          signal
        });
        const result = await parseJsonSafe(response);
        if (!response.ok) throw buildHttpError(response.status, result, `附件上传失败（HTTP ${response.status}）。`);
        return result;
      });
      if (typeof onProgress === "function") onProgress(payload.byteLength, payload.byteLength);
      return data;
    }

    /**
     * 按需流式下载加密附件帧，并回调实时下载进度
     */
    async function downloadAttachment(attachmentId, onProgress = null) {
      const url = `${normalizedBase}/api/attachments/${encodeURIComponent(attachmentId)}`;
      return withFetchTimeout(
        stallTimeoutMs,
        "附件下载长时间无进展，已自动中止。",
        "附件下载失败，请检查网络连接。",
        async (signal, resetTimer) => {
          const response = await doFetch(url, {
            method: "GET",
            headers: authHeaders(),
            cache: "no-store",
            signal
          });
          if (signal.aborted) throw signal.reason;
          if (!response.ok) {
            const data = await parseJsonSafe(response);
            throw buildHttpError(response.status, data, `附件下载失败（HTTP ${response.status}）。`);
          }

          const total = Number(response.headers.get("content-length") || 0);
          if (!response.body || typeof response.body.getReader !== "function") {
            const buffer = new Uint8Array(await response.arrayBuffer());
            if (signal.aborted) throw signal.reason;
            if (typeof onProgress === "function") onProgress(buffer.byteLength, total || buffer.byteLength);
            return buffer;
          }

          const reader = response.body.getReader();
          const cancelReader = () => reader.cancel().catch(() => {});
          signal.addEventListener("abort", cancelReader, { once: true });
          const chunks = [];
          let loaded = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (signal.aborted) throw signal.reason;
              if (done) break;
              const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
              if (!chunk.byteLength) continue;
              resetTimer();
              chunks.push(chunk);
              loaded += chunk.byteLength;
              if (typeof onProgress === "function") onProgress(loaded, total || loaded);
            }
          } finally {
            signal.removeEventListener("abort", cancelReader);
            reader.releaseLock?.();
          }
          const merged = new Uint8Array(loaded);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return merged;
        }
      );
    }

    return {
      baseUrl: normalizedBase,
      health,
      getMeta,
      putMeta,
      pullSync,
      pushSync,
      getStats,
      headAttachment,
      uploadAttachment,
      downloadAttachment
    };
  }

  /**
   * 构造冲突副本条目：保留云端原条目，将本地未推送改动生成新条目确保零丢失
   */
  function buildConflictCopyItem(localItem, now = Date.now()) {
    const rawTitle = String(localItem?.title || "").trim() || "无标题备忘录";
    const prefix = "[同步冲突副本] ";
    const title = rawTitle.startsWith(prefix) ? rawTitle : `${prefix}${rawTitle}`.slice(0, 120);
    return {
      ...localItem,
      id: crypto.randomUUID(),
      title,
      createdAt: localItem?.createdAt || now,
      updatedAt: now,
      deletedAt: null
    };
  }

  function collectEvictableAttachmentIds(attachments, items) {
    const pending = new Set();
    for (const item of items) {
      if (item.dirty !== true) continue;
      // 缺少引用索引的旧记录无法判断归属，先保留所有副本。
      if (!Array.isArray(item.attachmentIds)) return [];
      for (const id of item.attachmentIds) pending.add(id);
    }
    return attachments.filter((att) => att.id && att.syncStatus === "synced" && !pending.has(att.id))
      .map((att) => att.id);
  }

  const api = Object.freeze({
    collectEvictableAttachmentIds,
    PBKDF2_ITERATIONS,
    VERIFIER_TEXT,
    META_ID,
    VAULT_VERSION_V2,
    MAX_SYNC_ATTACHMENT_BYTES,
    ATTACHMENT_HEADER_BYTES,
    DEFAULT_REQUEST_TIMEOUT_MS,
    DEFAULT_STALL_TIMEOUT_MS,
    SyncError,
    randomBytes,
    bytesToBase64,
    base64ToBytes,
    toUint8Array,
    toArrayBuffer,
    derivePasswordKey,
    importAesKey,
    encryptBytes,
    decryptBytes,
    encryptText,
    decryptText,
    createVaultV2,
    unlockVaultAny,
    rewrapVaultPassword,
    serializeMetaForCloud,
    deserializeMetaFromCloud,
    packEncryptedAttachment,
    unpackEncryptedAttachment,
    normalizeBaseUrl,
    isRetryableNetworkError,
    createAutoSyncCircuitBreaker,
    createSyncClient,
    buildConflictCopyItem
  });

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  globalScope.MixiaSyncCore = api;
})(typeof globalThis !== "undefined" ? globalThis : self);
