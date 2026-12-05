"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { createEmitter } = require("./virtualWebContents.cjs");
const { createSafeStorage } = require("./secrets.cjs");

/**
 * Electron API shim for the headless runtime.
 *
 * Netcatty bridges require("electron") lazily in a handful of places and take
 * `electronModule` from init() deps. Everything they touch is implemented here
 * in pure Node so the same bridge code runs unchanged under plain `node`.
 */
function createElectronShim({ config, layoutDir, netcattyDir, logger, stateStore, bridgeState }) {
  const userDataDir = config.dataDir;
  const appRoot = netcattyDir || layoutDir;

  const appPath = appRoot;
  const resourcesPath = path.dirname(appRoot);

  const appLifecycle = createEmitter();
  let ready = false;
  const readyWaiters = [];
  const appPathOverrides = new Map([
    ["userData", userDataDir],
    ["sessionData", userDataDir],
    ["config", path.dirname(userDataDir)],
    ["logs", config.logDir],
    ["temp", path.join(userDataDir, "temp")],
    ["downloads", path.join(userDataDir, "downloads")],
    ["home", os.homedir()],
    ["appData", config.dataDir],
    ["exe", process.execPath],
    ["module", process.execPath],
  ]);

  const app = Object.assign(appLifecycle, {
    isReady: () => ready,
    whenReady: () => {
      if (ready) return Promise.resolve();
      return new Promise((resolve) => readyWaiters.push(resolve));
    },
    getPath: (name) => {
      const value = appPathOverrides.get(name);
      if (!value) throw new Error(`Unknown app path: ${name}`);
      return value;
    },
    setPath: (name, value) => {
      appPathOverrides.set(name, path.resolve(value));
    },
    getName: () => "Netcatty",
    getVersion: () => readAppVersion(appRoot),
    getLocale: () => "en-US",
    getLocaleCountryCode: () => "US",
    getSystemLocale: () => "en-US",
    isPackaged: true,
    getAppPath: () => appPath,
    getAppMetrics: () => [],
    getGPUFeatureStatus: () => ({}),
    getLoginItemSettings: () => ({ openAtLogin: false, openAsHidden: false }),
    setLoginItemSettings: () => {},
    isDefaultProtocolClient: () => false,
    setAsDefaultProtocolClient: () => false,
    requestSingleInstanceLock: () => true,
    releaseSingleInstanceLock: () => {},
    quit: () => {
      appLifecycle.emit("before-quit", { preventDefault: () => {} });
      appLifecycle.emit("will-quit", { preventDefault: () => {} });
      appLifecycle.emit("quit", {}, 0);
    },
    exit: (code = 0) => {
      logger?.warn("app.exit requested:", code);
    },
    relaunch: () => {
      logger?.warn("app.relaunch is not supported in headless mode");
    },
    focus: () => {},
    hide: () => {},
    show: () => {},
    isHidden: () => true,
    isVisible: () => true,
    setAppUserModelId: () => {},
    setBadgeCount: () => true,
    getBadgeCount: () => 0,
    addRecentDocument: () => {},
    clearRecentDocuments: () => {},
    commandLine: {
      appendSwitch: () => {},
      appendArgument: () => {},
      getSwitchValue: () => "",
      hasSwitch: () => false,
    },
    disableHardwareAcceleration: () => {},
    enableSandbox: () => {},
    setAboutPanelOptions: () => {},
    showAboutPanel: () => {},
    getPreferredSystemLanguages: () => ["en-US"],
  });

  // `resourcesPath` is read by cli/discoveryPath.cjs.
  Object.defineProperty(process, "resourcesPath", {
    value: resourcesPath,
    configurable: true,
    writable: true,
  });

  /** @type {Map<number, object>} */
  const windowsByWebContentsId = new Map();
  let focusedWindow = null;

  function trackedBrowserWindow(win) {
    if (!win) return win;
    windowsByWebContentsId.set(win.webContents.id, win);
    return win;
  }

  function BrowserWindowStub() {
    throw new Error("BrowserWindow cannot be constructed in headless mode");
  }
  Object.assign(BrowserWindowStub, {
    getAllWindows: () => {
      const list = [];
      for (const win of windowsByWebContentsId.values()) {
        if (win && !win.isDestroyed?.()) list.push(win);
      }
      return list;
    },
    getFocusedWindow: () => {
      if (focusedWindow && !focusedWindow.isDestroyed?.()) return focusedWindow;
      const list = BrowserWindowStub.getAllWindows();
      return list.find((win) => win.isFocused?.()) || null;
    },
    fromWebContents: (webContents) => {
      if (!webContents) return null;
      return windowsByWebContentsId.get(webContents.id) || webContents.getOwnerBrowserWindow?.() || null;
    },
    fromId: (id) => {
      for (const win of windowsByWebContentsId.values()) {
        if (win?.id === id) return win;
      }
      return null;
    },
    getFocusedWebContents: () => BrowserWindowStub.getFocusedWindow()?.webContents || null,
  });

  const clipboardStore = { text: "" };
  const clipboard = {
    readText: () => clipboardStore.text,
    writeText: (text) => {
      clipboardStore.text = typeof text === "string" ? text : "";
    },
    readHTML: () => "",
    writeHTML: () => {},
    readImage: () => null,
    writeImage: () => {},
    read: async () => [],
    write: async () => {},
    availableFormats: () => [],
    clear: () => {
      clipboardStore.text = "";
    },
  };

  function noopAsync() {
    return Promise.resolve();
  }

  const dialog = {
    async showOpenDialog(_win, options) {
      void _win;
      void options;
      return { canceled: true, filePaths: [] };
    },
    async showSaveDialog() {
      return { canceled: true, filePath: undefined };
    },
    async showMessageBox(...args) {
      // Netcatty calls this with (win, options) or (options).
      const options = args.length > 1 ? args[1] : args[0];
      return {
        response: options?.cancelId ?? options?.defaultId ?? 0,
        checkboxChecked: false,
      };
    },
    async showMessageBoxSync(...args) {
      const options = args.length > 1 ? args[1] : args[0];
      return options?.cancelId ?? options?.defaultId ?? 0;
    },
    showErrorBox: (title, content) => logger?.error(`[dialog] ${title}: ${content}`),
    async showCertificateTrustDialog() {
      return { response: 0 };
    },
  };

  const shell = {
    async openPath(target) {
      logger?.info(`[shell] openPath ignored in headless mode: ${target}`);
      return "Headless server has no desktop session";
    },
    async openExternal(url) {
      logger?.info(`[shell] openExternal ignored in headless mode: ${url}`);
    },
    showItemInFolder(target) {
      logger?.info(`[shell] showItemInFolder ignored in headless mode: ${target}`);
    },
    async trashItem(target) {
      logger?.info(`[shell] trashItem ignored in headless mode: ${target}`);
    },
    async beep() {},
  };

  const powerMonitor = createEmitter();
  const nativeTheme = Object.assign(createEmitter(), {
    shouldUseDarkColors: false,
    shouldUseHighContrastColors: false,
    shouldUseInvertedColorScheme: false,
    themeSource: "light",
  });
  const systemPreferences = {
    getAccentColor: () => "0078d7",
    getColor: () => "#0078d7",
    isDarkMode: () => false,
    getMediaAccessStatus: () => "granted",
    isTrustedAccessibilityClient: () => false,
    getUserDefault: () => undefined,
  };

  const nativeImage = {
    createFromPath: () => emptyNativeImage(),
    createFromBuffer: () => emptyNativeImage(),
    createFromDataURL: () => emptyNativeImage(),
    createEmpty: () => emptyNativeImage(),
  };

  const Menu = {
    buildFromTemplate: (template) => ({ template, popup() {} }),
    setApplicationMenu: () => {},
    getApplicationMenu: () => null,
  };
  const Tray = function Tray() {
    throw new Error("Tray is not available in headless mode");
  };
  Tray.prototype.setToolTip = () => {};
  Tray.prototype.setContextMenu = () => {};
  Tray.prototype.destroy = () => {};

  const webContentsRegistry = bridgeState.webContentsRegistry;

  function createMessageChannelMain() {
    return {
      port1: {
        postMessage() {},
        close() {},
        start() {},
      },
      port2: {
        postMessage() {},
        close() {},
        start() {},
      },
    };
  }

  const electronModule = {
    app,
    BrowserWindow: BrowserWindowStub,
    clipboard,
    dialog,
    shell,
    Menu,
    Tray,
    nativeImage,
    nativeTheme,
    powerMonitor,
    systemPreferences,
    ipcMain: bridgeState.ipcMain,
    safeStorage: createSafeStorage({ dataDir: config.dataDir, logger }),
    MessageChannelMain: createMessageChannelMain,
    MessagePortMain: function MessagePortMain() {},
    utilityProcess: undefined,
    protocol: {
      registerSchemesAsPrivileged: () => {},
      handle: () => {},
      unhandle: () => {},
    },
    session: undefined,
    screen: {
      getPrimaryDisplay: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1 }),
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1 }],
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ id: 1 }),
      getDisplayMatching: () => ({ id: 1 }),
      on: () => {},
      removeListener: () => {},
    },
    globalShortcut: {
      register: () => true,
      unregister: () => {},
      unregisterAll: () => {},
      isRegistered: () => false,
    },
    webContents: {
      getAllWebContents: () => [...webContentsRegistry.values()],
      fromId: (id) => webContentsRegistry.get(id) || null,
      getFocusedWebContents: () => null,
    },
    crashReporter: {
      start: () => {},
      getLastCrashReport: () => null,
      addExtraParameter: () => {},
    },
    autoUpdater: {
      on: () => {},
      checkForUpdates: noopAsync,
      downloadUpdate: noopAsync,
      quitAndInstall: () => {},
      setFeedURL: () => {},
    },
    desktopCapturer: {
      getSources: async () => [],
    },
    WebContentsView: undefined,
    BaseWindow: undefined,
    safeStorageAvailable: true,
    _internal: {
      trackWindow: trackedBrowserWindow,
      setFocusedWindow: (win) => {
        focusedWindow = win;
      },
      markAppReady() {
        ready = true;
        appLifecycle.emit("ready");
        appLifecycle.emit("will-finish-launching");
        while (readyWaiters.length > 0) readyWaiters.shift()();
      },
    },
  };

  return electronModule;
}

function emptyNativeImage() {
  return {
    isEmpty: () => true,
    getSize: () => ({ width: 0, height: 0 }),
    toPNG: () => Buffer.alloc(0),
    toDataURL: () => "",
    resize: () => emptyNativeImage(),
  };
}

function readAppVersion(appRoot) {
  for (const candidate of [
    path.join(appRoot, "package.json"),
    path.resolve(appRoot, "..", "package.json"),
  ]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8"));
      if (typeof parsed?.version === "string" && parsed.version) return parsed.version;
    } catch {
      // try next
    }
  }
  return "0.0.0-headless";
}

function createWindowManagerHolder() {
  let manager = null;
  return {
    get() {
      if (!manager) throw new Error("Window manager shim not initialized");
      return manager;
    },
    set(value) {
      manager = value;
    },
    create: createWindowManagerShim,
  };
}

module.exports = { createElectronShim, createWindowManagerHolder, readAppVersion };
