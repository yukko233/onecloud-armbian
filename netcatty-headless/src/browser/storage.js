"use strict";

/**
 * localStorage <-> server synchronization.
 *
 * Writes made by Netcatty's React hooks are mirrored to the headless state
 * store so the External MCP server and remote tabs see the same vault. Changes
 * from other tabs are applied back with the adapter-changed event so open
 * components re-render.
 */
(function storageSync(global) {
  const clientApi = global.__netcattyHeadlessClient;
  if (!clientApi) return;
  const client = clientApi.getClient();
  const EVENT = "netcatty:local-storage-adapter-changed";

  function notify(key) {
    try {
      global.dispatchEvent(new CustomEvent(EVENT, { detail: { key } }));
    } catch {
      // ignore
    }
  }

  function applyRemote(entries) {
    for (const [key, value] of Object.entries(entries || {})) {
      try {
        if (value == null) {
          if (global.localStorage.getItem(key) != null) {
            global.localStorage.removeItem(key);
            notify(key);
          }
          continue;
        }
        const serialized = typeof value === "string" ? value : JSON.stringify(value);
        if (global.localStorage.getItem(key) !== serialized) {
          global.localStorage.setItem(key, serialized);
          notify(key);
        }
      } catch (error) {
        console.warn(`[headless] apply remote key "${key}" failed:`, error);
      }
    }
  }

  client.setStorageHandler(applyRemote);

  function pushKey(key) {
    try {
      const value = global.localStorage.getItem(key);
      client.sendStorageUpdate({ [key]: value });
    } catch (error) {
      console.warn("[headless] storage push failed:", error);
    }
  }

  const proto = global.Storage?.prototype;
  if (proto) {
    const originalSetItem = proto.setItem;
    const originalRemoveItem = proto.removeItem;
    proto.setItem = function patchedSetItem(key, value) {
      const result = originalSetItem.call(this, key, value);
      if (this === global.localStorage) pushKey(String(key));
      return result;
    };
    proto.removeItem = function patchedRemoveItem(key) {
      const result = originalRemoveItem.call(this, key);
      if (this === global.localStorage) pushKey(String(key));
      return result;
    };
    const originalClear = proto.clear;
    proto.clear = function patchedClear() {
      const keys = [];
      for (let i = 0; i < global.localStorage.length; i += 1) {
        const key = global.localStorage.key(i);
        if (key) keys.push(key);
      }
      const result = originalClear.call(this);
      if (this === global.localStorage) {
        for (const key of keys) client.sendStorageUpdate({ [key]: null });
      }
      return result;
    };
  }

  // Initial full sync: browser profile is the source of truth on load.
  try {
    const entries = {};
    for (let i = 0; i < global.localStorage.length; i += 1) {
      const key = global.localStorage.key(i);
      if (!key) continue;
      entries[key] = global.localStorage.getItem(key);
    }
    if (Object.keys(entries).length > 0) client.sendStorageUpdate(entries);
  } catch (error) {
    console.warn("[headless] initial storage sync failed:", error);
  }
})(typeof window !== "undefined" ? window : globalThis);
