"use strict";

const SHARE_INBOX_CACHE = "mixia-share-inbox-v1";
const SHARE_TTL_MS = 30 * 60 * 1000;

function shareDirectory(id) {
  return new URL(`./__share_inbox__/${id}/`, self.location.href).href;
}

async function removeShare(cache, id) {
  const prefix = shareDirectory(id);
  const keys = (await cache.keys()).filter((key) => key.url.startsWith(prefix));
  await Promise.all(keys.map((key) => cache.delete(key)));
}

async function purgeExpiredShares(cache) {
  const root = new URL("./__share_inbox__/", self.location.href).href;
  const keys = await cache.keys();
  const ids = new Set(keys.filter((key) => key.url.startsWith(root))
    .map((key) => key.url.slice(root.length).split("/")[0]));
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
    const prefix = shareDirectory(id);
    const meta = await cache.match(prefix + "meta.json");
    let createdAt;
    if (meta) {
      createdAt = (await meta.json().catch(() => null))?.createdAt;
    } else {
      // 首个文件记录接收时间，浏览器在写入索引前中断也能回收。
      const first = await cache.match(prefix + "file-0");
      createdAt = Number(first?.headers.get("X-Mixia-Created-At"));
    }
    if (!Number.isFinite(createdAt) || createdAt < Date.now() - SHARE_TTL_MS) {
      await removeShare(cache, id);
    }
  }
}
