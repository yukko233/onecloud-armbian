"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

/**
 * IPC channel registry that stands in for Electron's ipcMain.
 *
 * Handlers are keyed by channel so the WebSocket RPC server can dispatch
 * renderer requests to the exact bridge modules Netcatty already ships.
 */
function createIpcMainShim({ logger } = {}) {
  const handlers = new Map();
  const listeners = new Map();

  function handle(channel, handler) {
    if (typeof channel !== "string" || typeof handler !== "function") {
      throw new TypeError("ipcMain.handle requires a channel string and a handler function");
    }
    if (handlers.has(channel)) {
      logger?.warn?.(`overriding IPC handler for channel "${channel}"`);
    }
    handlers.set(channel, handler);
  }

  function handleOnce(channel, handler) {
    handle(channel, async (...args) => {
      handlers.delete(channel);
      return handler(...args);
    });
  }

  function removeHandler(channel) {
    handlers.delete(channel);
  }

  function on(channel, listener) {
    if (typeof listener !== "function") return api;
    const set = listeners.get(channel) || new Set();
    set.add(listener);
    listeners.set(channel, set);
    return api;
  }

  function addListener(channel, listener) {
    return on(channel, listener);
  }

  function once(channel, listener) {
    const wrapper = (...args) => {
      removeListener(channel, wrapper);
      listener(...args);
    };
    return on(channel, wrapper);
  }

  function removeListener(channel, listener) {
    const set = listeners.get(channel);
    if (!set) return api;
    set.delete(listener);
    if (set.size === 0) listeners.delete(channel);
    return api;
  }

  function removeAllListeners(channel) {
    if (channel === undefined) listeners.clear();
    else listeners.delete(channel);
    return api;
  }

  function emit(channel, event, ...args) {
    const set = listeners.get(channel);
    if (!set) return false;
    for (const listener of [...set]) {
      try {
        listener(event, ...args);
      } catch (error) {
        logger?.error?.(`ipc listener for "${channel}" failed:`, error?.message || error);
      }
    }
    return true;
  }

  const api = {
    handle,
    handleOnce,
    removeHandler,
    on,
    addListener,
    once,
    removeListener,
    removeAllListeners,
    emit,
    listenerCount: (channel) => listeners.get(channel)?.size || 0,
    _getHandler: (channel) => handlers.get(channel),
    _hasHandler: (channel) => handlers.has(channel),
    _emit: emit,
    _listHandlers: () => [...handlers.keys()],
    _listListeners: () => [...listeners.keys()],
  };
  return api;
}

/**
 * Registrar that mirrors electron/main/registerBridges.cjs without Electron.
 *
 * The original registrar is tightly coupled to plugin hosts, window managers
 * and menus. Headless mode keeps the capabilities (SSH, SFTP, terminals,
 * transfers, port forwarding, AI, MCP, vault backup) and drops only the native
 * window chrome.
 */
function createHeadlessBridgeRegistrar({
  netcattyDir,
  electronModule,
  windowManager,
  ipcMain,
  connectionRegistry,
  logger,
}) {
  const state = {
    sessions: new Map(),
    sftpClients: new Map(),
    cliDiscoveryFilePath: null,
    userDataDir: null,
  };
  let initialized = false;

  function createLazy(modulePath) {
    let cached = null;
    return () => {
      if (!cached) cached = require(path.resolve(netcattyDir, modulePath));
      return cached;
    };
  }

  const getSshBridge = createLazy("electron/bridges/sshBridge.cjs");
  const getSftpBridge = createLazy("electron/bridges/sftpBridge.cjs");
  const getLocalFsBridge = createLazy("electron/bridges/localFsBridge.cjs");
  const getTransferBridge = createLazy("electron/bridges/transferBridge.cjs");
  const getPortForwardingBridge = createLazy("electron/bridges/portForwardingBridge.cjs");
  const getTerminalBridge = createLazy("electron/bridges/terminalBridge.cjs");
  const getFileWatcherBridge = createLazy("electron/bridges/fileWatcherBridge.cjs");
  const getTempDirBridge = createLazy("electron/bridges/tempDirBridge.cjs");
  const getSessionLogsBridge = createLazy("electron/bridges/sessionLogsBridge.cjs");
  const getCompressUploadBridge = createLazy("electron/bridges/compressUploadBridge.cjs");
  const getCredentialBridge = createLazy("electron/bridges/credentialBridge.cjs");
  const getAiBridge = createLazy("electron/bridges/aiBridge.cjs");
  const getCrashLogBridge = createLazy("electron/bridges/crashLogBridge.cjs");
  const getHttpNetworkProxyBridge = createLazy("electron/bridges/httpNetworkProxyBridge.cjs");
  const getVaultBackupBridge = createLazy("electron/bridges/vaultBackupBridge.cjs");
  const getSyncBridge = createLazy("electron/bridges/cloudSyncBridge.cjs");
  const getPtyProcessTree = createLazy("electron/bridges/ptyProcessTree.cjs");
  const getSystemTheme = createLazy("electron/bridges/systemTheme.cjs");
  const getSystemNotification = createLazy("electron/bridges/systemNotification.cjs");
  const getTotpBridge = createLazy("electron/bridges/totpBridge.cjs");

  async function initialize(config) {
    if (initialized) return state;
    initialized = true;
    const userDataDir = config.dataDir;
    const cliDiscoveryFilePath = path.join(userDataDir, "netcatty-tool-cli", "discovery.json");
    const preloadPath = path.join(netcattyDir, "electron", "preload.cjs");
    const electronDir = path.join(netcattyDir, "electron");

    state.userDataDir = userDataDir;
    state.cliDiscoveryFilePath = cliDiscoveryFilePath;

    const { getAppIconPath } = require(path.join(netcattyDir, "electron/bridges/appIconManager.cjs"));
    const { getCliDiscoveryFilePath } = require(path.join(netcattyDir, "electron/cli/discoveryPath.cjs"));
    const { createProcessErrorController, installProcessErrorHandlers } = require(
      path.join(netcattyDir, "electron/bridges/processErrorGuards.cjs"),
    );

    const sshBridge = getSshBridge();
    const sftpBridge = getSftpBridge();
    const localFsBridge = getLocalFsBridge();
    const transferBridge = getTransferBridge();
    const portForwardingBridge = getPortForwardingBridge();
    const terminalBridge = getTerminalBridge();
    const fileWatcherBridge = getFileWatcherBridge();
    const tempDirBridge = getTempDirBridge();
    const sessionLogsBridge = getSessionLogsBridge();
    const compressUploadBridge = getCompressUploadBridge();
    const credentialBridge = getCredentialBridge();
    const aiBridge = getAiBridge();
    const crashLogBridge = getCrashLogBridge();
    const httpNetworkProxyBridge = getHttpNetworkProxyBridge();
    const vaultBackupBridge = getVaultBackupBridge();
    const cloudSyncBridge = getSyncBridge();
    const ptyProcessTree = getPtyProcessTree();

    // Crash/logging hooks used across bridges.
    try {
      installProcessErrorHandlers?.(process, createProcessErrorController?.({
        captureError(source, error) {
          try { crashLogBridge.captureError(source, error); } catch {}
        },
        onFatalError(error) {
          logger?.error("fatal process error:", error?.message || error);
        },
        logError: (...args) => logger?.error(...args),
        logWarn: (...args) => logger?.warn(...args),
      }));
    } catch (error) {
      logger?.warn("process error guards unavailable:", error?.message || error);
    }
    try {
      crashLogBridge.init?.({
        electronModule,
        app: electronModule.app,
        userDataDir,
      });
      crashLogBridge.registerHandlers?.(ipcMain);
    } catch (error) {
      logger?.warn("crash log bridge unavailable:", error?.message || error);
    }

    const deps = {
      sessions: state.sessions,
      sftpClients: state.sftpClients,
      electronModule,
      ensureMainWindow: async () => windowManager.getMainWindow(),
      getMainWindow: () => windowManager.getMainWindow(),
      sendWhenRendererReady: (...args) => windowManager.sendWhenRendererReady(...args),
      cliDiscoveryFilePath,
      userDataDir,
      terminalOutputChannel: null,
      terminalWorkerManager: null,
      reportOpenedSessionActivity: (event) => aiBridge.reportOpenedSessionActivity?.(event),
      transferBridge,
    };

    sshBridge.init(deps);
    sftpBridge.init(deps);
    transferBridge.init(deps);
    terminalBridge.init(deps);
    fileWatcherBridge.init(deps);
    aiBridge.init(deps);
    crashLogBridge.init?.(deps);
    compressUploadBridge.init({ ...deps, transferBridge });

    tempDirBridge.configureTempDirPreference?.(electronModule);
    tempDirBridge.ensureTempDir?.();

    // ── IPC handlers ────────────────────────────────────────────────
    sshBridge.registerHandlers(ipcMain, {
      terminalWorkerManager: null,
      manageSessionLogRestart: true,
    });
    sftpBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });
    localFsBridge.registerHandlers(ipcMain);
    transferBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });
    portForwardingBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });

    const sshChannelBridge = require(path.join(netcattyDir, "electron/bridges/sshChannelBridge.cjs"));
    sshChannelBridge.init({ sessions: state.sessions, sftpClients: state.sftpClients, userDataDir });
    sshChannelBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });

    const externalEditorBridge = require(path.join(netcattyDir, "electron/bridges/externalEditorBridge.cjs"));
    externalEditorBridge.init({
      userDataDir,
      sshChannelBridge,
      terminalWorkerManager: null,
    });
    externalEditorBridge.registerHandlers(ipcMain, {
      terminalWorkerManager: null,
      sshChannelBridge,
    });

    const remoteDesktopBridge = require(path.join(netcattyDir, "electron/bridges/remoteDesktopBridge.cjs"));
    remoteDesktopBridge.registerHandlers(ipcMain, {
      terminalWorkerManager: null,
      electronModule,
      tempDirBridge,
      portForwardingBridge,
      registerOsHandlers: false,
    });

    terminalBridge.registerHandlers(ipcMain, {
      terminalWorkerManager: null,
      manageSessionLogRestart: true,
    });

    const scriptBridge = require(path.join(netcattyDir, "electron/bridges/scriptBridge.cjs"));
    scriptBridge.init({
      sessions: state.sessions,
      electronModule,
      terminalBridge,
      terminalWorkerManager: null,
      getMainWindow: () => windowManager.getMainWindow(),
    });
    scriptBridge.registerHandlers(ipcMain);

    const { createSystemManagerBridge } = require(path.join(netcattyDir, "electron/bridges/systemManagerBridge.cjs"));
    const systemManagerBridge = createSystemManagerBridge({
      getSessions: () => state.sessions,
      execOnEtSession: (...args) => terminalBridge.execOnEtSession(...args),
      ensureMoshStatsConnection: (...args) => sshBridge.ensureMoshStatsConnection(...args),
      process,
    });
    systemManagerBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });

    fileWatcherBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });
    tempDirBridge.registerHandlers(ipcMain, electronModule.shell, electronModule, null);
    sessionLogsBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });
    compressUploadBridge.registerHandlers(ipcMain, { terminalWorkerManager: null });
    credentialBridge.registerHandlers(ipcMain, electronModule);
    getTotpBridge().registerTotpHandlers?.(ipcMain, electronModule);
    aiBridge.registerHandlers(ipcMain);
    httpNetworkProxyBridge.registerHandlers(ipcMain, electronModule);
    vaultBackupBridge.registerHandlers(ipcMain, electronModule);
    cloudSyncBridge.registerHandlers?.(ipcMain, electronModule);

    await registerMiscHandlers({
      ipcMain,
      electronModule,
      windowManager,
      state,
      userDataDir,
      netcattyDir,
      getSessionLogsBridge,
      getTempDirBridge,
      getPtyProcessTree,
      getSystemNotification,
      getSystemTheme,
      transferBridge,
      getFileWatcherBridge,
      logger,
      connectionRegistry,
    });

    logger?.info(`registered ${ipcMain._listHandlers().length} IPC channels`);
    return state;
  }

  return { initialize, state };
}

async function registerMiscHandlers(context) {
  const {
    ipcMain,
    electronModule,
    windowManager,
    state,
    userDataDir,
    netcattyDir,
    getSessionLogsBridge,
    getTempDirBridge,
    getPtyProcessTree,
    getSystemNotification,
    getSystemTheme,
    transferBridge,
    logger,
  } = context;

  const { app, BrowserWindow, clipboard, shell } = electronModule;
  const fsPromises = fs.promises;

  ipcMain.handle("netcatty:app:getInfo", async () => ({
    name: app.getName(),
    version: app.getVersion(),
    platform: process.platform,
    headless: true,
  }));

  ipcMain.handle("netcatty:settings:open", async () => {
    logger?.info("settings window requested; the Web UI uses hash routing instead");
    return false;
  });

  ipcMain.handle("netcatty:window:openSession", async () => ({
    success: false,
    error: "Detached session windows are not available in headless mode.",
  }));
  ipcMain.handle("netcatty:window:openTerminalPopup", async () => ({
    success: false,
    error: "Terminal popups are not available in headless mode.",
  }));
  ipcMain.handle("netcatty:window:closeTerminalPopup", async () => ({ success: false }));
  ipcMain.handle("netcatty:window:openEditor", async () => ({
    success: false,
    error: "Editor windows are not available in headless mode.",
  }));
  ipcMain.handle("netcatty:window:focusEditor", async () => ({ success: false }));
  ipcMain.handle("netcatty:window:closeEditorTabs", async () => ({
    success: false,
    cancelled: true,
    closedIds: [],
  }));
  ipcMain.handle("netcatty:editorWindow:save", async () => ({
    ok: false,
    error: "Editor windows are not available in headless mode.",
  }));
  ipcMain.handle("netcatty:editorWindow:dock", async () => ({ success: false }));
  ipcMain.on("netcatty:editorWindow:dirty", () => {});
  ipcMain.on("netcatty:editorWindow:tabsClosed", () => {});
  ipcMain.on("netcatty:editorWindow:remapSession", () => {});

  ipcMain.handle("netcatty:openExternal", async (_event, url) => {
    logger?.info(`openExternal requested: ${url}`);
    return false;
  });
  ipcMain.handle("netcatty:openPath", async (_event, targetPath) => {
    if (typeof targetPath !== "string" || targetPath.trim() === "") {
      return { success: false, error: "Invalid path" };
    }
    try {
      const error = await shell?.openPath?.(targetPath);
      return error ? { success: false, error } : { success: true };
    } catch (error) {
      return { success: false, error: error?.message || String(error) };
    }
  });

  ipcMain.handle("netcatty:pty:childProcesses", async (_event, sessionId) => {
    if (typeof sessionId !== "string") return [];
    try {
      return getPtyProcessTree().getChildProcesses(sessionId);
    } catch {
      return [];
    }
  });

  ipcMain.handle("netcatty:dialog:confirmCloseBusy", async () => true);

  ipcMain.handle("netcatty:clipboard:readText", async () => {
    try {
      const text = await clipboard?.readText?.();
      return typeof text === "string" ? text : "";
    } catch {
      return "";
    }
  });
  ipcMain.handle("netcatty:clipboard:writeText", async (_event, text) => {
    try {
      clipboard?.writeText?.(typeof text === "string" ? text : "");
      return true;
    } catch {
      return false;
    }
  });
  ipcMain.handle("netcatty:clipboard:readFiles", async () => []);
  ipcMain.handle("netcatty:clipboard:readImage", async () => null);
  ipcMain.handle("netcatty:clipboard:readImagePng", async () => null);
  ipcMain.handle("netcatty:clipboard:hasImage", async () => false);

  ipcMain.handle("netcatty:selectApplication", async () => null);
  ipcMain.handle("netcatty:openWithApplication", async () => ({
    success: false,
    error: "Desktop applications are not available in headless mode.",
  }));
  ipcMain.handle("netcatty:openWithSystemDefault", async () => ({
    success: false,
    error: "Desktop applications are not available in headless mode.",
  }));
  ipcMain.handle("netcatty:selectFile", async () => null);
  ipcMain.handle("netcatty:selectDirectory", async () => null);
  ipcMain.handle("netcatty:showSaveDialog", async () => null);

  ipcMain.handle("netcatty:deleteTempFile", async (_event, { filePath } = {}) => {
    try {
      const tempDir = path.resolve(getTempDirBridge().getTempDir());
      const resolved = path.resolve(String(filePath || ""));
      if (!isPathInside(tempDir, resolved)) return { success: false };
      await fsPromises.unlink(resolved);
      return { success: true };
    } catch {
      return { success: false };
    }
  });

  ipcMain.handle("netcatty:sftp:downloadToTempWithProgress", async (_event, payload) => {
    const localPath = await getTempDirBridge().getTempFilePath(payload?.fileName || "download");
    const result = await transferBridge.startTransfer(
      { sender: null, senderId: null },
      {
        transferId: payload?.transferId,
        sourcePath: payload?.remotePath,
        targetPath: localPath,
        sourceType: "sftp",
        targetType: "local",
        sourceSftpId: payload?.sftpId,
        sourceEncoding: payload?.encoding,
      },
    );
    if (result?.error) {
      try { await fsPromises.rm(localPath, { force: true }); } catch {}
      throw new Error(result.error);
    }
    return { localPath, cancelled: false };
  });

  ipcMain.handle("netcatty:local:listdir", async (_event, payload) => {
    try {
      const {
        path: dirPath,
        foldersOnly,
        filterPrefix = "",
        limit = 100,
      } = payload || {};
      if (typeof dirPath !== "string" || dirPath.length === 0) {
        return { success: false, entries: [], error: "Invalid directory path" };
      }
      const resolvedPath = dirPath.startsWith("~")
        ? dirPath.replace(/^~/, os.homedir())
        : dirPath;
      const normalizedPrefix = typeof filterPrefix === "string" ? filterPrefix.toLowerCase() : "";
      const maxEntries = Number.isFinite(limit) ? Math.min(Math.max(1, Math.floor(limit)), 200) : 100;
      const entries = await fsPromises.readdir(resolvedPath, { withFileTypes: true });
      const result = [];
      for (const entry of entries) {
        if (result.length >= maxEntries) break;
        if (entry.name === "." || entry.name === "..") continue;
        if (normalizedPrefix && !entry.name.toLowerCase().startsWith(normalizedPrefix)) continue;
        let type = entry.isDirectory() ? "directory" : entry.isSymbolicLink() ? "symlink" : "file";
        if (foldersOnly) {
          if (type === "directory") {
            // keep
          } else if (type === "symlink") {
            try {
              const stat = await fsPromises.stat(path.join(resolvedPath, entry.name));
              if (!stat.isDirectory()) continue;
            } catch {
              continue;
            }
          } else {
            continue;
          }
        }
        result.push({ name: entry.name, type });
      }
      return { success: true, entries: result };
    } catch {
      return { success: false, entries: [] };
    }
  });

  ipcMain.handle("netcatty:figspec:list", async () => []);
  ipcMain.handle("netcatty:figspec:load", async () => null);

  ipcMain.handle("netcatty:cloudSync:session:setPassword", async () => true);
  ipcMain.handle("netcatty:cloudSync:session:getPassword", async () => null);
  ipcMain.handle("netcatty:cloudSync:session:clearPassword", async () => true);

  // System theme + notifications. Headless UI is always light by default.
  try {
    const { registerSystemThemeListener } = getSystemTheme();
    registerSystemThemeListener({
      nativeTheme: electronModule.nativeTheme,
      getWindows: () => BrowserWindow.getAllWindows(),
    });
  } catch (error) {
    logger?.warn("system theme listener unavailable:", error?.message || error);
  }
  try {
    const { registerSystemNotificationHandlers } = getSystemNotification();
    registerSystemNotificationHandlers(ipcMain, {
      electronModule,
      BrowserWindow,
      getAppFocused: () => true,
    });
  } catch (error) {
    logger?.warn("system notification handlers unavailable:", error?.message || error);
  }

  try {
    const windowAttention = require(path.join(netcattyDir, "electron/bridges/windowAttention.cjs"));
    windowAttention.installWindowAttention?.({
      app,
      platform: process.platform,
      getWindows: () => BrowserWindow.getAllWindows(),
    });
    windowAttention.registerExternalMcpApprovalAlertHandlers?.(ipcMain);
  } catch (error) {
    logger?.warn("window attention handlers unavailable:", error?.message || error);
  }

  // Vault backup + AI sessions backup live in userData; keep their handlers.
  try {
    const aiSessionsBackupBridge = require(path.join(netcattyDir, "electron/bridges/aiSessionsBackupBridge.cjs"));
    aiSessionsBackupBridge.init?.({ electronModule });
    aiSessionsBackupBridge.registerHandlers?.(ipcMain);
  } catch (error) {
    logger?.warn("AI sessions backup bridge unavailable:", error?.message || error);
  }
  try {
    const chatTextFileBridge = require(path.join(netcattyDir, "electron/bridges/chatTextFileBridge.cjs"));
    chatTextFileBridge.registerChatTextFileHandlers?.(ipcMain, electronModule);
  } catch (error) {
    logger?.warn("chat text file bridge unavailable:", error?.message || error);
  }

  // App lock is disabled by default; keep the settings handlers functional.
  try {
    const { createAppLockSettingsStore, DEFAULT_APP_LOCK_SETTINGS } = require(
      path.join(netcattyDir, "electron/bridges/appLockSettingsStore.cjs"),
    );
    const { createAppLockController, createAppLockRuntimeBridge } = require(
      path.join(netcattyDir, "electron/bridges/appLockRuntimeBridge.cjs"),
    );
    const settingsStore = createAppLockSettingsStore({
      filePath: path.join(userDataDir, "app-lock-settings.json"),
      readFile: (filePath, encoding) => fsPromises.readFile(filePath, encoding),
      writeFile: (filePath, content, options) => fsPromises.writeFile(filePath, content, options),
      rename: (from, to) => fsPromises.rename(from, to),
    });
    const runtimeBridge = createAppLockRuntimeBridge();
    runtimeBridge.initialize({ locked: false, reason: null, lastActivityAt: Date.now() });
    const controller = createAppLockController({
      settingsStore,
      runtimeBridge,
      systemAuthBridge: {
        async authenticate() {
          return { ok: false, error: "System authentication is not available in headless mode." };
        },
        async isAvailable() {
          return false;
        },
      },
      getMainWindows: () => windowManager.getMainWindows(),
      getAppContentWindows: () => windowManager.getAppContentWindows(),
      getSettingsWindow: () => windowManager.getSettingsWindow(),
      getTrayPanelWindow: () => null,
      getTerminalPopupWindows: () => [],
    });
    controller.registerHandlers?.(ipcMain);
    state.appLockController = controller;
    state.appLockSettings = settingsStore;
    state.defaultAppLockSettings = DEFAULT_APP_LOCK_SETTINGS;
  } catch (error) {
    logger?.warn("app lock bridge unavailable:", error?.message || error);
  }
}

function isPathInside(parent, child) {
  const parentResolved = path.resolve(parent);
  const childResolved = path.resolve(child);
  return childResolved === parentResolved || childResolved.startsWith(`${parentResolved}${path.sep}`);
}

module.exports = { createIpcMainShim, createHeadlessBridgeRegistrar };
