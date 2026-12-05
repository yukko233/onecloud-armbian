"use strict";

const path = require("node:path");
const os = require("node:os");

function parseBoolean(value, fallback) {
  if (value == null || value === "") return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

function parsePort(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return fallback;
  return parsed;
}

function resolveDataDir(env) {
  return path.resolve(
    env.NETCATTY_HEADLESS_DATA_DIR
      || env.NETCATTY_DATA_DIR
      || path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "netcatty-headless"),
  );
}

function resolveLayoutDir(env) {
  if (env.NETCATTY_LAYOUT_DIR) return path.resolve(env.NETCATTY_LAYOUT_DIR);
  return path.resolve(__dirname, "..", "..");
}

function loadConfig(env = process.env) {
  const dataDir = resolveDataDir(env);
  const layoutDir = resolveLayoutDir(env);
  return {
    host: env.NETCATTY_HEADLESS_HOST || "0.0.0.0",
    port: parsePort(env.NETCATTY_HEADLESS_PORT, 8080),
    dataDir,
    layoutDir,
    publicDir: path.resolve(env.NETCATTY_HEADLESS_PUBLIC_DIR || path.join(layoutDir, "dist", "public")),
    stateFile: path.resolve(env.NETCATTY_HEADLESS_STATE_FILE || path.join(dataDir, "state.json")),
    logDir: path.resolve(env.NETCATTY_HEADLESS_LOG_DIR || path.join(dataDir, "logs")),
    authDisabled: parseBoolean(env.NETCATTY_HEADLESS_AUTH_DISABLED, false),
    password: env.NETCATTY_HEADLESS_PASSWORD || "",
    passwordFile: path.resolve(
      env.NETCATTY_HEADLESS_PASSWORD_FILE || path.join(dataDir, "web-password"),
    ),
    sessionTtlMs: Math.max(
      15 * 60 * 1000,
      Number.parseInt(env.NETCATTY_HEADLESS_SESSION_TTL_MS || "", 10) || 30 * 24 * 60 * 60 * 1000,
    ),
    trustProxy: parseBoolean(env.NETCATTY_HEADLESS_TRUST_PROXY, false),
    seedAiBridge: parseBoolean(env.NETCATTY_HEADLESS_SEED_AI, true),
    externalMcp: {
      enabled: parseBoolean(env.NETCATTY_EXTERNAL_MCP, false),
      port: parsePort(env.NETCATTY_EXTERNAL_MCP_PORT, 47391),
      allowCustomBind: parseBoolean(env.NETCATTY_EXTERNAL_MCP_ALLOW_CUSTOM_BIND, true),
      listenAddress: env.NETCATTY_EXTERNAL_MCP_LISTEN_ADDRESS || "0.0.0.0",
      clientHost: env.NETCATTY_EXTERNAL_MCP_CLIENT_HOST || "",
    },
  };
}

module.exports = { loadConfig, parseBoolean, parsePort };
