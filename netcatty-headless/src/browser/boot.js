"use strict";

/**
 * Page bootstrap. Runs synchronously before the app bundle parses.
 *
 * 1. Mirrors server-side localStorage into this browser before React reads it.
 * 2. Patches window.open for Settings/Editor hash routes (single-page tabs).
 * 3. Rewrites Remote Desktop WebSocket URLs through the headless proxy.
 */
(function bootstrapPage(global) {
  const boot = global.__NETCATTY_HEADLESS__ || {};
  const pageOrigin = global.location?.origin || "";
  const isTrustedOrigin = (origin) => typeof origin === "string" && origin === pageOrigin && pageOrigin !== "null";

  global.__NETCATTY_HEADLESS_RUNTIME__ = {
    ...boot,
    pageOrigin,
    authDisabled: boot.authDisabled === true,
  };

  // 1) Synchronous localStorage hydration. The main bundle is a deferred ES
  // module, so this runs first.
  try {
    const request = new XMLHttpRequest();
    request.open("GET", "/api/bootstrap", false);
    request.setRequestHeader("Accept", "application/json");
    request.send(null);
    if (request.status === 200) {
      const payload = JSON.parse(request.responseText || "{}");
      const state = payload?.state || payload?.localStorage || {};
      seedLocalStorage(state);
      global.__NETCATTY_BOOTSTRAP__ = payload;
    }
  } catch (error) {
    console.warn("[headless] bootstrap state fetch failed:", error);
  }

  // 2) Settings window -> in-app hash route. The renderer already routes
  // `#/settings` to SettingsPage, so this keeps feature parity without extra
  // native windows.
  const nativeOpen = global.open?.bind(global);
  global.open = function headlessOpen(url, target, features) {
    const value = String(url || "");
    if (value === "#/settings" || value.startsWith("#/settings")) {
      global.location.hash = value;
      return null;
    }
    if (value.startsWith("app://netcatty")) {
      global.location.hash = value.replace(/^app:\/\/netcatty\/?/, "");
      return null;
    }
    return nativeOpen ? nativeOpen(url, target, features) : null;
  };

  // 3) Remote Desktop (VNC/RDP) URLs are bound to 127.0.0.1 by the main
  // process. Rewrite them to the same-origin proxy.
  const NativeWebSocket = global.WebSocket;
  if (typeof NativeWebSocket === "function") {
    global.WebSocket = new Proxy(NativeWebSocket, {
      construct(target, args) {
        const [url, protocols] = args;
        const rewritten = rewriteRemoteDesktopUrl(url);
        return protocols === undefined
          ? new target(rewritten)
          : new target(rewritten, protocols);
      },
    });
  }

  function rewriteRemoteDesktopUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl), global.location.href);
      const isLoopback = ["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname);
      if (!isLoopback) return rawUrl;
      if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return rawUrl;
      const params = new URLSearchParams(parsed.searchParams);
      const port = parsed.port || (parsed.protocol === "wss:" ? "443" : "80");
      const search = params.toString();
      const proxyProtocol = global.location.protocol === "https:" ? "wss:" : "ws:";
      return `${proxyProtocol}//${global.location.host}/ws/rd?port=${encodeURIComponent(
        port,
      )}&path=${encodeURIComponent(parsed.pathname)}&query=${encodeURIComponent(search)}`;
    } catch {
      return rawUrl;
    }
  }

  function seedLocalStorage(state) {
    if (!state || typeof state !== "object") return;
    try {
      if (global.localStorage.length === 0) {
        for (const [key, value] of Object.entries(state)) {
          if (typeof value === "string") global.localStorage.setItem(key, value);
        }
        return;
      }
      // localStorage is authoritative for this browser profile, but keys the
      // server knows about and the browser does not are imported too.
      for (const [key, value] of Object.entries(state)) {
        if (typeof value !== "string") continue;
        if (global.localStorage.getItem(key) == null) global.localStorage.setItem(key, value);
      }
    } catch (error) {
      console.warn("[headless] localStorage seed failed:", error);
    }
  }

  void isTrustedOrigin;
})(typeof window !== "undefined" ? window : globalThis);
