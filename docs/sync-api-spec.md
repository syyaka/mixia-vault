# 密匣 v1.2 云同步后端接口契约（Cloudflare Workers + D1 + R2）

> 本文档为后端（`worker/`）与前端（`app.js`）之间的唯一接口权威规范。
> 核心原则：**零知识端到端加密（云端仅存密文与最小同步元数据）**、**文本与附件解耦按需同步**、**单文件流式传输防内存溢出**、**部署配置极致简单（仅需 1 个 `SYNC_TOKEN`）**。

---

## 1. 目录与交付要求（`worker/`）

后端全部代码独立放在 `worker/` 目录下，不得修改根目录前端文件：

- `worker/package.json`：`"type": "module"`，提供 `dev`、`deploy`、`test`、`db:init:local`、`db:init:remote` 脚本，`devDependencies` 仅包含 `wrangler`（无运行时第三方依赖）。
- `worker/wrangler.toml`：Cloudflare Workers 配置文件，声明：
  - D1 绑定：`binding = "DB"`
  - R2 绑定：`binding = "BUCKET"`
  - 变量：`ALLOWED_ORIGIN = "*"`、`MAX_ATTACHMENT_BYTES = "99614720"`（95 MB）
- `worker/schema.sql`：D1 初始化建表 SQL。
- `worker/src/index.js`：Worker 主入口，默认导出 `{ fetch }`，并保持纯 Web 标准 API 编写，便于 Node.js 24 直接导入做单元测试。
- `worker/test/worker.test.mjs`：基于 `node:test` + `node:assert/strict` 的自动化测试套件（内置轻量内存 D1 + R2 Mock，覆盖全部接口、鉴权、CORS、冲突检测、孤立附件清理、大文件限制、reset 覆盖等场景）。

---

## 2. 通用约定

### 2.1 CORS 与安全响应头
- 所有响应（含错误响应与 `OPTIONS`）必须包含：
  - `Cache-Control: no-store`
  - `X-Content-Type-Options: nosniff`
  - `Access-Control-Allow-Origin`：
    - 若 `env.ALLOWED_ORIGIN` 未配置或为 `*`，返回 `*`；
    - 若为逗号分隔白名单（如 `https://user.github.io,mixia://app`），仅当请求 `Origin` 精确命中时回显该 `Origin` 并加 `Vary: Origin`。
  - `Access-Control-Allow-Methods: GET, POST, PUT, HEAD, DELETE, OPTIONS`
  - `Access-Control-Allow-Headers: Authorization, Content-Type, X-Mixia-Item-Id, X-Mixia-Content-Type`
  - `Access-Control-Expose-Headers: Content-Length, ETag`
  - `Access-Control-Max-Age: 86400`
- `OPTIONS` 预检请求直接返回 `204 No Content`。

### 2.2 鉴权
- 除 `OPTIONS` 和 `GET /api/health` 外，所有接口必须验证请求头 `Authorization: Bearer <token>`。
- 若 `env.SYNC_TOKEN` 为空或未设置，返回 `503`（`SYNC_TOKEN_NOT_CONFIGURED`）。
- 令牌比对必须使用**常量时间比较**（逐字节 XOR，避免时序侧信道）。
- 鉴权失败返回 `401`（`UNAUTHORIZED`）。

### 2.3 错误响应格式
```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "面向使用者的清晰简体中文说明"
  }
}
```

### 2.4 标识符校验
- 所有 `id`、`itemId`、`vaultId` 必须匹配 `/^[A-Za-z0-9_-]{1,128}$/`，防止 R2 对象路径穿越或非法入库。不合法返回 `400`（`INVALID_ID`）。

---

## 3. D1 数据模型（`worker/schema.sql`）

```sql
CREATE TABLE IF NOT EXISTS vault_meta (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  key_version INTEGER NOT NULL,
  meta_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  client_updated_at INTEGER NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  iv TEXT,
  ciphertext TEXT,
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_rev ON items(rev);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(item_id);

CREATE TABLE IF NOT EXISTS sync_seq (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  current_rev INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO sync_seq (id, current_rev) VALUES (1, 0);
```

---

## 4. API 端点定义

### 4.1 `GET /api/health`（免鉴权）
返回服务健康状态与单附件大小上限：
```json
{
  "ok": true,
  "service": "mixia-sync",
  "version": "1.2.0",
  "maxAttachmentBytes": 99614720
}
```

### 4.2 `GET /api/meta`
查询云端密匣元数据。
- 不存在时返回 `200`：
  ```json
  { "exists": false, "vaultId": null, "version": null, "keyVersion": null, "meta": null, "updatedAt": null, "currentRev": 0 }
  ```
- 存在时返回 `200`：
  ```json
  {
    "exists": true,
    "vaultId": "uuid",
    "version": 2,
    "keyVersion": 1,
    "meta": { "...": "仅含 salt/iterations/wrappedDek/verifier 等" },
    "updatedAt": 1700000000000,
    "currentRev": 12
  }
  ```

### 4.3 `PUT /api/meta`
初始化云端密匣、更新主密码包装（`keyVersion` 递增），或显式覆盖重建。

请求体：
```json
{
  "vaultId": "uuid",
  "version": 2,
  "keyVersion": 1,
  "meta": { "...": "..." },
  "expectedKeyVersion": 0,
  "forceReset": false
}
```

规则：
1. `vaultId` 合法、`version === 2`、`keyVersion` 为正整数、`meta` 为非空对象（序列后不超过 64 KB）。
2. 若云端无 `vault_meta`：写入并返回 `200`。
3. 若云端已有 `vault_meta`：
   - 若 `forceReset === true`：删除 `items` 表全部记录、查出 `attachments` 表全部 ID 并逐个从 R2 删除 `att/<id>`、清空 `attachments` 表、写入新 `vault_meta`（`sync_seq` 继续递增 +1 避免旧客户端游标错乱），返回 `200`。
   - 否则若 `vaultId !== existing.vault_id`：返回 `409`（`VAULT_MISMATCH`）。
   - 否则（同密匣改主密码）：
     - 若传入 `expectedKeyVersion` 且不等于 `existing.key_version`，或 `keyVersion <= existing.key_version`，返回 `409`（`KEY_VERSION_CONFLICT`）。
     - 更新 `vault_meta` 并返回 `200`。

成功返回 `200`：
```json
{
  "ok": true,
  "vaultId": "uuid",
  "version": 2,
  "keyVersion": 2,
  "updatedAt": 1700000000100,
  "currentRev": 12
}
```

### 4.4 `GET /api/sync?since=<rev>&limit=<n>&vaultId=<optional>`
按 `rev` 游标增量拉取密文记录。
- `since`：非负整数，默认 `0`。
- `limit`：1～500，默认 `200`。
- 若传入 `vaultId` 且云端存在不同 `vaultId`，返回 `409`（`VAULT_MISMATCH`）。
- 查询 `items WHERE rev > ? ORDER BY rev ASC LIMIT ?`（实际查 `limit + 1` 条用于准确判断 `hasMore`）。
- 返回 `200`：
  ```json
  {
    "vaultId": "uuid",
    "keyVersion": 1,
    "currentRev": 42,
    "hasMore": false,
    "nextSince": 42,
    "items": [
      {
        "id": "item-1",
        "rev": 41,
        "clientUpdatedAt": 1700000000000,
        "isDeleted": false,
        "iv": "base64...",
        "ciphertext": "base64...",
        "attachmentIds": ["att-1"],
        "updatedAt": 1700000000100
      }
    ]
  }
  ```

### 4.5 `POST /api/sync`
批量推送本地新增、更新或永久删除墓碑。

请求体：
```json
{
  "vaultId": "uuid",
  "keyVersion": 1,
  "changes": [
    {
      "id": "item-1",
      "baseRev": 0,
      "clientUpdatedAt": 1700000000000,
      "isDeleted": false,
      "iv": "base64...",
      "ciphertext": "base64...",
      "attachmentIds": ["att-1"]
    }
  ]
}
```

校验与执行规则：
1. 云端必须已存在 `vault_meta`（否则 `409 VAULT_NOT_INITIALIZED`）。
2. `vaultId` 必须与云端一致（否则 `409 VAULT_MISMATCH`）。
3. `keyVersion` 必须与云端 `key_version` 一致（否则 `409 KEY_VERSION_CONFLICT`）。
4. `changes` 为数组且长度 `<= 100`；非删除记录必须有非空字符串 `iv`、`ciphertext`（单条密文不超过 1 MB），且 `attachmentIds` 均为合法 ID（最多 100 个）；删除记录（`isDeleted === true`）强制置 `iv = null`、`ciphertext = null`、`attachmentIds = []`。
5. **逐条乐观锁处理**：
   - 查询 `existing = items[id]`。
   - 若 `existing` 存在且 `existing.rev > (change.baseRev || 0)`：**不覆盖**，将 `{ id, serverRecord }` 放入 `conflicts` 数组。
   - 否则：递增 `sync_seq.current_rev` 得到新 `rev`，写入/更新 `items`，记入 `accepted: [{ id, rev, updatedAt }]`。
   - **孤立附件清理**：找出原先 `existing.attachment_ids` 中不再包含于新 `attachmentIds` 的附件 ID。对每个候选 ID 检查是否仍被其他未删除 `items` 引用；若不再被引用，删除 `attachments` 表行并执行 `env.BUCKET.delete("att/" + attId)`。
6. 返回 `200`：
   ```json
   {
     "currentRev": 45,
     "accepted": [{ "id": "item-1", "rev": 45, "updatedAt": 1700000000200 }],
     "conflicts": []
   }
   ```

### 4.6 `PUT /api/attachments/:id`（流式写入 R2）
- 校验 `:id` 合法。
- 校验请求头 `X-Mixia-Item-Id` 为合法 ID。
- 校验请求头 `Content-Length` 为正整数且 `<= maxAttachmentBytes`（默认 95 MB = `99614720`）：
  - 缺失或非正整数返回 `411`（`LENGTH_REQUIRED`）；
  - 超限返回 `413`（`PAYLOAD_TOO_LARGE`）。
- 禁止把整个大文件读入 Worker 内存（禁止 `request.arrayBuffer()`）；直接将 `request.body` 流式写入 `env.BUCKET.put("att/" + id, request.body, { httpMetadata: { contentType: "application/octet-stream" }, customMetadata: { itemId, originalContentType } })`（若 `request.body` 为空返回 `400`）。
- 同时在 D1 `attachments` 表执行 `INSERT OR REPLACE`。
- 返回 `200`：`{ ok: true, id, itemId, size, contentType }`。

### 4.7 `GET /api/attachments/:id` 与 `HEAD /api/attachments/:id`
- 校验 `:id` 合法。
- `HEAD`：调用 `env.BUCKET.head("att/" + id)`，存在返回 `200`（带 `Content-Length`、`ETag`），不存在返回 `404`（`ATTACHMENT_NOT_FOUND`）。
- `GET`：调用 `env.BUCKET.get("att/" + id)`，不存在返回 `404`（`ATTACHMENT_NOT_FOUND`）；存在直接流式返回 `object.body`，状态 `200`，带 `Content-Type: application/octet-stream`、`Content-Length`、`ETag` 及 CORS 头。

### 4.8 `GET /api/stats`
返回云端密匣存储统计：
```json
{
  "exists": true,
  "vaultId": "uuid",
  "keyVersion": 1,
  "currentRev": 45,
  "activeItems": 18,
  "attachmentCount": 6,
  "attachmentBytes": 84210944
}
```
