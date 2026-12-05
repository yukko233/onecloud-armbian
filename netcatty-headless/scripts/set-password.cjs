#!/usr/bin/env node
"use strict";

/**
 * Rotate or inspect the headless Web UI password.
 *
 * Usage:
 *   node scripts/set-password.cjs            # generate a new random password
 *   node scripts/set-password.cjs <password> # set an explicit password
 */

const path = require("node:path");
const crypto = require("node:crypto");

function resolveDataDir() {
  return path.resolve(
    process.env.NETCATTY_HEADLESS_DATA_DIR ||
      process.env.NETCATTY_DATA_DIR ||
      "/var/lib/netcatty",
  );
}

function main() {
  const dataDir = resolveDataDir();
  const file = path.join(dataDir, "web-password");
  const explicit = process.argv[2];
  const password =
    explicit && explicit.length >= 8
      ? explicit
      : Array.from(crypto.randomBytes(20))
          .map((byte) => "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"[byte % 57])
          .join("");
  if (explicit && explicit.length < 8) {
    console.error("Password must contain at least 8 characters.");
    process.exit(2);
  }
  require("node:fs").mkdirSync(dataDir, { recursive: true });
  require("node:fs").writeFileSync(file, `${password}\n`, { mode: 0o600 });
  try {
    require("node:fs").chmodSync(file, 0o600);
  } catch {
    // best effort
  }
  console.log(`Web UI password written to ${file}`);
  console.log(`Password: ${password}`);
}

main();
