"use strict";

/**
 * Cross-check: every ipcRenderer.invoke/on channel referenced by Netcatty's
 * preload and whether the headless registrar registers a handler for it.
 */
const fs = require("node:fs");
const path = require("node:path");

const netcattyDir = path.resolve(
  process.env.NETCATTY_DIR || path.join(__dirname, "..", "..", "..", "Netcatty"),
);
const headlessDir = path.resolve(__dirname, "..");

const preloadSources = [
  path.join(netcattyDir, "electron", "preload.cjs"),
  path.join(netcattyDir, "electron", "preload", "api.cjs"),
];

const channels = new Map();
for (const file of preloadSources) {
  const text = fs.readFileSync(file, "utf8");
  for (const match of text.matchAll(/ipcRenderer\.(invoke|send|on)\(\s*"([^"]+)"/g)) {
    const method = match[1];
    const channel = match[2];
    if (!channels.has(channel)) channels.set(channel, new Set());
    channels.get(channel).add(method);
  }
}

const registered = new Set();
for (const file of walk(path.join(netcattyDir, "electron"))) {
  if (!/\.(cjs|js)$/.test(file)) continue;
  const text = fs.readFileSync(file, "utf8");
  for (const match of text.matchAll(/ipcMain\.(?:handle|on)\(\s*"([^"]+)"/g)) {
    registered.add(match[1]);
  }
  // Array-form registrations, e.g. `["netcatty:sftp:list", listSftp]`.
  for (const match of text.matchAll(/\["(netcatty:[^"]+)"/g)) {
    registered.add(match[1]);
  }
}
// Headless stubs cover desktop-only channels (plugins, tray, auto-update…).
const noopPath = path.join(headlessDir, "src", "server", "noopHandlers.cjs");
if (fs.existsSync(noopPath)) {
  const noop = fs.readFileSync(noopPath, "utf8");
  for (const match of noop.matchAll(/"(netcatty:[^"]+)"/g)) {
    registered.add(match[1]);
  }
}

const missingInvoke = [];
const missingSend = [];
for (const [channel, methods] of [...channels].sort()) {
  if (registered.has(channel)) continue;
  if (methods.has("invoke")) missingInvoke.push(channel);
  else missingSend.push(channel);
}

console.log(`preload channels: ${channels.size}, registered: ${registered.size}`);
console.log(`\nmissing invoke (${missingInvoke.length}):`);
for (const channel of missingInvoke) console.log("  -", channel);
console.log(`\nmissing send/on (${missingSend.length}):`);
for (const channel of missingSend) console.log("  -", channel);

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}
