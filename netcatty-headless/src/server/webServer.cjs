"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");
const { WebSocketServer } = require("ws");
const { parseCookies } = require("./secrets.cjs");

const SESSION_COOKIE = "netcatty_session";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".map", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
  [".ttf", "font/ttf"],
  [".eot", "application/vnd.ms-fontobject"],
  [".wasm", "application/wasm"],
  [".wav", "audio/wav"],
  [".mp3", "audio/mpeg"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".txt", "text/plain; charset=utf-8"],
]);

function createWebServer({
  config,
  logger,
  secrets,
  sessions,
  stateStore,
  rpcServer,
  netcattyDir,
  publicDir,
  onPasswordChanged,
}) {
  const distDir = path.join(netcattyDir, "dist");
  const extraPublicDir = path.resolve(publicDir || path.join(__dirname, "..", "..", "dist", "public"));
  const server = http.createServer((req, res) => {
    handleRequest({
      config,
      logger,
      secrets,
      sessions,
      stateStore,
      req,
      res,
      distDir,
      extraPublicDir,
    }).catch((error) => {
      logger?.error(`request failed: ${req.method} ${req.url}:`, error?.message || error);
      if (!res.headersSent) sendText(res, 500, "Internal Server Error");
      else res.end();
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/rpc" && url.pathname !== "/ws/rd") {
      socket.destroy();
      return;
    }
    const authorized = isRequestAuthorized({ config, sessions, req, url });
    if (!authorized) {
      try {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      } catch {
        // ignore
      }
      socket.destroy();
      return;
    }
    if (url.pathname === "/ws/rd") {
      proxyRemoteDesktop({ req, socket, head, url, logger });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws, req) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    } catch {
      url = new URL("http://localhost/rpc");
    }
    const connection = rpcServer.attach({
      socket: ws,
      request: req,
      url: url.pathname,
      userAgent: String(req.headers["user-agent"] || ""),
    });
    logger?.info(`web client connected (${connection.id}); total ${rpcServer.getConnectionCount()}`);
    ws.on("close", () => {
      logger?.info(`web client disconnected (${connection.id}); total ${rpcServer.getConnectionCount()}`);
    });
  });

  return {
    server,
    wss,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.removeListener("error", reject);
          resolve({ host: config.host, port: config.port });
        });
      }),
    close: () =>
      new Promise((resolve) => {
        try {
          rpcServer.closeAll();
        } catch {
          // ignore
        }
        wss.close(() => {
          server.close(() => resolve());
          server.closeAllConnections?.();
        });
      }),
    onPasswordChanged,
  };
}

async function handleRequest({
  config,
  logger,
  secrets,
  sessions,
  stateStore,
  req,
  res,
  distDir,
  extraPublicDir,
}) {
  const now = Date.now();
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  } catch {
    sendText(res, 400, "Bad Request");
    return;
  }

  const clientIp = getClientIp(req, config.trustProxy);

  if (url.pathname === "/healthz") {
    sendJson(res, 200, {
      ok: true,
      name: "netcatty-headless",
      uptimeSeconds: Math.round(process.uptime()),
      version: process.env.npm_package_version || "0.1.0",
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      connections: 0,
    });
    return;
  }

  if (url.pathname === "/api/login" && req.method === "POST") {
    if (config.authDisabled) {
      sendJson(res, 200, { ok: true, authDisabled: true });
      return;
    }
    let body = "";
    try {
      body = await readBody(req);
    } catch {
      sendJson(res, 413, { ok: false, error: "Request too large" });
      return;
    }
    let password = "";
    try {
      const parsed = JSON.parse(body || "{}");
      password = typeof parsed.password === "string" ? parsed.password : "";
    } catch {
      sendJson(res, 400, { ok: false, error: "Invalid JSON" });
      return;
    }
    if (!secrets.verify(password)) {
      logger?.warn(`failed web login from ${clientIp}`);
      await delay(400);
      sendJson(res, 401, { ok: false, error: "Invalid password" });
      return;
    }
    const token = sessions.issue({ ip: clientIp });
    const cookie = buildSessionCookie(token, config);
    sendJson(
      res,
      200,
      { ok: true },
      { "Set-Cookie": cookie },
    );
    logger?.info(`web login from ${clientIp}`);
    return;
  }

  if (url.pathname === "/api/logout" && req.method === "POST") {
    const cookies = parseCookies(req.headers.cookie);
    sessions.revoke(cookies[SESSION_COOKIE]);
    sendJson(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookie(config) });
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    if (!isRequestAuthorized({ config, sessions, req, url })) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }
    await handleApi({
      url,
      req,
      res,
      config,
      stateStore,
      secrets,
      logger,
      onPasswordChanged: undefined,
    });
    return;
  }

  if (url.pathname === "/login" || url.pathname === "/login.html") {
    sendText(res, 200, renderLoginPage({ config, error: null, clientIp }), {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    return;
  }

  if (!isRequestAuthorized({ config, sessions, req, url })) {
    res.writeHead(302, { Location: "/login" });
    res.end();
    return;
  }

  // Static assets. The headless bundle lives in the extra public dir; the
  // renderer build lives in Netcatty's dist/.
  if (url.pathname === "/" || url.pathname === "/index.html") {
    const injected = injectBootstrap({ distDir, extraPublicDir, config, stateStore });
    if (injected == null) {
      sendText(res, 500, "Renderer build not found. Run the Netcatty Vite build first.");
      return;
    }
    sendText(res, 200, injected, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      ...securityHeaders(),
    });
    return;
  }

  if (url.pathname === "/favicon.ico") {
    const favicon = path.join(distDir, "favicon.ico");
    if (isFile(favicon)) {
      await serveFile(res, favicon, { cache: "public, max-age=86400" });
      return;
    }
    // Tiny transparent ICO keeps the console clean.
    const transparentIco = Buffer.from(
      "AAABAAEAEBAAAAEAIABoBAAAFgAAACgAAAAQAAAAIAAAAAEAIAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "base64",
    );
    res.writeHead(200, { "Content-Type": "image/x-icon", "Content-Length": transparentIco.length, "Cache-Control": "public, max-age=86400" });
    res.end(transparentIco);
    return;
  }

  const ncPath = url.pathname.startsWith("/nc/") ? url.pathname.slice(3) : null;
  const headlessAsset = ncPath ? safeResolve(extraPublicDir, ncPath) : null;
  if (headlessAsset && isFile(headlessAsset)) {
    await serveFile(res, headlessAsset, { cache: "no-cache" });
    return;
  }

  const asset = safeResolve(distDir, url.pathname);
  if (asset && isFile(asset)) {
    await serveFile(res, asset, {
      cache: url.pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    });
    return;
  }

  // SPA fallback for unknown routes.
  if (!path.extname(url.pathname)) {
    const injected = injectBootstrap({ distDir, extraPublicDir, config, stateStore });
    if (injected != null) {
      sendText(res, 200, injected, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        ...securityHeaders(),
      });
      return;
    }
  }
  sendText(res, 404, "Not Found");
  void now;
}

async function handleApi({ url, req, res, config, stateStore, secrets, logger }) {
  switch (url.pathname) {
    case "/api/bootstrap": {
      const snapshot = stateStore.snapshot();
      sendJson(res, 200, {
        ok: true,
        state: snapshot.localStorage,
        preferences: snapshot.preferences,
        runtime: {
          headless: true,
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          authDisabled: config.authDisabled,
          version: process.env.NETCATTY_VERSION || "unknown",
          dataDir: config.dataDir,
          mcp: stateStore.snapshot().preferences.mcp || null,
        },
      });
      return;
    }
    case "/api/storage": {
      if (req.method === "GET") {
        sendJson(res, 200, { ok: true, state: stateStore.snapshot().localStorage });
        return;
      }
      if (req.method === "PUT" || req.method === "POST") {
        let body;
        try {
          body = await readBody(req);
        } catch {
          sendJson(res, 413, { ok: false, error: "Request too large" });
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid JSON" });
          return;
        }
        const entries = parsed?.entries && typeof parsed.entries === "object" ? parsed.entries : parsed;
        const result = stateStore.setItems(entries, { source: "http" });
        sendJson(res, 200, { ok: true, changed: result.changed });
        return;
      }
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    case "/api/preferences": {
      if (req.method === "POST") {
        let body;
        try {
          body = await readBody(req);
        } catch {
          sendJson(res, 413, { ok: false, error: "Request too large" });
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          sendJson(res, 400, { ok: false, error: "Invalid JSON" });
          return;
        }
        stateStore.setPreferences(parsed);
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 200, { ok: true, preferences: stateStore.snapshot().preferences });
      return;
    }
    case "/api/mcp": {
      const aiBridge = globalThis.__netcattyAiBridge;
      const controller = aiBridge?.getExternalMcpController?.();
      if (!controller) {
        sendJson(res, 503, { ok: false, error: "MCP controller not ready" });
        return;
      }
      if (req.method === "POST") {
        let body;
        try {
          body = await readBody(req);
        } catch {
          sendJson(res, 413, { ok: false, error: "Request too large" });
          return;
        }
        let parsed = {};
        try {
          parsed = JSON.parse(body || "{}");
        } catch {
          parsed = {};
        }
        if (parsed.enabled !== undefined) {
          await controller.setEnabled(Boolean(parsed.enabled));
        }
        if (parsed.config && typeof parsed.config === "object") {
          controller.setConfig(parsed.config);
        }
      }
      sendJson(res, 200, { ok: true, status: controller.getStatus?.() ?? null });
      return;
    }
    case "/api/password": {
      if (req.method !== "POST") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" });
        return;
      }
      if (config.authDisabled) {
        sendJson(res, 400, { ok: false, error: "Authentication is disabled by configuration." });
        return;
      }
      let body;
      try {
        body = await readBody(req);
      } catch {
        sendJson(res, 413, { ok: false, error: "Request too large" });
        return;
      }
      let parsed = {};
      try {
        parsed = JSON.parse(body || "{}");
      } catch {
        parsed = {};
      }
      const result = secrets.setPassword(parsed.password);
      if (!result.ok) {
        sendJson(res, 400, result);
        return;
      }
      logger?.info("web password rotated");
      sendJson(res, 200, { ok: true });
      return;
    }
    default:
      sendJson(res, 404, { ok: false, error: "Unknown API route" });
  }
}

function isRequestAuthorized({ config, sessions, req, url }) {
  if (config.authDisabled) return true;
  const cookies = parseCookies(req.headers.cookie);
  if (sessions.verify(cookies[SESSION_COOKIE])) return true;
  // Bearer token support for scripts and reverse proxies.
  const authHeader = String(req.headers.authorization || "");
  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (sessions.verify(token)) return true;
  }
  const queryToken = url?.searchParams?.get("token");
  if (queryToken && sessions.verify(queryToken)) return true;
  return false;
}

function injectBootstrap({ distDir, extraPublicDir, stateStore, config }) {
  const indexPath = path.join(distDir, "index.html");
  let html;
  try {
    html = fs.readFileSync(indexPath, "utf8");
  } catch {
    return null;
  }
  const bootstrap = `
  <script>
    window.process = window.process || {
      env: { NODE_ENV: "production" },
      platform: "linux",
      versions: {},
      isMainFrame: true,
      resourcesPath: "",
    };
    window.process.env.VITE_DEV_SERVER_URL = window.location.origin;
    window.process.isMainFrame = true;
    window.__NETCATTY_HEADLESS__ = ${JSON.stringify({
      runtime: "netcatty-headless",
      authDisabled: config.authDisabled === true,
      webSocketPath: "/rpc",
    })};
  </script>
  <script src="/nc/client.js" defer></script>
  <script src="/nc/netcatty-preload.js" defer></script>
  <script src="/nc/headless-storage.js" defer></script>
  <script src="/nc/headless-boot.js" defer></script>
  <link rel="stylesheet" href="/nc/headless-ui.css" />
`;
  void extraPublicDir;
  void stateStore;
  if (html.includes("</head>")) {
    return html.replace("</head>", `${bootstrap}</head>`);
  }
  return bootstrap + html;
}

function renderLoginPage({ config, error }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Netcatty Headless - Sign in</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background:#0b1015; color:#d7e0ea; }
  .card { width:min(92vw, 380px); background:#111922; border:1px solid #223041;
    border-radius:14px; padding:28px; box-shadow:0 20px 60px rgba(0,0,0,.45); }
  h1 { margin:0 0 4px; font-size:20px; }
  p { margin:0 0 20px; color:#8aa0b6; font-size:13px; line-height:1.5; }
  label { display:block; font-size:12px; margin-bottom:6px; color:#9fb2c4; }
  input { width:100%; box-sizing:border-box; padding:11px 12px; border-radius:9px;
    border:1px solid #2a3a4d; background:#0b131b; color:#e6eef7; font-size:14px; }
  input:focus { outline:none; border-color:#2f81f7; }
  button { width:100%; margin-top:16px; padding:11px 12px; border:0; border-radius:9px;
    background:#2f81f7; color:#fff; font-weight:600; font-size:14px; cursor:pointer; }
  button:hover { background:#4a93ff; }
  .err { margin-top:12px; color:#ff7b72; font-size:13px; }
  code { background:#0b131b; padding:2px 5px; border-radius:5px; font-size:12px; }
</style>
</head>
<body>
  <form class="card" method="post" action="/api/login" id="login-form">
    <h1>Netcatty Headless</h1>
    <p>Sign in to manage SSH hosts, terminals, files, port forwards and the external MCP endpoint.</p>
    <label for="password">Access password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus required />
    <button type="submit">Sign in</button>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ""}
    <div class="err" id="login-error" hidden></div>
    <p style="margin-top:18px;margin-bottom:0;font-size:12px;color:#5f7488">
      First boot prints a generated password in the service log:
      <code>journalctl -u netcatty-headless</code>
    </p>
  </form>
  <script>
  document.getElementById('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = document.getElementById('password');
    const errorBox = document.getElementById('login-error');
    errorBox.hidden = true;
    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: input.value }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        errorBox.textContent = payload.error || 'Sign in failed';
        errorBox.hidden = false;
        return;
      }
      window.location.replace('/');
    } catch (err) {
      errorBox.textContent = String(err?.message || err);
      errorBox.hidden = false;
    }
  });
  </script>
  <script>window.__NETCATTY_HEADLESS_AUTH_DISABLED__ = ${config.authDisabled ? "true" : "false"};</script>
</body>
</html>`;
}

function buildSessionCookie(token, config) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(config.sessionTtlMs / 1000)}`,
  ];
  if (process.env.NETCATTY_HEADLESS_COOKIE_SECURE === "1") parts.push("Secure");
  return parts.join("; ");
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

function securityHeaders() {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "SAMEORIGIN",
  };
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...securityHeaders(),
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function sendText(res, status, body, extraHeaders) {
  if (res.headersSent) return;
  const buffer = Buffer.from(String(body), "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": buffer.length,
    "Cache-Control": "no-store",
    ...securityHeaders(),
    ...(extraHeaders || {}),
  });
  res.end(buffer);
}

async function serveFile(res, filePath, { cache } = {}) {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) throw new Error("not a file");
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES.get(ext) || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": cache || "no-cache",
      ...securityHeaders(),
    });
    if (stat.size > 0) {
      fs.createReadStream(filePath).pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    sendText(res, 404, "Not Found");
    void error;
  }
}

function safeResolve(rootDir, pathname) {
  try {
    const decoded = decodeURIComponent(pathname.split("?")[0]);
    const candidate = path.resolve(rootDir, `.${decoded}`);
    if (candidate !== rootDir && !candidate.startsWith(`${rootDir}${path.sep}`)) return null;
    return candidate;
  } catch {
    return null;
  }
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.length > 0) {
      return forwarded.split(",")[0].trim();
    }
  }
  return req.socket?.remoteAddress || "unknown";
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Proxy the Remote Desktop (VNC/RDP) WebSocket listener.
 *
 * remoteDesktopBridge always binds 127.0.0.1 with an ephemeral port, so the
 * browser can never reach it directly. The URL the renderer receives looks
 * like `ws://127.0.0.1:PORT/rd?sessionId=...&token=...`; the browser bootstrap
 * rewrites it to this endpoint and the server forwards the tunnel.
 */
function proxyRemoteDesktop({ req, socket, head, url, logger }) {
  const net = require("node:net");
  const targetPort = Number(url.searchParams.get("port") || 0);
  const targetPath = url.searchParams.get("path") || "/rd";
  const query = url.searchParams.get("query") || "";
  if (!Number.isInteger(targetPort) || targetPort <= 0) {
    // Without an explicit port, discover the listener from the original Host.
    try {
      socket.destroy();
    } catch {
      // ignore
    }
    return;
  }
  const upstream = net.connect({ host: "127.0.0.1", port: targetPort }, () => {
    const search = query ? `?${query}` : "";
    upstream.write(
      `GET ${targetPath}${search} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${targetPort}\r\n` +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Key: ${req.headers["sec-websocket-key"] || ""}\r\n` +
        `Sec-WebSocket-Version: ${req.headers["sec-websocket-version"] || "13"}\r\n` +
        `Origin: http://127.0.0.1:${targetPort}\r\n` +
        "\r\n",
    );
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.setTimeout(10_000, () => upstream.destroy());
  upstream.on("error", (error) => {
    logger?.warn("remote desktop proxy failed:", error?.message || error);
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  });
  socket.on("error", () => upstream.destroy());
  socket.on("close", () => upstream.destroy());
}

module.exports = { createWebServer, SESSION_COOKIE };
