"use strict";

const crypto = require("node:crypto");

/**
 * Minimal EventEmitter that mirrors the Electron/Node surface Netcatty uses.
 * Listener exceptions never escape into bridge code.
 */
function createEmitter() {
  const listeners = new Map();

  function on(event, listener) {
    if (typeof listener !== "function") return api;
    const set = listeners.get(event) || new Set();
    set.add(listener);
    listeners.set(event, set);
    return api;
  }

  function once(event, listener) {
    if (typeof listener !== "function") return api;
    const wrapper = (...args) => {
      removeListener(event, wrapper);
      try {
        listener(...args);
      } catch (error) {
        console.error(error);
      }
    };
    wrapper.__original = listener;
    return on(event, wrapper);
  }

  function removeListener(event, listener) {
    const set = listeners.get(event);
    if (!set) return api;
    for (const candidate of set) {
      if (candidate === listener || candidate.__original === listener) set.delete(candidate);
    }
    if (set.size === 0) listeners.delete(event);
    return api;
  }

  function removeAllListeners(event) {
    if (event === undefined) listeners.clear();
    else listeners.delete(event);
    return api;
  }

  function emit(event, ...args) {
    const set = listeners.get(event);
    if (!set) return false;
    for (const listener of [...set]) {
      try {
        listener(...args);
      } catch (error) {
        console.error(`[emitter] listener for "${String(event)}" failed:`, error);
      }
    }
    return true;
  }

  const api = {
    on,
    addListener: on,
    once,
    off: removeListener,
    removeListener,
    removeAllListeners,
    emit,
    listenerCount: (event) => listeners.get(event)?.size || 0,
    eventNames: () => [...listeners.keys()],
  };
  return api;
}

/**
 * One MessagePort endpoint. `side === "server"` writes into the phone line,
 * `side === "client"` receives from the browser. Ports are reference counted
 * across browser tabs so a reload does not steal another tab's terminal feed.
 */
function createMessageChannelPort(side, channelId, host) {
  let closed = false;
  let onmessage = null;
  const emitter = createEmitter();

  const port = {
    side,
    channelId,
    get onmessage() {
      return onmessage;
    },
    set onmessage(handler) {
      onmessage = typeof handler === "function" ? handler : null;
    },
    onmessageerror: null,
    start() {
      return port;
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        host?.closePort?.(channelId);
      } catch {
        // ignore
      }
      emitter.emit("close");
    },
    postMessage(message) {
      if (closed) return;
      if (side === "server") host?.sendPortMessage?.(channelId, message);
      else host?.receivePortMessage?.(channelId, message);
    },
    addEventListener(event, listener) {
      if (event === "message") port.onmessage = listener;
      return port;
    },
    removeEventListener() {
      return port;
    },
    dispatchMessage(message) {
      if (closed) return;
      const event = { data: message };
      if (typeof onmessage === "function") {
        try {
          onmessage(event);
        } catch (error) {
          console.error("[port] onmessage failed:", error);
        }
      }
      emitter.emit("message", event);
    },
    get closed() {
      return closed;
    },
  };
  return Object.assign(emitter, port);
}

/**
 * Virtual WebContents shared by every browser tab.
 *
 * Netcatty terminal ownership, MCP approval routing and the vault bridge all
 * key off a stable `webContents.id`. One server-wide identity lets a phone and
 * a desktop tab see the same sessions and keeps `event.sender.send` working
 * when the first tab closes.
 */
function createSharedWebContents({ url = "", userAgent = "" } = {}) {
  const emitter = createEmitter();
  const id = 1;
  const connections = new Set();
  let ownerBrowserWindow = null;
  let currentUrl = url;
  let currentUserAgent = userAgent;

  function sendToConnections(channel, args, extra) {
    for (const connection of connections) {
      try {
        connection.send(channel, args, extra);
      } catch (error) {
        console.error("[webContents] send failed:", error);
      }
    }
  }

  const webContents = Object.assign(emitter, {
    id,
    isDestroyed() {
      return false;
    },
    get destroyed() {
      return false;
    },
    getURL() {
      return currentUrl;
    },
    setURL(value) {
      currentUrl = String(value || "");
    },
    getUserAgent() {
      return currentUserAgent;
    },
    setUserAgent(value) {
      currentUserAgent = String(value || "");
    },
    getType() {
      return "window";
    },
    getOwnerBrowserWindow() {
      return ownerBrowserWindow;
    },
    setOwnerBrowserWindow(win) {
      ownerBrowserWindow = win;
    },
    addConnection(connection) {
      connections.add(connection);
    },
    removeConnection(connection) {
      connections.delete(connection);
    },
    connectionCount: () => connections.size,
    send(channel, ...args) {
      sendToConnections(channel, args);
    },
    postMessage(channel, payload, transfer) {
      const channelId = crypto.randomUUID();
      for (const connection of connections) {
        try {
          connection.createPortPair(channelId);
        } catch {
          // connection may be closing
        }
      }
      sendToConnections(channel, [payload], { portId: channelId });
      void transfer;
      return true;
    },
    executeJavaScript() {
      return Promise.resolve(undefined);
    },
    openDevTools() {},
    closeDevTools() {},
    reload() {},
    focus() {},
    isLoading() {
      return false;
    },
    destroy() {
      emitter.emit("destroyed");
    },
  });

  return webContents;
}

module.exports = {
  createEmitter,
  createMessageChannelPort,
  createSharedWebContents,
};
