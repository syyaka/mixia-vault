"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld(
  "mixiaDesktop",
  Object.freeze({
    platform: process.platform,
    saveBlob: (defaultName, bytes, filters = []) =>
      ipcRenderer.invoke("mixia:save-blob", { defaultName, bytes, filters })
  })
);
