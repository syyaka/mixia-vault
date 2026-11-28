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
