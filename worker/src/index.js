const META_ID = "vault";
const LOCK_ID = "worker-write-lock";
const RESET_ID = "worker-pending-reset";
const RESET_GENERATION_ID = "worker-reset-generation";
const ATTACHMENT_PREFIX = "att/";
const UPLOAD_MARKER_PREFIX = "!upload:";
const UPLOAD_MARKER_OWNER = "!upload";
const BINARY_TYPE = "application/octet-stream";
const DEFAULT_ATTACHMENT_BYTES = 99_614_720;
const MAX_META_BYTES = 64 * 1024;
const MAX_CIPHERTEXT_BYTES = 1024 * 1024;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_ITEM_BYTES = 2_000_000 - 256;
const MAX_PULL_PAGE_BYTES = 4 * 1024 * 1024;
const LOCK_LEASE_MS = 30_000;
const LOCK_RETRY_DELAYS = [0, 20, 40, 80, 160, 320, 640, 1000];
const UPLOAD_LEASE_MS = 5 * 60 * 1000;
const UPLOAD_RENEW_MS = 30_000;
const R2_PAGE_SIZE = 1000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DECIMAL_PATTERN = /^[0-9]+$/;
const encoder = new TextEncoder();

const VAULT_STATE = `
  SELECT v.vault_id, v.version, v.key_version, v.meta_json, v.updated_at, s.current_rev
  FROM sync_seq AS s LEFT JOIN vault_meta AS v ON v.id = ?
  WHERE s.id = 1
`;
const ITEM_UPSERT = `
  INSERT INTO items (id, rev, client_updated_at, is_deleted, iv, ciphertext, attachment_ids, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    rev = excluded.rev, client_updated_at = excluded.client_updated_at,
    is_deleted = excluded.is_deleted, iv = excluded.iv, ciphertext = excluded.ciphertext,
    attachment_ids = excluded.attachment_ids, updated_at = excluded.updated_at
`;
const MARK_ORPHANS = `
  WITH candidates AS MATERIALIZED (SELECT value FROM json_each(?)),
  live_refs AS MATERIALIZED (
    SELECT DISTINCT j.value FROM items
    JOIN json_each(items.attachment_ids) AS j
    WHERE items.is_deleted = 0 AND j.value IN (SELECT value FROM candidates)
  )
  INSERT INTO attachments (id, item_id, size, content_type, created_at)
  SELECT value, '', 0, ?, ? FROM candidates WHERE value NOT IN (SELECT value FROM live_refs)
  ON CONFLICT(id) DO UPDATE SET item_id = ''
`;
const ATTACHMENT_UPSERT = `
  INSERT OR REPLACE INTO attachments (id, item_id, size, content_type, created_at)
  VALUES (?, ?, ?, ?, ?)
`;
const PULL_PAGE = `
  WITH page AS (
    SELECT rowid AS item_row, rev,
      COALESCE(length(CAST(iv AS BLOB)), 0) + COALESCE(length(CAST(ciphertext AS BLOB)), 0)
        + length(CAST(attachment_ids AS BLOB)) + 256 AS bytes
    FROM items WHERE rev > ? ORDER BY rev ASC LIMIT ?
  ), measured AS (
    SELECT item_row, rev, SUM(bytes) OVER (ORDER BY rev) AS page_bytes, COUNT(*) OVER () AS candidate_count
    FROM page
  )
  SELECT items.*, measured.candidate_count FROM measured
  JOIN items ON items.rowid = measured.item_row
  WHERE measured.page_bytes <= ? OR measured.rev = (SELECT MIN(rev) FROM page)
  ORDER BY measured.rev ASC
`;
const PUSH_EXISTING = `
  WITH incoming AS (
    SELECT json_extract(value, '$[0]') AS item_id, MIN(json_extract(value, '$[1]')) AS base_rev
    FROM json_each(?) GROUP BY item_id
  )
  SELECT i.id, i.rev, i.client_updated_at, i.is_deleted, i.attachment_ids, i.updated_at,
    CASE WHEN i.rev > incoming.base_rev THEN i.iv END AS iv,
    CASE WHEN i.rev > incoming.base_rev THEN i.ciphertext END AS ciphertext
  FROM incoming JOIN items AS i ON i.id = incoming.item_id
`;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 为所有接口响应添加统一的安全与跨域响应头。 */
function addResponseHeaders(response, request, env) {
  const headers = response.headers;
  const allowedOrigin = env.ALLOWED_ORIGIN?.trim() || "*";
  const origin = request.headers.get("Origin");
  if (allowedOrigin === "*") {
    headers.set("Access-Control-Allow-Origin", "*");
  } else {
    headers.append("Vary", "Origin");
    if (origin && allowedOrigin.split(",").some((value) => value.trim() === origin)) {
      headers.set("Access-Control-Allow-Origin", origin);
    }
  }
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, HEAD, DELETE, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Mixia-Item-Id, X-Mixia-Content-Type");
  headers.set("Access-Control-Expose-Headers", "Content-Length, ETag");
  headers.set("Access-Control-Max-Age", "86400");
  return response;
}

/** 对固定长度的令牌摘要逐字节比较，遍历期间不提前返回。 */
async function authenticate(request, token) {
  if (!token) {
    throw new ApiError(503, "SYNC_TOKEN_NOT_CONFIGURED", "服务尚未配置同步令牌。");
  }
  const bearer = /^Bearer +(\S+)$/i.exec(request.headers.get("Authorization") ?? "");
  if (bearer) {
    const [expected, supplied] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(token)),
      crypto.subtle.digest("SHA-256", encoder.encode(bearer[1]))
    ]);
    const expectedBytes = new Uint8Array(expected);
    const suppliedBytes = new Uint8Array(supplied);
    let difference = 0;
    for (let index = 0; index < expectedBytes.length; index += 1) {
      difference |= expectedBytes[index] ^ suppliedBytes[index];
    }
    if (difference === 0) return;
  }
  throw new ApiError(401, "UNAUTHORIZED", "同步令牌缺失或无效。");
}

function requireId(value, name) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new ApiError(400, "INVALID_ID", name + " 必须为 1 至 128 个字母、数字、下划线或连字符。");
  }
  return value;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function maxAttachmentBytes(env) {
  const value = Number(env.MAX_ATTACHMENT_BYTES);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_ATTACHMENT_BYTES;
}

/** 按实际读取的字节数限制 JSON 请求，并要求有效的 UTF-8 对象。 */
async function readJson(request, maxBytes) {
  const tooLarge = () => new ApiError(413, "PAYLOAD_TOO_LARGE", "JSON 请求体超过大小上限。");
  const length = request.headers.get("Content-Length");
  if (length !== null && DECIMAL_PATTERN.test(length) && Number(length) > maxBytes) throw tooLarge();
  if (!request.body) throw new ApiError(400, "INVALID_JSON", "请求体必须是有效的 JSON 对象。");

  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts = [];
  let bytesRead = 0;
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) throw tooLarge();
      parts.push(decoder.decode(value, { stream: true }));
    }
    complete = true;
    parts.push(decoder.decode());
    const data = JSON.parse(parts.join(""));
    if (isObject(data)) return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  throw new ApiError(400, "INVALID_JSON", "请求体必须是有效的 JSON 对象。");
}

function vaultMismatch() {
  return new ApiError(409, "VAULT_MISMATCH", "云端密匣标识与请求不一致。");
}

function keyVersionConflict() {
  return new ApiError(409, "KEY_VERSION_CONFLICT", "云端密钥版本与请求不一致，请重新获取密匣元数据。");
}

function writeBusy() {
  return new ApiError(503, "SYNC_WRITE_BUSY", "云端正在处理其他写入，请稍后重试。");
}

/** 使用 D1 中带过期时间的占用记录协调不同 Worker 实例的写请求。 */
async function withWriteLock(env, operation) {
  const { DB } = env;
  const owner = crypto.randomUUID();
  const claim = DB.prepare(`
    INSERT INTO vault_meta (id, vault_id, version, key_version, meta_json, updated_at)
    VALUES (?, ?, 0, 0, '{}', ?)
    ON CONFLICT(id) DO UPDATE SET vault_id = excluded.vault_id, updated_at = excluded.updated_at
    WHERE vault_meta.updated_at <= ?
  `);
  for (const delay of LOCK_RETRY_DELAYS) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const now = Date.now();
    const result = await claim.bind(LOCK_ID, owner, now + LOCK_LEASE_MS, now).run();
    if (result.meta?.changes !== 1) continue;

    const renew = async () => {
      const result = await DB.prepare("UPDATE vault_meta SET updated_at = ? WHERE id = ? AND vault_id = ?")
        .bind(Date.now() + LOCK_LEASE_MS, LOCK_ID, owner).run();
      if (result.meta?.changes !== 1) throw writeBusy();
    };
    try {
      return await operation(renew);
    } finally {
      await DB.prepare("DELETE FROM vault_meta WHERE id = ? AND vault_id = ?")
        .bind(LOCK_ID, owner).run();
    }
  }
  throw writeBusy();
}

function resetPending() {
  return new ApiError(503, "SYNC_RESET_PENDING", "云端正在重置或本次上传已跨越密匣重置。若重置中断，请重试覆盖重建。");
}

/** 避免在 R2 重置中断后向待重置的密匣写入新数据。 */
async function requireReadyToWrite(db) {
  if (await db.prepare("SELECT id FROM vault_meta WHERE id = ?").bind(RESET_ID).first()) {
    throw resetPending();
  }
}

/** 一次查询读取重置标记和代际，普通推送、改密均不改变代际。 */
function attachmentResetState(db) {
  return db.prepare(`
    SELECT EXISTS(SELECT 1 FROM vault_meta WHERE id = ?) AS pending,
      COALESCE((SELECT vault_id FROM vault_meta WHERE id = ?), '') AS generation
  `).bind(RESET_ID, RESET_GENERATION_ID).first();
}

function stateStatement(db) {
  return db.prepare(VAULT_STATE).bind(META_ID);
}

async function getMeta(db) {
  const state = await stateStatement(db).first();
  return Response.json({
    exists: state.vault_id !== null,
    vaultId: state.vault_id,
    version: state.version,
    keyVersion: state.key_version,
    meta: state.meta_json === null ? null : JSON.parse(state.meta_json),
    updatedAt: state.updated_at,
    currentRev: state.current_rev
  });
}

/** 分页清理附件前缀，包括尚未登记到 D1 的对象。 */
async function clearAttachmentPrefix(bucket, renew) {
  let cursor;
  while (true) {
    await renew();
    const page = await bucket.list({ prefix: ATTACHMENT_PREFIX, limit: R2_PAGE_SIZE, cursor });
    const keys = page.objects.map(({ key }) => key);
    if (keys.length) {
      await renew();
      await bucket.delete(keys);
    }
    if (!page.truncated) return;
    if (!page.cursor || page.cursor === cursor) throw new Error("R2 附件分页游标无效。");
    cursor = page.cursor;
  }
}

async function putMeta(request, env) {
  const { DB, BUCKET } = env;
  const data = await readJson(request, 2 * MAX_META_BYTES);
  const vaultId = requireId(data.vaultId, "vaultId");
  const { version, keyVersion, meta, expectedKeyVersion } = data;
  const forceReset = data.forceReset === true;
  if (version !== 2 || !Number.isSafeInteger(keyVersion) || keyVersion < 1 ||
      !isObject(meta) || Object.keys(meta).length === 0) {
    throw new ApiError(400, "INVALID_META", "元数据要求版本为 2、密钥版本为正整数，且 meta 为非空对象。");
  }
  const metaJson = JSON.stringify(meta);
  if (encoder.encode(metaJson).byteLength > MAX_META_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "密匣元数据超过 64 KB 上限。");
  }

  return withWriteLock(env, async (renew) => {
    const state = await stateStatement(DB).first();
    const statements = [];
    if (forceReset) {
      // 保留重置标记，清理遇到中断时可从 R2 前缀开头继续。
      await DB.prepare(`
        INSERT OR IGNORE INTO vault_meta (id, vault_id, version, key_version, meta_json, updated_at)
        VALUES (?, '', 0, 0, '{}', ?)
      `).bind(RESET_ID, Date.now()).run();
      await clearAttachmentPrefix(BUCKET, renew);
      statements.push(
        DB.prepare("DELETE FROM items"),
        // 保留传输占用记录，让重置前已开始的上传可自行清除迟到对象。
        DB.prepare("DELETE FROM attachments WHERE item_id <> ? OR content_type = ?")
          .bind(UPLOAD_MARKER_OWNER, BINARY_TYPE),
        DB.prepare("DELETE FROM vault_meta WHERE id <> ?").bind(LOCK_ID),
        DB.prepare("UPDATE sync_seq SET current_rev = current_rev + 1 WHERE id = 1"),
        DB.prepare(`
          INSERT INTO vault_meta (id, vault_id, version, key_version, meta_json, updated_at)
          VALUES (?, ?, 0, 0, '{}', ?)
        `).bind(RESET_GENERATION_ID, crypto.randomUUID(), Date.now())
      );
    } else {
      await requireReadyToWrite(DB);
      if (state.vault_id !== null) {
        if (vaultId !== state.vault_id) throw vaultMismatch();
        if ((expectedKeyVersion !== undefined && expectedKeyVersion !== state.key_version) ||
            keyVersion <= state.key_version) throw keyVersionConflict();
      }
    }

    const updatedAt = Date.now();
    statements.push(DB.prepare(`
      INSERT OR REPLACE INTO vault_meta (id, vault_id, version, key_version, meta_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).bind(META_ID, vaultId, version, keyVersion, metaJson, updatedAt), stateStatement(DB));
    await renew();
    const result = await DB.batch(statements);
    return Response.json({ ok: true, vaultId, version, keyVersion, updatedAt, currentRev: result.at(-1).results[0].current_rev });
  });
}

function recordFromRow(row) {
  return {
    id: row.id,
    rev: row.rev,
    clientUpdatedAt: row.client_updated_at,
    isDeleted: row.is_deleted === 1,
    iv: row.iv,
    ciphertext: row.ciphertext,
    attachmentIds: JSON.parse(row.attachment_ids),
    updatedAt: row.updated_at
  };
}

function queryInteger(params, name, fallback, min, max) {
  const raw = params.get(name);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!DECIMAL_PATTERN.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ApiError(400, "INVALID_QUERY", name + " 参数超出允许的整数范围。");
  }
  return value;
}

async function pullSync(db, params) {
  const since = queryInteger(params, "since", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = queryInteger(params, "limit", 200, 1, 500);
  const vaultId = params.has("vaultId") ? requireId(params.get("vaultId"), "vaultId") : null;
  const [stateResult, pageResult] = await db.batch([
    stateStatement(db),
    // 先按条数取候选，再限制返回字节数，防止正常的大密文页超过 D1 查询结果限制。
    db.prepare(PULL_PAGE).bind(since, limit + 1, MAX_PULL_PAGE_BYTES)
  ]);
  const state = stateResult.results[0];
  if (vaultId !== null && state.vault_id !== null && vaultId !== state.vault_id) throw vaultMismatch();
  const rows = pageResult.results;
  const items = rows.slice(0, limit).map(recordFromRow);
  const hasMore = (rows[0]?.candidate_count ?? 0) > items.length;
  return Response.json({
    vaultId: state.vault_id,
    keyVersion: state.key_version,
    currentRev: state.current_rev,
    hasMore,
    nextSince: hasMore ? items.at(-1).rev : state.current_rev,
    items
  });
}

/** 在任何写入前校验所有变更，并将删除变更归一为墓碑。 */
function validateChange(change) {
  if (!isObject(change)) throw new ApiError(400, "INVALID_CHANGE", "每项同步变更必须是对象。");
  const id = requireId(change.id, "id");
  const { baseRev = 0, clientUpdatedAt, iv, ciphertext, attachmentIds } = change;
  const isDeleted = change.isDeleted === true;
  if (!Number.isSafeInteger(baseRev) || baseRev < 0 ||
      !Number.isSafeInteger(clientUpdatedAt) || clientUpdatedAt < 0 ||
      (change.isDeleted !== undefined && typeof change.isDeleted !== "boolean")) {
    throw new ApiError(400, "INVALID_CHANGE", "变更的基础版本和客户端时间必须为非负整数，删除标志必须为布尔值。");
  }
  if (isDeleted) return { id, baseRev, clientUpdatedAt, isDeleted, iv: null, ciphertext: null, attachmentIds: [] };

  if (typeof iv !== "string" || iv.length === 0 || typeof ciphertext !== "string" || ciphertext.length === 0) {
    throw new ApiError(400, "INVALID_CHANGE", "未删除的记录必须提供非空的 iv 和 ciphertext。");
  }
  const ciphertextBytes = encoder.encode(ciphertext).byteLength;
  if (ciphertextBytes > MAX_CIPHERTEXT_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "单条密文超过 1 MB 上限。");
  }
  if (!Array.isArray(attachmentIds) || attachmentIds.length > 100) {
    throw new ApiError(400, "INVALID_CHANGE", "附件标识必须为数组，每条记录最多可引用 100 个附件。");
  }
  for (const attachmentId of attachmentIds) requireId(attachmentId, "attachmentIds");
  const rowPayloadBytes = ciphertextBytes + encoder.encode(iv).byteLength + JSON.stringify(attachmentIds).length + id.length;
  if (rowPayloadBytes > MAX_ITEM_BYTES) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "条目及其加密字段超过云端单行存储上限。");
  }
  return { id, baseRev, clientUpdatedAt, isDeleted, iv, ciphertext, attachmentIds };
}

/** 通过 R2 元数据恢复已结束或失联的传输，不触碰仍在传输的对象。 */
async function recoverAttachmentRegistration(env, renew) {
  const { DB, BUCKET } = env;
  const now = Date.now();
  const marker = await DB.prepare(`
    SELECT id, content_type FROM attachments
    WHERE item_id = ? AND (created_at <= ? OR content_type = ?)
    ORDER BY created_at LIMIT 1
  `).bind(UPLOAD_MARKER_OWNER, now, BINARY_TYPE).first();
  if (!marker) return;

  const { generation } = await attachmentResetState(DB);
  const recoveredTag = generation + ":" + crypto.randomUUID();
  const claimed = await DB.prepare(`
    UPDATE attachments SET content_type = ?, created_at = ?
    WHERE id = ? AND content_type = ? AND (created_at <= ? OR content_type = ?)
  `).bind(recoveredTag, now + UPLOAD_LEASE_MS, marker.id, marker.content_type, now, BINARY_TYPE).run();
  if (claimed.meta?.changes !== 1) return;

  const id = marker.id.slice(UPLOAD_MARKER_PREFIX.length);
  const key = ATTACHMENT_PREFIX + id;
  try {
    await renew();
    const object = await BUCKET.head(key);
    const statements = [];
    const itemId = object?.customMetadata?.itemId;
    const objectTag = object?.customMetadata?.uploadTag;
    const belongsToCurrentGeneration = objectTag ? objectTag.startsWith(generation + ":") : generation === "";
    if (object && !belongsToCurrentGeneration) {
      await renew();
      await BUCKET.delete(key);
    } else if (itemId && ID_PATTERN.test(itemId)) {
      const contentType = object.customMetadata.originalContentType?.trim().slice(0, 256) || BINARY_TYPE;
      statements.push(DB.prepare(ATTACHMENT_UPSERT).bind(id, itemId, object.size, contentType, object.uploaded.getTime()));
    }
    statements.push(DB.prepare("DELETE FROM attachments WHERE id = ? AND content_type = ?")
      .bind(marker.id, recoveredTag));
    await renew();
    await DB.batch(statements);
  } catch (error) {
    await setUploadExpiration(DB, marker.id, recoveredTag, 0);
    throw error;
  }
}

/** 回收已提交的孤立附件。先删 R2 对象，成功后再移除 D1 回收标记。 */
async function drainOrphans(env, renew) {
  const { DB, BUCKET } = env;
  while (true) {
    // 空 item_id 仅用于回收标记，上传使用的条目标识不允许为空。
    const { results } = await DB.prepare(`
      SELECT a.id FROM attachments AS a WHERE a.item_id = ''
      AND NOT EXISTS (SELECT 1 FROM attachments WHERE id = ? || a.id)
      ORDER BY a.id LIMIT ?
    `).bind(UPLOAD_MARKER_PREFIX, R2_PAGE_SIZE).all();
    if (!results.length) return;
    await renew();
    const ids = results.map(({ id }) => id);
    await BUCKET.delete(ids.map((id) => ATTACHMENT_PREFIX + id));
    await renew();
    await DB.prepare("DELETE FROM attachments WHERE item_id = '' AND id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(ids)).run();
    if (ids.length < R2_PAGE_SIZE) return;
  }
}

async function pushSync(request, env) {
  const { DB } = env;
  const data = await readJson(request, MAX_JSON_BYTES);
  const vaultId = requireId(data.vaultId, "vaultId");
  if (!Array.isArray(data.changes) || data.changes.length > 100) {
    throw new ApiError(400, "INVALID_CHANGES", "changes 必须为数组，且一次最多推送 100 项变更。");
  }
  const changes = data.changes.map(validateChange);
  return withWriteLock(env, async (renew) => {
    await requireReadyToWrite(DB);
    const state = await stateStatement(DB).first();
    if (state.vault_id === null) throw new ApiError(409, "VAULT_NOT_INITIALIZED", "请先初始化云端密匣。");
    if (vaultId !== state.vault_id) throw vaultMismatch();
    if (data.keyVersion !== state.key_version) throw keyVersionConflict();
    await recoverAttachmentRegistration(env, renew);
    await drainOrphans(env, renew);

    const accepted = [];
    const conflicts = [];
    let currentRev = state.current_rev;
    if (!changes.length) return Response.json({ currentRev, accepted, conflicts });

    // 只有可能冲突的旧记录才需要取回密文，正常替换大密文时只读取同步元数据。
    const bases = changes.map(({ id, baseRev }) => [id, baseRev]);
    const { results } = await DB.prepare(PUSH_EXISTING).bind(JSON.stringify(bases)).all();
    const records = new Map(results.map((row) => [row.id, recordFromRow(row)]));
    const writes = new Map();
    const removedIds = new Set();
    const upsert = DB.prepare(ITEM_UPSERT);
    for (const change of changes) {
      const { id, baseRev, clientUpdatedAt, isDeleted, iv, ciphertext, attachmentIds } = change;
      const existing = records.get(id);
      if (existing && existing.rev > baseRev) {
        conflicts.push({ id, serverRecord: existing });
        continue;
      }

      const updatedAt = Date.now();
      const rev = ++currentRev;
      records.set(id, { id, rev, clientUpdatedAt, isDeleted, iv, ciphertext, attachmentIds, updatedAt });
      writes.set(id, upsert.bind(id, rev, clientUpdatedAt, Number(isDeleted), iv, ciphertext, JSON.stringify(attachmentIds), updatedAt));
      accepted.push({ id, rev, updatedAt });
      // 批次提交时再检查剩余引用，同一批次中转移到其他条目的附件会保留。
      for (const oldId of existing?.attachmentIds ?? []) {
        if (!attachmentIds.includes(oldId)) removedIds.add(oldId);
      }
    }

    if (writes.size) {
      const statements = [...writes.values(), DB.prepare("UPDATE sync_seq SET current_rev = ? WHERE id = 1").bind(currentRev)];
      if (removedIds.size) {
        statements.push(DB.prepare(MARK_ORPHANS).bind(JSON.stringify([...removedIds]), BINARY_TYPE, Date.now()));
      }
      await renew();
      await DB.batch(statements);
      if (removedIds.size) await drainOrphans(env, renew);
    }
    return Response.json({ currentRev, accepted, conflicts });
  });
}

function attachmentId(path) {
  try {
    return requireId(decodeURIComponent(path), "附件 id");
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, "INVALID_ID", "附件 id 的路径编码无效。");
  }
}

function setUploadExpiration(db, markerId, tag, expiration) {
  return db.prepare("UPDATE attachments SET created_at = ? WHERE id = ? AND content_type = ?")
    .bind(expiration, markerId, tag).run();
}

/** 只占用当前附件标识，避免重置清理和并发传输误删同名对象。 */
async function reserveUpload(db, id, markerId, generation, tag) {
  const now = Date.now();
  const result = await db.prepare(`
    INSERT INTO attachments (id, item_id, size, content_type, created_at)
    SELECT ?, ?, 0, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM vault_meta WHERE id = ?)
      AND COALESCE((SELECT vault_id FROM vault_meta WHERE id = ?), '') = ?
      AND NOT EXISTS (SELECT 1 FROM attachments WHERE id = ? AND item_id = '')
    ON CONFLICT(id) DO UPDATE SET content_type = excluded.content_type, created_at = excluded.created_at
    WHERE attachments.created_at <= ? OR attachments.content_type = ?
  `).bind(markerId, UPLOAD_MARKER_OWNER, tag, now + UPLOAD_LEASE_MS,
    RESET_ID, RESET_GENERATION_ID, generation, id, now, BINARY_TYPE).run();
  if (result.meta?.changes === 1) return;

  const state = await attachmentResetState(db);
  if (state.pending || state.generation !== generation) throw resetPending();
  throw writeBusy();
}

/** 原样传递请求流，长传输只续租单个附件的占用记录。 */
async function streamAttachment(env, key, body, itemId, contentType, markerId, tag) {
  const { DB, BUCKET } = env;
  let renewal;
  const heartbeat = setInterval(() => {
    renewal ??= setUploadExpiration(DB, markerId, tag, Date.now() + UPLOAD_LEASE_MS)
      .catch(() => {}).finally(() => { renewal = undefined; });
  }, UPLOAD_RENEW_MS);
  try {
    await BUCKET.put(key, body, {
      httpMetadata: { contentType: BINARY_TYPE },
      customMetadata: { itemId, originalContentType: contentType, uploadTag: tag }
    });
  } finally {
    clearInterval(heartbeat);
    await renewal;
  }
}

async function putAttachment(request, env, id) {
  const itemId = requireId(request.headers.get("X-Mixia-Item-Id"), "X-Mixia-Item-Id");
  const length = request.headers.get("Content-Length");
  const size = Number(length);
  if (length === null || !DECIMAL_PATTERN.test(length) || size <= 0) {
    throw new ApiError(411, "LENGTH_REQUIRED", "附件上传需要正整数格式的 Content-Length。");
  }
  if (size > maxAttachmentBytes(env)) {
    throw new ApiError(413, "PAYLOAD_TOO_LARGE", "附件超过单个文件的大小上限。");
  }
  if (!request.body) throw new ApiError(400, "INVALID_BODY", "附件请求体不能为空。");
  const { DB, BUCKET } = env;
  const contentType = request.headers.get("X-Mixia-Content-Type")?.trim().slice(0, 256) || BINARY_TYPE;
  const { pending, generation } = await attachmentResetState(DB);
  if (pending) throw resetPending();

  const key = ATTACHMENT_PREFIX + id;
  const markerId = UPLOAD_MARKER_PREFIX + id;
  const tag = generation + ":" + crypto.randomUUID();
  const removeMarker = DB.prepare("DELETE FROM attachments WHERE id = ? AND content_type = ?").bind(markerId, tag);
  await reserveUpload(DB, id, markerId, generation, tag);

  const discardIfReset = async () => {
    const state = await attachmentResetState(DB);
    if (!state.pending && state.generation === generation) return;

    const reservation = await setUploadExpiration(DB, markerId, tag, Date.now() + UPLOAD_LEASE_MS);
    if (reservation.meta?.changes === 1) {
      await BUCKET.delete(key);
      await removeMarker.run();
    }
    throw resetPending();
  };

  try {
    await streamAttachment(env, key, request.body, itemId, contentType, markerId, tag);
    // 若重置仍在清理，单附件占用记录允许立即回收，无需等待全局写锁。
    await discardIfReset();
    return await withWriteLock(env, async (renew) => {
      await discardIfReset();
      const reservation = await setUploadExpiration(DB, markerId, tag, Date.now() + UPLOAD_LEASE_MS);
      if (reservation.meta?.changes !== 1) throw writeBusy();
      await renew();
      await DB.batch([
        DB.prepare(ATTACHMENT_UPSERT).bind(id, itemId, size, contentType, Date.now()),
        removeMarker
      ]);
      return Response.json({ ok: true, id, itemId, size, contentType });
    });
  } catch (error) {
    try {
      if (error instanceof ApiError && error.code === "SYNC_WRITE_BUSY") await discardIfReset();
    } finally {
      // 保留登记失败的传输记录，下一次同步通过 HEAD 恢复 R2 已提交的对象。
      await setUploadExpiration(DB, markerId, tag, 0);
    }
    throw error;
  }
}

async function readAttachment(bucket, id, method) {
  const key = ATTACHMENT_PREFIX + id;
  const object = method === "HEAD" ? await bucket.head(key) : await bucket.get(key);
  if (!object) throw new ApiError(404, "ATTACHMENT_NOT_FOUND", "云端未找到该附件。");
  const headers = new Headers({ "Content-Length": String(object.size), ETag: object.httpEtag });
  if (method === "GET") headers.set("Content-Type", BINARY_TYPE);
  return new Response(method === "GET" ? object.body : null, { headers });
}

async function getStats(db) {
  const [stateResult, itemsResult, attachmentsResult] = await db.batch([
    stateStatement(db),
    db.prepare("SELECT COUNT(*) AS count FROM items WHERE is_deleted = 0"),
    db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM attachments WHERE item_id NOT IN ('', ?)")
      .bind(UPLOAD_MARKER_OWNER)
  ]);
  const state = stateResult.results[0];
  const attachments = attachmentsResult.results[0];
  return Response.json({
    exists: state.vault_id !== null,
    vaultId: state.vault_id,
    keyVersion: state.key_version,
    currentRev: state.current_rev,
    activeItems: itemsResult.results[0].count,
    attachmentCount: attachments.count,
    attachmentBytes: attachments.bytes
  });
}

async function route(request, env) {
  const { pathname, searchParams } = new URL(request.url);
  const { method } = request;
  if (method === "OPTIONS") return new Response(null, { status: 204 });
  if (pathname === "/api/health" && method === "GET") {
    return Response.json({ ok: true, service: "mixia-sync", version: "1.2.0", maxAttachmentBytes: maxAttachmentBytes(env) });
  }
  await authenticate(request, env.SYNC_TOKEN);
  if (pathname === "/api/meta") {
    if (method === "GET") return getMeta(env.DB);
    if (method === "PUT") return putMeta(request, env);
  }
  if (pathname === "/api/sync") {
    if (method === "GET") return pullSync(env.DB, searchParams);
    if (method === "POST") return pushSync(request, env);
  }
  if (pathname === "/api/stats" && method === "GET") return getStats(env.DB);
  const attachmentPath = "/api/attachments/";
  if (pathname.startsWith(attachmentPath)) {
    const id = attachmentId(pathname.slice(attachmentPath.length));
    if (method === "PUT") return putAttachment(request, env, id);
    if (method === "GET" || method === "HEAD") return readAttachment(env.BUCKET, id, method);
  }
  throw new ApiError(404, "NOT_FOUND", "未找到该接口。");
}

export default {
  /** 处理请求，并为业务错误与存储异常统一生成中文响应。 */
  async fetch(request, env) {
    let response;
    try {
      response = await route(request, env);
    } catch (error) {
      const failure = error instanceof ApiError
        ? error
        : new ApiError(500, "INTERNAL_ERROR", "云端存储操作失败，请稍后重试。");
      response = Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status });
    }
    return addResponseHeaders(response, request, env);
  }
};
