"use strict";

const fs = require("node:fs");
const path = require("node:path");

function createLogger({ logDir, name = "server", echo = true } = {}) {
  let stream = null;
  let filePath = null;

  if (logDir) {
    try {
      fs.mkdirSync(logDir, { recursive: true });
      filePath = path.join(logDir, `${name}.log`);
      stream = fs.createWriteStream(filePath, { flags: "a" });
    } catch (error) {
      if (echo) console.error("[logger] cannot open log file:", error?.message || error);
    }
  }

  function write(level, args) {
    const line = `${new Date().toISOString()} [${level}] ${args
      .map((value) => (typeof value === "string" ? value : safeStringify(value)))
      .join(" ")}`;
    if (echo) {
      if (level === "error") console.error(line);
      else if (level === "warn") console.warn(line);
      else console.log(line);
    }
    try {
      stream?.write(`${line}\n`);
    } catch {
      // Logging must never throw.
    }
  }

  return {
    filePath,
    info: (...args) => write("info", args),
    warn: (...args) => write("warn", args),
    error: (...args) => write("error", args),
    child(scope) {
      return {
        info: (...args) => write("info", [`[${scope}]`, ...args]),
        warn: (...args) => write("warn", [`[${scope}]`, ...args]),
        error: (...args) => write("error", [`[${scope}]`, ...args]),
      };
    },
    close() {
      try {
        stream?.end();
      } catch {
        // ignore
      }
    },
  };
}

function safeStringify(value) {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

module.exports = { createLogger };
