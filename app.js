"use strict";

const SyncCore = window.MixiaSyncCore;
const autoSyncCircuitBreaker = SyncCore.createAutoSyncCircuitBreaker();
const SmartContent = window.MixiaSmartContent;
const DB_NAME = "mixia-vault";
const DB_VERSION = 2;
const META_ID = "vault";
const SYNC_CURSOR_ID = "cursor";
const PBKDF2_ITERATIONS = SyncCore.PBKDF2_ITERATIONS;
const MAX_FILE_BYTES = SyncCore.MAX_SYNC_ATTACHMENT_BYTES;
const MEMORY_CACHE_MAX_ITEM_BYTES = 8 * 1024 * 1024;
const MEMORY_CACHE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const AUTO_IMAGE_PULL_MAX_BYTES = 5 * 1024 * 1024;
const CARD_IMAGE_PULL_MAX_BYTES = 1.5 * 1024 * 1024;
const SETTINGS_KEY = "mixia.settings.v1";
const SYNC_CONFIG_KEY = "mixia.sync.v1";
const MAX_SHORTCUTS = 50;
const SECRET_MASK = "••••••••";
const shortcutCapabilities = new WeakMap();
const copyFeedbackTimers = new WeakMap();

const icons = {
  note: "i-note",
  image: "i-image",
  file: "i-file",
  lock: "i-lock",
  unlock: "i-unlock",
  shield: "i-shield",
  alert: "i-alert",
  check: "i-check",
  close: "i-close",
  trash: "i-trash",
  download: "i-download",
  edit: "i-edit",
  star: "i-star",
  cloud: "i-cloud",
  refresh: "i-refresh",
  restore: "i-restore",
  imageView: "i-image",
  fileView: "i-file"
};

const state = {
  db: null,
  key: null,
  dekRaw: null,
  meta: null,
  items: [],
  localAttachmentIds: new Set(),
  currentView: "all",
  currentTag: null,
  search: "",
  sort: "updated",
  layout: "grid",
  autoLockMinutes: 10,
  idleTimer: null,
  lastActivity: Date.now(),
  unlockedAt: Date.now(),
  unlockFailures: 0,
  detailItemId: null,
  editor: null,
  editorDirty: false,
  pendingShareId: null,
  cloudOnlyAttachments: false,
  objectUrls: new Set(),
  attachmentCache: new Map(),
  attachmentCacheBytes: 0,
  busyDepth: 0,
  syncConfig: {
    url: "",
    token: "",
    autoSync: true
  },
  syncing: false,
  syncError: "",
  lastSyncAt: 0,
  cloudStats: null,
  cloudDialogMode: "settings",
  autoSyncTimer: null
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const dom = {
  lockView: $("#lockView"),
  vaultView: $("#vaultView"),
  lockModePill: $("#lockModePill"),
  setupPanel: $("#setupPanel"),
  unlockPanel: $("#unlockPanel"),
  setupPassword: $("#setupPassword"),
  setupConfirm: $("#setupConfirm"),
  setupAcknowledge: $("#setupAcknowledge"),
  setupError: $("#setupError"),
  strengthBar: $("#strengthBar"),
  strengthText: $("#strengthText"),
  unlockPassword: $("#unlockPassword"),
  unlockError: $("#unlockError"),
  unlockButton: $("#unlockButton"),
  connectCloudFromSetup: $("#connectCloudFromSetup"),
  restoreFromSetupButton: $("#restoreFromSetupButton"),
  connectCloudFromLock: $("#connectCloudFromLock"),
  restoreFromLockButton: $("#restoreFromLockButton"),
  sidebar: $("#sidebar"),
  sidebarScrim: $("#sidebarScrim"),
  syncCard: $("#syncCard"),
  syncCardTitle: $("#syncCardTitle"),
  syncCardMeta: $("#syncCardMeta"),
  syncNowBtn: $("#syncNowBtn"),
  syncProgressWrap: $("#syncProgressWrap"),
  syncProgressBar: $("#syncProgressBar"),
  headerSyncBtn: $("#headerSyncBtn"),
  footerModeStatus: $("#footerModeStatus"),
  searchInput: $("#searchInput"),
  sortSelect: $("#sortSelect"),
  itemGrid: $("#itemGrid"),
  emptyState: $("#emptyState"),
  emptyTitle: $("#emptyTitle"),
  emptyText: $("#emptyText"),
  emptyCreate: $("#emptyCreate"),
  viewTitle: $("#viewTitle"),
  viewDescription: $("#viewDescription"),
  viewKicker: $("#viewKicker"),
  resultCount: $("#resultCount"),
  editorDialog: $("#editorDialog"),
  editorForm: $("#editorForm"),
  editorTitle: $("#editorTitle"),
  editorContent: $("#editorContent"),
  editorTags: $("#editorTags"),
  editorPinned: $("#editorPinned"),
  editorFiles: $("#editorFiles"),
  editorDropzone: $("#editorDropzone"),
  editorFileInput: $("#editorFileInput"),
  editorError: $("#editorError"),
  saveEditor: $("#saveEditor"),
  detailDialog: $("#detailDialog"),
  detailBadges: $("#detailBadges"),
  detailTitle: $("#detailTitle"),
  detailTags: $("#detailTags"),
  detailContent: $("#detailContent"),
  detailLinks: $("#detailLinks"),
  detailSecrets: $("#detailSecrets"),
  detailSnippets: $("#detailSnippets"),
  detailCopyAll: $("#detailCopyAll"),
  detailToastRegion: $("#detailToastRegion"),
  detailAttachments: $("#detailAttachments"),
  detailTime: $("#detailTime"),
  detailPin: $("#detailPin"),
  detailEdit: $("#detailEdit"),
  detailRestore: $("#detailRestore"),
  detailTrash: $("#detailTrash"),
  settingsDialog: $("#settingsDialog"),
  settingsSyncSummary: $("#settingsSyncSummary"),
  openSyncConfig: $("#openSyncConfig"),
  settingsSyncNow: $("#settingsSyncNow"),
  cacheCleanupSection: $("#cacheCleanupSection"),
  cacheCleanupSummary: $("#cacheCleanupSummary"),
  clearSyncedCache: $("#clearSyncedCache"),
  settingsFooterNote: $("#settingsFooterNote"),
  autoLockSelect: $("#autoLockSelect"),
  backupFileInput: $("#backupFileInput"),
  cloudDialog: $("#cloudDialog"),
  cloudConfigForm: $("#cloudConfigForm"),
  cloudDialogKicker: $("#cloudDialogKicker"),
  cloudDialogTitle: $("#cloudDialogTitle"),
  cloudDialogDesc: $("#cloudDialogDesc"),
  cloudUrlInput: $("#cloudUrlInput"),
  cloudTokenInput: $("#cloudTokenInput"),
  cloudAutoSyncRow: $("#cloudAutoSyncRow"),
  cloudAutoSyncInput: $("#cloudAutoSyncInput"),
  cloudConfigError: $("#cloudConfigError"),
  disconnectCloudBtn: $("#disconnectCloudBtn"),
  cloudSubmitBtn: $("#cloudSubmitBtn"),
  passwordDialog: $("#passwordDialog"),
  passwordChangeForm: $("#passwordChangeForm"),
  currentPassword: $("#currentPassword"),
  newPassword: $("#newPassword"),
  confirmNewPassword: $("#confirmNewPassword"),
  passwordChangeError: $("#passwordChangeError"),
  imageDialog: $("#imageDialog"),
  imageDialogName: $("#imageDialogName"),
  imageDialogImage: $("#imageDialogImage"),
  busyOverlay: $("#busyOverlay"),
  busyTitle: $("#busyTitle"),
  busyText: $("#busyText"),
  toastRegion: $("#toastRegion")
};

const viewInfo = {
  all: {
    title: "全部内容",
    description: "所有文字、图片和文件都安全地待在这里。",
    kicker: "你的加密空间"
  },
  note: {
    title: "文字备忘",
    description: "灵感、清单和不想遗失的片段。",
    kicker: "文字与记忆"
  },
  image: {
    title: "图片",
    description: "照片与截图，以加密形式保存与同步。",
    kicker: "图像收藏"
  },
  file: {
    title: "文件与应用",
    description: "文档、压缩包、安装包和其他附件（支持按需云同步）。",
    kicker: "归档与携带"
  },
  pinned: {
    title: "重要收藏",
    description: "你标记为重要的内容，会一直在这里。",
    kicker: "优先查看"
  },
  trash: {
    title: "回收站",
    description: "暂时移除的内容。可恢复，也可永久删除。",
    kicker: "谨慎处理"
  },
  link: {
    title: "快捷网址",
    description: "打开已保存的网址和正文中的链接。",
    kicker: "网址收藏"
  },
  secret: {
    title: "凭据与密钥",
    description: "在备忘中查看和复制账号、密码、邮箱与密钥。",
    kicker: "私密凭据"
  }
};

class VaultError extends Error {
  constructor(message, code = "VAULT_ERROR") {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}

function createIcon(name, className = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  if (className) svg.setAttribute("class", className);
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#${icons[name] || name}`);
  svg.append(use);
  return svg;
}

function createElement(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function setButtonLabel(button, label) {
  button.title = label;
  button.setAttribute("aria-label", label);
}

function createActionButton(className, icon, label, showLabel = false) {
  const button = createElement("button", className);
  button.type = "button";
  setButtonLabel(button, label);
  button.append(createIcon(icon));
  if (showLabel) button.append(document.createTextNode(label));
  return button;
}

function updateSecretToggle(button, revealed) {
  button.querySelector("use").setAttribute("href", revealed ? "#i-eye-off" : "#i-eye");
  setButtonLabel(button, revealed ? "隐藏密码或密钥" : "显示密码或密钥");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** unit;
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function fileKindLabel(mime = "", name = "") {
  const lower = String(name).toLowerCase();
  if (mime.startsWith("image/")) return "图片";
  if (mime.startsWith("video/")) return "视频";
  if (mime.startsWith("audio/")) return "音频";
  if (/\.(exe|msi|appx|msix|dmg|pkg|apk)$/i.test(lower)) return "应用程序";
  if (/\.(zip|rar|7z|tar|gz|bz2|xz)$/i.test(lower)) return "压缩包";
  if (/\.(pdf)$/i.test(lower)) return "PDF 文档";
  if (/\.(docx?|xlsx?|pptx?|txt|md|rtf)$/i.test(lower)) return "文档";
  return "文件";
}

function itemCategory(item) {
  const visibleFiles = item.files || [];
  if (visibleFiles.some((file) => !String(file.type || "").startsWith("image/"))) return "file";
  if (visibleFiles.some((file) => String(file.type || "").startsWith("image/"))) return "image";
  return "note";
}

function displayTitle(item) {
  return item.title?.trim() || "无标题备忘录";
}

function normalizedTags(value) {
  const values = Array.isArray(value) ? value : String(value || "").split(/[,，]/);
  return [...new Set(values.map((tag) => String(tag).trim()).filter(Boolean))].slice(0, 10);
}

function formatDate(timestamp, withTime = false) {
  if (!timestamp) return "";
  const date = new Date(timestamp);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  const options = withTime
    ? { year: sameYear ? undefined : "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" }
    : { year: sameYear ? undefined : "numeric", month: "long", day: "numeric" };
  return new Intl.DateTimeFormat("zh-CN", options).format(date);
}

function relativeDate(timestamp) {
  const diff = Date.now() - Number(timestamp || 0);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return formatDate(timestamp);
}

function sanitizeFileName(name) {
  return String(name || "下载文件").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 180) || "下载文件";
}

async function saveBlob(blob, defaultName, filters = []) {
  if (window.mixiaDesktop?.saveBlob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return window.mixiaDesktop.saveBlob(defaultName, bytes, filters);
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = sanitizeFileName(defaultName);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { canceled: false, browserDownload: true };
}

/* ================= 设置与云同步配置 ================= */

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    state.cloudOnlyAttachments = saved.cloudOnlyAttachments === true;
    state.layout = saved.layout === "list" ? "list" : "grid";
    state.sort = ["updated", "created", "title", "size"].includes(saved.sort) ? saved.sort : "updated";
    state.autoLockMinutes = [0, 1, 5, 10, 30].includes(Number(saved.autoLockMinutes))
      ? Number(saved.autoLockMinutes)
      : 10;
  } catch {
    state.layout = "grid";
    state.sort = "updated";
    state.autoLockMinutes = 10;
  }
}

function saveSettings() {
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({
      cloudOnlyAttachments: state.cloudOnlyAttachments,
      layout: state.layout,
      sort: state.sort,
      autoLockMinutes: state.autoLockMinutes
    })
  );
}

function loadSyncConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(SYNC_CONFIG_KEY) || "{}");
    state.syncConfig = {
      url: typeof saved.url === "string" ? saved.url.trim() : "",
      token: typeof saved.token === "string" ? saved.token.trim() : "",
      autoSync: saved.autoSync !== false
    };
  } catch {
    state.syncConfig = { url: "", token: "", autoSync: true };
  }
}

function saveSyncConfig() {
  localStorage.setItem(SYNC_CONFIG_KEY, JSON.stringify(state.syncConfig));
}

function clearSyncConfig() {
  clearAutoSyncTimer();
  autoSyncCircuitBreaker.reset();
  state.syncConfig = { url: "", token: "", autoSync: true };
  state.syncError = "";
  state.lastSyncAt = 0;
  state.cloudStats = null;
  localStorage.removeItem(SYNC_CONFIG_KEY);
}

function isCloudConfigured() {
  return Boolean(state.syncConfig.url && state.syncConfig.token);
}

function getSyncClient() {
  if (!isCloudConfigured()) throw new VaultError("尚未配置云同步服务。", "SYNC_NOT_CONFIGURED");
  return SyncCore.createSyncClient({
    baseUrl: state.syncConfig.url,
    token: state.syncConfig.token
  });
}

/* ================= IndexedDB 存储层 ================= */

async function openDatabase() {
  if (state.db) return state.db;
  state.db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "id" });
      if (!db.objectStoreNames.contains("items")) db.createObjectStore("items", { keyPath: "id" });
      if (!db.objectStoreNames.contains("attachments")) {
        const store = db.createObjectStore("attachments", { keyPath: "id" });
        store.createIndex("itemId", "itemId", { unique: false });
      }
      if (!db.objectStoreNames.contains("sync_meta")) {
        db.createObjectStore("sync_meta", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("tombstones")) {
        db.createObjectStore("tombstones", { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new VaultError("无法打开本地数据库。", "DB_OPEN"));
    request.onblocked = () => reject(new VaultError("数据库被另一个页面占用，请关闭其他密匣页面后重试。", "DB_BLOCKED"));
  });
  state.db.onversionchange = () => state.db?.close();
  return state.db;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new VaultError("本地数据库写入失败。"));
    transaction.onabort = () => reject(transaction.error || new VaultError("操作已取消。"));
  });
}

async function getMeta() {
  const db = await openDatabase();
  return requestResult(db.transaction("meta", "readonly").objectStore("meta").get(META_ID));
}

async function getAllRecords(storeName) {
  const db = await openDatabase();
  return requestResult(db.transaction(storeName, "readonly").objectStore(storeName).getAll());
}

async function getAllKeys(storeName) {
  const db = await openDatabase();
  return requestResult(db.transaction(storeName, "readonly").objectStore(storeName).getAllKeys());
}

async function getRecord(storeName, id) {
  const db = await openDatabase();
  return requestResult(db.transaction(storeName, "readonly").objectStore(storeName).get(id));
}

async function getSyncCursor() {
  const record = await getRecord("sync_meta", SYNC_CURSOR_ID);
  return record || { id: SYNC_CURSOR_ID, vaultId: "", lastRev: 0, lastSyncAt: 0 };
}

async function saveSyncCursor(cursor) {
  const db = await openDatabase();
  const transaction = db.transaction("sync_meta", "readwrite");
  transaction.objectStore("sync_meta").put({ ...cursor, id: SYNC_CURSOR_ID });
  await transactionDone(transaction);
}

/* ================= 端到端加密（v2 双层密钥 + v1 平滑迁移） ================= */

async function createVault(password) {
  const created = await SyncCore.createVaultV2(password);
  const db = await openDatabase();
  const transaction = db.transaction(["meta", "sync_meta", "tombstones"], "readwrite");
  transaction.objectStore("meta").put(created.meta);
  transaction.objectStore("sync_meta").put({
    id: SYNC_CURSOR_ID,
    vaultId: created.meta.vaultId,
    lastRev: 0,
    lastSyncAt: 0
  });
  transaction.objectStore("tombstones").clear();
  await transactionDone(transaction);
  return created;
}

/**
 * 将历史 v1 单层密钥密匣原子升级为 v2 双层 DEK/KEK 密匣，确保旧数据零丢失且可直接同步
 */
async function upgradeLocalVaultV1ToV2(password, oldKey, oldMeta) {
  const itemRecords = await getAllRecords("items");
  const attachmentRecords = await getAllRecords("attachments");

  const plainItems = [];
  for (const record of itemRecords) {
    plainItems.push({
      item: await decryptItemRecord(record, oldKey),
      oldRecord: record
    });
  }
  const plainAttachments = [];
  for (const record of attachmentRecords) {
    const plaintext = await SyncCore.decryptBytes(
      record.ciphertext,
      new Uint8Array(record.iv),
      oldKey,
      `attachment:${record.id}`
    );
    plainAttachments.push({ record, plaintext });
  }

  const created = await SyncCore.createVaultV2(password, crypto.randomUUID(), oldMeta.iterations || PBKDF2_ITERATIONS);
  created.meta.createdAt = oldMeta.createdAt || Date.now();

  const newItemRecords = [];
  for (const { item } of plainItems) {
    newItemRecords.push(
      await encryptItemRecord(item, created.key, {
        rev: 0,
        dirty: true,
        clientUpdatedAt: item.updatedAt || Date.now(),
        attachmentIds: (item.files || []).map((f) => f.id)
      })
    );
  }

  const newAttachmentRecords = [];
  for (const { record, plaintext } of plainAttachments) {
    newAttachmentRecords.push(
      await encryptAttachmentRecord(
        record.itemId,
        record.id,
        plaintext,
        record.contentType,
        created.key,
        { syncStatus: "pending_upload", size: plaintext.byteLength }
      )
    );
  }

  const db = await openDatabase();
  const transaction = db.transaction(["meta", "items", "attachments", "sync_meta"], "readwrite");
  transaction.objectStore("meta").put(created.meta);
  for (const rec of newItemRecords) transaction.objectStore("items").put(rec);
  for (const rec of newAttachmentRecords) transaction.objectStore("attachments").put(rec);
  transaction.objectStore("sync_meta").put({
    id: SYNC_CURSOR_ID,
    vaultId: created.meta.vaultId,
    lastRev: 0,
    lastSyncAt: 0
  });
  await transactionDone(transaction);
  return created;
}

async function encryptItemRecord(item, key = state.key, syncFields = {}) {
  const payload = JSON.stringify(item);
  const encrypted = await SyncCore.encryptText(payload, key, `item:${item.id}`);
  return {
    id: item.id,
    version: 1,
    rev: Number(syncFields.rev ?? 0),
    dirty: Boolean(syncFields.dirty ?? false),
    clientUpdatedAt: Number(syncFields.clientUpdatedAt ?? item.updatedAt ?? Date.now()),
    attachmentIds: Array.isArray(syncFields.attachmentIds)
      ? syncFields.attachmentIds
      : (item.files || []).map((file) => file.id),
    ...encrypted
  };
}

async function decryptItemRecord(record, key = state.key) {
  const payload = await SyncCore.decryptText(
    record.ciphertext,
    new Uint8Array(record.iv),
    key,
    `item:${record.id}`
  );
  const item = JSON.parse(payload);
  if (!item || item.id !== record.id) throw new VaultError("记录校验失败。", "INVALID_RECORD");
  return item;
}

async function encryptAttachmentRecord(itemId, fileId, bytes, type, key = state.key, extra = {}) {
  const encrypted = await SyncCore.encryptBytes(bytes, key, `attachment:${fileId}`);
  const plainSize = bytes?.byteLength ?? extra.size ?? 0;
  return {
    id: fileId,
    itemId,
    version: 1,
    contentType: type || "application/octet-stream",
    size: Number(extra.size ?? plainSize),
    syncStatus: extra.syncStatus || "pending_upload",
    ...encrypted
  };
}

/* ================= 内存清理与反馈 ================= */

function revokeObjectUrls() {
  for (const url of state.objectUrls) URL.revokeObjectURL(url);
  state.objectUrls.clear();
}

function clearAttachmentMemoryCache() {
  state.attachmentCache.clear();
  state.attachmentCacheBytes = 0;
}

function putMemoryAttachmentCache(attachmentId, entry) {
  const size = entry?.blob?.size || 0;
  // 大文件（如 20～40 MB）绝不常驻内存，防止 iPad / 手机浏览器内存溢出
  if (size <= 0 || size > MEMORY_CACHE_MAX_ITEM_BYTES) return;
  if (state.attachmentCache.has(attachmentId)) {
    const prev = state.attachmentCache.get(attachmentId);
    state.attachmentCacheBytes -= prev?.blob?.size || 0;
    state.attachmentCache.delete(attachmentId);
  }
  while (state.attachmentCacheBytes + size > MEMORY_CACHE_MAX_TOTAL_BYTES && state.attachmentCache.size > 0) {
    const oldestKey = state.attachmentCache.keys().next().value;
    const oldest = state.attachmentCache.get(oldestKey);
    state.attachmentCache.delete(oldestKey);
    state.attachmentCacheBytes -= oldest?.blob?.size || 0;
  }
  state.attachmentCache.set(attachmentId, entry);
  state.attachmentCacheBytes += size;
}

function zeroOutDek() {
  if (state.dekRaw instanceof Uint8Array) {
    state.dekRaw.fill(0);
  }
  state.dekRaw = null;
}

function clearSensitiveState() {
  state.key = null;
  zeroOutDek();
  state.meta = null;
  state.items = [];
  state.localAttachmentIds.clear();
  clearAutoSyncTimer();
  revokeObjectUrls();
  clearAttachmentMemoryCache();
  clearEditor();
  clearDetail();
  dom.itemGrid.replaceChildren();
  dom.unlockPassword.value = "";
  dom.currentPassword.value = "";
  dom.newPassword.value = "";
  dom.confirmNewPassword.value = "";
}

function showBusy(title = "正在处理…", text = "所有加密处理都在本机完成") {
  state.busyDepth += 1;
  dom.busyTitle.textContent = title;
  dom.busyText.textContent = text;
  dom.busyOverlay.hidden = false;
}

function updateBusyText(title, text) {
  if (state.busyDepth <= 0) return;
  if (title) dom.busyTitle.textContent = title;
  if (text !== undefined) dom.busyText.textContent = text;
}

function hideBusy() {
  state.busyDepth = Math.max(0, state.busyDepth - 1);
  if (state.busyDepth === 0) dom.busyOverlay.hidden = true;
}

function toast(message, type = "success", region = dom.toastRegion) {
  const element = createElement("div", `toast${type === "error" ? " error" : ""}`);
  element.append(createIcon(type === "error" ? "alert" : "check"));
  element.append(createElement("span", "", message));
  region.append(element);
  setTimeout(() => element.remove(), 3800);
}

function copyWithTextarea(text) {
  const focused = document.activeElement;
  const textarea = createElement("textarea", "clipboard-fallback");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.tabIndex = -1;
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  // 模态弹窗打开时，临时输入框须在弹窗内才能获取焦点。
  dom.detailDialog.append(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    focused?.focus({ preventScroll: true });
    if (range && selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
}

async function copyToClipboard(text, successLabel, button) {
  const key = state.key;
  const canCopy = () => key && state.key === key && dom.detailDialog.open && button.isConnected;
  if (!canCopy()) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    if (!canCopy()) return;
    if (!copyWithTextarea(text)) {
      toast("复制失败，请检查剪贴板权限。", "error", dom.detailToastRegion);
      return;
    }
  }
  if (!canCopy()) return;
  toast(successLabel, "success", dom.detailToastRegion);
  const icon = button.querySelector("use");
  clearTimeout(copyFeedbackTimers.get(button));
  icon.setAttribute("href", "#i-check");
  button.classList.add("copied");
  copyFeedbackTimers.set(button, setTimeout(() => {
    icon.setAttribute("href", "#i-copy");
    button.classList.remove("copied");
    copyFeedbackTimers.delete(button);
  }, 1200));
}

function setFormError(element, message = "") {
  element.textContent = message;
}

function friendlyError(error) {
  if (!error) return "发生未知错误。";
  if (error.code === "WRONG_PASSWORD" || error.name === "OperationError") return "主密码不正确。";
  if (error.name === "QuotaExceededError") return "本机存储空间不足，请在设置中清理已同步缓存或删除部分附件。";
  if (error.name === "NotAllowedError") return "浏览器阻止了本地存储，请检查网站权限。";
  if (error.name === "InvalidStateError") return "操作状态已改变，请重试。";
  return error.message || String(error);
}

/* ================= 密码强度与锁屏 ================= */

function passwordStrength(password) {
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 12) score += 1;
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score += 1;
  if (/\d/.test(password)) score += 1;
  if (/[^\w\s]/.test(password)) score += 1;
  if (/[\u3400-\u9fff]/.test(password)) score += 1;
  return Math.min(score, 5);
}

function updateStrength() {
  const password = dom.setupPassword.value;
  const score = passwordStrength(password);
  const labels = ["等待输入", "偏弱", "一般", "良好", "较强", "很强"];
  const colors = ["#9d4b40", "#9d4b40", "#b6854c", "#8b8e55", "#4b8062", "#315f4d"];
  const widths = [0, 26, 42, 62, 81, 100];
  dom.strengthBar.style.width = `${widths[score]}%`;
  dom.strengthBar.style.background = colors[score];
  dom.strengthText.textContent = labels[score];
}

function updateLockModePill() {
  if (!dom.lockModePill) return;
  dom.lockModePill.replaceChildren();
  dom.lockModePill.append(createElement("span", "status-dot"));
  dom.lockModePill.append(
    document.createTextNode(isCloudConfigured() ? "已连接云同步 · 端到端加密" : "端到端加密 · 离线可用")
  );
}

async function initializeLockScreen() {
  updateLockModePill();
  try {
    await openDatabase();
    const meta = await getMeta();
    if (meta) {
      dom.setupPanel.hidden = true;
      dom.unlockPanel.hidden = false;
      dom.unlockPassword.focus({ preventScroll: true });
    } else {
      dom.setupPanel.hidden = false;
      dom.unlockPanel.hidden = true;
      dom.setupPassword.focus({ preventScroll: true });
    }
  } catch (error) {
    dom.setupPanel.hidden = true;
    dom.unlockPanel.hidden = false;
    setFormError(dom.unlockError, friendlyError(error));
  }
}

async function handleSetup(event) {
  event.preventDefault();
  setFormError(dom.setupError);
  const password = dom.setupPassword.value;
  const confirmation = dom.setupConfirm.value;
  if (password.length < 6) {
    setFormError(dom.setupError, "主密码至少需要 6 个字符。");
    dom.setupPassword.focus();
    return;
  }
  if (password !== confirmation) {
    setFormError(dom.setupError, "两次输入的密码不一致。");
    dom.setupConfirm.focus();
    return;
  }
  if (!dom.setupAcknowledge.checked) {
    setFormError(dom.setupError, "请确认你已了解密码无法找回。");
    return;
  }

  const submit = dom.setupPanel.querySelector('[type="submit"]');
  submit.disabled = true;
  showBusy("正在创建密匣…", "正在派生双层加密密钥");
  try {
    const existing = await getMeta();
    if (existing) throw new VaultError("密匣已经存在，请刷新后解锁。", "ALREADY_EXISTS");
    const created = await createVault(password);
    state.meta = created.meta;
    state.key = created.key;
    state.dekRaw = created.dekRaw;
    dom.setupPassword.value = "";
    dom.setupConfirm.value = "";
    updateStrength();
    await enterVault();
    toast("密匣已建立，可在“设置与备份”中开启三端云同步。");
  } catch (error) {
    setFormError(dom.setupError, friendlyError(error));
  } finally {
    submit.disabled = false;
    hideBusy();
  }
}

async function handleUnlock(event) {
  event.preventDefault();
  setFormError(dom.unlockError);
  const password = dom.unlockPassword.value;
  if (!password) {
    setFormError(dom.unlockError, "请输入主密码。");
    return;
  }
  dom.unlockButton.disabled = true;
  showBusy("正在解锁…", "密钥只保留在本页内存中");
  try {
    let meta = await getMeta();
    if (!meta) {
      clearSensitiveState();
      await showLockScreen(true);
      throw new VaultError("本机还没有密匣，请先建立或从云端连接。", "NO_VAULT");
    }
    let unlocked = await SyncCore.unlockVaultAny(password, meta);
    if (unlocked.isV1) {
      updateBusyText("正在升级密匣格式…", "一次性升级到双层密钥以支持跨端同步");
      const upgraded = await upgradeLocalVaultV1ToV2(password, unlocked.key, meta);
      meta = upgraded.meta;
      unlocked = { key: upgraded.key, dekRaw: upgraded.dekRaw, isV1: false };
    }
    state.meta = meta;
    state.key = unlocked.key;
    state.dekRaw = unlocked.dekRaw;
    dom.unlockPassword.value = "";
    state.unlockFailures = 0;
    const cursor = await getSyncCursor();
    state.lastSyncAt = Number(cursor.lastSyncAt || 0);
    await enterVault();
    toast("已解锁。");
    runCloudSync({ manual: false }).catch(() => {});
  } catch (error) {
    state.unlockFailures += 1;
    const delay = Math.min(5000, 450 * state.unlockFailures ** 2);
    setFormError(
      dom.unlockError,
      error?.code === "WRONG_PASSWORD" || error?.name === "OperationError"
        ? `主密码不正确。${delay > 700 ? `请稍候 ${Math.ceil(delay / 1000)} 秒后重试。` : ""}`
        : friendlyError(error)
    );
    if (delay > 450) await new Promise((resolve) => setTimeout(resolve, delay));
    dom.unlockPassword.select();
  } finally {
    dom.unlockButton.disabled = false;
    hideBusy();
  }
}

async function enterVault() {
  if (!state.key) throw new VaultError("当前没有可用密钥。", "LOCKED");
  await loadItems();
  state.unlockedAt = Date.now();
  state.lastActivity = Date.now();
  dom.lockView.hidden = true;
  dom.vaultView.hidden = false;
  closeSidebar();
  updateSyncUi();
  renderAll();
  updateStorageEstimate();
  resetIdleTimer();
  dom.searchInput.focus({ preventScroll: true });
  await consumePendingShare();
}

async function loadItems() {
  if (!state.key) return;
  const [records, attachmentKeys] = await Promise.all([
    getAllRecords("items"),
    getAllKeys("attachments")
  ]);
  state.localAttachmentIds = new Set(attachmentKeys.map(String));
  const items = [];
  let failed = 0;
  for (const record of records) {
    try {
      items.push(await decryptItemRecord(record));
    } catch {
      failed += 1;
    }
  }
  state.items = items;
  if (failed) toast(`${failed} 条记录无法读取，可能已损坏。`, "error");
}

async function showLockScreen(forceUnlockPanel = false) {
  for (const dialog of $$("dialog[open]")) dialog.close();
  clearSensitiveState();
  dom.vaultView.hidden = true;
  dom.lockView.hidden = false;
  closeSidebar();
  clearIdleTimer();
  updateLockModePill();
  try {
    const meta = await getMeta();
    state.meta = null;
    dom.setupPanel.hidden = Boolean(meta) || forceUnlockPanel;
    dom.unlockPanel.hidden = !meta && !forceUnlockPanel;
    if (meta) setTimeout(() => dom.unlockPassword.focus({ preventScroll: true }), 80);
  } catch {
    dom.setupPanel.hidden = true;
    dom.unlockPanel.hidden = false;
  }
}

async function lockVault({ silent = false } = {}) {
  if (!state.key) return;
  await showLockScreen();
  if (!silent) toast("密匣已上锁。");
}

function clearIdleTimer() {
  if (state.idleTimer) clearTimeout(state.idleTimer);
  state.idleTimer = null;
}

function resetIdleTimer() {
  state.lastActivity = Date.now();
  clearIdleTimer();
  if (!state.key || state.autoLockMinutes <= 0) return;
  state.idleTimer = setTimeout(() => {
    if (!state.key) return;
    const idleFor = Date.now() - state.lastActivity;
    if (idleFor >= state.autoLockMinutes * 60_000) {
      lockVault({ silent: true });
    } else {
      resetIdleTimer();
    }
  }, state.autoLockMinutes * 60_000 + 200);
}

function registerActivity(event) {
  if (!state.key) return;
  state.lastActivity = Date.now();
  if (event?.type === "keydown" && ["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
  resetIdleTimer();
}

/* ================= 列表视图与渲染 ================= */

function activeItems() {
  return state.items.filter((item) => !item.deletedAt);
}

function itemShortcuts(item) {
  let capabilities = shortcutCapabilities.get(item);
  if (!capabilities) {
    capabilities = {
      link: SmartContent.itemHasLinks(item),
      secret: SmartContent.itemHasSecrets(item)
    };
    shortcutCapabilities.set(item, capabilities);
  }
  return capabilities;
}

function getCounts() {
  const counts = { all: 0, note: 0, image: 0, file: 0, pinned: 0, trash: 0, link: 0, secret: 0 };
  for (const item of state.items) {
    if (item.deletedAt) {
      counts.trash += 1;
      continue;
    }
    counts.all += 1;
    counts[itemCategory(item)] += 1;
    if (item.pinned) counts.pinned += 1;
    const { link, secret } = itemShortcuts(item);
    if (link) counts.link += 1;
    if (secret) counts.secret += 1;
  }
  return counts;
}

function updateNavCounts() {
  const counts = getCounts();
  $("#allCount").textContent = counts.all;
  $("#noteCount").textContent = counts.note;
  $("#imageCount").textContent = counts.image;
  $("#fileCount").textContent = counts.file;
  $("#linkCount").textContent = counts.link;
  $("#secretCount").textContent = counts.secret;
  $("#pinnedCount").textContent = counts.pinned;
  $("#trashCount").textContent = counts.trash;
}

function renderTags() {
  const counts = new Map();
  for (const item of activeItems()) {
    for (const tag of item.tags || []) counts.set(tag, (counts.get(tag) || 0) + 1);
  }
  const tags = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN")).slice(0, 12);
  $("#tagsSection").hidden = tags.length === 0;
  if (state.currentTag && !counts.has(state.currentTag)) state.currentTag = null;
  const container = $("#sidebarTags");
  container.replaceChildren();
  for (const [tag, count] of tags) {
    const button = createElement("button", `sidebar-tag${state.currentTag === tag ? " active" : ""}`, `# ${tag} · ${count}`);
    button.type = "button";
    button.dataset.tag = tag;
    button.addEventListener("click", () => {
      state.currentTag = state.currentTag === tag ? null : tag;
      if (state.currentTag && state.currentView === "trash") state.currentView = "all";
      renderAll();
    });
    container.append(button);
  }
}

function fileSize(item) {
  return (item.files || []).reduce((total, file) => total + Number(file.size || 0), 0);
}

function sortItems(items) {
  const copy = [...items];
  if (state.sort === "created") {
    copy.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  } else if (state.sort === "title") {
    copy.sort((a, b) => displayTitle(a).localeCompare(displayTitle(b), "zh-CN"));
  } else if (state.sort === "size") {
    copy.sort((a, b) => fileSize(b) - fileSize(a));
  } else {
    copy.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  }
  copy.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
  return copy;
}

function matchesView(item) {
  if (state.currentView === "trash") return Boolean(item.deletedAt);
  if (item.deletedAt) return false;
  if (state.currentView === "pinned") return Boolean(item.pinned);
  if (state.currentView === "link" || state.currentView === "secret") return itemShortcuts(item)[state.currentView];
  if (["note", "image", "file"].includes(state.currentView)) return itemCategory(item) === state.currentView;
  return true;
}

function matchesSearch(item) {
  if (!state.search) return true;
  const haystack = [
    item.title,
    item.content,
    ...(item.tags || []),
    ...(item.files || []).map((file) => file.name),
    ...(item.links || []).flatMap(({ title, url }) => [title, url]),
    ...(item.secrets || []).flatMap(({ label, username }) => [label, username])
  ]
    .join("\n")
    .toLocaleLowerCase("zh-CN");
  return haystack.includes(state.search.toLocaleLowerCase("zh-CN"));
}

function filteredItems() {
  return sortItems(
    state.items.filter(
      (item) =>
        matchesView(item) &&
        matchesSearch(item) &&
        (!state.currentTag || (item.tags || []).includes(state.currentTag))
    )
  );
}

function renderAll() {
  if (!state.key) return;
  revokeObjectUrls();
  updateNavCounts();
  renderTags();
  renderViewHeader();
  renderItems();
}

function renderViewHeader() {
  const info = viewInfo[state.currentView] || viewInfo.all;
  const items = filteredItems();
  dom.viewTitle.textContent = state.currentTag ? `# ${state.currentTag}` : info.title;
  dom.viewDescription.textContent = state.currentTag
    ? `包含“${state.currentTag}”标签的加密内容。`
    : info.description;
  dom.viewKicker.textContent = info.kicker;
  dom.resultCount.textContent = `${items.length} 项${state.search ? " · 搜索结果" : ""}`;
}

function renderItems() {
  const items = filteredItems();
  dom.itemGrid.replaceChildren();
  dom.itemGrid.className = `item-grid${state.layout === "list" ? " list-layout" : ""}`;
  dom.emptyState.hidden = items.length !== 0;
  if (!items.length) {
    renderEmptyState();
    return;
  }
  for (const item of items) dom.itemGrid.append(createItemCard(item));
}

function renderEmptyState() {
  const hasSearch = Boolean(state.search);
  const inTrash = state.currentView === "trash";
  dom.emptyTitle.textContent = hasSearch ? "没有找到匹配内容" : inTrash ? "回收站是空的" : "密匣还是空的";
  dom.emptyText.textContent = hasSearch
    ? "试试更短的关键词，或检查当前分类和标签。"
    : inTrash
      ? "移到回收站的备忘录会暂时出现在这里。"
      : "写下第一条备忘，或把照片和文件拖进来。";
  dom.emptyCreate.hidden = hasSearch || inTrash;
}

function excerptFor(item) {
  const text = String(item.content || "").replace(/\s+/g, " ").trim();
  const files = item.files || [];
  const attachmentText = files.length ? `包含 ${files.length} 个附件：${files.map((file) => file.name).slice(0, 3).join("、")}` : "";
  let excerpt = text || attachmentText;
  if (excerpt) {
    for (const { value } of item.secrets || []) {
      const previewValue = String(value || "").replace(/\s+/g, " ").trim();
      if (previewValue) excerpt = excerpt.replaceAll(previewValue, SECRET_MASK);
    }
    return excerpt;
  }
  const shortcuts = [];
  if (item.links?.length) shortcuts.push(`${item.links.length} 条快捷网址`);
  if (item.secrets?.length) shortcuts.push(`${item.secrets.length} 组快捷凭据`);
  if (shortcuts.length) return shortcuts.join(" · ");
  return "这条备忘没有正文。";
}

function createItemCard(item) {
  const category = itemCategory(item);
  const card = createElement("article", "item-card");
  card.tabIndex = 0;
  card.dataset.itemId = item.id;
  card.setAttribute("role", "button");
  card.setAttribute("aria-label", `打开：${displayTitle(item)}`);

  const preview = createElement("div", "card-preview");
  const previewFile = (item.files || []).find((file) => String(file.type || "").startsWith("image/"));
  const canAutoPreview =
    previewFile &&
    (state.localAttachmentIds.has(previewFile.id) ||
      (isCloudConfigured() && Number(previewFile.size || 0) <= CARD_IMAGE_PULL_MAX_BYTES));

  if (canAutoPreview) {
    const image = document.createElement("img");
    image.alt = "";
    preview.append(image);
    loadAttachmentBlob(previewFile.id, {
      allowCloud: Number(previewFile.size || 0) <= CARD_IMAGE_PULL_MAX_BYTES,
      itemId: item.id,
      contentType: previewFile.type,
      fileSize: previewFile.size
    })
      .then(({ blob }) => {
        if (!state.key || !preview.isConnected) return;
        const url = URL.createObjectURL(blob);
        state.objectUrls.add(url);
        image.src = url;
      })
      .catch(() => {
        preview.classList.add("no-image");
        image.remove();
      });
  } else {
    preview.classList.add("no-image");
  }
  const typeIcon = createElement("span", "card-type-icon");
  typeIcon.append(createIcon(category));
  preview.append(typeIcon);

  const body = createElement("div", "card-body");
  const topline = createElement("div", "card-topline");
  topline.append(createElement("h3", "card-title", displayTitle(item)));
  if (item.pinned) topline.append(createElement("span", "pin-dot"));
  body.append(topline);
  body.append(createElement("p", "card-excerpt", excerptFor(item)));

  const footer = createElement("div", "card-footer");
  const date = createElement("span", "", item.deletedAt ? `删除于 ${relativeDate(item.deletedAt)}` : relativeDate(item.updatedAt));
  footer.append(date);
  if ((item.files || []).length) {
    const fileCount = createElement("span", "card-file-count");
    fileCount.append(createIcon("fileView"));
    fileCount.append(document.createTextNode(`${item.files.length} 个附件 · ${formatBytes(fileSize(item))}`));
    footer.append(fileCount);
  } else {
    footer.append(createElement("span", "", `${Math.max(1, Math.ceil(String(item.content || "").length / 120))} 分钟阅读`));
  }
  body.append(footer);
  card.append(preview, body);
  card.addEventListener("click", () => openDetail(item.id));
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openDetail(item.id);
    }
  });
  return card;
}

async function updateStorageEstimate() {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (!estimate) {
      $("#storageLabel").textContent = "浏览器未提供容量信息";
      return;
    }
    const usage = estimate.usage || 0;
    const quota = estimate.quota || 1;
    const percent = Math.min(100, (usage / quota) * 100);
    $("#storagePercent").textContent = `${percent < 1 && percent > 0 ? "<1" : Math.round(percent)}%`;
    $("#storageBar").style.width = `${Math.max(percent, usage > 0 ? 2 : 0)}%`;
    $("#storageLabel").textContent = `${formatBytes(usage)} / 可用约 ${formatBytes(quota)}`;
  } catch {
    $("#storageLabel").textContent = "无法读取存储空间信息";
  }
}

function setView(view) {
  if (!viewInfo[view]) return;
  state.currentView = view;
  state.currentTag = null;
  $$(".primary-nav .nav-item, .secondary-nav [data-view]").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === view);
  });
  closeSidebar();
  renderAll();
}

function openSidebar() {
  dom.sidebar.classList.add("open");
  dom.sidebarScrim.classList.add("open");
}

function closeSidebar() {
  dom.sidebar.classList.remove("open");
  dom.sidebarScrim.classList.remove("open");
}

function getItem(id) {
  return state.items.find((item) => item.id === id);
}

/* ================= 编辑器与本地保存 ================= */

const editorShortcutGroups = {
  links: {
    panel: $("#editorLinks"),
    rows: $("#editorLinkRows"),
    count: $("#editorLinkCount"),
    add: $("#addEditorLink"),
    unit: "条",
    removeLabel: "删除网址",
    fields: [
      { name: "title", label: "网址名称（选填）" },
      { name: "url", label: "网址（必填）", inputMode: "url" }
    ]
  },
  secrets: {
    panel: $("#editorSecrets"),
    rows: $("#editorSecretRows"),
    count: $("#editorSecretCount"),
    add: $("#addEditorSecret"),
    unit: "组",
    removeLabel: "删除凭据",
    fields: [
      { name: "label", label: "备注名（选填）" },
      { name: "username", label: "账号或邮箱（选填）" },
      { name: "value", label: "密码或密钥", type: "password" }
    ]
  }
};

function updateEditorShortcutCount(group) {
  const count = group.rows.childElementCount;
  group.count.textContent = `${count} ${group.unit}`;
  group.add.disabled = count >= MAX_SHORTCUTS;
  group.add.title = group.add.disabled ? `每条备忘最多添加 ${MAX_SHORTCUTS} ${group.unit}` : "";
}

function appendEditorShortcut(group, entry = {}) {
  const row = createElement("div", "editor-shortcut-row");
  row.dataset.id = entry.id || crypto.randomUUID();
  for (const { name, label, inputMode, type = "text" } of group.fields) {
    const input = createElement("input", "shortcut-input");
    input.type = type;
    input.name = name;
    input.placeholder = label;
    input.setAttribute("aria-label", label);
    input.autocomplete = type === "password" ? "new-password" : "off";
    input.spellcheck = false;
    input.setAttribute("autocapitalize", "off");
    if (inputMode) input.inputMode = inputMode;
    input.value = entry[name] || "";
    if (type === "password") {
      const field = createElement("div", "shortcut-password-field");
      const toggle = createActionButton("icon-button shortcut-eye", "i-eye", "显示密码或密钥");
      toggle.addEventListener("click", () => {
        const revealed = input.type === "password";
        input.type = revealed ? "text" : "password";
        updateSecretToggle(toggle, revealed);
      });
      field.append(input, toggle);
      row.append(field);
    } else {
      row.append(input);
    }
  }
  const remove = createActionButton("icon-button shortcut-remove", "trash", group.removeLabel);
  remove.addEventListener("click", () => {
    const next = row.nextElementSibling?.querySelector("input") || group.add;
    row.remove();
    updateEditorShortcutCount(group);
    state.editorDirty = true;
    next.focus();
  });
  row.append(remove);
  group.rows.append(row);
  return row;
}

function renderEditorShortcuts(item) {
  for (const [key, group] of Object.entries(editorShortcutGroups)) {
    const entries = item?.[key] || [];
    group.rows.replaceChildren();
    group.panel.open = entries.length > 0;
    for (const entry of entries) appendEditorShortcut(group, entry);
    updateEditorShortcutCount(group);
  }
}

function clearEditor() {
  state.editor = null;
  state.editorDirty = false;
  dom.editorForm.reset();
  dom.editorFiles.replaceChildren();
  renderEditorShortcuts();
}

function rejectEditorShortcut(group, message, input = group.panel.querySelector("summary")) {
  group.panel.open = true;
  setFormError(dom.editorError, message);
  input.focus();
  return null;
}

function readEditorShortcuts() {
  const { links: linkGroup, secrets: secretGroup } = editorShortcutGroups;
  const links = [];
  const secrets = [];
  for (const row of linkGroup.rows.children) {
    const title = $('input[name="title"]', row).value.trim();
    const urlInput = $('input[name="url"]', row);
    const rawUrl = urlInput.value.trim();
    if (!title && !rawUrl) continue;
    const url = SmartContent.normalizeSafeUrl(rawUrl);
    if (!url) return rejectEditorShortcut(linkGroup, "请输入有效的域名或 HTTP、HTTPS 网址。", urlInput);
    links.push({ id: row.dataset.id, title, url });
  }
  for (const row of secretGroup.rows.children) {
    const label = $('input[name="label"]', row).value.trim();
    const usernameInput = $('input[name="username"]', row);
    const username = usernameInput.value.trim();
    const value = $('input[name="value"]', row).value;
    if (!label && !username && !value) continue;
    if (!username && !value) return rejectEditorShortcut(secretGroup, "每组凭据至少填写账号、密码或密钥中的一项。", usernameInput);
    secrets.push({ id: row.dataset.id, label, username, value });
  }
  if (links.length > MAX_SHORTCUTS) return rejectEditorShortcut(linkGroup, `每条备忘最多保存 ${MAX_SHORTCUTS} 条网址。`);
  if (secrets.length > MAX_SHORTCUTS) return rejectEditorShortcut(secretGroup, `每条备忘最多保存 ${MAX_SHORTCUTS} 组凭据。`);
  return { links, secrets };
}

function newPendingFile(file) {
  return {
    id: crypto.randomUUID(),
    name: file.name || "未命名文件",
    type: file.type || "application/octet-stream",
    size: file.size || 0,
    lastModified: file.lastModified || Date.now(),
    file,
    isNew: true
  };
}

function existingPendingFile(file) {
  return {
    id: file.id,
    name: file.name,
    type: file.type,
    size: file.size,
    lastModified: file.lastModified,
    isNew: false
  };
}

async function captureShareQuery() {
  const page = new URL(location.href);
  if (!page.searchParams.has("share") && !page.searchParams.has("share_error")) return;
  const id = page.searchParams.get("share");
  const failed = page.searchParams.get("share_error") === "1";
  page.searchParams.delete("share");
  page.searchParams.delete("share_error");
  history.replaceState(history.state, "", page.href);
  if (failed || !id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    toast("接收系统分享失败，请改用“选择文件”导入。", "error");
    return;
  }
  state.pendingShareId = id;
  $("#pendingShareBanner").hidden = false;
  if (state.key) await consumePendingShare();
}

async function consumePendingShare() {
  const id = state.pendingShareId;
  if (!id || !state.key) return;
  const vaultKey = state.key;
  state.pendingShareId = null;
  $("#pendingShareBanner").hidden = true;
  try {
    const cache = await caches.open(SHARE_INBOX_CACHE);
    const prefix = shareDirectory(id);
    const files = [];
    let meta;
    try {
      const index = await cache.match(prefix + "meta.json");
      meta = index && await index.json();
      if (meta?.id !== id || !Number.isFinite(meta.createdAt) || meta.createdAt < Date.now() - SHARE_TTL_MS) {
        throw new Error("分享内容已过期。");
      }
      for (const [i, entry] of meta.files.entries()) {
        const response = await cache.match(prefix + "file-" + i);
        if (!response) throw new Error("分享附件缺失。");
        files.push(new File([await response.blob()], entry.name, {
          type: entry.type, lastModified: entry.lastModified
        }));
      }
    } finally {
      await removeShare(cache, id);
      await purgeExpiredShares(cache);
    }
    if (vaultKey !== state.key) throw new Error("密匣已重新上锁。");
    const url = /^https?:\/\//i.test(meta.url) && SmartContent.normalizeSafeUrl(meta.url);
    openEditor(null, files, { title: meta.title, content: meta.text, links: url ? [{ url }] : [] });
    state.editorDirty = true;
    toast(`已载入系统分享的内容（${state.editor.files.length} 个文件），请确认后点击“加密保存”。`, "success", $("#editorToastRegion"));
  } catch {
    toast("分享内容已过期或读取失败，请重新分享。", "error");
  }
}

function openEditor(itemId = null, presetFiles = [], preset = {}) {
  if (!state.key) return;
  const item = itemId ? getItem(itemId) : null;
  if (itemId && !item) {
    toast("找不到这条备忘录。", "error");
    return;
  }
  state.editorDirty = false;
  state.editor = {
    itemId: item?.id || null,
    createdAt: item?.createdAt || Date.now(),
    deletedAt: item?.deletedAt || null,
    files: (item?.files || []).map(existingPendingFile)
  };
  dom.editorTitle.value = item?.title || preset.title || "";
  dom.editorContent.value = item?.content || preset.content || "";
  dom.editorTags.value = (item?.tags || []).join("，");
  dom.editorPinned.checked = Boolean(item?.pinned);
  setFormError(dom.editorError);
  $("#editorKicker").textContent = item ? "编辑备忘录" : "新建备忘录";
  $("#editorHeading").textContent = item ? "继续完善" : "记录此刻";
  renderEditorShortcuts(item || preset);
  if (presetFiles.length) addFilesToEditor(presetFiles, { preserveDuplicates: true });
  else renderEditorFiles();
  dom.editorDialog.showModal();
  setTimeout(() => dom.editorTitle.focus({ preventScroll: true }), 60);
}

function renderEditorFiles() {
  dom.editorFiles.replaceChildren();
  for (const file of state.editor?.files || []) {
    const row = createElement("div", "attachment-row");
    const icon = createElement("span", "attachment-icon");
    icon.append(createIcon(String(file.type || "").startsWith("image/") ? "imageView" : "fileView"));
    const info = createElement("div", "attachment-info");
    info.append(createElement("b", "", file.name));
    info.append(createElement("small", "", `${fileKindLabel(file.type, file.name)} · ${formatBytes(file.size)}`));
    const remove = createElement("button", "icon-button attachment-remove");
    remove.type = "button";
    remove.title = "移除附件";
    remove.setAttribute("aria-label", `移除 ${file.name}`);
    remove.append(createIcon("close"));
    remove.addEventListener("click", () => {
      state.editor.files = state.editor.files.filter((candidate) => candidate.id !== file.id);
      state.editorDirty = true;
      renderEditorFiles();
    });
    row.append(icon, info, remove);
    dom.editorFiles.append(row);
  }
}

function addFilesToEditor(fileList, { preserveDuplicates = false } = {}) {
  if (!state.editor) return;
  const incoming = Array.from(fileList || []);
  const errors = [];
  for (const file of incoming.slice(0, 100)) {
    if (file.size > MAX_FILE_BYTES) {
      errors.push(`${file.name} 超过 95 MB 同步上限`);
      continue;
    }
    const duplicate = state.editor.files.some(
      (candidate) =>
        candidate.name === file.name &&
        candidate.size === file.size &&
        candidate.lastModified === file.lastModified
    );
    if (preserveDuplicates || !duplicate) state.editor.files.push(newPendingFile(file));
  }
  if (incoming.length > 100) errors.push("一次最多添加 100 个文件");
  setFormError(dom.editorError, errors.join("；"));
  if (incoming.length) state.editorDirty = true;
  renderEditorFiles();
}

async function saveEditor(event) {
  event.preventDefault();
  if (!state.editor || !state.key || dom.saveEditor.disabled) return;
  setFormError(dom.editorError);
  const title = dom.editorTitle.value.trim().slice(0, 120);
  const content = dom.editorContent.value.slice(0, 200000);
  const tags = normalizedTags(dom.editorTags.value);
  const files = state.editor.files;
  const shortcuts = readEditorShortcuts();
  if (!shortcuts) return;
  const { links, secrets } = shortcuts;
  if (!title && !content.trim() && !files.length && !links.length && !secrets.length) {
    setFormError(dom.editorError, "请填写标题或正文，或添加文件、网址或凭据。");
    dom.editorTitle.focus();
    return;
  }
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      setFormError(dom.editorError, `${file.name} 超过 95 MB 同步上限。`);
      return;
    }
  }

  const now = Date.now();
  const itemId = state.editor.itemId || crypto.randomUUID();
  const item = {
    id: itemId,
    title,
    content,
    tags,
    pinned: dom.editorPinned.checked,
    createdAt: state.editor.createdAt,
    updatedAt: now,
    deletedAt: state.editor.deletedAt || null,
    files: files.map(({ id, name, type, size, lastModified }) => ({ id, name, type, size, lastModified })),
    ...(links.length ? { links } : {}),
    ...(secrets.length ? { secrets } : {})
  };

  dom.saveEditor.disabled = true;
  showBusy(files.some((file) => file.isNew) ? "正在加密附件…" : "正在保存…", "每一份内容都单独在本机加密");
  try {
    const oldItem = state.editor.itemId ? getItem(state.editor.itemId) : null;
    const existingRaw = state.editor.itemId ? await getRecord("items", state.editor.itemId) : null;
    const oldIds = new Set((oldItem?.files || []).map((file) => file.id));
    const currentIds = new Set(item.files.map((file) => file.id));
    const newFiles = files.filter((file) => file.isNew);
    const encryptedAttachments = [];
    for (const file of newFiles) {
      const bytes = await file.file.arrayBuffer();
      encryptedAttachments.push(
        await encryptAttachmentRecord(item.id, file.id, bytes, file.type, state.key, {
          syncStatus: "pending_upload",
          size: bytes.byteLength
        })
      );
    }
    const itemRecord = await encryptItemRecord(item, state.key, {
      rev: existingRaw?.rev || 0,
      dirty: true,
      clientUpdatedAt: now,
      attachmentIds: item.files.map((f) => f.id)
    });

    const db = await openDatabase();
    const transaction = db.transaction(["items", "attachments"], "readwrite");
    transaction.objectStore("items").put(itemRecord);
    for (const record of encryptedAttachments) transaction.objectStore("attachments").put(record);
    for (const oldId of oldIds) {
      if (!currentIds.has(oldId)) transaction.objectStore("attachments").delete(oldId);
    }
    await transactionDone(transaction);

    for (const file of files) {
      if (state.attachmentCache.has(file.id)) {
        const cached = state.attachmentCache.get(file.id);
        state.attachmentCacheBytes -= cached?.blob?.size || 0;
        state.attachmentCache.delete(file.id);
      }
    }
    state.editor = null;
    state.editorDirty = false;
    dom.editorDialog.close();
    await loadItems();
    renderAll();
    updateStorageEstimate();
    $("#lastSavedHint").textContent = `最后保存于 ${new Intl.DateTimeFormat("zh-CN", {
      hour: "2-digit",
      minute: "2-digit"
    }).format(new Date())}`;
    toast(oldItem ? "更改已加密保存。" : "新备忘录已加密保存。");
    scheduleAutoSync();
  } catch (error) {
    setFormError(dom.editorError, friendlyError(error));
  } finally {
    dom.saveEditor.disabled = false;
    hideBusy();
  }
}

/* ================= 附件按需读取（本地优先 + 云端按需拉取） ================= */

async function loadAttachmentBlob(
  attachmentId,
  { allowCloud = false, onProgress = null, itemId = "", contentType = "application/octet-stream", fileSize = 0 } = {}
) {
  const cached = state.attachmentCache.get(attachmentId);
  if (cached) return cached;
  if (!state.key) throw new VaultError("密匣已上锁。", "LOCKED");

  let record = await getRecord("attachments", attachmentId);
  const fromCloud = !record;
  if (!record) {
    if (!allowCloud || !isCloudConfigured()) {
      throw new VaultError("附件仅保存在云端或尚未下载。", "REMOTE_ATTACHMENT");
    }
    const client = getSyncClient();
    const framedBytes = await client.downloadAttachment(attachmentId, onProgress);
    const { iv, ciphertext } = SyncCore.unpackEncryptedAttachment(framedBytes);
    record = {
      id: attachmentId,
      itemId: String(itemId || ""),
      version: 1,
      contentType: contentType || "application/octet-stream",
      size: Number(fileSize || ciphertext.byteLength),
      syncStatus: "synced",
      iv,
      ciphertext
    };
  }

  const plaintext = await SyncCore.decryptBytes(
    record.ciphertext,
    new Uint8Array(record.iv),
    state.key,
    `attachment:${attachmentId}`
  );
  const blob = new Blob([plaintext], { type: record.contentType || contentType || "application/octet-stream" });
  const result = { blob, record };
  if (fromCloud && !state.cloudOnlyAttachments) {
    try {
      const db = await openDatabase();
      const tx = db.transaction("attachments", "readwrite");
      tx.objectStore("attachments").put(record);
      await transactionDone(tx);
      state.localAttachmentIds.add(attachmentId);
    } catch {
      // 本机空间不足时仍可使用本次下载。
    }
  }
  if (!state.cloudOnlyAttachments) putMemoryAttachmentCache(attachmentId, result);
  return result;
}

/* ================= 详情页与回收站恢复 ================= */

function createCopyButton(value, label, successLabel, className, showLabel = false) {
  const button = createActionButton(`copy-button ${className}`, "i-copy", label, showLabel);
  button.addEventListener("click", () => copyToClipboard(value, successLabel, button));
  return button;
}

function createExternalLink(href, className, text = "") {
  const link = createElement("a", className, text);
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function renderDetailLinks(links) {
  dom.detailLinks.replaceChildren();
  dom.detailLinks.hidden = !links.length;
  if (!links.length) return;
  const list = createElement("div", "detail-shortcut-list");
  for (const { title, url } of links) {
    const row = createElement("div", "detail-shortcut-card bookmark-row");
    const href = SmartContent.normalizeSafeUrl(url);
    if (!href) {
      row.append(createElement("b", "", title || "未命名网址"), createElement("span", "shortcut-value-label", "网址无效"));
    } else {
      const link = createExternalLink(href, "bookmark-link");
      const name = createElement("span", "bookmark-text");
      name.append(createElement("b", "", title || href));
      if (title) name.append(createElement("small", "", href));
      link.append(createIcon("i-link"), name, createIcon("i-external"));
      row.append(link, createCopyButton(href, "复制链接", "已复制链接", "small-button ghost", true));
    }
    list.append(row);
  }
  dom.detailLinks.append(createElement("h3", "", "快捷网址"), list);
}

function renderDetailSecrets(secrets) {
  dom.detailSecrets.replaceChildren();
  dom.detailSecrets.hidden = !secrets.length;
  if (!secrets.length) return;
  const list = createElement("div", "detail-shortcut-list");
  for (const { label, username, value } of secrets) {
    if (!username && !value) continue;
    const card = createElement("div", "detail-shortcut-card credential-card");
    if (label) card.append(createElement("h4", "", label));
    if (username) {
      const row = createElement("div", "credential-row");
      row.append(
        createElement("span", "shortcut-value-label", "账号"),
        createElement("span", "credential-value", username),
        createCopyButton(username, "复制账号", "已复制账号", "small-button ghost", true)
      );
      card.append(row);
    }
    if (value) {
      const row = createElement("div", "credential-row");
      const preview = createElement("code", "credential-value", SECRET_MASK);
      const toggle = createActionButton("icon-button shortcut-eye", "i-eye", "显示密码或密钥");
      const actions = createElement("div", "credential-actions");
      let revealed = false;
      toggle.addEventListener("click", () => {
        revealed = !revealed;
        preview.textContent = revealed ? value : SECRET_MASK;
        updateSecretToggle(toggle, revealed);
      });
      actions.append(toggle, createCopyButton(value, "复制密码或密钥", "已复制密码或密钥", "small-button ghost", true));
      row.append(createElement("span", "shortcut-value-label", "密码或密钥"), preview, actions);
      card.append(row);
    }
    list.append(card);
  }
  dom.detailSecrets.hidden = !list.childElementCount;
  if (!dom.detailSecrets.hidden) dom.detailSecrets.append(createElement("h3", "", "快捷凭据"), list);
}

function renderDetailBody(content) {
  dom.detailContent.replaceChildren();
  dom.detailCopyAll.replaceChildren();
  dom.detailCopyAll.hidden = !content.trim();
  if (!dom.detailCopyAll.hidden) {
    dom.detailCopyAll.append(createCopyButton(content, "复制全文", "已复制全文", "small-button ghost", true));
    const lines = document.createDocumentFragment();
    for (const line of content.split(/\r\n?|\n/)) {
      const row = createElement("div", "detail-content-line");
      const text = createElement("span", "detail-line-text");
      for (const token of SmartContent.tokenizeLineWithUrls(line)) {
        text.append(token.type === "url" ? createExternalLink(token.href, "body-link", token.text) : document.createTextNode(token.text));
      }
      row.append(text);
      if (line.trim()) row.append(createCopyButton(line, "复制本行", "已复制本行", "icon-button line-copy"));
      lines.append(row);
    }
    dom.detailContent.append(lines);
  }

  const snippets = SmartContent.extractSmartSnippets(content);
  dom.detailSnippets.replaceChildren();
  dom.detailSnippets.hidden = !snippets.length;
  if (!snippets.length) return;
  const list = createElement("div", "snippet-list");
  for (const { kind, label, display, value, masked } of snippets) {
    const capsule = createElement("div", "snippet-capsule");
    const successLabel = masked ? "已复制密码或密钥" : `已复制${label}`;
    const copy = createCopyButton(value, `复制${label}`, successLabel, "snippet-copy");
    if (kind === "url") {
      const link = createExternalLink(value, "snippet-link", display);
      link.append(createIcon("i-external"));
      capsule.append(link);
    } else {
      const preview = createElement("span", `snippet-preview${masked ? " masked" : ""}`, display);
      copy.prepend(createElement("span", "snippet-label", label), preview);
      copy.setAttribute("aria-label", `复制${label}：${display}`);
    }
    capsule.append(copy);
    list.append(capsule);
  }
  dom.detailSnippets.append(createElement("h3", "", "一键提取"), list);
}

function clearDetail() {
  state.detailItemId = null;
  for (const element of [dom.detailBadges, dom.detailTitle, dom.detailTags, dom.detailContent, dom.detailAttachments, dom.detailTime, dom.detailToastRegion]) {
    element.replaceChildren();
  }
  for (const element of [dom.detailLinks, dom.detailSecrets, dom.detailCopyAll, dom.detailSnippets]) {
    element.replaceChildren();
    element.hidden = true;
  }
}

function closeDetail() {
  clearDetail();
  dom.detailDialog.close();
}

async function openDetail(itemId) {
  if (!state.key) return;
  const item = getItem(itemId);
  if (!item) {
    toast("找不到这条备忘录。", "error");
    return;
  }
  state.detailItemId = item.id;
  renderDetail(item);
  if (!dom.detailDialog.open) dom.detailDialog.showModal();
}

function renderDetail(item) {
  const category = itemCategory(item);
  dom.detailBadges.replaceChildren();
  const categoryBadge = createElement("span", "badge");
  categoryBadge.append(createIcon(category));
  categoryBadge.append(
    document.createTextNode(
      category === "note" ? "文字备忘" : category === "image" ? "图片备忘" : "文件归档"
    )
  );
  dom.detailBadges.append(categoryBadge);
  if (item.pinned) {
    const pinnedBadge = createElement("span", "badge neutral");
    pinnedBadge.append(createIcon("star"));
    pinnedBadge.append(document.createTextNode("重要"));
    dom.detailBadges.append(pinnedBadge);
  }
  if (item.deletedAt) {
    const deletedBadge = createElement("span", "badge neutral");
    deletedBadge.append(createIcon("trash"));
    deletedBadge.append(document.createTextNode("回收站"));
    dom.detailBadges.append(deletedBadge);
  }
  dom.detailTitle.textContent = displayTitle(item);
  renderDetailLinks(item.links || []);
  renderDetailSecrets(item.secrets || []);
  renderDetailBody(String(item.content || ""));
  dom.detailTags.replaceChildren();
  for (const tag of item.tags || []) {
    dom.detailTags.append(createElement("span", "detail-tag", `# ${tag}`));
  }
  dom.detailPin.classList.toggle("active", Boolean(item.pinned));
  dom.detailPin.disabled = Boolean(item.deletedAt);
  dom.detailEdit.disabled = Boolean(item.deletedAt);
  dom.detailRestore.hidden = !item.deletedAt;
  dom.detailTrash.replaceChildren();
  dom.detailTrash.append(createIcon("trash"));
  dom.detailTrash.append(document.createTextNode(item.deletedAt ? "永久删除" : "移到回收站"));
  dom.detailTime.textContent = item.deletedAt
    ? `创建于 ${formatDate(item.createdAt, true)} · 删除于 ${formatDate(item.deletedAt, true)}`
    : `创建于 ${formatDate(item.createdAt, true)} · 更新于 ${formatDate(item.updatedAt, true)}`;
  renderDetailAttachments(item);
}

async function renderDetailAttachments(item) {
  dom.detailAttachments.replaceChildren();
  const files = item.files || [];
  if (!files.length) return;

  const imageFiles = files.filter((file) => String(file.type || "").startsWith("image/"));
  const otherFiles = files.filter((file) => !String(file.type || "").startsWith("image/"));

  if (imageFiles.length) {
    const gallery = createElement("div", "image-gallery");
    const remoteLargeImages = [];
    dom.detailAttachments.append(gallery);

    for (const file of imageFiles) {
      const hasLocal = state.localAttachmentIds.has(file.id);
      const allowAutoPull = hasLocal || (isCloudConfigured() && Number(file.size || 0) <= AUTO_IMAGE_PULL_MAX_BYTES);
      if (!allowAutoPull) {
        remoteLargeImages.push(file);
        continue;
      }

      const card = createElement("div", "image-preview-card");
      const img = document.createElement("img");
      img.alt = file.name;
      const overlay = createElement("span", "");
      overlay.append(createIcon("download"));
      card.append(img, overlay);
      gallery.append(card);
      try {
        const { blob } = await loadAttachmentBlob(file.id, {
          allowCloud: isCloudConfigured() && Number(file.size || 0) <= AUTO_IMAGE_PULL_MAX_BYTES,
          itemId: item.id,
          contentType: file.type,
          fileSize: file.size
        });
        if (state.detailItemId !== item.id || !card.isConnected) return;
        const url = URL.createObjectURL(blob);
        state.objectUrls.add(url);
        img.src = url;
        card.title = `${file.name} · 点击打开原图`;
        card.addEventListener("click", () => openImageViewer(url, file.name));
      } catch {
        if (state.detailItemId !== item.id || !card.isConnected) return;
        card.replaceWith(createFileCard(file, item, !isCloudConfigured()));
      }
    }

    if (!gallery.children.length) gallery.remove();
    if (remoteLargeImages.length) {
      otherFiles.unshift(...remoteLargeImages);
    }
  }

  if (otherFiles.length) {
    const list = createElement("div", "detail-attachments");
    for (const file of otherFiles) list.append(createFileCard(file, item, false));
    dom.detailAttachments.append(list);
  }
}

function openImageViewer(url, name) {
  dom.imageDialogName.textContent = name;
  dom.imageDialogImage.src = url;
  dom.imageDialogImage.alt = name;
  if (!dom.imageDialog.open) dom.imageDialog.showModal();
}

function createFileCard(file, item, failed = false) {
  const hasLocal = state.localAttachmentIds.has(file.id);
  const isRemoteOnly = !hasLocal && isCloudConfigured();
  const card = createElement("div", `detail-file-card${isRemoteOnly ? " remote-only" : ""}`);
  const icon = createElement("span", "attachment-icon");
  icon.append(createIcon(failed ? "alert" : isRemoteOnly ? "cloud" : "fileView"));
  const info = createElement("div");
  const titleEl = createElement("b", "", file.name);
  if (isRemoteOnly) {
    titleEl.append(createElement("span", "cloud-badge", "云端"));
  }
  info.append(titleEl);
  const subText = failed
    ? "无法解密或本机未缓存"
    : isRemoteOnly
      ? `${fileKindLabel(file.type, file.name)} · ${formatBytes(file.size)} · 点击按需下载解密`
      : `${fileKindLabel(file.type, file.name)} · ${formatBytes(file.size)}`;
  info.append(createElement("small", "", subText));

  const download = createElement("button", "icon-button");
  download.type = "button";
  download.disabled = failed || Boolean(item.deletedAt) || (!hasLocal && !isCloudConfigured());
  download.title = item.deletedAt
    ? "回收站中的附件不可下载"
    : isRemoteOnly
      ? "从云端下载并解密"
      : "解密并下载";
  download.append(createIcon("download"));
  download.addEventListener("click", () => downloadAttachment(file, item));
  card.append(icon, info, download);
  return card;
}

async function downloadAttachment(file, item) {
  const isRemote = !state.localAttachmentIds.has(file.id);
  showBusy(isRemote ? "正在从云端下载附件…" : "正在解密文件…", file.name);
  try {
    const { blob } = await loadAttachmentBlob(file.id, {
      allowCloud: true,
      itemId: item?.id || "",
      contentType: file.type,
      fileSize: file.size,
      onProgress: (loaded, total) => {
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
        updateBusyText("正在从云端下载附件…", `${file.name} · ${pct}%（${formatBytes(loaded)} / ${formatBytes(total || file.size)}）`);
      }
    });
    updateBusyText("正在保存解密文件…", file.name);
    const result = await saveBlob(blob, sanitizeFileName(file.name));
    if (!result?.canceled) toast(`${file.name} 已解密保存。`);
    if (state.detailItemId && item?.id === state.detailItemId) {
      renderDetail(getItem(item.id) || item);
    }
    updateStorageEstimate();
  } catch (error) {
    toast(friendlyError(error), "error");
  } finally {
    hideBusy();
  }
}

async function persistItem(item) {
  if (!state.key) throw new VaultError("密匣已上锁。", "LOCKED");
  const existingRaw = await getRecord("items", item.id);
  const record = await encryptItemRecord(item, state.key, {
    rev: existingRaw?.rev || 0,
    dirty: true,
    clientUpdatedAt: item.updatedAt || Date.now(),
    attachmentIds: (item.files || []).map((f) => f.id)
  });
  const db = await openDatabase();
  const transaction = db.transaction("items", "readwrite");
  transaction.objectStore("items").put(record);
  await transactionDone(transaction);
  const index = state.items.findIndex((candidate) => candidate.id === item.id);
  if (index >= 0) state.items[index] = item;
  else state.items.push(item);
  scheduleAutoSync();
}

async function togglePinned() {
  const item = getItem(state.detailItemId);
  if (!item || !state.key || item.deletedAt) return;
  const updated = { ...item, pinned: !item.pinned, updatedAt: Date.now() };
  try {
    await persistItem(updated);
    renderAll();
    if (state.detailItemId === item.id && dom.detailDialog.open) renderDetail(updated);
    toast(updated.pinned ? "已标记为重要。" : "已取消标记。");
  } catch (error) {
    toast(friendlyError(error), "error");
  }
}

async function trashOrDeleteDetail() {
  const item = getItem(state.detailItemId);
  if (!item || !state.key) return;
  if (item.deletedAt) {
    const expected = displayTitle(item);
    const confirmed = window.confirm(
      `永久删除“${expected}”及其附件？\n\n此操作无法撤销${isCloudConfigured() ? "，并将在下次同步时从云端一并清除" : ""}。`
    );
    if (!confirmed) return;
    showBusy("正在永久删除…", "从本机移除加密记录");
    try {
      const existingRaw = await getRecord("items", item.id);
      const db = await openDatabase();
      const transaction = db.transaction(["items", "attachments", "tombstones"], "readwrite");
      transaction.objectStore("items").delete(item.id);
      const attachmentStore = transaction.objectStore("attachments");
      for (const file of item.files || []) attachmentStore.delete(file.id);
      // 曾经同步到云端的条目需要记录墓碑，便于通知云端和其他设备同步删除
      if (existingRaw && Number(existingRaw.rev || 0) > 0) {
        transaction.objectStore("tombstones").put({
          id: item.id,
          baseRev: Number(existingRaw.rev || 0),
          deletedAt: Date.now()
        });
      }
      await transactionDone(transaction);
      if (state.detailItemId === item.id) closeDetail();
      await loadItems();
      renderAll();
      updateStorageEstimate();
      toast("内容已永久删除。");
      scheduleAutoSync();
    } catch (error) {
      toast(friendlyError(error), "error");
    } finally {
      hideBusy();
    }
    return;
  }
  const updated = { ...item, deletedAt: Date.now(), updatedAt: Date.now() };
  try {
    await persistItem(updated);
    if (state.detailItemId === item.id) closeDetail();
    renderAll();
    toast("已移到回收站。");
  } catch (error) {
    toast(friendlyError(error), "error");
  }
}

async function restoreDetailItem() {
  const item = getItem(state.detailItemId);
  if (!item || !item.deletedAt) return;
  const updated = { ...item, deletedAt: null, updatedAt: Date.now() };
  try {
    await persistItem(updated);
    if (state.detailItemId === item.id && dom.detailDialog.open) renderDetail(updated);
    renderAll();
    toast("已恢复到全部内容。");
  } catch (error) {
    toast(friendlyError(error), "error");
  }
}

/* ================= 跨端云同步引擎 ================= */

function updateSyncUi({ message = "", progress = null } = {}) {
  const configured = isCloudConfigured();
  const paused = configured && autoSyncCircuitBreaker.isPaused();
  dom.syncCard.classList.toggle("connected", configured && !paused && !state.syncError);
  dom.syncCard.classList.toggle("error", !paused && Boolean(state.syncError));
  dom.syncCard.classList.toggle("paused", paused);
  dom.syncNowBtn.hidden = !configured;
  dom.headerSyncBtn.hidden = !configured;
  dom.syncNowBtn.classList.toggle("spinning", state.syncing);
  dom.headerSyncBtn.classList.toggle("spinning", state.syncing);
  dom.syncNowBtn.disabled = state.syncing;
  dom.headerSyncBtn.disabled = state.syncing;

  if (!configured) {
    dom.syncCardTitle.textContent = "未开启云同步";
    dom.syncCardMeta.textContent = "在“设置与备份”中配置后可三端互通";
  } else if (state.syncing) {
    dom.syncCardTitle.textContent = "正在同步…";
    dom.syncCardMeta.textContent = message || "正在对齐加密数据";
  } else if (paused) {
    dom.syncCardTitle.textContent = "自动同步已暂停";
    dom.syncCardMeta.textContent = autoSyncCircuitBreaker.getMessage();
  } else if (state.syncError) {
    dom.syncCardTitle.textContent = "同步受阻";
    dom.syncCardMeta.textContent = state.syncError;
  } else {
    dom.syncCardTitle.textContent = "云同步已就绪";
    dom.syncCardMeta.textContent = state.lastSyncAt
      ? `上次同步：${relativeDate(state.lastSyncAt)}`
      : "已连接，点击右侧立即同步";
  }

  if (typeof progress === "number") {
    dom.syncProgressWrap.hidden = false;
    dom.syncProgressBar.style.width = `${Math.max(4, Math.min(100, progress))}%`;
  } else {
    dom.syncProgressWrap.hidden = true;
    dom.syncProgressBar.style.width = "0%";
  }

  dom.footerModeStatus.replaceChildren();
  dom.footerModeStatus.append(createElement("span", "status-dot"));
  dom.footerModeStatus.append(
    document.createTextNode(configured ? "端到端加密 · 云同步已启用" : "本地加密运行中")
  );

  if (dom.settingsSyncSummary) {
    if (!configured) {
      dom.settingsSyncSummary.textContent =
        "未配置。填写 Cloudflare Workers 同步地址与个人密钥后，可在 Windows、Android 与 iPad 间同步密文数据。";
      dom.settingsSyncNow.hidden = true;
      dom.settingsFooterNote.replaceChildren(createIcon("lock"), document.createTextNode("本地加密 · 未连接云端"));
    } else {
      const statsHint = state.cloudStats
        ? ` · 云端 ${state.cloudStats.activeItems} 条记录，${state.cloudStats.attachmentCount} 个附件（${formatBytes(state.cloudStats.attachmentBytes)}）`
        : "";
      dom.settingsSyncSummary.textContent = `已连接 ${state.syncConfig.url}${statsHint}`;
      dom.settingsSyncNow.hidden = false;
      dom.settingsFooterNote.replaceChildren(createIcon("cloud"), document.createTextNode("端到端加密 · 云端仅存密文"));
    }
  }
}

function clearAutoSyncTimer() {
  clearTimeout(state.autoSyncTimer);
  state.autoSyncTimer = null;
}

function canAutoSync() {
  return isCloudConfigured() && state.syncConfig.autoSync &&
    !dom.cloudSubmitBtn.disabled && autoSyncCircuitBreaker.canAutoSync();
}

function scheduleAutoSync(delayMs = 1200) {
  if (!state.key || !canAutoSync()) return;
  clearAutoSyncTimer();
  state.autoSyncTimer = setTimeout(() => {
    state.autoSyncTimer = null;
    runCloudSync({ manual: false }).catch(() => {});
  }, delayMs);
}

/**
 * 将本地待推送记录与云端冲突记录合并：云端覆盖原 ID，本地未推送改动生成新冲突副本
 */
async function resolveConflictRecord(localRawRecord, serverRecord) {
  let conflictCopyRecord = null;
  let conflictAttachments = [];
  try {
    const localPlain = await decryptItemRecord(localRawRecord);
    const conflictCopy = SyncCore.buildConflictCopyItem(localPlain);
    // 若本地条目有附件，保留相同附件引用（附件内容按 UUID 不可变）
    conflictCopyRecord = await encryptItemRecord(conflictCopy, state.key, {
      rev: 0,
      dirty: true,
      clientUpdatedAt: conflictCopy.updatedAt,
      attachmentIds: (conflictCopy.files || []).map((f) => f.id)
    });
    conflictAttachments = conflictCopy.files || [];
  } catch {
    conflictCopyRecord = null;
  }

  const db = await openDatabase();
  const tx = db.transaction(["items", "attachments"], "readwrite");
  if (serverRecord.isDeleted) {
    tx.objectStore("items").delete(serverRecord.id);
  } else {
    tx.objectStore("items").put({
      id: serverRecord.id,
      version: 1,
      rev: Number(serverRecord.rev),
      dirty: false,
      clientUpdatedAt: Number(serverRecord.clientUpdatedAt || serverRecord.updatedAt || Date.now()),
      attachmentIds: Array.isArray(serverRecord.attachmentIds) ? serverRecord.attachmentIds : [],
      iv: SyncCore.base64ToBytes(serverRecord.iv),
      ciphertext: SyncCore.toArrayBuffer(SyncCore.base64ToBytes(serverRecord.ciphertext))
    });
  }
  if (conflictCopyRecord) {
    tx.objectStore("items").put(conflictCopyRecord);
  }
  await transactionDone(tx);
  return { createdCopy: Boolean(conflictCopyRecord), conflictAttachments };
}

async function markAllLocalDataDirty() {
  const [items, attachments] = await Promise.all([
    getAllRecords("items"),
    getAllRecords("attachments")
  ]);
  const db = await openDatabase();
  const tx = db.transaction(["items", "attachments"], "readwrite");
  for (const rec of items) {
    tx.objectStore("items").put({ ...rec, rev: 0, dirty: true });
  }
  for (const att of attachments) {
    tx.objectStore("attachments").put({ ...att, syncStatus: "pending_upload" });
  }
  await transactionDone(tx);
}

/**
 * 核心同步流程：Meta 对齐 -> 增量拉取 -> 上传待传附件 -> 推送变更/墓碑 -> 刷新视图
 */
async function runCloudSync({ manual = false } = {}) {
  if (!state.key || !state.meta || !isCloudConfigured()) return;
  if (state.syncing || (!manual && !canAutoSync())) return;

  const syncConfig = state.syncConfig;
  state.syncing = true;
  state.syncError = "";
  updateSyncUi({ message: "正在连接云端…", progress: 8 });

  let conflictCount = 0;
  let pulledCount = 0;
  let pushedCount = 0;

  try {
    const client = getSyncClient();
    const localMeta = state.meta;
    if (localMeta.version !== SyncCore.VAULT_VERSION_V2 || !localMeta.vaultId) {
      throw new VaultError("请重新解锁密匣以完成 v2 双层密钥升级。", "NEED_UPGRADE");
    }

    // 1. 核对并初始化/对齐云端 Meta
    updateSyncUi({ message: "校验云端密匣状态…", progress: 15 });
    let cloudMetaResp = await client.getMeta();
    let forceResetCloud = false;
    if (cloudMetaResp.exists && cloudMetaResp.vaultId !== localMeta.vaultId) {
      forceResetCloud = manual && window.confirm(
        "云端已存在另一个密匣！\n\n点击“确定”将用当前设备的内容覆盖云端密匣；\n点击“取消”将中止同步（如需改用云端密匣，请上锁后在登录页点击“云同步连接”）。"
      );
      if (!forceResetCloud) {
        throw new VaultError("云端密匣与本机不一致，已保护停止同步。", "VAULT_MISMATCH");
      }
      cloudMetaResp = await client.getMeta();
    }

    if (!cloudMetaResp.exists || forceResetCloud) {
      const payload = SyncCore.serializeMetaForCloud(localMeta);
      await client.putMeta({
        ...payload,
        expectedKeyVersion: cloudMetaResp.exists ? cloudMetaResp.keyVersion : 0,
        forceReset: Boolean(forceResetCloud)
      });
      await markAllLocalDataDirty();
      await saveSyncCursor({ vaultId: localMeta.vaultId, lastRev: 0, lastSyncAt: 0 });
    } else if (Number(cloudMetaResp.keyVersion) > Number(localMeta.keyVersion || 1)) {
      // 另一台设备更改了主密码：拉取新包装好的 DEK 元数据并要求重新用新密码解锁
      const updatedMeta = SyncCore.deserializeMetaFromCloud(cloudMetaResp);
      const db = await openDatabase();
      const tx = db.transaction("meta", "readwrite");
      tx.objectStore("meta").put(updatedMeta);
      await transactionDone(tx);
      state.syncing = false;
      await showLockScreen(true);
      toast("检测到另一台设备更新了主密码，请使用新密码重新解锁。", "error");
      return;
    } else if (Number(localMeta.keyVersion || 1) > Number(cloudMetaResp.keyVersion)) {
      const payload = SyncCore.serializeMetaForCloud(localMeta);
      await client.putMeta({
        ...payload,
        expectedKeyVersion: Number(cloudMetaResp.keyVersion)
      });
    }

    // 2. 增量拉取云端变更
    let cursor = await getSyncCursor();
    if (cursor.vaultId !== localMeta.vaultId) {
      cursor = { id: SYNC_CURSOR_ID, vaultId: localMeta.vaultId, lastRev: 0, lastSyncAt: 0 };
    }
    let since = Number(cursor.lastRev || 0);
    let hasMore = true;
    while (hasMore) {
      updateSyncUi({ message: "正在拉取云端更新…", progress: 30 });
      const pullResp = await client.pullSync({ since, limit: 200, vaultId: localMeta.vaultId });
      const remoteItems = pullResp.items || [];
      for (const remote of remoteItems) {
        pulledCount += 1;
        const localRaw = await getRecord("items", remote.id);
        if (localRaw && localRaw.dirty) {
          const result = await resolveConflictRecord(localRaw, remote);
          if (result.createdCopy) conflictCount += 1;
        } else {
          const db = await openDatabase();
          const tx = db.transaction(["items", "attachments", "tombstones"], "readwrite");
          if (remote.isDeleted) {
            tx.objectStore("items").delete(remote.id);
            tx.objectStore("tombstones").delete(remote.id);
            const index = tx.objectStore("attachments").index("itemId");
            const existingAtts = await requestResult(index.getAll(remote.id));
            for (const att of existingAtts) tx.objectStore("attachments").delete(att.id);
          } else {
            tx.objectStore("items").put({
              id: remote.id,
              version: 1,
              rev: Number(remote.rev),
              dirty: false,
              clientUpdatedAt: Number(remote.clientUpdatedAt || remote.updatedAt || Date.now()),
              attachmentIds: Array.isArray(remote.attachmentIds) ? remote.attachmentIds : [],
              iv: SyncCore.base64ToBytes(remote.iv),
              ciphertext: SyncCore.toArrayBuffer(SyncCore.base64ToBytes(remote.ciphertext))
            });
          }
          await transactionDone(tx);
        }
      }
      since = Number(pullResp.nextSince ?? since);
      hasMore = Boolean(pullResp.hasMore);
    }

    // 3. 优先上传尚未同步到云端的加密附件（确保另一端绝不拉到悬空附件引用）
    const allAttachments = await getAllRecords("attachments");
    const pendingAttachments = allAttachments.filter((att) => att.syncStatus !== "synced");
    for (let index = 0; index < pendingAttachments.length; index += 1) {
      const att = pendingAttachments[index];
      const basePct = 40 + Math.round((index / Math.max(1, pendingAttachments.length)) * 35);
      updateSyncUi({
        message: `正在上传加密附件 (${index + 1}/${pendingAttachments.length})…`,
        progress: basePct
      });
      const head = await client.headAttachment(att.id);
      if (!head.exists) {
        const framed = SyncCore.packEncryptedAttachment(att.iv, att.ciphertext);
        await client.uploadAttachment(att.id, att.itemId, att.contentType, framed, (loaded, total) => {
          const subPct = total > 0 ? Math.round((loaded / total) * 100) : 0;
          updateSyncUi({
            message: `上传附件 ${index + 1}/${pendingAttachments.length} · ${subPct}%`,
            progress: basePct + Math.round((subPct / 100) * (35 / Math.max(1, pendingAttachments.length)))
          });
        });
      }
      const db = await openDatabase();
      const tx = db.transaction("attachments", "readwrite");
      tx.objectStore("attachments").put({ ...att, syncStatus: "synced" });
      await transactionDone(tx);
    }

    // 4. 推送本地未同步变更与永久删除墓碑（如有冲突自动生成副本并补推一轮）
    let latestRev = since;
    for (let round = 0; round < 2; round += 1) {
      const [allItemRecs, tombstones] = await Promise.all([
        getAllRecords("items"),
        getAllRecords("tombstones")
      ]);
      const dirtyItems = allItemRecs.filter((rec) => rec.dirty);
      // 旧备份可能缺少附件引用索引，从已解锁的条目恢复后再提交。
      for (const rec of dirtyItems) {
        if (!rec.attachmentIds?.length) {
          const item = await decryptItemRecord(rec);
          rec.attachmentIds = (item.files || []).map((file) => file.id);
        }
      }
      const changes = [
        ...dirtyItems.map((rec) => ({
          id: rec.id,
          baseRev: Number(rec.rev || 0),
          clientUpdatedAt: Number(rec.clientUpdatedAt || Date.now()),
          isDeleted: false,
          iv: SyncCore.bytesToBase64(rec.iv),
          ciphertext: SyncCore.bytesToBase64(rec.ciphertext),
          attachmentIds: Array.isArray(rec.attachmentIds) ? rec.attachmentIds : []
        })),
        ...tombstones.map((tomb) => ({
          id: tomb.id,
          baseRev: Number(tomb.baseRev || 0),
          clientUpdatedAt: Number(tomb.deletedAt || Date.now()),
          isDeleted: true,
          iv: null,
          ciphertext: null,
          attachmentIds: []
        }))
      ];

      if (!changes.length) break;
      let hadConflictsThisRound = false;

      for (let offset = 0; offset < changes.length; offset += 50) {
        const batch = changes.slice(offset, offset + 50);
        updateSyncUi({ message: `正在推送加密更改 (${Math.min(offset + batch.length, changes.length)}/${changes.length})…`, progress: 82 });
        const pushResp = await client.pushSync({
          vaultId: localMeta.vaultId,
          keyVersion: Number(localMeta.keyVersion || 1),
          changes: batch
        });
        const confirmedIds = new Set([...(pushResp.accepted || []), ...(pushResp.conflicts || [])].map((rec) => rec.id));
        if (batch.some((rec) => !confirmedIds.has(rec.id))) {
          throw new VaultError("云端未确认全部更改，已保留本机缓存。");
        }
        latestRev = Math.max(latestRev, Number(pushResp.currentRev || 0));

        if (pushResp.accepted?.length) {
          pushedCount += pushResp.accepted.length;
          const db = await openDatabase();
          const tx = db.transaction(["items", "tombstones"], "readwrite");
          for (const acc of pushResp.accepted) {
            const existing = dirtyItems.find((rec) => rec.id === acc.id);
            if (existing) {
              const store = tx.objectStore("items");
              const current = await requestResult(store.get(acc.id));
              if (current) {
                // 推送期间可能再次编辑，仅将实际确认的密文版本标记为已同步。
                const changed = SyncCore.bytesToBase64(current.iv) !== SyncCore.bytesToBase64(existing.iv);
                const confirmed = changed ? current : existing;
                store.put({ ...confirmed, rev: Number(acc.rev), dirty: changed });
              }
            } else {
              tx.objectStore("tombstones").delete(acc.id);
            }
          }
          await transactionDone(tx);
        }

        if (pushResp.conflicts?.length) {
          hadConflictsThisRound = true;
          for (const conflict of pushResp.conflicts) {
            const localRec = await getRecord("items", conflict.id);
            if (localRec) {
              const res = await resolveConflictRecord(localRec, conflict.serverRecord);
              if (res.createdCopy) conflictCount += 1;
            } else {
              const db = await openDatabase();
              const tx = db.transaction("tombstones", "readwrite");
              tx.objectStore("tombstones").delete(conflict.id);
              await transactionDone(tx);
            }
          }
        }
      }
      if (!hadConflictsThisRound) break;
    }

    // 5. 写入游标并刷新视图与统计
    state.lastSyncAt = Date.now();
    await saveSyncCursor({
      vaultId: localMeta.vaultId,
      lastRev: latestRev,
      lastSyncAt: state.lastSyncAt
    });
    try {
      state.cloudStats = await client.getStats();
    } catch {
      // 统计查询失败不影响主同步成功
    }

    if (state.cloudOnlyAttachments && state.meta === localMeta && state.syncConfig === syncConfig) {
      await evictSyncedAttachments(true);
    }
    await loadItems();
    renderAll();
    updateStorageEstimate();
    if (dom.settingsDialog.open) await refreshCacheCleanupUi();

    if (state.syncConfig !== syncConfig) return;
    const resumedAutoSync = manual && syncConfig.autoSync && autoSyncCircuitBreaker.isPaused();
    autoSyncCircuitBreaker.onSyncSuccess({ manual });
    if (conflictCount > 0) {
      const prefix = resumedAutoSync ? "同步成功，已恢复自动同步。" : "同步完成，";
      toast(`${prefix}检测到 ${conflictCount} 处冲突并已保留为“[同步冲突副本]”。`);
    } else if (resumedAutoSync) {
      toast("同步成功，已恢复自动同步");
    } else if (manual) {
      toast(
        pulledCount || pushedCount
          ? `同步完成：拉取 ${pulledCount} 条，推送 ${pushedCount} 条。`
          : "已是最新状态。"
      );
    }
  } catch (error) {
    if (state.syncConfig !== syncConfig) return;
    autoSyncCircuitBreaker.onSyncFailure(error, { manual });
    if (autoSyncCircuitBreaker.isPaused()) clearAutoSyncTimer();
    state.syncError = friendlyError(error);
    if (manual) toast(`同步失败：${state.syncError}`, "error");
  } finally {
    state.syncing = false;
    updateSyncUi();
  }
}

/* ================= 云同步弹窗配置与新设备接入 ================= */

function openCloudDialog(mode = "settings") {
  state.cloudDialogMode = mode;
  setFormError(dom.cloudConfigError);
  dom.cloudUrlInput.value = state.syncConfig.url || "";
  dom.cloudTokenInput.value = state.syncConfig.token || "";
  dom.cloudAutoSyncInput.checked = state.syncConfig.autoSync !== false;

  const isLockFlow = mode === "setup" || mode === "lock";
  dom.cloudDialogKicker.textContent = isLockFlow ? "跨端接入" : "跨端同步";
  dom.cloudDialogTitle.textContent = isLockFlow ? "连接云端已有密匣" : "配置云同步";
  dom.cloudDialogDesc.textContent = isLockFlow
    ? "输入同步服务地址与 Sync Token，拉取云端密匣后使用你的主密码即可在当前设备解锁。"
    : "输入你部署的 Cloudflare Workers 同步服务地址与个人 Sync Token，数据均在本机加密后再上传。";
  dom.disconnectCloudBtn.hidden = isLockFlow || !isCloudConfigured();
  dom.cloudSubmitBtn.querySelector("span").textContent = isLockFlow ? "连接并拉取" : "保存并同步";

  if (dom.settingsDialog.open) dom.settingsDialog.close();
  dom.cloudDialog.showModal();
  setTimeout(() => dom.cloudUrlInput.focus(), 60);
}

async function handleCloudConfigSubmit(event) {
  event.preventDefault();
  setFormError(dom.cloudConfigError);
  if (dom.cloudSubmitBtn.disabled) return;
  if (state.syncing) {
    setFormError(dom.cloudConfigError, "正在同步，请等待当前同步结束后再保存配置。");
    return;
  }
  const rawUrl = dom.cloudUrlInput.value.trim();
  const token = dom.cloudTokenInput.value.trim();
  const autoSync = dom.cloudAutoSyncInput.checked;

  if (!rawUrl || !token) {
    setFormError(dom.cloudConfigError, "请完整填写同步服务地址和个人同步密钥。");
    return;
  }

  dom.cloudSubmitBtn.disabled = true;
  showBusy("正在测试云同步连接…", "验证同步服务与密钥");
  try {
    const client = SyncCore.createSyncClient({ baseUrl: rawUrl, token });
    await client.health();
    const cloudMetaResp = await client.getMeta();

    const isLockFlow = state.cloudDialogMode === "setup" || state.cloudDialogMode === "lock";
    if (isLockFlow) {
      if (!cloudMetaResp.exists) {
        throw new VaultError("该同步服务目前是空的。请先在原有设备上配置云同步并上传数据，或先在本机建立新密匣。", "CLOUD_EMPTY");
      }
      const existingLocal = await getMeta();
      if (existingLocal && existingLocal.vaultId !== cloudMetaResp.vaultId) {
        hideBusy();
        const confirmed = window.confirm(
          "本机已有另一个密匣。连接云端密匣将替换本机当前密匣数据，继续吗？"
        );
        if (!confirmed) return;
        showBusy("正在载入云端密匣…", "准备使用主密码解锁");
      }
      const cloudMeta = SyncCore.deserializeMetaFromCloud(cloudMetaResp);
      const db = await openDatabase();
      const tx = db.transaction(["meta", "items", "attachments", "sync_meta", "tombstones"], "readwrite");
      tx.objectStore("meta").clear();
      tx.objectStore("items").clear();
      tx.objectStore("attachments").clear();
      tx.objectStore("tombstones").clear();
      tx.objectStore("meta").put(cloudMeta);
      tx.objectStore("sync_meta").put({
        id: SYNC_CURSOR_ID,
        vaultId: cloudMeta.vaultId,
        lastRev: 0,
        lastSyncAt: 0
      });
      await transactionDone(tx);

      state.syncConfig = { url: client.baseUrl, token, autoSync };
      saveSyncConfig();
      const resumedAutoSync = autoSync && autoSyncCircuitBreaker.isPaused();
      autoSyncCircuitBreaker.reset();
      dom.cloudDialog.close();
      await showLockScreen(true);
      toast(resumedAutoSync
        ? "已恢复自动同步，请输入主密码解锁并拉取内容。"
        : "已连接云端密匣，请输入主密码解锁并拉取内容。");
      return;
    }

    // 已解锁状态下配置/更新同步参数
    clearAutoSyncTimer();
    state.syncConfig = { url: client.baseUrl, token, autoSync };
    saveSyncConfig();
    dom.cloudDialog.close();
    updateSyncUi();
    hideBusy();
    await runCloudSync({ manual: true });
    return;
  } catch (error) {
    setFormError(dom.cloudConfigError, friendlyError(error));
  } finally {
    dom.cloudSubmitBtn.disabled = false;
    hideBusy();
  }
}

function handleDisconnectCloud() {
  const confirmed = window.confirm("断开云同步只会清除本机保存的同步地址与密钥，不会删除本机或云端的数据。继续吗？");
  if (!confirmed) return;
  clearSyncConfig();
  dom.cloudDialog.close();
  updateSyncUi();
  updateLockModePill();
  toast("已断开本机云同步。");
}

/* ================= 清理已同步附件本机缓存 ================= */

async function evictSyncedAttachments(requireCleanSync) {
  const db = await openDatabase();
  const tx = db.transaction(["items", "attachments", "tombstones"], "readwrite");
  const store = tx.objectStore("attachments");
  const [items, tombstones] = await Promise.all([
    requestResult(tx.objectStore("items").getAll()),
    requestResult(tx.objectStore("tombstones").count())
  ]);
  if (requireCleanSync && (!state.cloudOnlyAttachments || tombstones || items.some((item) => item.dirty))) return 0;
  // 在同一读写事务内检查引用和删除，防止其他页面在两步之间保存更改。
  // 逐条读取元信息，避免清理时将所有大附件密文同时复制到内存。
  const attachments = [];
  await new Promise((resolve, reject) => {
    const request = store.openCursor();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return resolve();
      const { id, syncStatus } = cursor.value;
      attachments.push({ id, syncStatus });
      cursor.continue();
    };
  });
  const ids = SyncCore.collectEvictableAttachmentIds(attachments, items);
  for (const id of ids) store.delete(id);
  await transactionDone(tx);
  for (const id of ids) {
    state.localAttachmentIds.delete(id);
    state.attachmentCacheBytes -= state.attachmentCache.get(id)?.blob.size || 0;
    state.attachmentCache.delete(id);
  }
  return ids.length;
}

async function refreshCacheCleanupUi() {
  $("#cloudOnlyToggle").checked = state.cloudOnlyAttachments;
  if (!isCloudConfigured()) {
    dom.cacheCleanupSection.hidden = true;
    return;
  }
  const attachments = await getAllRecords("attachments");
  const synced = attachments.filter((att) => att.syncStatus === "synced");
  const totalBytes = synced.reduce((sum, att) => sum + Number(att.ciphertext?.byteLength || att.size || 0), 0);
  dom.cacheCleanupSection.hidden = false;
  dom.clearSyncedCache.disabled = synced.length === 0;
  dom.cacheCleanupSummary.textContent = `当前本机缓存了 ${synced.length} 个已同步附件（约 ${formatBytes(totalBytes)}）。清理后不影响云端数据，需要时可重新按需下载。`;
}

async function clearSyncedAttachmentCache() {
  const attachments = await getAllRecords("attachments");
  const synced = attachments.filter((att) => att.syncStatus === "synced");
  if (!synced.length) {
    toast("没有可清理的已同步附件缓存。");
    return;
  }
  const confirmed = window.confirm(
    `将清理本机 ${synced.length} 个已同步到云端的附件缓存（尚未上传的附件不会被删除）。\n\n清理后可释放设备空间，需要时点击附件即可从云端重新下载。继续吗？`
  );
  if (!confirmed) return;
  showBusy("正在清理本机缓存…", "仅移除已同步到云端的副本");
  try {
    const count = await evictSyncedAttachments(false);
    revokeObjectUrls();
    await refreshCacheCleanupUi();
    await updateStorageEstimate();
    renderAll();
    toast(`已清理 ${count} 个已同步附件缓存。`);
  } catch (error) {
    toast(`清理失败：${friendlyError(error)}`, "error");
  } finally {
    hideBusy();
  }
}

/* ================= 离线加密备份（兼容 v1 / v2） ================= */

async function exportBackup() {
  if (!state.key || !state.meta) return;
  showBusy("正在整理加密备份…", "备份内容保持加密，不会生成明文");
  try {
    const items = await getAllRecords("items");
    const attachments = await getAllRecords("attachments");
    // 独立备份需要包含仅存云端的附件，缺少任一副本时中止导出。
    const included = new Set(attachments.map((att) => att.id));
    for (const itemRecord of items) {
      const item = await decryptItemRecord(itemRecord);
      for (const file of item.files || []) {
        if (included.has(file.id)) continue;
        const { record } = await loadAttachmentBlob(file.id, {
          allowCloud: true, itemId: item.id, contentType: file.type, fileSize: file.size
        });
        attachments.push(record);
        included.add(file.id);
      }
    }
    const isV2 = state.meta.version === SyncCore.VAULT_VERSION_V2 && state.meta.wrappedDek;
    const backup = {
      format: "MIXIA_ENCRYPTED_BACKUP",
      version: isV2 ? 2 : 1,
      exportedAt: new Date().toISOString(),
      meta: isV2
        ? SyncCore.serializeMetaForCloud(state.meta).meta
        : {
            id: META_ID,
            version: state.meta.version || 1,
            salt: SyncCore.bytesToBase64(state.meta.salt),
            iterations: state.meta.iterations || PBKDF2_ITERATIONS,
            createdAt: state.meta.createdAt,
            verifier: {
              iv: SyncCore.bytesToBase64(state.meta.verifier.iv),
              ciphertext: SyncCore.bytesToBase64(state.meta.verifier.ciphertext)
            }
          },
      items: items.map((record) => ({
        id: record.id,
        version: record.version || 1,
        iv: SyncCore.bytesToBase64(record.iv),
        ciphertext: SyncCore.bytesToBase64(record.ciphertext)
      })),
      attachments: attachments.map((record) => ({
        id: record.id,
        itemId: record.itemId,
        version: record.version || 1,
        contentType: record.contentType || "application/octet-stream",
        size: record.size || 0,
        iv: SyncCore.bytesToBase64(record.iv),
        ciphertext: SyncCore.bytesToBase64(record.ciphertext)
      }))
    };
    const blob = new Blob([JSON.stringify(backup)], { type: "application/json" });
    const date = new Date().toISOString().slice(0, 10);
    const result = await saveBlob(blob, `密匣加密备份-${date}.mixia`, [
      { name: "密匣加密备份", extensions: ["mixia"] }
    ]);
    if (!result?.canceled) toast(`已导出 ${items.length} 条加密记录（包含本机已缓存的 ${attachments.length} 个附件）。`);
  } catch (error) {
    toast(`导出失败：${friendlyError(error)}`, "error");
  } finally {
    hideBusy();
  }
}

function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new VaultError("这不是有效的密匣备份文件。", "INVALID_BACKUP");
  }
  if (data?.format !== "MIXIA_ENCRYPTED_BACKUP" || ![1, 2].includes(data.version)) {
    throw new VaultError("备份格式或版本不受支持。", "INVALID_BACKUP");
  }
  if (!data.meta?.salt || !data.meta?.verifier || !Array.isArray(data.items) || !Array.isArray(data.attachments)) {
    throw new VaultError("备份内容不完整。", "INVALID_BACKUP");
  }

  let meta;
  if (data.version === 2 || data.meta.version === 2) {
    meta = SyncCore.deserializeMetaFromCloud({
      vaultId: data.meta.vaultId || crypto.randomUUID(),
      keyVersion: data.meta.keyVersion || 1,
      meta: data.meta
    });
  } else {
    const iterations = Number(data.meta.iterations) || PBKDF2_ITERATIONS;
    if (iterations < 100000 || iterations > 2000000) {
      throw new VaultError("备份的密钥参数异常。", "INVALID_BACKUP");
    }
    meta = {
      id: META_ID,
      version: 1,
      salt: SyncCore.base64ToBytes(data.meta.salt),
      iterations,
      createdAt: Number(data.meta.createdAt) || Date.now(),
      verifier: {
        iv: SyncCore.base64ToBytes(data.meta.verifier.iv),
        ciphertext: SyncCore.toArrayBuffer(SyncCore.base64ToBytes(data.meta.verifier.ciphertext))
      }
    };
  }

  const items = data.items.map((record) => {
    if (!record?.id || !record.iv || !record.ciphertext) throw new VaultError("备份记录损坏。", "INVALID_BACKUP");
    return {
      id: String(record.id),
      version: Number(record.version) || 1,
      rev: 0,
      dirty: true,
      clientUpdatedAt: Date.now(),
      attachmentIds: [],
      iv: SyncCore.base64ToBytes(record.iv),
      ciphertext: SyncCore.toArrayBuffer(SyncCore.base64ToBytes(record.ciphertext))
    };
  });
  const attachments = data.attachments.map((record) => {
    if (!record?.id || !record.itemId || !record.iv || !record.ciphertext) {
      throw new VaultError("备份附件损坏。", "INVALID_BACKUP");
    }
    const cipherBuf = SyncCore.toArrayBuffer(SyncCore.base64ToBytes(record.ciphertext));
    return {
      id: String(record.id),
      itemId: String(record.itemId),
      version: Number(record.version) || 1,
      contentType: String(record.contentType || "application/octet-stream"),
      size: Number(record.size || cipherBuf.byteLength),
      syncStatus: "pending_upload",
      iv: SyncCore.base64ToBytes(record.iv),
      ciphertext: cipherBuf
    };
  });
  return { meta, items, attachments };
}

async function importBackupFile(file) {
  if (!file) return;
  showBusy("正在读取备份…", file.name);
  try {
    if (file.size > 2.5 * 1024 * 1024 * 1024) throw new VaultError("备份文件过大。", "INVALID_BACKUP");
    const text = await file.text();
    const backup = parseBackup(text);
    hideBusy();
    const confirmed = window.confirm(
      `恢复备份将替换本机当前的全部密匣内容。\n\n备份：${file.name}\n记录：${backup.items.length} 条\n附件：${backup.attachments.length} 个\n\n继续吗？`
    );
    if (!confirmed) return;
    showBusy("正在恢复加密备份…", "请保持此页面开启");
    const db = await openDatabase();
    const transaction = db.transaction(["meta", "items", "attachments", "sync_meta", "tombstones"], "readwrite");
    transaction.objectStore("meta").clear();
    transaction.objectStore("items").clear();
    transaction.objectStore("attachments").clear();
    transaction.objectStore("tombstones").clear();
    transaction.objectStore("meta").put(backup.meta);
    transaction.objectStore("sync_meta").put({
      id: SYNC_CURSOR_ID,
      vaultId: backup.meta.vaultId || "",
      lastRev: 0,
      lastSyncAt: 0
    });
    for (const record of backup.items) transaction.objectStore("items").put(record);
    for (const record of backup.attachments) transaction.objectStore("attachments").put(record);
    await transactionDone(transaction);
    await showLockScreen(true);
    toast("备份已恢复。请使用该备份原本的主密码解锁。");
  } catch (error) {
    toast(`恢复失败：${friendlyError(error)}`, "error");
  } finally {
    hideBusy();
  }
}

/* ================= 更改主密码（v2 极速换包装，无需重传附件） ================= */

async function changeMasterPassword(event) {
  event.preventDefault();
  if (!state.key || !state.meta) return;
  setFormError(dom.passwordChangeError);
  const current = dom.currentPassword.value;
  const next = dom.newPassword.value;
  const confirmation = dom.confirmNewPassword.value;
  if (next.length < 6) {
    setFormError(dom.passwordChangeError, "新密码至少需要 6 个字符。");
    return;
  }
  if (next !== confirmation) {
    setFormError(dom.passwordChangeError, "两次输入的新密码不一致。");
    return;
  }
  if (current === next) {
    setFormError(dom.passwordChangeError, "新密码不能与当前密码相同。");
    return;
  }

  const submit = dom.passwordChangeForm.querySelector('[type="submit"]');
  submit.disabled = true;
  showBusy("正在更新主密码…", "双层密钥模式下无需重新上传历史附件");
  try {
    // 严格校验当前密码
    const verified = await SyncCore.unlockVaultAny(current, state.meta);
    const dekRaw = verified.dekRaw || state.dekRaw;
    if (!dekRaw) {
      throw new VaultError("请先重新解锁以升级为双层密钥后再更改密码。", "NEED_UPGRADE");
    }

    const oldKeyVersion = Number(state.meta.keyVersion || 1);
    const newMeta = await SyncCore.rewrapVaultPassword(state.meta, dekRaw, next);
    if (verified.dekRaw) verified.dekRaw.fill(0);

    const db = await openDatabase();
    const transaction = db.transaction("meta", "readwrite");
    transaction.objectStore("meta").put(newMeta);
    await transactionDone(transaction);
    state.meta = newMeta;

    let cloudSynced = false;
    if (isCloudConfigured()) {
      try {
        const client = getSyncClient();
        await client.putMeta({
          ...SyncCore.serializeMetaForCloud(newMeta),
          expectedKeyVersion: oldKeyVersion
        });
        cloudSynced = true;
      } catch {
        // 离线时暂不阻塞，下次同步时自动推送新 keyVersion
      }
    }

    dom.passwordDialog.close();
    dom.passwordChangeForm.reset();
    toast(
      cloudSynced
        ? "主密码已更新并同步至云端，其他设备下次同步将使用新密码。"
        : "主密码已更新（无需重传历史附件）。"
    );
  } catch (error) {
    const message = error?.code === "WRONG_PASSWORD" || error?.name === "OperationError" ? "当前密码不正确。" : friendlyError(error);
    setFormError(dom.passwordChangeError, message);
  } finally {
    submit.disabled = false;
    hideBusy();
  }
}

async function resetVault() {
  if (!state.key) return;
  const note = isCloudConfigured()
    ? "\n\n注意：这只会清空本机数据并断开本机云同步，云端数据会保留以便你日后恢复。"
    : "";
  const first = window.confirm(`这会永久删除本机上的全部备忘录、附件和加密设置，且无法撤销。${note}\n\n继续吗？`);
  if (!first) return;
  const phrase = window.prompt("请输入“清空密匣”以确认永久删除本机数据：");
  if (phrase !== "清空密匣") {
    if (phrase !== null) toast("确认文字不匹配，已取消。", "error");
    return;
  }
  showBusy("正在清空本机密匣…", "删除本机加密数据");
  try {
    const db = await openDatabase();
    const transaction = db.transaction(["meta", "items", "attachments", "sync_meta", "tombstones"], "readwrite");
    transaction.objectStore("meta").clear();
    transaction.objectStore("items").clear();
    transaction.objectStore("attachments").clear();
    transaction.objectStore("sync_meta").clear();
    transaction.objectStore("tombstones").clear();
    await transactionDone(transaction);
    clearSyncConfig();
    dom.settingsDialog.close();
    await showLockScreen();
    toast("本机密匣已清空。");
  } catch (error) {
    toast(`清空失败：${friendlyError(error)}`, "error");
  } finally {
    hideBusy();
  }
}

async function openSettings() {
  if (!state.key) return;
  dom.autoLockSelect.value = String(state.autoLockMinutes);
  updateSyncUi();
  await refreshCacheCleanupUi();
  dom.settingsDialog.showModal();
}

/* ================= 事件绑定与启动 ================= */

function setupEventListeners() {
  dom.setupPassword.addEventListener("input", () => {
    updateStrength();
    setFormError(dom.setupError);
  });
  dom.setupConfirm.addEventListener("input", () => setFormError(dom.setupError));
  dom.setupPanel.addEventListener("submit", handleSetup);
  dom.unlockPanel.addEventListener("submit", handleUnlock);

  $$(".reveal-password").forEach((button) => {
    button.addEventListener("click", () => {
      const input = document.getElementById(button.dataset.target);
      const reveal = input.type === "password";
      input.type = reveal ? "text" : "password";
      button.replaceChildren(createIcon(reveal ? "i-eye-off" : "i-eye"));
      button.setAttribute("aria-label", reveal ? "隐藏密码" : "显示密码");
    });
  });

  dom.connectCloudFromSetup.addEventListener("click", () => openCloudDialog("setup"));
  dom.connectCloudFromLock.addEventListener("click", () => openCloudDialog("lock"));
  for (const button of [dom.restoreFromSetupButton, dom.restoreFromLockButton, $("#importBackup")]) {
    button.addEventListener("click", () => {
      button.after(dom.backupFileInput);
      dom.backupFileInput.click();
    });
  }

  $("#newItemSidebar").addEventListener("click", () => openEditor());
  $("#newItemHeader").addEventListener("click", () => openEditor());
  dom.emptyCreate.addEventListener("click", () => openEditor());
  $("#lockNow").addEventListener("click", () => lockVault());
  $("#openSettings").addEventListener("click", openSettings);
  $("#mobileMenu").addEventListener("click", openSidebar);
  dom.sidebarScrim.addEventListener("click", closeSidebar);

  dom.syncNowBtn.addEventListener("click", () => runCloudSync({ manual: true }));
  dom.headerSyncBtn.addEventListener("click", () => runCloudSync({ manual: true }));
  dom.openSyncConfig.addEventListener("click", () => openCloudDialog("settings"));
  dom.settingsSyncNow.addEventListener("click", () => {
    dom.settingsDialog.close();
    runCloudSync({ manual: true });
  });
  $("#cloudOnlyToggle").addEventListener("change", (event) => {
    state.cloudOnlyAttachments = event.target.checked;
    saveSettings();
    if (state.cloudOnlyAttachments) scheduleAutoSync();
  });
  dom.clearSyncedCache.addEventListener("click", clearSyncedAttachmentCache);
  dom.cloudConfigForm.addEventListener("submit", handleCloudConfigSubmit);
  dom.disconnectCloudBtn.addEventListener("click", handleDisconnectCloud);

  $$(".nav-item[data-view]").forEach((button) => {
    button.addEventListener("click", () => setView(button.dataset.view));
  });

  dom.searchInput.addEventListener("input", () => {
    state.search = dom.searchInput.value.trim();
    renderAll();
  });

  dom.sortSelect.value = state.sort;
  dom.sortSelect.addEventListener("change", () => {
    state.sort = dom.sortSelect.value;
    saveSettings();
    renderAll();
  });

  $$(".view-switch button").forEach((button) => {
    button.classList.toggle("active", button.dataset.layout === state.layout);
    button.addEventListener("click", () => {
      state.layout = button.dataset.layout;
      $$(".view-switch button").forEach((candidate) => {
        candidate.classList.toggle("active", candidate.dataset.layout === state.layout);
      });
      saveSettings();
      renderAll();
    });
  });

  dom.editorForm.addEventListener("submit", saveEditor);
  dom.editorTitle.addEventListener("input", () => { state.editorDirty = true; });
  dom.editorContent.addEventListener("input", () => { state.editorDirty = true; });
  dom.editorTags.addEventListener("input", () => { state.editorDirty = true; });
  dom.editorPinned.addEventListener("change", () => { state.editorDirty = true; });
  for (const group of Object.values(editorShortcutGroups)) {
    group.rows.addEventListener("input", () => { state.editorDirty = true; });
    group.add.addEventListener("click", () => {
      if (!state.editor || group.rows.childElementCount >= MAX_SHORTCUTS) return;
      const row = appendEditorShortcut(group);
      updateEditorShortcutCount(group);
      state.editorDirty = true;
      row.querySelector("input").focus();
    });
  }
  $("#chooseFiles").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (!event.repeat) event.currentTarget.click();
  });
  dom.editorFileInput.addEventListener("click", (event) => event.stopPropagation());
  dom.editorFileInput.addEventListener("change", () => {
    const picked = Array.from(dom.editorFileInput.files || []);
    dom.editorFileInput.value = "";
    addFilesToEditor(picked);
  });
  ["dragenter", "dragover"].forEach((name) => {
    dom.editorDropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dom.editorDropzone.classList.add("dragging");
    });
  });
  ["dragleave", "drop"].forEach((name) => {
    dom.editorDropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dom.editorDropzone.classList.remove("dragging");
    });
  });
  dom.editorDropzone.addEventListener("drop", (event) => {
    addFilesToEditor(event.dataTransfer?.files);
  });
  dom.editorDropzone.addEventListener("click", (event) => {
    if (!event.target.closest("label, button, a, input")) dom.editorFileInput.click();
  });
  dom.editorDialog.addEventListener("cancel", (event) => {
    if (state.editorDirty && !window.confirm("放弃尚未保存的编辑？")) event.preventDefault();
  });
  dom.editorDialog.addEventListener("close", () => {
    if (!dom.editorDialog.open) clearEditor();
  });

  $$("#editorDialog .dialog-close, #editorDialog .dialog-cancel").forEach((button) => {
    button.addEventListener("click", () => {
      if (!state.editorDirty || window.confirm("放弃尚未保存的编辑？")) dom.editorDialog.close();
    });
  });
  $$(".dialog-close").forEach((button) => {
    if (dom.editorDialog.contains(button)) return;
    button.addEventListener("click", () => button.closest("dialog")?.close());
  });
  $("#detailDialog .detail-close").addEventListener("click", closeDetail);
  $("#settingsDialog .dialog-close").addEventListener("click", () => dom.settingsDialog.close());
  $("#passwordDialog .dialog-close").addEventListener("click", () => dom.passwordDialog.close());
  dom.detailDialog.addEventListener("close", () => {
    if (!dom.detailDialog.open) clearDetail();
  });
  dom.detailDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeDetail();
  });
  dom.detailEdit.addEventListener("click", () => {
    const id = state.detailItemId;
    if (!id) return;
    closeDetail();
    openEditor(id);
  });
  dom.detailPin.addEventListener("click", togglePinned);
  dom.detailRestore.addEventListener("click", restoreDetailItem);
  dom.detailTrash.addEventListener("click", trashOrDeleteDetail);
  dom.detailDialog.addEventListener("click", (event) => {
    if (event.target === dom.detailDialog) closeDetail();
  });
  $(".image-dialog-close").addEventListener("click", () => dom.imageDialog.close());
  dom.imageDialog.addEventListener("click", (event) => {
    if (event.target === dom.imageDialog) dom.imageDialog.close();
  });
  dom.imageDialog.addEventListener("close", () => dom.imageDialogImage.removeAttribute("src"));

  dom.autoLockSelect.addEventListener("change", () => {
    state.autoLockMinutes = Number(dom.autoLockSelect.value);
    saveSettings();
    resetIdleTimer();
    toast(state.autoLockMinutes ? `将在 ${state.autoLockMinutes} 分钟无操作后上锁。` : "已关闭自动上锁。");
  });
  $("#exportBackup").addEventListener("click", exportBackup);
  dom.backupFileInput.addEventListener("change", () => {
    const picked = Array.from(dom.backupFileInput.files || []);
    dom.backupFileInput.value = "";
    importBackupFile(picked[0]);
  });
  $("#changePassword").addEventListener("click", () => {
    setFormError(dom.passwordChangeError);
    dom.settingsDialog.close();
    dom.passwordDialog.showModal();
    setTimeout(() => dom.currentPassword.focus(), 60);
  });
  dom.passwordChangeForm.addEventListener("submit", changeMasterPassword);
  $("#resetVault").addEventListener("click", resetVault);

  document.addEventListener("pointerdown", registerActivity, { passive: true });
  document.addEventListener("keydown", registerActivity, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (!state.key) return;
    if (document.visibilityState === "visible") {
      const idleFor = Date.now() - state.lastActivity;
      if (state.autoLockMinutes > 0 && idleFor >= state.autoLockMinutes * 60_000) {
        lockVault({ silent: true });
      } else {
        resetIdleTimer();
        if (!dom.editorDialog.open && Date.now() - state.lastSyncAt > 60_000) {
          runCloudSync({ manual: false }).catch(() => {});
        }
      }
    }
  });

  window.addEventListener("online", () => {
    runCloudSync({ manual: false }).catch(() => {});
  });

  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (state.key) dom.searchInput.focus();
      return;
    }
    if (
      state.key &&
      event.key.toLowerCase() === "n" &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !$("dialog[open]") &&
      !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)
    ) {
      event.preventDefault();
      openEditor();
      return;
    }
    if (event.key === "Escape" && state.key && !$("dialog[open]")) {
      lockVault();
    }
  });

  window.addEventListener("beforeunload", (event) => {
    if (state.key) {
      state.key = null;
      zeroOutDek();
    }
    if (state.editorDirty) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  $("#itemArea").addEventListener("dragenter", (event) => {
    if (!state.key || $("dialog[open]")) return;
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
  });
  $("#itemArea").addEventListener("dragover", (event) => {
    if (!state.key || $("dialog[open]")) return;
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  $("#itemArea").addEventListener("drop", (event) => {
    if (!state.key || $("dialog[open]")) return;
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    event.preventDefault();
    openEditor(null, files);
  });
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  if (!["https:", "http:"].includes(window.location.protocol)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

async function bootstrap() {
  loadSettings();
  loadSyncConfig();
  setupEventListeners();
  registerServiceWorker();
  await captureShareQuery();
  window.addEventListener("pageshow", captureShareQuery);
  if (!window.crypto?.subtle || !window.indexedDB) {
    dom.setupPanel.hidden = true;
    dom.unlockPanel.hidden = true;
    dom.lockView.querySelector(".lock-layout").prepend(
      createElement("div", "form-error", "当前浏览器不支持本地加密存储，请使用最新版 Edge、Chrome 或 Safari。")
    );
    return;
  }
  await initializeLockScreen();
}

bootstrap().catch((error) => {
  toast(`启动失败：${friendlyError(error)}`, "error");
});
