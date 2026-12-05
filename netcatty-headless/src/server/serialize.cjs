"use strict";

/**
 * Serialization for the WebSocket bridge.
 *
 * Values already crossed Electron's structured clone, so JSON-compatible data
 * is enough. Binary payloads are tagged as base64 because terminal and SFTP
 * bridges emit Buffers.
 */
function encode(value, depth = 0) {
  if (depth > 12) return null;
  if (value === undefined || value === null) return value;
  const type = typeof value;
  if (type === "string" || type === "number" || type === "boolean") {
    return type === "number" && !Number.isFinite(value) ? null : value;
  }
  if (type === "bigint") return { $type: "bigint", value: value.toString() };
  if (type === "function" || type === "symbol") return undefined;
  if (Buffer.isBuffer(value)) {
    return { $type: "buffer", base64: value.toString("base64") };
  }
  if (value instanceof Uint8Array) {
    return { $type: "buffer", base64: Buffer.from(value).toString("base64") };
  }
  if (value instanceof ArrayBuffer) {
    return { $type: "buffer", base64: Buffer.from(new Uint8Array(value)).toString("base64") };
  }
  if (value instanceof Date) return { $type: "date", value: value.toISOString() };
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const encoded = encode(value[i], depth + 1);
      out[i] = encoded === undefined ? null : encoded;
    }
    return out;
  }
  if (value instanceof Error) {
    return { $type: "error", name: value.name, message: value.message };
  }
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    const encoded = encode(entry, depth + 1);
    if (encoded !== undefined) out[key] = encoded;
  }
  return out;
}

module.exports = { encode };
