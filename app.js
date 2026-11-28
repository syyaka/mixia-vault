"use strict";

const DB_NAME = "mixia-vault";
const DB_VERSION = 1;
const META_ID = "vault";
const VERIFIER_TEXT = "MIXIA_VERIFIER_V1";
const PBKDF2_ITERATIONS = 310000;
const MAX_FILE_BYTES = 250 * 1024 * 1024;
const SETTINGS_KEY = "mixia.settings.v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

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
  imageView: "i-image",
  fileView: "i-file"
};

const state = {
  db: null,
  key: null,
  meta: null,
  items: [],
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
  objectUrls: new Set(),
  attachmentCache: new Map(),
  busyDepth: 0
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const dom = {
  lockView: $("#lockView"),
  vaultView: $("#vaultView"),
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
  restoreFromLockButton: $("#restoreFromLockButton"),
  sidebar: $("#sidebar"),
  sidebarScrim: $("#sidebarScrim"),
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
  detailAttachments: $("#detailAttachments"),
  detailTime: $("#detailTime"),
  detailPin: $("#detailPin"),
  detailEdit: $("#detailEdit"),
  detailTrash: $("#detailTrash"),
  settingsDialog: $("#settingsDialog"),
  autoLockSelect: $("#autoLockSelect"),
  backupFileInput: $("#backupFileInput"),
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
    kicker: "你的本地空间"
  },
  note: {
    title: "文字备忘",
    description: "灵感、清单和不想遗失的片段。",
    kicker: "文字与记忆"
  },
  image: {
    title: "图片",
    description: "照片与截图，以加密形式保存在本机。",
    kicker: "图像收藏"
  },
  file: {
    title: "文件与应用",
    description: "文档、压缩包、安装程序和其他附件。",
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

function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < view.length; offset += chunkSize) {
    binary += String.fromCharCode(...view.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function base64ToBytes(value) {
  if (typeof value !== "string") throw new VaultError("备份数据格式无效。", "INVALID_BACKUP");
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function clonePlain(value) {
  return JSON.parse(JSON.stringify(value));
}

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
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

function itemHasImage(item) {
  return (item.files || []).some((file) => String(file.type || "").startsWith("image/"));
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

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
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
      layout: state.layout,
      sort: state.sort,
      autoLockMinutes: state.autoLockMinutes
    })
  );
}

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

async function getRecord(storeName, id) {
  const db = await openDatabase();
  return requestResult(db.transaction(storeName, "readonly").objectStore(storeName).get(id));
}

async function deriveKey(password, salt, iterations = PBKDF2_ITERATIONS) {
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
      salt,
      iterations,
      hash: "SHA-256"
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptBytes(bytes, key, additionalData = "") {
  const iv = randomBytes(12);
  const algorithm = { name: "AES-GCM", iv };
  if (additionalData) algorithm.additionalData = encoder.encode(additionalData);
  const ciphertext = await crypto.subtle.encrypt(algorithm, key, bytes);
  return { iv, ciphertext };
}

async function decryptBytes(ciphertext, iv, key, additionalData = "") {
  const algorithm = { name: "AES-GCM", iv };
  if (additionalData) algorithm.additionalData = encoder.encode(additionalData);
  return crypto.subtle.decrypt(algorithm, key, ciphertext);
}

async function encryptText(value, key, additionalData = "") {
  return encryptBytes(encoder.encode(value), key, additionalData);
}

async function decryptText(ciphertext, iv, key, additionalData = "") {
  const plaintext = await decryptBytes(ciphertext, iv, key, additionalData);
  return decoder.decode(plaintext);
}

async function createVault(password) {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt);
  const meta = {
    id: META_ID,
    version: 1,
    salt,
    iterations: PBKDF2_ITERATIONS,
    createdAt: Date.now()
  };
  const verifier = await encryptText(VERIFIER_TEXT, key, "verifier");
  meta.verifier = verifier;

  const db = await openDatabase();
  const transaction = db.transaction("meta", "readwrite");
  transaction.objectStore("meta").put(meta);
  await transactionDone(transaction);
  return { meta, key };
}

async function verifyPassword(password, meta) {
  const key = await deriveKey(password, new Uint8Array(meta.salt), meta.iterations || PBKDF2_ITERATIONS);
  const plaintext = await decryptText(
    meta.verifier.ciphertext,
    new Uint8Array(meta.verifier.iv),
    key,
    "verifier"
  );
  if (plaintext !== VERIFIER_TEXT) throw new VaultError("密码不正确。", "WRONG_PASSWORD");
  return key;
}

async function encryptItemRecord(item, key = state.key) {
  const payload = JSON.stringify(item);
  const encrypted = await encryptText(payload, key, `item:${item.id}`);
  return { id: item.id, version: 1, ...encrypted };
}

async function decryptItemRecord(record, key = state.key) {
  const payload = await decryptText(
    record.ciphertext,
    new Uint8Array(record.iv),
    key,
    `item:${record.id}`
  );
  const item = JSON.parse(payload);
  if (!item || item.id !== record.id) throw new VaultError("记录校验失败。", "INVALID_RECORD");
  return item;
}

async function encryptAttachmentRecord(itemId, fileId, bytes, type, key = state.key) {
  const encrypted = await encryptBytes(bytes, key, `attachment:${fileId}`);
  return {
    id: fileId,
    itemId,
    version: 1,
    contentType: type || "application/octet-stream",
    ...encrypted
  };
}

function revokeObjectUrls() {
  for (const url of state.objectUrls) URL.revokeObjectURL(url);
  state.objectUrls.clear();
}

function clearSensitiveState() {
  state.key = null;
  state.meta = null;
  state.items = [];
  state.detailItemId = null;
  state.editor = null;
  state.editorDirty = false;
  revokeObjectUrls();
  state.attachmentCache.clear();
  dom.editorForm?.reset();
  dom.editorFiles.replaceChildren();
  dom.unlockPassword.value = "";
  dom.currentPassword.value = "";
  dom.newPassword.value = "";
  dom.confirmNewPassword.value = "";
}

function showBusy(title = "正在处理…", text = "所有处理都在本机完成") {
  state.busyDepth += 1;
  dom.busyTitle.textContent = title;
  dom.busyText.textContent = text;
  dom.busyOverlay.hidden = false;
}

function hideBusy() {
  state.busyDepth = Math.max(0, state.busyDepth - 1);
  if (state.busyDepth === 0) dom.busyOverlay.hidden = true;
}

function toast(message, type = "success") {
  const element = createElement("div", `toast${type === "error" ? " error" : ""}`);
  element.append(createIcon(type === "error" ? "alert" : "check"));
  element.append(createElement("span", "", message));
  dom.toastRegion.append(element);
  setTimeout(() => element.remove(), 3600);
}

function setFormError(element, message = "") {
  element.textContent = message;
}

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

async function initializeLockScreen() {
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
  showBusy("正在创建密匣…", "正在派生加密密钥");
  try {
    const existing = await getMeta();
    if (existing) throw new VaultError("密匣已经存在，请刷新后解锁。", "ALREADY_EXISTS");
    const created = await createVault(password);
    state.meta = created.meta;
    state.key = created.key;
    dom.setupPassword.value = "";
    dom.setupConfirm.value = "";
    updateStrength();
    await enterVault();
    toast("密匣已建立，内容将只保存在这台设备上。");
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
    const meta = await getMeta();
    if (!meta) {
      clearSensitiveState();
      await showLockScreen(true);
      throw new VaultError("本机还没有密匣，请先建立。", "NO_VAULT");
    }
    const key = await verifyPassword(password, meta);
    state.meta = meta;
    state.key = key;
    dom.unlockPassword.value = "";
    state.unlockFailures = 0;
    await enterVault();
    toast("已解锁。");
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
  renderAll();
  updateStorageEstimate();
  resetIdleTimer();
  dom.searchInput.focus({ preventScroll: true });
}

async function loadItems() {
  if (!state.key) return;
  const records = await getAllRecords("items");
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
  state.key = null;
  state.items = [];
  state.detailItemId = null;
  state.editor = null;
  state.editorDirty = false;
  revokeObjectUrls();
  state.attachmentCache.clear();
  dom.editorForm.reset();
  dom.editorFiles.replaceChildren();
  dom.unlockPassword.value = "";
  dom.currentPassword.value = "";
  dom.newPassword.value = "";
  dom.confirmNewPassword.value = "";
  dom.vaultView.hidden = true;
  dom.lockView.hidden = false;
  closeSidebar();
  clearIdleTimer();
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

function friendlyError(error) {
  if (!error) return "发生未知错误。";
  if (error.code === "WRONG_PASSWORD" || error.name === "OperationError") return "密码不正确。";
  if (error.name === "QuotaExceededError") return "本地存储空间不足，请删除部分附件后重试。";
  if (error.name === "NotAllowedError") return "浏览器阻止了本地存储，请检查网站权限。";
  if (error.name === "InvalidStateError") return "操作状态已改变，请重试。";
  return error.message || String(error);
}

function activeItems() {
  return state.items.filter((item) => !item.deletedAt);
}

function getCounts() {
  const counts = { all: 0, note: 0, image: 0, file: 0, pinned: 0, trash: 0 };
  for (const item of state.items) {
    if (item.deletedAt) {
      counts.trash += 1;
      continue;
    }
    counts.all += 1;
    counts[itemCategory(item)] += 1;
    if (item.pinned) counts.pinned += 1;
  }
  return counts;
}

function updateNavCounts() {
  const counts = getCounts();
  $("#allCount").textContent = counts.all;
  $("#noteCount").textContent = counts.note;
  $("#imageCount").textContent = counts.image;
  $("#fileCount").textContent = counts.file;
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

function fileSize(item) {
  return (item.files || []).reduce((total, file) => total + Number(file.size || 0), 0);
}

function matchesView(item) {
  if (state.currentView === "trash") return Boolean(item.deletedAt);
  if (item.deletedAt) return false;
  if (state.currentView === "pinned") return Boolean(item.pinned);
  if (["note", "image", "file"].includes(state.currentView)) return itemCategory(item) === state.currentView;
  return true;
}

function matchesSearch(item) {
  if (!state.search) return true;
  const haystack = [
    item.title,
    item.content,
    ...(item.tags || []),
    ...(item.files || []).map((file) => file.name)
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
  if (text) return text;
  const files = item.files || [];
  if (files.length) return `包含 ${files.length} 个附件：${files.map((file) => file.name).slice(0, 3).join("、")}`;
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
  if (previewFile) {
    const image = document.createElement("img");
    image.alt = "";
    preview.append(image);
    loadAttachmentBlob(previewFile.id)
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

function openEditor(itemId = null, presetFiles = []) {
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
    files: [
      ...(item?.files || []).map(existingPendingFile),
      ...presetFiles.slice(0, 50).map(newPendingFile)
    ]
  };
  dom.editorTitle.value = item?.title || "";
  dom.editorContent.value = item?.content || "";
  dom.editorTags.value = (item?.tags || []).join("，");
  dom.editorPinned.checked = Boolean(item?.pinned);
  setFormError(dom.editorError);
  $("#editorKicker").textContent = item ? "编辑备忘录" : "新建备忘录";
  $("#editorHeading").textContent = item ? "继续完善" : "记录此刻";
  renderEditorFiles();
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

function addFilesToEditor(fileList) {
  if (!state.editor) return;
  const incoming = Array.from(fileList || []);
  const errors = [];
  for (const file of incoming.slice(0, 100)) {
    if (file.size > MAX_FILE_BYTES) {
      errors.push(`${file.name} 超过 250 MB`);
      continue;
    }
    const duplicate = state.editor.files.some(
      (candidate) =>
        candidate.name === file.name &&
        candidate.size === file.size &&
        candidate.lastModified === file.lastModified
    );
    if (!duplicate) state.editor.files.push(newPendingFile(file));
  }
  if (incoming.length > 100) errors.push("一次最多添加 100 个文件");
  setFormError(dom.editorError, errors.join("；"));
  if (incoming.length) state.editorDirty = true;
  renderEditorFiles();
}

async function saveEditor(event) {
  event.preventDefault();
  if (!state.editor || !state.key) return;
  const title = dom.editorTitle.value.trim().slice(0, 120);
  const content = dom.editorContent.value.slice(0, 200000);
  const tags = normalizedTags(dom.editorTags.value);
  const files = state.editor.files;
  if (!title && !content.trim() && files.length === 0) {
    setFormError(dom.editorError, "请写点内容，或添加至少一个文件。");
    dom.editorTitle.focus();
    return;
  }
  for (const file of files) {
    if (file.size > MAX_FILE_BYTES) {
      setFormError(dom.editorError, `${file.name} 超过 250 MB。`);
      return;
    }
  }

  const now = Date.now();
  const item = {
    id: state.editor.itemId || crypto.randomUUID(),
    title,
    content,
    tags,
    pinned: dom.editorPinned.checked,
    createdAt: state.editor.createdAt,
    updatedAt: now,
    deletedAt: state.editor.deletedAt || null,
    files: files.map(({ id, name, type, size, lastModified }) => ({ id, name, type, size, lastModified }))
  };

  dom.saveEditor.disabled = true;
  showBusy(files.some((file) => file.isNew) ? "正在加密附件…" : "正在保存…", "每一份内容都单独加密");
  try {
    const oldItem = state.editor.itemId ? getItem(state.editor.itemId) : null;
    const oldIds = new Set((oldItem?.files || []).map((file) => file.id));
    const currentIds = new Set(item.files.map((file) => file.id));
    const newFiles = files.filter((file) => file.isNew);
    const encryptedAttachments = [];
    for (const file of newFiles) {
      const bytes = await file.file.arrayBuffer();
      encryptedAttachments.push(
        await encryptAttachmentRecord(item.id, file.id, bytes, file.type)
      );
    }
    const itemRecord = await encryptItemRecord(item);
    const db = await openDatabase();
    const transaction = db.transaction(["items", "attachments"], "readwrite");
    transaction.objectStore("items").put(itemRecord);
    for (const record of encryptedAttachments) transaction.objectStore("attachments").put(record);
    for (const oldId of oldIds) {
      if (!currentIds.has(oldId)) transaction.objectStore("attachments").delete(oldId);
    }
    await transactionDone(transaction);

    for (const file of files) state.attachmentCache.delete(file.id);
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
  } catch (error) {
    setFormError(dom.editorError, friendlyError(error));
  } finally {
    dom.saveEditor.disabled = false;
    hideBusy();
  }
}

async function loadAttachmentBlob(attachmentId) {
  const cached = state.attachmentCache.get(attachmentId);
  if (cached) return cached;
  if (!state.key) throw new VaultError("密匣已上锁。", "LOCKED");
  const record = await getRecord("attachments", attachmentId);
  if (!record) throw new VaultError("附件不存在。", "MISSING_ATTACHMENT");
  const plaintext = await decryptBytes(
    record.ciphertext,
    new Uint8Array(record.iv),
    state.key,
    `attachment:${attachmentId}`
  );
  const blob = new Blob([plaintext], { type: record.contentType || "application/octet-stream" });
  const result = { blob, record };
  state.attachmentCache.set(attachmentId, result);
  return result;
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
  categoryBadge.append(document.createTextNode(
    category === "note" ? "文字备忘" : category === "image" ? "图片备忘" : "文件归档"
  ));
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
  dom.detailContent.textContent = item.content || "";
  dom.detailTags.replaceChildren();
  for (const tag of item.tags || []) {
    dom.detailTags.append(createElement("span", "detail-tag", `# ${tag}`));
  }
  dom.detailPin.classList.toggle("active", Boolean(item.pinned));
  dom.detailPin.disabled = Boolean(item.deletedAt);
  dom.detailEdit.disabled = Boolean(item.deletedAt);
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
    dom.detailAttachments.append(gallery);
    for (const file of imageFiles) {
      const card = createElement("div", "image-preview-card");
      const img = document.createElement("img");
      img.alt = file.name;
      const overlay = createElement("span", "");
      overlay.append(createIcon("download"));
      card.append(img, overlay);
      gallery.append(card);
      try {
        const { blob } = await loadAttachmentBlob(file.id);
        if (state.detailItemId !== item.id || !card.isConnected) return;
        const url = URL.createObjectURL(blob);
        state.objectUrls.add(url);
        img.src = url;
        card.title = `${file.name} · 点击打开原图`;
        card.addEventListener("click", () => openImageViewer(url, file.name));
      } catch {
        card.replaceWith(createFileCard(file, item, true));
      }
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
  const card = createElement("div", "detail-file-card");
  const icon = createElement("span", "attachment-icon");
  icon.append(createIcon(failed ? "alert" : "fileView"));
  const info = createElement("div");
  info.append(createElement("b", "", file.name));
  info.append(createElement("small", "", failed ? "无法解密" : `${fileKindLabel(file.type, file.name)} · ${formatBytes(file.size)}`));
  const download = createElement("button", "icon-button");
  download.type = "button";
  download.disabled = failed || Boolean(item.deletedAt);
  download.title = item.deletedAt ? "回收站中的附件不可下载" : "解密并下载";
  download.append(createIcon("download"));
  download.addEventListener("click", () => downloadAttachment(file));
  card.append(icon, info, download);
  return card;
}

async function downloadAttachment(file) {
  showBusy("正在解密文件…", file.name);
  try {
    const { blob } = await loadAttachmentBlob(file.id);
    const result = await saveBlob(blob, sanitizeFileName(file.name));
    if (!result?.canceled) toast(`${file.name} 已解密保存。`);
  } catch (error) {
    toast(friendlyError(error), "error");
  } finally {
    hideBusy();
  }
}

async function persistItem(item) {
  if (!state.key) throw new VaultError("密匣已上锁。", "LOCKED");
  const record = await encryptItemRecord(item);
  const db = await openDatabase();
  const transaction = db.transaction("items", "readwrite");
  transaction.objectStore("items").put(record);
  await transactionDone(transaction);
  const index = state.items.findIndex((candidate) => candidate.id === item.id);
  if (index >= 0) state.items[index] = item;
  else state.items.push(item);
}

async function togglePinned() {
  const item = getItem(state.detailItemId);
  if (!item || !state.key || item.deletedAt) return;
  const updated = { ...item, pinned: !item.pinned, updatedAt: Date.now() };
  try {
    await persistItem(updated);
    renderAll();
    renderDetail(updated);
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
    const confirmed = window.confirm(`永久删除“${expected}”及其附件？\n\n此操作无法撤销。`);
    if (!confirmed) return;
    showBusy("正在永久删除…", "从本机移除加密记录");
    try {
      const db = await openDatabase();
      const transaction = db.transaction(["items", "attachments"], "readwrite");
      transaction.objectStore("items").delete(item.id);
      const attachmentStore = transaction.objectStore("attachments");
      for (const file of item.files || []) attachmentStore.delete(file.id);
      await transactionDone(transaction);
      dom.detailDialog.close();
      state.detailItemId = null;
      await loadItems();
      renderAll();
      updateStorageEstimate();
      toast("内容已从本机永久删除。");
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
    dom.detailDialog.close();
    state.detailItemId = null;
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
    renderDetail(updated);
    renderAll();
    toast("已恢复到全部内容。");
  } catch (error) {
    toast(friendlyError(error), "error");
  }
}

async function exportBackup() {
  if (!state.key || !state.meta) return;
  showBusy("正在整理加密备份…", "备份内容保持加密，不会生成明文");
  try {
    const items = await getAllRecords("items");
    const attachments = await getAllRecords("attachments");
    const backup = {
      format: "MIXIA_ENCRYPTED_BACKUP",
      version: 1,
      exportedAt: new Date().toISOString(),
      meta: {
        id: META_ID,
        version: state.meta.version || 1,
        salt: bytesToBase64(state.meta.salt),
        iterations: state.meta.iterations || PBKDF2_ITERATIONS,
        createdAt: state.meta.createdAt,
        verifier: {
          iv: bytesToBase64(state.meta.verifier.iv),
          ciphertext: bytesToBase64(state.meta.verifier.ciphertext)
        }
      },
      items: items.map((record) => ({
        id: record.id,
        version: record.version || 1,
        iv: bytesToBase64(record.iv),
        ciphertext: bytesToBase64(record.ciphertext)
      })),
      attachments: attachments.map((record) => ({
        id: record.id,
        itemId: record.itemId,
        version: record.version || 1,
        contentType: record.contentType || "application/octet-stream",
        iv: bytesToBase64(record.iv),
        ciphertext: bytesToBase64(record.ciphertext)
      }))
    };
    const blob = new Blob([JSON.stringify(backup)], { type: "application/json" });
    const date = new Date().toISOString().slice(0, 10);
    const result = await saveBlob(blob, `密匣加密备份-${date}.mixia`, [
      { name: "密匣加密备份", extensions: ["mixia"] }
    ]);
    if (!result?.canceled) toast(`已导出 ${items.length} 条加密记录。`);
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
  if (data?.format !== "MIXIA_ENCRYPTED_BACKUP" || data.version !== 1) {
    throw new VaultError("备份格式或版本不受支持。", "INVALID_BACKUP");
  }
  if (!data.meta?.salt || !data.meta?.verifier || !Array.isArray(data.items) || !Array.isArray(data.attachments)) {
    throw new VaultError("备份内容不完整。", "INVALID_BACKUP");
  }
  const toBuffer = (value) => base64ToBytes(value).buffer;
  const meta = {
    id: META_ID,
    version: data.meta.version || 1,
    salt: base64ToBytes(data.meta.salt),
    iterations: Number(data.meta.iterations) || PBKDF2_ITERATIONS,
    createdAt: Number(data.meta.createdAt) || Date.now(),
    verifier: {
      iv: base64ToBytes(data.meta.verifier.iv),
      ciphertext: toBuffer(data.meta.verifier.ciphertext)
    }
  };
  if (meta.iterations < 100000 || meta.iterations > 2000000) {
    throw new VaultError("备份的密钥参数异常。", "INVALID_BACKUP");
  }
  const items = data.items.map((record) => {
    if (!record?.id || !record.iv || !record.ciphertext) throw new VaultError("备份记录损坏。", "INVALID_BACKUP");
    return {
      id: String(record.id),
      version: Number(record.version) || 1,
      iv: base64ToBytes(record.iv),
      ciphertext: toBuffer(record.ciphertext)
    };
  });
  const attachments = data.attachments.map((record) => {
    if (!record?.id || !record.itemId || !record.iv || !record.ciphertext) {
      throw new VaultError("备份附件损坏。", "INVALID_BACKUP");
    }
    return {
      id: String(record.id),
      itemId: String(record.itemId),
      version: Number(record.version) || 1,
      contentType: String(record.contentType || "application/octet-stream"),
      iv: base64ToBytes(record.iv),
      ciphertext: toBuffer(record.ciphertext)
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
    const transaction = db.transaction(["meta", "items", "attachments"], "readwrite");
    transaction.objectStore("meta").clear();
    transaction.objectStore("items").clear();
    transaction.objectStore("attachments").clear();
    transaction.objectStore("meta").put(backup.meta);
    for (const record of backup.items) transaction.objectStore("items").put(record);
    for (const record of backup.attachments) transaction.objectStore("attachments").put(record);
    await transactionDone(transaction);
    await showLockScreen(true);
    state.meta = null;
    dom.setupPanel.hidden = true;
    dom.unlockPanel.hidden = false;
    toast("备份已恢复。请使用该备份原本的主密码解锁。");
  } catch (error) {
    toast(`恢复失败：${friendlyError(error)}`, "error");
  } finally {
    hideBusy();
    dom.backupFileInput.value = "";
  }
}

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
  showBusy("正在重新加密密匣…", "请保持页面开启");
  try {
    const oldKey = await verifyPassword(current, state.meta);
    const itemRecords = await getAllRecords("items");
    const attachmentRecords = await getAllRecords("attachments");
    const plainItems = [];
    const plainAttachments = [];
    for (const record of itemRecords) plainItems.push(await decryptItemRecord(record, oldKey));
    for (const record of attachmentRecords) {
      const plaintext = await decryptBytes(
        record.ciphertext,
        new Uint8Array(record.iv),
        oldKey,
        `attachment:${record.id}`
      );
      plainAttachments.push({ record, plaintext });
    }

    const salt = randomBytes(16);
    const newKey = await deriveKey(next, salt);
    const verifier = await encryptText(VERIFIER_TEXT, newKey, "verifier");
    const newMeta = {
      id: META_ID,
      version: 1,
      salt,
      iterations: PBKDF2_ITERATIONS,
      createdAt: state.meta.createdAt || Date.now(),
      changedAt: Date.now(),
      verifier
    };
    const newItemRecords = [];
    for (const item of plainItems) newItemRecords.push(await encryptItemRecord(item, newKey));
    const newAttachmentRecords = [];
    for (const { record, plaintext } of plainAttachments) {
      newAttachmentRecords.push(
        await encryptAttachmentRecord(record.itemId, record.id, plaintext, record.contentType, newKey)
      );
    }

    const db = await openDatabase();
    const transaction = db.transaction(["meta", "items", "attachments"], "readwrite");
    transaction.objectStore("meta").put(newMeta);
    for (const record of newItemRecords) transaction.objectStore("items").put(record);
    for (const record of newAttachmentRecords) transaction.objectStore("attachments").put(record);
    await transactionDone(transaction);
    state.meta = newMeta;
    state.key = newKey;
    state.attachmentCache.clear();
    revokeObjectUrls();
    dom.passwordDialog.close();
    dom.passwordChangeForm.reset();
    await loadItems();
    renderAll();
    toast("主密码已更改，全部内容均已重新加密。");
  } catch (error) {
    const message = error?.name === "OperationError" ? "当前密码不正确。" : friendlyError(error);
    setFormError(dom.passwordChangeError, message);
  } finally {
    submit.disabled = false;
    hideBusy();
  }
}

async function resetVault() {
  if (!state.key) return;
  const first = window.confirm("这会永久删除本机上的全部备忘录、附件和加密设置，且无法撤销。\n\n继续吗？");
  if (!first) return;
  const phrase = window.prompt("请输入“清空密匣”以确认永久删除：");
  if (phrase !== "清空密匣") {
    if (phrase !== null) toast("确认文字不匹配，已取消。", "error");
    return;
  }
  showBusy("正在清空密匣…", "永久删除本机加密数据");
  try {
    const db = await openDatabase();
    const transaction = db.transaction(["meta", "items", "attachments"], "readwrite");
    transaction.objectStore("meta").clear();
    transaction.objectStore("items").clear();
    transaction.objectStore("attachments").clear();
    await transactionDone(transaction);
    dom.settingsDialog.close();
    await showLockScreen();
    toast("密匣已清空。");
  } catch (error) {
    toast(`清空失败：${friendlyError(error)}`, "error");
  } finally {
    hideBusy();
  }
}

function openSettings() {
  if (!state.key) return;
  dom.autoLockSelect.value = String(state.autoLockMinutes);
  dom.settingsDialog.showModal();
}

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

  $("#newItemSidebar").addEventListener("click", () => openEditor());
  $("#newItemHeader").addEventListener("click", () => openEditor());
  dom.emptyCreate.addEventListener("click", () => openEditor());
  $("#lockNow").addEventListener("click", () => lockVault());
  $("#openSettings").addEventListener("click", openSettings);
  $("#mobileMenu").addEventListener("click", openSidebar);
  dom.sidebarScrim.addEventListener("click", closeSidebar);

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
  $("#chooseFiles").addEventListener("click", () => dom.editorFileInput.click());
  dom.editorFileInput.addEventListener("change", () => {
    addFilesToEditor(dom.editorFileInput.files);
    dom.editorFileInput.value = "";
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
    if (!event.target.closest("button")) dom.editorFileInput.click();
  });
  dom.editorDialog.addEventListener("cancel", (event) => {
    if (state.editorDirty && !window.confirm("放弃尚未保存的编辑？")) event.preventDefault();
  });
  dom.editorDialog.addEventListener("close", () => {
    if (!dom.editorDialog.open && state.editorDirty) state.editorDirty = false;
    state.editor = null;
    dom.editorForm.reset();
    dom.editorFiles.replaceChildren();
  });

  $$(".dialog-close").forEach((button) => {
    button.addEventListener("click", () => button.closest("dialog")?.close());
  });
  $("#detailDialog .detail-close").addEventListener("click", () => dom.detailDialog.close());
  $("#settingsDialog .dialog-close").addEventListener("click", () => dom.settingsDialog.close());
  $("#passwordDialog .dialog-close").addEventListener("click", () => dom.passwordDialog.close());
  dom.detailDialog.addEventListener("close", () => {
    state.detailItemId = null;
  });
  dom.detailEdit.addEventListener("click", () => {
    const id = state.detailItemId;
    if (!id) return;
    dom.detailDialog.close();
    openEditor(id);
  });
  dom.detailPin.addEventListener("click", togglePinned);
  dom.detailTrash.addEventListener("click", trashOrDeleteDetail);
  dom.detailDialog.addEventListener("click", (event) => {
    if (event.target === dom.detailDialog) dom.detailDialog.close();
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
  $("#importBackup").addEventListener("click", () => dom.backupFileInput.click());
  dom.restoreFromLockButton.addEventListener("click", () => dom.backupFileInput.click());
  dom.backupFileInput.addEventListener("change", () => importBackupFile(dom.backupFileInput.files?.[0]));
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
      }
    }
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
    if (state.key) state.key = null;
    if (state.editorDirty) {
      event.preventDefault();
      event.returnValue = "";
    }
  });

  let mainDragDepth = 0;
  $("#itemArea").addEventListener("dragenter", (event) => {
    if (!state.key || $("dialog[open]")) return;
    if (!event.dataTransfer?.types.includes("Files")) return;
    mainDragDepth += 1;
    event.preventDefault();
  });
  $("#itemArea").addEventListener("dragover", (event) => {
    if (!state.key || $("dialog[open]")) return;
    if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
  });
  $("#itemArea").addEventListener("dragleave", () => {
    mainDragDepth = Math.max(0, mainDragDepth - 1);
  });
  $("#itemArea").addEventListener("drop", (event) => {
    if (!state.key || $("dialog[open]")) return;
    const files = Array.from(event.dataTransfer?.files || []);
    if (!files.length) return;
    event.preventDefault();
    mainDragDepth = 0;
    openEditor(null, files);
  });
}

async function bootstrap() {
  loadSettings();
  setupEventListeners();
  if (!window.crypto?.subtle || !window.indexedDB) {
    dom.setupPanel.hidden = true;
    dom.unlockPanel.hidden = true;
    dom.lockView.querySelector(".lock-layout").prepend(
      createElement("div", "form-error", "当前浏览器不支持本地加密存储，请使用最新版 Edge、Chrome 或 Firefox。")
    );
    return;
  }
  await initializeLockScreen();
}

bootstrap().catch((error) => {
  toast(`启动失败：${friendlyError(error)}`, "error");
});
