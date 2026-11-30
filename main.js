"use strict";

const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, session, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const APP_NAME = "密匣";
const APP_ID = "com.local.mixia.vault";
const SCHEME = "mixia";
const HOST = "app";
const ROOT = __dirname;
const ALLOWED_FILES = new Set([
  "index.html",
  "styles.css",
  "sync-core.js",
  "smart-content.js",
  "share-inbox.js",
  "app.js",
  "manifest.json",
  "sw.js",
  "icons/apple-touch-icon.png",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "build/icon.png",
  "build/icon.svg"
]);
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

app.setName(APP_NAME);
app.setAppUserModelId(APP_ID);
app.setPath(
  "userData",
  process.env.MIXIA_USER_DATA
    ? path.resolve(process.env.MIXIA_USER_DATA)
    : path.join(app.getPath("appData"), "MixiaVault")
);

protocol.registerSchemesAsPrivileged([
  {
    scheme: SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true
    }
  }
]);

let mainWindow = null;

function response(status, body, contentType = "text/plain; charset=utf-8") {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "no-store, max-age=0",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function registerAppProtocol() {
  protocol.handle(SCHEME, (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== HOST) return response(404, "找不到资源");
      const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
      if (!ALLOWED_FILES.has(requested)) return response(404, "找不到资源");
      const filePath = path.join(ROOT, requested);
      if (!filePath.startsWith(ROOT + path.sep)) return response(403, "禁止访问");
      const contents = fs.readFileSync(filePath);
      return response(200, contents, MIME_TYPES[path.extname(filePath)] || "application/octet-stream");
    } catch {
      return response(500, "读取资源失败");
    }
  });
}

function secureWindow(window) {
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const external = new URL(url);
      if (external.protocol === "http:" || external.protocol === "https:") {
        shell.openExternal(external.href).catch(() => {});
      }
    } catch {
      // 无效地址直接拒绝打开。
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (url !== `mixia://${HOST}/index.html`) event.preventDefault();
  });
  window.webContents.on("before-input-event", (event, input) => {
    const key = String(input.key || "").toLowerCase();
    const developerShortcut =
      (input.control && input.shift && ["i", "j", "c"].includes(key)) ||
      key === "f12";
    if (developerShortcut) event.preventDefault();
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1260,
    height: 840,
    minWidth: 920,
    minHeight: 650,
    show: false,
    title: APP_NAME,
    backgroundColor: "#f3eee5",
    autoHideMenuBar: true,
    icon: path.join(ROOT, "build", "icon.png"),
    webPreferences: {
      preload: path.join(ROOT, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false
    }
  });

  Menu.setApplicationMenu(null);
  secureWindow(mainWindow);
  mainWindow.loadURL(`mixia://${HOST}/index.html`);
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    mainWindow.focus();
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

ipcMain.handle("mixia:save-blob", async (event, payload) => {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error("保存请求未经授权。");
  }
  if (!payload || !(payload.bytes instanceof Uint8Array)) {
    throw new Error("文件数据无效。");
  }
  const safeName =
    path.basename(String(payload.defaultName || "密匣导出文件")).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").slice(0, 180) ||
    "密匣导出文件";
  let filePath;
  if (process.env.MIXIA_TEST_SAVE_DIR) {
    fs.mkdirSync(process.env.MIXIA_TEST_SAVE_DIR, { recursive: true });
    filePath = path.join(process.env.MIXIA_TEST_SAVE_DIR, safeName);
  } else {
    const filters = Array.isArray(payload.filters)
      ? payload.filters
          .filter((filter) => filter && Array.isArray(filter.extensions))
          .map((filter) => ({
            name: String(filter.name || "文件").slice(0, 80),
            extensions: filter.extensions.map((extension) => String(extension).replace(/[^a-zA-Z0-9]/g, "")).filter(Boolean)
          }))
      : [];
    const result = await dialog.showSaveDialog(mainWindow, {
      title: "保存密匣文件",
      defaultPath: path.join(app.getPath("downloads"), safeName),
      filters: filters.length ? filters : undefined,
      properties: ["showOverwriteConfirmation", "createDirectory"]
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    filePath = result.filePath;
  }
  const buffer = Buffer.from(payload.bytes);
  await fs.promises.writeFile(filePath, buffer);
  return { canceled: false, path: filePath, size: buffer.length };
});

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    await registerAppProtocol();
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
      callback(false);
    });
    session.defaultSession.setPermissionCheckHandler(() => false);
    createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (event) => event.preventDefault());
});
