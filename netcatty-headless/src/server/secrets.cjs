"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function base64UrlEncode(buffer) {
  return Buffer.from(buffer).toString("base64url");
}

function timingSafeEqualString(a, b) {
  const left = Buffer.from(String(a), "utf8");
  const right = Buffer.from(String(b), "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function randomPassword(length = 20) {
  const alphabet = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

/**
 * Password handling for the headless Web UI.
 *
 * Precedence:
 *   1. NETCATTY_HEADLESS_PASSWORD (explicit environment override)
 *   2. persisted password file (generated on first boot, printed to the log)
 */
function createSecretsManager({ config, logger }) {
  let password = null;
  let generated = false;
  let source = "none";

  function readPasswordFile() {
    try {
      const raw = fs.readFileSync(config.passwordFile, "utf8").trim();
      return raw.length > 0 ? raw : null;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        logger?.warn("cannot read password file:", error?.message || error);
      }
      return null;
    }
  }

  function writePasswordFile(value) {
    try {
      fs.mkdirSync(path.dirname(config.passwordFile), { recursive: true });
      fs.writeFileSync(config.passwordFile, `${value}\n`, { mode: 0o600 });
      try {
        fs.chmodSync(config.passwordFile, 0o600);
      } catch {
        // best effort on odd filesystems
      }
      return true;
    } catch (error) {
      logger?.error("cannot write password file:", error?.message || error);
      return false;
    }
  }

  function load({ allowGenerate = true } = {}) {
    if (config.authDisabled) {
      password = null;
      source = "disabled";
      return { password: null, generated: false, source };
    }
    if (config.password) {
      password = config.password;
      source = "env";
      return { password, generated: false, source };
    }
    const persisted = readPasswordFile();
    if (persisted) {
      password = persisted;
      source = "file";
      return { password, generated: false, source };
    }
    if (!allowGenerate) {
      source = "missing";
      return { password: null, generated: false, source };
    }
    password = randomPassword();
    generated = true;
    source = "generated";
    writePasswordFile(password);
    return { password, generated, source };
  }

  function verify(candidate) {
    if (!password) return true;
    if (typeof candidate !== "string") return false;
    return timingSafeEqualString(candidate, password);
  }

  function setPassword(next) {
    if (typeof next !== "string" || next.length < 8) {
      return { ok: false, error: "Password must contain at least 8 characters." };
    }
    password = next;
    generated = false;
    source = "file";
    const saved = writePasswordFile(next);
    return saved ? { ok: true } : { ok: false, error: "Cannot persist password file." };
  }

  return {
    load,
    verify,
    setPassword,
    isAuthDisabled: () => config.authDisabled,
    hasPassword: () => Boolean(password),
    getSource: () => source,
    wasGenerated: () => generated,
    getPasswordFilePath: () => config.passwordFile,
  };
}

/**
 * AES-256-GCM safeStorage shim.
 *
 * Credential values are stored as `enc:v1:<base64>`. credentialBridge.cjs
 * validates those blobs against Electron's v10/v11/DPAPI headers, so the shim
 * must prefix plaintext with `v11` before encryption.
 */
function createSafeStorage({ dataDir, logger }) {
  const keyFile = path.join(dataDir, "safe-storage.key");
  let key = null;

  function loadKey() {
    if (key) return key;
    try {
      const raw = fs.readFileSync(keyFile);
      if (raw.length === 32) {
        key = raw;
        return key;
      }
    } catch (error) {
      if (error?.code !== "ENOENT") logger?.warn("safeStorage key read failed:", error?.message || error);
    }
    key = crypto.randomBytes(32);
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(keyFile, key, { mode: 0o600 });
    } catch (error) {
      logger?.error("safeStorage key write failed:", error?.message || error);
    }
    return key;
  }

  function isEncryptionAvailable() {
    return true;
  }

  function encryptString(plainText) {
    const value = String(plainText ?? "");
    const plain = Buffer.concat([Buffer.from("v11", "utf8"), Buffer.from(value, "utf8")]);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", loadKey(), iv);
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, encrypted]);
  }

  function decryptString(encrypted) {
    const raw = Buffer.from(encrypted || []);
    if (raw.length < 29) throw new Error("safeStorage: ciphertext too short");
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const body = raw.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", loadKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(body), decipher.final()]);
    if (plain.subarray(0, 3).toString("utf8") === "v11") {
      return plain.subarray(3).toString("utf8");
    }
    return plain.toString("utf8");
  }

  return { isEncryptionAvailable, encryptString, decryptString };
}

function createSessionStore({ ttlMs }) {
  const sessions = new Map();

  function sweep() {
    const now = Date.now();
    for (const [token, entry] of sessions) {
      if (entry.expiresAt <= now) sessions.delete(token);
    }
  }

  function issue(meta = {}) {
    const token = base64UrlEncode(crypto.randomBytes(32));
    sessions.set(token, {
      createdAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
      meta,
    });
    return token;
  }

  function verify(token) {
    if (!token) return null;
    const entry = sessions.get(token);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      sessions.delete(token);
      return null;
    }
    return entry;
  }

  function revoke(token) {
    return sessions.delete(token);
  }

  const timer = setInterval(sweep, Math.min(ttlMs, 60 * 60 * 1000));
  timer.unref?.();

  return {
    issue,
    verify,
    revoke,
    cleanup() {
      clearInterval(timer);
      sessions.clear();
    },
  };
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== "string" || header.length === 0) return out;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) out[name] = safeDecode(value);
  }
  return out;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

module.exports = {
  createSecretsManager,
  createSafeStorage,
  createSessionStore,
  parseCookies,
  timingSafeEqualString,
  randomPassword,
};
