"use strict";

const { createEmitter } = require("./virtualWebContents.cjs");

/**
 * Virtual BrowserWindow + window manager.
 *
 * Netcatty's bridge modules keep a module-level window manager. In a browser
 * deployment a "window" is a WebSocket client, not a Chromium window. This
 * shim implements the subset the bridge registrar and vault/MCP approval code
 * read: identity, lifecycle, and lookup by webContents.
 */
function createWindowManagerShim({ logger } = {}) {
  const windows = new Set();
  let settingsWindow = null;
  let currentLanguage = "en";

  function createWindowForConnection(webContents, options = {}) {
    const emitter = createEmitter();
    let destroyed = false;
    let visible = true;
    let focused = false;
    const id = options.id || webContents.id + 1000;

    const win = Object.assign(emitter, {
      id,
      webContents,
      route: options.route || "main",
      get destroyed() {
        return destroyed;
      },
      isDestroyed() {
        return destroyed;
      },
      isVisible() {
        return visible && !destroyed;
      },
      isFocused() {
        return focused && !destroyed;
      },
      isMinimized() {
        return false;
      },
      isMaximized() {
        return false;
      },
      isFullScreen() {
        return false;
      },
      getBounds() {
        return { x: 0, y: 0, width: 1280, height: 800 };
      },
      getTitle() {
        return options.title || "Netcatty";
      },
      setTitle() {},
      show() {
        visible = true;
      },
      hide() {
        visible = false;
      },
      focus() {
        focused = true;
        emitter.emit("focus");
      },
      blur() {
        focused = false;
      },
      restore() {},
      minimize() {},
      maximize() {},
      close() {
        if (destroyed) return;
        destroyed = true;
        emitter.emit("close");
        emitter.emit("closed");
      },
      destroy() {
        win.close();
      },
      setMenuBarVisibility() {},
      send(channel, ...args) {
        webContents.send(channel, ...args);
      },
      getNativeWindowHandle() {
        return null;
      },
      getMediaSourceId() {
        return String(id);
      },
      setProgressBar() {},
      setOverlayIcon() {},
      flashFrame() {},
    });

    webContents.setOwnerBrowserWindow(win);
    windows.add(win);
    if (options.settings === true) settingsWindow = win;
    return win;
  }

  function getMainWindowList() {
    return [...windows].filter((win) => !win.isDestroyed?.() && win.route !== "settings");
  }

  function getAppContentWindowList() {
    return getMainWindowList().filter((win) => win.route === "main" || win.route === "session");
  }

  function getManagedAppWindowList() {
    return [...new Set([...getAppContentWindowList(), getSettingsWindow()])].filter(
      (win) => win && !win.isDestroyed?.(),
    );
  }

  function getMainWindow() {
    const list = getMainWindowList();
    return list.find((win) => win.isFocused?.()) || list.at(-1) || null;
  }

  function getSettingsWindow() {
    return settingsWindow && !settingsWindow.isDestroyed?.() ? settingsWindow : null;
  }

  const manager = {
    createWindowForConnection,
    getMainWindow,
    getMainWindows: getMainWindowList,
    getAppContentWindows: getAppContentWindowList,
    getManagedAppWindows: getManagedAppWindowList,
    getSettingsWindow,
    getTerminalPopupWindows: () => [],
    getCurrentLanguage: () => currentLanguage,
    setCurrentLanguage: (value) => {
      currentLanguage = typeof value === "string" && value ? value : "en";
    },
    setPluginApplicationMenuProvider() {},
    setAppContentWindowClosedHandler() {},
    async sendWhenRendererReady(win, channel, payload) {
      try {
        win?.webContents?.send?.(channel, payload);
        return { success: true };
      } catch (error) {
        return { success: false, error: error?.message || String(error) };
      }
    },
    async waitForRendererReady() {
      return true;
    },
    async openSettingsWindow() {
      return false;
    },
    async tryOpenExternalWithFallback() {
      return false;
    },
    focusEditorTab() {
      return false;
    },
    async closeEditorWindowTabs() {
      return { success: false, closedIds: [] };
    },
    async saveEditorWindowTab() {
      return { ok: false, error: "Editor windows are not available in headless mode." };
    },
    async dockEditorTab() {
      return { success: false };
    },
    reportEditorDirty() {},
    reportEditorTabsClosed() {},
    remapEditorSession() {},
    notifyWindowLanguageChanged() {},
    clearPendingFullscreenHide() {},
    getTrayPanelWindow: () => null,
    removeConnection(webContents) {
      for (const win of [...windows]) {
        if (win.webContents === webContents) {
          windows.delete(win);
          if (settingsWindow === win) settingsWindow = null;
          win.close();
        }
      }
    },
    getWindowCount: () => windows.size,
  };

  logger?.info?.("virtual window manager ready");
  return manager;
}

module.exports = { createWindowManagerShim };
