"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const os = require("node:os");

const PORT = 18120;
const CHROME = process.env.CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe";

function get(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      })
      .on("error", reject);
  });
}

const preloadSource = fs.readFileSync(path.join(__dirname, "..", "dist", "public", "netcatty-preload.js"), "utf8");
const clientSource = fs.readFileSync(path.join(__dirname, "..", "dist", "public", "client.js"), "utf8");

function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!DOCTYPE html><html><head>
<script>
  window.process = { env: { VITE_DEV_SERVER_URL: location.origin, NODE_ENV: 'production' }, platform: 'linux', versions: {}, argv: [], isMainFrame: true, resourcesPath: '' };
</script>
</head><body><div id="root"></div>
<script src="/client.js"></script>
<script src="/preload.js"></script>
<script type="module">
  console.log('app stub evaluated, netcatty =', typeof window.netcatty);
  window.__appLoaded = true;
</script>
</body></html>`);
    return;
  }
  if (url.pathname === "/client.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    res.end(clientSource);
    return;
  }
  if (url.pathname === "/preload.js") {
    res.writeHead(200, { "Content-Type": "text/javascript" });
    res.end(preloadSource);
    return;
  }
  res.writeHead(404);
  res.end("not found");
}

async function main() {
  const server = http.createServer(handle);
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      `--remote-debugging-port=${PORT + 1}`,
      "--no-first-run",
      "--no-sandbox",
      "--disable-gpu",
      "--user-data-dir=" + path.join(os.tmpdir(), "nc-diag-" + Date.now()),
      `http://127.0.0.1:${PORT}/`,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  chrome.stderr.on("data", (d) => process.stdout.write(`[chrome] ${d}`));
  try {
    let cdp;
    for (let i = 0; i < 80; i += 1) {
      try {
        cdp = await get(`http://127.0.0.1:${PORT + 1}/json/version`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!cdp) throw new Error("no cdp");
    const tabs = await get(`http://127.0.0.1:${PORT + 1}/json/list`);
    const page = JSON.parse(tabs.body).find((t) => t.type === "page");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", reject);
    });
    let seq = 1;
    const pending = new Map();
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
        return;
      }
      if (message.method === "Runtime.consoleAPICalled") {
        console.log("[console]", message.params.type, (message.params.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
        return;
      }
      if (message.method === "Runtime.exceptionThrown") {
        console.log("[exception]", JSON.stringify(message.params.exceptionDetails, null, 2));
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const id = seq++;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });
    await send("Runtime.enable");
    await new Promise((r) => setTimeout(r, 2500));
    const result = await send("Runtime.evaluate", {
      expression: `(() => ({
        hasNetcatty: typeof window.netcatty,
        netcattyKeys: Object.keys(window.netcatty || {}).length,
        appLoaded: window.__appLoaded === true,
        origin: location.origin,
        devServerUrl: (window.process && window.process.env && window.process.env.VITE_DEV_SERVER_URL) || null,
        isMainFrame: window.process && window.process.isMainFrame,
        hasClient: typeof window.__netcattyHeadlessClient,
      }))()`,
      returnByValue: true,
    });
    console.log("state", result.result?.result?.value);
    ws.close();
  } finally {
    chrome.kill("SIGKILL");
    server.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
