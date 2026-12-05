"use strict";

/**
 * Browser-side WebSocket bridge.
 *
 * Mirrors the small slice of Electron's `ipcRenderer` that Netcatty's preload
 * uses. Terminal output flows through real MessagePorts created locally; the
 * server only sends MessagePort *markers* which are resolved against the
 * local pair.
 */
(function initNetcattyHeadlessClient(global) {
  if (global.__netcattyHeadlessClient) {
    return;
  }

  const INVOKE_TIMEOUT_MS = 30 * 60 * 1000;
  const ACK_TIMEOUT_MS = 30_000;
  const DEFAULT_PATH = global.__NETCATTY_HEADLESS__?.webSocketPath || "/rpc";

  function resolveWsUrl(customPath) {
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = new URLSearchParams(window.location.search).get("token");
    const base = `${protocol}//${window.location.host}${customPath || DEFAULT_PATH}`;
    return token ? `${base}?token=${encodeURIComponent(token)}` : base;
  }

  class WebRpcClient {
    constructor(options = {}) {
      this.path = options.path || DEFAULT_PATH;
      this.socket = null;
      this.nextId = 1;
      this.pending = new Map();
      this.listeners = new Map();
      this.ports = new Map();
      this.connected = false;
      this.hello = null;
      this.helloWaiters = [];
      this.reconnectDelay = 500;
      this.storageHandler = null;
      this.ready = this.connect();
    }

    connect() {
      return new Promise((resolve, reject) => {
        let settled = false;
        const url = resolveWsUrl(this.path);
        let socket;
        try {
          socket = new WebSocket(url);
        } catch (error) {
          reject(error);
          return;
        }
        socket.binaryType = "arraybuffer";
        this.socket = socket;

        const settle = () => {
          if (settled) return;
          settled = true;
          resolve(this);
        };

        socket.addEventListener("open", () => {
          this.connected = true;
          this.reconnectDelay = 500;
          const message = {
            type: "hello",
            url: window.location.href,
            userAgent: navigator.userAgent,
          };
          this.rawSend(message);
        });
        socket.addEventListener("message", (event) => {
          let message;
          try {
            message = JSON.parse(typeof event.data === "string" ? event.data : "");
          } catch {
            return;
          }
          if (!message || typeof message !== "object") return;
          if (message.type === "hello") {
            this.hello = message;
            this.flushHelloWaiters();
            settle();
            return;
          }
          this.handleMessage(message);
        });
        socket.addEventListener("close", () => {
          this.connected = false;
          if (this.pending.size > 0) {
            for (const entry of this.pending.values()) {
              clearTimeout(entry.timer);
              entry.reject(new Error("Headless WebSocket closed before the request completed."));
            }
            this.pending.clear();
          }
          if (!settled) {
            settled = true;
            reject(new Error("Cannot connect to the Netcatty headless server."));
          }
          this.scheduleReconnect();
        });
        socket.addEventListener("error", () => {
          // The close listener performs the fallback work.
        });
      });
    }

    scheduleReconnect() {
      const delay = Math.min(this.reconnectDelay, 15_000);
      this.reconnectDelay = Math.min(this.reconnectDelay * 2, 15_000);
      setTimeout(() => {
        this.ready = this.connect().catch(() => this.scheduleReconnect());
      }, delay);
    }

    flushHelloWaiters() {
      while (this.helloWaiters.length > 0) this.helloWaiters.shift()(this.hello);
    }

    whenReady() {
      if (this.hello) return Promise.resolve(this.hello);
      return new Promise((resolve) => {
        this.helloWaiters.push(resolve);
        this.ready.catch(() => resolve(null));
      });
    }

    rawSend(message) {
      if (!this.socket || this.socket.readyState !== 1) return false;
      try {
        this.socket.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
    }

    invoke(channel, ...args) {
      const id = `invoke:${this.nextId++}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`IPC request "${channel}" timed out.`));
        }, INVOKE_TIMEOUT_MS);
        this.pending.set(id, { resolve, reject, timer, channel });
        const sent = this.rawSend({ type: "rpc:invoke", id, channel, args });
        if (!sent) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error("Headless WebSocket is not connected."));
        }
      });
    }

    send(channel, ...args) {
      this.rawSend({ type: "rpc:send", channel, args });
    }

    on(channel, listener) {
      if (typeof listener !== "function") return;
      const set = this.listeners.get(channel) || new Set();
      set.add(listener);
      this.listeners.set(channel, set);
    }

    once(channel, listener) {
      const wrapper = (event, ...args) => {
        this.removeListener(channel, wrapper);
        listener(event, ...args);
      };
      wrapper.__original = listener;
      this.on(channel, wrapper);
    }

    removeListener(channel, listener) {
      const set = this.listeners.get(channel);
      if (!set) return;
      for (const candidate of set) {
        if (candidate === listener || candidate.__original === listener) set.delete(candidate);
      }
      if (set.size === 0) this.listeners.delete(channel);
    }

    removeAllListeners(channel) {
      if (channel === undefined) this.listeners.clear();
      else this.listeners.delete(channel);
    }

    handleMessage(message) {
      switch (message.type) {
        case "rpc:result": {
          const entry = this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id);
          clearTimeout(entry.timer);
          if (message.ok) entry.resolve(decodeValue(message.value));
          else entry.reject(new Error(message.error || "IPC request failed"));
          return;
        }
        case "rpc:event": {
          const args = Array.isArray(message.args) ? message.args : message.args == null ? [] : [message.args];
          // Ports are pre-created by the server as channelId markers.
          const ports = message.portId ? [this.attachServerPort(message.portId)] : [];
          const event = { senderId: this.hello?.webContentsId ?? 1, sender: null, ports };
          for (const listener of this.listeners.get(message.channel) || []) {
            try {
              listener(event, ...args.map(decodeValue));
            } catch (error) {
              console.error(`[headless] listener for "${message.channel}" failed:`, error);
            }
          }
          return;
        }
        case "port:message": {
          const entry = this.ports.get(message.channelId);
          if (!entry) return;
          try {
            entry.port2.onmessage?.({ data: decodeValue(message.message) });
          } catch (error) {
            console.error("[headless] port message failed:", error);
          }
          return;
        }
        case "port:closed": {
          const entry = this.ports.get(message.channelId);
          if (entry) {
            this.ports.delete(message.channelId);
            try {
              entry.port1.close();
            } catch {
              // ignore
            }
          }
          return;
        }
        case "storage:changed": {
          const handler = this.storageHandler;
          if (handler && message.source !== this.clientId && message.entries) {
            handler(message.entries);
          }
          return;
        }
        default:
          return;
      }
    }

    postMessage(ipcChannel, payload, transfer) {
      const channelId = `port:${this.nextId++}`;
      const channel = new MessageChannel();
      this.ports.set(channelId, { port1: channel.port1, port2: channel.port2 });
      channel.port1.onmessage = (event) => {
        this.rawSend({ type: "port:message", channelId, message: event.data });
      };
      const ports = Array.isArray(transfer) && transfer.length > 0 ? transfer : [channel.port2];
      void ports;
      this.rawSend({ type: "rpc:event", channel: ipcChannel, args: [payload], portId: channelId });
      return true;
    }

    attachServerPort(channelId) {
      const channel = new MessageChannel();
      this.ports.set(channelId, { port1: channel.port1, port2: channel.port2 });
      channel.port1.onmessage = (event) => {
        this.rawSend({ type: "port:message", channelId, message: event.data });
      };
      return channel.port2;
    }

    setStorageHandler(handler) {
      this.storageHandler = handler;
    }

    sendStorageUpdate(entries) {
      this.rawSend({ type: "storage:update", entries, clientId: this.clientId });
    }

    get clientId() {
      if (!this._clientId) {
        this._clientId = `tab-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
      }
      return this._clientId;
    }
  }

  function decodeValue(value) {
    if (value == null) return value;
    if (typeof value === "object") {
      if (value.$type === "buffer" && typeof value.base64 === "string") {
        const binary = atob(value.base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
        return bytes;
      }
      if (value.$type === "date" && typeof value.value === "string") return new Date(value.value);
    }
    return value;
  }

  const WebRpcClientCtor = WebRpcClient;
  global.__netcattyHeadlessClient = {
    WebRpcClient: WebRpcClientCtor,
    getClient(options) {
      if (!global.__netcattyHeadlessClientInstance) {
        global.__netcattyHeadlessClientInstance = new WebRpcClientCtor(options);
      }
      return global.__netcattyHeadlessClientInstance;
    },
    resolveWsUrl,
    decodeValue,
  };
})(typeof window !== "undefined" ? window : globalThis);
