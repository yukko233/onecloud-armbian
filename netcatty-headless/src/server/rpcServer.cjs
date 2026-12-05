"use strict";

/**
 * WebSocket RPC server.
 *
 * Protocol (JSON text frames):
 *   client -> server  {type:"rpc:invoke", id, channel, args}
 *                     {type:"rpc:send", channel, args}
 *                     {type:"port:message", channelId, message}
 *                     {type:"ping", at}
 *   server -> client  {type:"rpc:result", id, ok, value|error}
 *                     {type:"rpc:event", channel, args, portId?}
 *                     {type:"port:message", channelId, message}
 *                     {type:"port:closed", channelId}
 *                     {type:"pong", at}
 *
 * The server keeps one shared virtual WebContents (see virtualWebContents.cjs)
 * so every tab sees the same terminal sessions and MCP scope.
 */
const crypto = require("node:crypto");
const { encode } = require("./serialize.cjs");
const { createEmitter, createMessageChannelPort } = require("./virtualWebContents.cjs");

const INVOKE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

function createRpcServer({ logger, windowManager, ipcMain, webContents, getStateSnapshot } = {}) {
  /** @type {Set<object>} */
  const connections = new Set();
  /** @type {WeakMap<object, any>} */
  const socketByConnection = new WeakMap();

  function sendJson(connection, message) {
    const socket = socketByConnection.get(connection);
    if (!socket || socket.readyState !== 1 || connection.closed) return;
    let serialized;
    try {
      serialized = JSON.stringify(encode(message));
    } catch (error) {
      logger?.warn("serialize failed:", error?.message || error);
      return;
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_FRAME_BYTES) {
      const fallback = JSON.stringify({
        type: "rpc:result",
        id: message.id,
        ok: false,
        error: `Payload exceeded ${Math.floor(MAX_FRAME_BYTES / (1024 * 1024))} MiB transport limit.`,
      });
      socket.send(fallback);
      return;
    }
    try {
      socket.send(serialized);
    } catch (error) {
      logger?.warn("socket send failed:", error?.message || error);
    }
  }

  function createConnection({ socket, request, url, userAgent }) {
    const emitter = createEmitter();
    const ports = new Map();
    let closed = false;
    let sequence = 0;

    const connection = Object.assign(emitter, {
      id: crypto.randomUUID(),
      url,
      userAgent,
      request,
      webContents,
      get closed() {
        return closed;
      },
      get portCount() {
        return ports.size;
      },
      nextId() {
        sequence += 1;
        return `${connection.id}:${sequence}`;
      },
      send(channel, args, extra) {
        if (closed) return;
        sendJson(connection, {
          type: "rpc:event",
          channel,
          args: encode(Array.isArray(args) ? args : [args]),
          ...(extra?.portId ? { portId: extra.portId } : {}),
        });
      },
      sendRawMessage(message) {
        if (closed) return;
        sendJson(connection, message);
      },
      createPortPair(channelId) {
        const host = {
          sendPortMessage(id, message) {
            if (closed) return;
            sendJson(connection, { type: "port:message", channelId: id, message: encode(message) });
          },
          receivePortMessage() {
            // Browser -> server direction is handled by receivePortMessage below.
          },
          closePort(id) {
            const entry = ports.get(id);
            if (!entry) return;
            ports.delete(id);
            try {
              entry.port1?.close?.();
            } catch {
              // ignore
            }
            if (!closed) sendJson(connection, { type: "port:closed", channelId: id });
          },
        };
        const port1 = createMessageChannelPort("server", channelId, host);
        const port2 = createMessageChannelPort("client", channelId, host);
        ports.set(channelId, { port1, port2, host });
        return { port1, port2 };
      },
      receivePortMessage(channelId, message) {
        const entry = ports.get(channelId);
        if (!entry) return;
        try {
          entry.port2.dispatchMessage(message);
        } catch (error) {
          logger?.warn("port dispatch failed:", error?.message || error);
        }
      },
      closePort(channelId) {
        const entry = ports.get(channelId);
        entry?.host?.closePort?.(channelId);
      },
      close() {
        if (closed) return;
        closed = true;
        for (const channelId of [...ports.keys()]) {
          try {
            ports.get(channelId)?.host?.closePort?.(channelId);
          } catch {
            // ignore
          }
        }
        ports.clear();
        connections.delete(connection);
        webContents.removeConnection(connection);
        emitter.emit("closed");
      },
    });

    connections.add(connection);
    webContents.addConnection(connection);
    socketByConnection.set(connection, socket);
    return connection;
  }

  function attach({ socket, request, url, userAgent }) {
    const connection = createConnection({ socket, request, url, userAgent });

    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      let message;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      if (!message || typeof message !== "object") return;
      switch (message.type) {
        case "rpc:invoke":
          void dispatchInvoke(connection, message);
          break;
        case "rpc:send":
          dispatchSend(connection, message);
          break;
        case "port:message":
          connection.receivePortMessage(message.channelId, message.message);
          break;
        case "port:close":
          connection.closePort(message.channelId);
          break;
        case "storage:update":
          applyStorageUpdate(message);
          break;
        case "ping":
          connection.sendRawMessage({ type: "pong", at: Date.now() });
          break;
        default:
          break;
      }
    });
    socket.on("close", () => connection.close());
    socket.on("error", (error) => {
      logger?.warn(`websocket error:`, error?.message || error);
      connection.close();
    });

    connection.sendRawMessage({
      type: "hello",
      webContentsId: webContents.id,
      serverTime: Date.now(),
      version: 1,
    });
    return connection;
  }

  function createEvent(connection, kind) {
    return {
      kind,
      sender: webContents,
      frameId: 1,
      processId: 1,
      ports: [],
      reply: () => {
        logger?.warn("event.reply is not supported by the headless bridge");
      },
      returnValue: undefined,
      preventDefault: () => {},
      defaultPrevented: false,
      connectionId: connection?.id,
    };
  }

  async function dispatchInvoke(connection, message) {
    const { id, channel, args } = message;
    const requestId = String(id ?? connection.nextId());
    if (typeof channel !== "string" || channel.length === 0) {
      connection.sendRawMessage({
        type: "rpc:result",
        id: requestId,
        ok: false,
        error: "IPC channel is required",
      });
      return;
    }
    const handler = ipcMain._getHandler(channel);
    if (typeof handler !== "function") {
      connection.sendRawMessage({
        type: "rpc:result",
        id: requestId,
        ok: false,
        error: `No IPC handler registered for channel "${channel}"`,
      });
      return;
    }
    const event = createEvent(connection, "ipc-invoke");
    const payload = Array.isArray(args) ? args : [args];
    let timer = null;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => handler(event, ...payload)),
        new Promise((resolve) => {
          timer = setTimeout(
            () => resolve(Object.assign(new Error(`IPC handler "${channel}" timed out`), { __timeout: true })),
            INVOKE_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
      if (result instanceof Error && result.__timeout) throw result;
      connection.sendRawMessage({
        type: "rpc:result",
        id: requestId,
        ok: true,
        value: encode(result),
      });
    } catch (error) {
      connection.sendRawMessage({
        type: "rpc:result",
        id: requestId,
        ok: false,
        error: error?.message || String(error),
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function dispatchSend(connection, message) {
    const { channel, args } = message;
    if (typeof channel !== "string" || channel.length === 0) return;
    const event = createEvent(connection, "ipc-send");
    const payload = Array.isArray(args) ? args : [args];
    try {
      ipcMain._emit(channel, event, ...payload);
    } catch (error) {
      logger?.warn(`ipc send "${channel}" failed:`, error?.message || error);
    }
  }

  function broadcast(channel, ...args) {
    for (const connection of connections) connection.send(channel, args);
  }

  function broadcastRaw(message, exceptConnection) {
    for (const connection of connections) {
      if (connection === exceptConnection) continue;
      connection.sendRawMessage(message);
    }
  }

  function applyStorageUpdate(message) {
    const entries = message?.entries;
    if (!entries || typeof entries !== "object") return;
    // The store subscription broadcasts the change to every tab.
    getStateSnapshot?.()?.setItems?.(entries, { source: message.clientId || "browser" });
  }

  function closeAll() {
    for (const connection of [...connections]) connection.close();
    connections.clear();
  }

  return {
    attach,
    broadcast,
    broadcastRaw,
    applyStorageUpdate,
    closeAll,
    getConnectionCount: () => connections.size,
    getConnections: () => [...connections],
    getStateSnapshot,
  };
}

module.exports = { createRpcServer };
