#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

/**
 * Route `require("electron")` to the headless shim before any bridge loads.
 *
 * The Electron npm package exports the path to a binary and downloads it on
 * first access. A server box must never touch that path, and the bridges'
 * lazy `require("electron")` calls must resolve to the shim instead.
 */
const electronRequireHook = (() => {
  const originalLoad = Module._load;
  Module._load = function headlessElectronLoad(request, parent, isMain) {
    if (request === "electron" || request === "node:electron") {
      const shim = globalThis.__NETCATTY_ELECTRON_SHIM__;
      if (shim) return shim;
      throw new Error("Netcatty headless electron shim is not ready");
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return () => {
    Module._load = originalLoad;
  };
})();

const { loadConfig } = require("./config.cjs");
const { createLogger } = require("./logger.cjs");
const { createStateStore } = require("./stateStore.cjs");
const { createSecretsManager, createSessionStore } = require("./secrets.cjs");
const { createIpcMainShim } = require("./netcattyHeadless.cjs");
const { createHeadlessBridgeRegistrar } = require("./netcattyHeadless.cjs");
const { createWindowManagerShim } = require("./windowManagerShim.cjs");
const { createElectronShim } = require("./electronShim.cjs");
const { createSharedWebContents } = require("./virtualWebContents.cjs");
const { createRpcServer } = require("./rpcServer.cjs");
const { createWebServer } = require("./webServer.cjs");
const { registerNoopHandlers } = require("./noopHandlers.cjs");

async function main() {
  const config = loadConfig(process.env);
  const logger = createLogger({ logDir: config.logDir, name: "netcatty-headless" });
  logger.info("starting netcatty-headless", {
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    layoutDir: config.layoutDir,
  });

  const netcattyDir = resolveNetcattyDir(config, logger);
  if (!netcattyDir) {
    logger.error(
      "Netcatty renderer build not found. Set NETCATTY_DIR to a built Netcatty checkout or run the stage packaging script.",
    );
    process.exitCode = 1;
    return;
  }
  logger.info("using Netcatty runtime at", netcattyDir);

  const stateStore = createStateStore({ filePath: config.stateFile, logger });
  stateStore.load();
  seedFirstBootState(stateStore, config, logger);

  const secrets = createSecretsManager({ config, logger });
  const loaded = secrets.load();
  if (loaded.generated) {
    logger.warn("================================================================");
    logger.warn("Generated a first-boot Web UI password:");
    logger.warn(`    ${loaded.password}`);
    logger.warn(`Stored in ${secrets.getPasswordFilePath()}`);
    logger.warn("Change it from Settings or run: netcatty-headless-passwd");
    logger.warn("================================================================");
  } else if (loaded.source === "file") {
    logger.info(`Web UI password loaded from ${secrets.getPasswordFilePath()}`);
  } else if (loaded.source === "env") {
    logger.info("Web UI password provided by NETCATTY_HEADLESS_PASSWORD");
  } else if (loaded.source === "disabled") {
    logger.warn("Web UI authentication is DISABLED (NETCATTY_HEADLESS_AUTH_DISABLED=1)");
  }

  const sessionStore = createSessionStore({ ttlMs: config.sessionTtlMs });

  const ipcMain = createIpcMainShim({ logger });
  const windowManager = createWindowManagerShim({ logger });
  // Shared webContents must be created before the Electron shim so
  // `webContents.fromId(id)` resolves for local PTY sessions.
  const webContents = createSharedWebContents({
    url: "http://localhost/",
    userAgent: "Netcatty-Headless",
  });
  const webContentsRegistry = new Map([[webContents.id, webContents]]);
  const electronModule = createElectronShim({
    config,
    layoutDir: config.layoutDir,
    netcattyDir,
    logger,
    stateStore,
    bridgeState: { ipcMain, webContentsRegistry },
  });
  if (!electronModule.systemPreferences) {
    electronModule.systemPreferences = {
      getAccentColor: () => "0078d7",
      isDarkMode: () => false,
    };
  }
  globalThis.__NETCATTY_ELECTRON_SHIM__ = electronModule;
  electronModule._internal.markAppReady();

  // Desktop-only renderer calls get safe defaults so the UI never throws on a
  // missing handler (plugins, auto-update, tray, editor windows).
  registerNoopHandlers(ipcMain, { logger });

  windowManager.createWindowForConnection(webContents, {
    route: "main",
    title: "Netcatty",
  });

  const registrar = createHeadlessBridgeRegistrar({
    netcattyDir,
    electronModule,
    windowManager,
    ipcMain,
    connectionRegistry: null,
    logger,
  });
  const bridgeState = await registrar.initialize(config);

  // Expose the AI bridge for the MCP status API. This is server-local only.
  let aiBridge = null;
  try {
    aiBridge = require(path.join(netcattyDir, "electron/bridges/aiBridge.cjs"));
    globalThis.__netcattyAiBridge = aiBridge;
  } catch (error) {
    logger.warn("AI bridge is unavailable:", error?.message || error);
  }

  const rpcServer = createRpcServer({
    logger,
    windowManager,
    ipcMain,
    webContents,
    getStateSnapshot: () => stateStore,
  });

  // Mirror changes from one tab (or the server) into every other open tab.
  stateStore.subscribe((event) => {
    const entries = {};
    for (const key of event.keys || []) entries[key] = stateStore.getItem(key);
    rpcServer.broadcastRaw({ type: "storage:changed", entries, source: event.source });
  });

  const webServer = createWebServer({
    config,
    logger,
    secrets,
    sessions: sessionStore,
    stateStore,
    rpcServer,
    netcattyDir,
    publicDir: config.publicDir,
  });

  const address = await webServer.listen();
  logger.info(`Web UI listening on http://${address.host}:${address.port}`);

  if (aiBridge) {
    await applyMcpConfiguration({
      aiBridge,
      stateStore,
      config,
      logger,
    });
  }

  // Keep MCP config in sync when the Web UI changes settings.
  stateStore.subscribe((event) => {
    if (!aiBridge) return;
    if (!event.keys?.some?.((key) => String(key).startsWith("netcatty_ai_external_mcp"))) return;
    void applyMcpConfiguration({ aiBridge, stateStore, config, logger });
  });

  const shutdown = async (signal) => {
    logger.info(`received ${signal}, shutting down`);
    electronRequireHook();
    try {
      aiBridge?.cleanup?.();
    } catch (error) {
      logger.warn("AI bridge cleanup failed:", error?.message || error);
    }
    try {
      await stateStore.close();
    } catch {
      // ignore
    }
    sessionStore.cleanup();
    await webServer.close();
    logger.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    logger.error("unhandled rejection:", reason?.message || reason);
  });
  process.on("uncaughtException", (error) => {
    logger.error("uncaught exception:", error?.stack || error?.message || error);
  });

  void bridgeState;
  void loaded;
}

function resolveNetcattyDir(config, logger) {
  const candidates = [];
  if (process.env.NETCATTY_DIR) candidates.push(path.resolve(process.env.NETCATTY_DIR));
  candidates.push(path.resolve(config.layoutDir, "netcatty"));
  candidates.push(path.resolve(config.layoutDir, "..", "Netcatty"));
  candidates.push(path.resolve(config.layoutDir));
  candidates.push("/opt/netcatty");
  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "dist", "index.html")) &&
      fs.existsSync(path.join(candidate, "electron", "preload.cjs")) &&
      fs.existsSync(path.join(candidate, "node_modules"))
    ) {
      return candidate;
    }
  }
  logger?.error?.("searched for Netcatty runtime:", candidates.join(", "));
  return null;
}

function seedFirstBootState(stateStore, config, logger) {
  const defaults = {
    // Web UI niceties for a headless box.
    netcatty_restore_previous_session_v1: "false",
    netcatty_startup_landing_v1: JSON.stringify("vault"),
    netcatty_session_logs_enabled_v1: "true",
    netcatty_show_tray_icon_v1: "false",
    netcatty_close_to_tray_v1: "false",
    netcatty_auto_update_enabled_v1: "false",
    netcatty_show_host_tree_sidebar_v1: "true",
    // External MCP defaults come from the service environment on first boot.
    netcatty_ai_external_mcp_enabled_v1: JSON.stringify(Boolean(config.externalMcp.enabled)),
    netcatty_ai_external_mcp_http_enabled_v1: JSON.stringify(Boolean(config.externalMcp.enabled)),
    netcatty_ai_external_mcp_http_port_v1: String(config.externalMcp.port),
    netcatty_ai_external_mcp_http_allow_custom_bind_v1: JSON.stringify(
      Boolean(config.externalMcp.allowCustomBind),
    ),
    netcatty_ai_external_mcp_http_listen_address_v1: JSON.stringify(config.externalMcp.listenAddress),
    netcatty_ai_external_mcp_http_client_host_v1: JSON.stringify(config.externalMcp.clientHost),
  };
  const snapshot = stateStore.snapshot().localStorage;
  const missing = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (!Object.prototype.hasOwnProperty.call(snapshot, key)) missing[key] = value;
  }
  if (Object.keys(missing).length > 0) {
    stateStore.setItems(missing, { source: "first-boot" });
    logger.info(`seeded ${Object.keys(missing).length} first-boot settings`);
  }
}

async function applyMcpConfiguration({ aiBridge, stateStore, config, logger }) {
  const controller = aiBridge.getExternalMcpController?.();
  if (!controller) return;
  const read = (key, fallback = null) => {
    const raw = stateStore.getItem(key);
    if (raw == null) return fallback;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  };
  const enabled = Boolean(read("netcatty_ai_external_mcp_enabled_v1", config.externalMcp.enabled));
  const httpEnabled = Boolean(
    read("netcatty_ai_external_mcp_http_enabled_v1", config.externalMcp.enabled),
  );
  const httpPort = Number(read("netcatty_ai_external_mcp_http_port_v1", config.externalMcp.port));
  const allowCustomBind = Boolean(
    read("netcatty_ai_external_mcp_http_allow_custom_bind_v1", config.externalMcp.allowCustomBind),
  );
  const listenAddress = String(
    read("netcatty_ai_external_mcp_http_listen_address_v1", config.externalMcp.listenAddress),
  );
  const clientHost = String(
    read("netcatty_ai_external_mcp_http_client_host_v1", config.externalMcp.clientHost),
  );
  try {
    controller.setConfig({
      mode: "persistent",
      httpEnabled,
      httpPort,
      httpAllowCustomBind: allowCustomBind,
      httpListenAddress: listenAddress,
      httpClientHost: clientHost,
    });
    const status = await controller.setEnabled(enabled);
    if (enabled) {
      logger.info("external MCP enabled", {
        port: status?.http?.port,
        url: status?.http?.url,
        listen: status?.http?.listenAddress,
      });
    } else {
      logger.info("external MCP disabled");
    }
  } catch (error) {
    logger.warn("external MCP configuration failed:", error?.message || error);
  }
}

main().catch((error) => {
  console.error("[netcatty-headless] fatal:", error);
  process.exit(1);
});
