"use strict";

/**
 * Browser stand-in for `require("electron")`. esbuild aliases the bare
 * `electron` specifier here so Netcatty's preload bundle can run unchanged.
 */
const clientApi = globalThis.__netcattyHeadlessClient;
if (!clientApi) {
  throw new Error("Netcatty headless client bootstrap is missing");
}
const ipc = clientApi.getClient();

function createEvent() {
  return {
    senderId: ipc.hello?.webContentsId ?? 1,
    sender: null,
    ports: [],
    preventDefault() {},
    defaultPrevented: false,
  };
}

const ipcRenderer = {
  invoke: (channel, ...args) => ipc.invoke(channel, ...args),
  send: (channel, ...args) => ipc.send(channel, ...args),
  sendSync: () => null,
  postMessage: (channel, payload, transfer) => ipc.postMessage(channel, payload, transfer),
  on(channel, listener) {
    ipc.on(channel, (event, ...args) => listener(event || createEvent(), ...args));
    return this;
  },
  once(channel, listener) {
    ipc.once(channel, (event, ...args) => listener(event || createEvent(), ...args));
    return this;
  },
  removeListener(channel, listener) {
    ipc.removeListener(channel, listener);
    return this;
  },
  removeAllListeners(channel) {
    ipc.removeAllListeners(channel);
    return this;
  },
};

const webUtils = {
  getPathForFile: (file) => {
    if (!file) return "";
    return `browser-file://${encodeURIComponent(file.name || "file")}`;
  },
};

const contextBridge = {
  exposeInMainWorld(key, value) {
    globalThis[key] = value;
  },
  exposeInIsolatedWorld() {},
};

const electronModule = {
  ipcRenderer,
  contextBridge,
  webUtils,
  app: undefined,
  ipcMain: undefined,
  clipboard: {
    readText: async () => navigator.clipboard?.readText?.() ?? "",
    writeText: async (text) => navigator.clipboard?.writeText?.(text),
  },
  shell: {
    openExternal: async (url) => window.open(url, "_blank", "noopener,noreferrer"),
  },
};

module.exports = electronModule;
