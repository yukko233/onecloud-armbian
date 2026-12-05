#!/usr/bin/env node
"use strict";

/**
 * Headless MCP stdio launcher.
 *
 * Mirrors Netcatty's electron/mcp/netcatty-external-mcp-server.cjs: reads the
 * discovery file written by the headless server, exports the connection
 * environment, and loads the stdio MCP server so Claude Code / Codex / Grok
 * can talk to the same Netcatty instance over stdio.
 *
 * Usage:
 *   /opt/netcatty/headless/mcp-stdio
 */

const fs = require("node:fs");
const path = require("node:path");

function resolveDiscoveryPath() {
  const dataDir =
    process.env.NETCATTY_HEADLESS_DATA_DIR || "/var/lib/netcatty";
  const candidates = [
    process.env.NETCATTY_EXTERNAL_MCP_DISCOVERY_FILE,
    path.join(dataDir, "external-mcp", "discovery.json"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function main() {
  const discoveryPath = resolveDiscoveryPath();
  if (!discoveryPath) {
    process.stderr.write(
      "[netcatty-mcp-stdio] External MCP discovery file not found. " +
        "Enable External MCP in the Web UI (Settings -> AI -> External MCP) and keep the service running.\n",
    );
    process.exit(1);
  }

  let discovery;
  try {
    discovery = JSON.parse(fs.readFileSync(discoveryPath, "utf8"));
  } catch (error) {
    process.stderr.write(`[netcatty-mcp-stdio] Failed to read discovery: ${error?.message || error}\n`);
    process.exit(1);
  }

  process.env.NETCATTY_EXTERNAL_MCP_DISCOVERY_FILE = discoveryPath;
  process.env.NETCATTY_MCP_PORT = String(discovery.port);
  process.env.NETCATTY_MCP_TOKEN = discovery.token;
  process.env.NETCATTY_MCP_CHAT_SESSION_ID = discovery.chatSessionId || "__external_mcp__";
  process.env.NETCATTY_MCP_PERMISSION_MODE = discovery.permissionMode || "confirm";

  const netcattyDir = process.env.NETCATTY_DIR || "/opt/netcatty";
  const serverPath = path.join(netcattyDir, "electron", "mcp", "netcatty-mcp-server.cjs");
  if (!fs.existsSync(serverPath)) {
    process.stderr.write(`[netcatty-mcp-stdio] MCP server not found at ${serverPath}\n`);
    process.exit(1);
  }
  require(serverPath);
}

main();
