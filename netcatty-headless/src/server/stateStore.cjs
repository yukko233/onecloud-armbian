"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_STATE = Object.freeze({
  version: 1,
  localStorage: {},
  preferences: {},
  updatedAt: null,
});

/**
 * Durable JSON store for browser localStorage + server preferences.
 *
 * Netcatty keeps the vault, hosts, keys and settings in the renderer's
 * localStorage. A headless box must own that state so the MCP endpoint and the
 * Web UI see the same data even when no browser tab is open.
 */
function createStateStore({ filePath, logger } = {}) {
  const resolvedPath = path.resolve(filePath || path.join(process.cwd(), "state.json"));
  let state = { ...DEFAULT_STATE, localStorage: {}, preferences: {} };
  let writeTimer = null;
  let writing = false;
  let dirty = false;
  const listeners = new Set();

  function load() {
    try {
      const raw = fs.readFileSync(resolvedPath, "utf8");
      const parsed = JSON.parse(raw);
      state = {
        version: 1,
        localStorage: isRecord(parsed?.localStorage) ? { ...parsed.localStorage } : {},
        preferences: isRecord(parsed?.preferences) ? { ...parsed.preferences } : {},
        updatedAt: typeof parsed?.updatedAt === "string" ? parsed.updatedAt : null,
      };
    } catch (error) {
      if (error?.code !== "ENOENT") {
        logger?.warn("state store load failed, starting empty:", error?.message || error);
      }
    }
    return state;
  }

  function snapshot() {
    return {
      version: state.version,
      localStorage: { ...state.localStorage },
      preferences: { ...state.preferences },
      updatedAt: state.updatedAt,
    };
  }

  function getItem(key) {
    return Object.prototype.hasOwnProperty.call(state.localStorage, key)
      ? state.localStorage[key]
      : null;
  }

  function setItems(entries, { source = "unknown" } = {}) {
    if (!isRecord(entries)) return { changed: [] };
    const changed = [];
    for (const [key, value] of Object.entries(entries)) {
      if (typeof key !== "string" || key.length === 0) continue;
      if (value == null) {
        if (Object.prototype.hasOwnProperty.call(state.localStorage, key)) {
          delete state.localStorage[key];
          changed.push(key);
        }
        continue;
      }
      const serialized = typeof value === "string" ? value : String(value);
      if (state.localStorage[key] !== serialized) {
        state.localStorage[key] = serialized;
        changed.push(key);
      }
    }
    if (changed.length > 0) {
      state.updatedAt = new Date().toISOString();
      scheduleWrite();
      for (const listener of listeners) {
        try {
          listener({ type: "storage-changed", keys: changed, source });
        } catch (error) {
          logger?.warn("state listener failed:", error?.message || error);
        }
      }
    }
    return { changed };
  }

  function setPreferences(entries) {
    if (!isRecord(entries)) return;
    let changed = false;
    for (const [key, value] of Object.entries(entries)) {
      if (state.preferences[key] !== value) {
        state.preferences[key] = value;
        changed = true;
      }
    }
    if (changed) {
      state.updatedAt = new Date().toISOString();
      scheduleWrite();
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function scheduleWrite() {
    if (writeTimer) return;
    dirty = true;
    writeTimer = setTimeout(() => {
      writeTimer = null;
      void flush();
    }, 120);
    writeTimer.unref?.();
  }

  async function flush() {
    if (writing) return;
    writing = true;
    dirty = false;
    const payload = JSON.stringify(snapshot(), null, 2);
    const tempPath = `${resolvedPath}.tmp`;
    try {
      await fs.promises.mkdir(path.dirname(resolvedPath), { recursive: true });
      await fs.promises.writeFile(tempPath, payload, { mode: 0o600 });
      await fs.promises.rename(tempPath, resolvedPath);
    } catch (error) {
      dirty = true;
      logger?.error("state store write failed:", error?.message || error);
    } finally {
      writing = false;
      if (dirty) scheduleWrite();
    }
  }

  function close() {
    if (writeTimer) {
      clearTimeout(writeTimer);
      writeTimer = null;
    }
    return flush();
  }

  return {
    filePath: resolvedPath,
    load,
    snapshot,
    getItem,
    setItems,
    setPreferences,
    subscribe,
    flush,
    close,
  };
}

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

module.exports = { createStateStore };
