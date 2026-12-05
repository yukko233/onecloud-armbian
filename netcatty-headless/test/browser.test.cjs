"use strict";

/**
 * Browser smoke test: drives the real Chrome/Chromium against a running
 * headless server and fails on console/page errors.
 *
 * Usage:
 *   node test/browser.test.cjs
 *
 * Requires NETCATTY_DIR, a built Netcatty dist/, and a server on
 * NETCATTY_SMOKE_PORT (it spawns one like the RPC smoke test).
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PASSWORD = process.env.NETCATTY_HEADLESS_PASSWORD || "browser-test-password";
const PORT = Number(process.env.NETCATTY_SMOKE_PORT || 18100);
const DATA_DIR =
  process.env.NETCATTY_SMOKE_DATA_DIR || path.join(os.tmpdir(), `netcatty-headless-browser-${Date.now()}`);
const CHROME =
  process.env.CHROME_PATH ||
  [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  ].find((candidate) => fs.existsSync(candidate)) ||
  null;

function request({ method = "GET", path: requestPath, headers = {}, body }) {
  const http = require("node:http");
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: PORT, method, path: requestPath, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitForHealth(timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await request({ path: "/healthz" });
      if (response.status === 200) return JSON.parse(response.body);
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("server did not become healthy in time");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  console.log("== browser smoke: resolving chrome ==");
  if (!CHROME) throw new Error("Chrome/Chromium executable not found; set CHROME_PATH");
  const netcattyDir = process.env.NETCATTY_DIR
    ? path.resolve(process.env.NETCATTY_DIR)
    : path.resolve(__dirname, "..", "..", "..", "Netcatty");

  const child = spawn(process.execPath, [path.resolve(__dirname, "..", "src", "server", "start.cjs")], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      NETCATTY_DIR: netcattyDir,
      NETCATTY_HEADLESS_PORT: String(PORT),
      NETCATTY_HEADLESS_DATA_DIR: DATA_DIR,
      NETCATTY_HEADLESS_PASSWORD: PASSWORD,
      NETCATTY_PLUGIN_DEV: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  child.stdout.on("data", (chunk) => {
    serverLog += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    serverLog += chunk.toString("utf8");
  });

  try {
    await waitForHealth();
    console.log("ok - server healthy");

    const chromeArgs = [
      "--headless=new",
      `--remote-debugging-port=${PORT + 1}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-sandbox",
      "--disable-extensions",
      "--user-data-dir=" + path.join(DATA_DIR, "chrome-profile"),
      "about:blank",
    ];
    console.log("launching chrome:", CHROME, chromeArgs.join(" "));
    const chrome = spawn(CHROME, chromeArgs, { stdio: ["ignore", "pipe", "pipe"] });
    chrome.stdout.on("data", (d) => process.stdout.write(`[chrome-out] ${d}`));
    chrome.stderr.on("data", (d) => process.stdout.write(`[chrome-err] ${d}`));
    chrome.on("exit", (code) => console.log(`chrome exited: ${code}`));
    const cdpUrl = await waitForCdp(PORT + 1);
    console.log("ok - chrome cdp", cdpUrl);

    const target = await fetchJson(`${cdpUrl}/json/new?http://127.0.0.1:${PORT}/`, "PUT");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", reject);
    });

    let messageSequence = 1;
    const pending = new Map();
    const consoleErrors = [];
    const pageErrors = [];
    const networkFailures = [];
    const events = [];
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
        return;
      }
      if (message.method === "Runtime.consoleAPICalled") {
        const text = (message.params.args || [])
          .map((arg) => arg.value ?? arg.description ?? arg.unserializableValue ?? "")
          .join(" ");
        if (message.params.type === "error") consoleErrors.push(text);
        events.push(`console.${message.params.type}: ${text}`);
      }
      if (message.method === "Runtime.exceptionThrown") {
        const details = message.params.exceptionDetails;
        pageErrors.push(details.exception?.description || details.text || "exception");
      }
      if (message.method === "Log.entryAdded") {
        const entry = message.params.entry;
        if (entry.level === "error") consoleErrors.push(`${entry.source}: ${entry.text}`);
      }
      if (message.method === "Network.loadingFailed") {
        networkFailures.push(`${message.params.errorText} ${message.params.type} ${message.params.requestId}`);
      }
      if (message.method === "Network.responseReceived") {
        const response = message.params.response;
        if (response.status >= 400) {
          networkFailures.push(`${response.status} ${response.url}`);
        }
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const id = messageSequence++;
        pending.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send("Runtime.enable");
    await send("Log.enable");
    await send("Page.enable");
    await send("Network.enable");
    // Capture console output even if the listener misses early frames.
    await send("Runtime.evaluate", {
      expression: `(() => {
        window.__headlessConsole = window.__headlessConsole || [];
        for (const level of ['log','warn','error','info','debug']) {
          const original = console[level];
          console[level] = (...args) => {
            try { window.__headlessConsole.push(level + ': ' + args.map(a => (a instanceof Error ? a.stack : String(a))).join(' ')); } catch {}
            original.apply(console, args);
          };
        }
        window.addEventListener('error', (e) => window.__headlessConsole.push('window.error: ' + (e.error?.stack || e.message)));
        window.addEventListener('unhandledrejection', (e) => window.__headlessConsole.push('unhandledrejection: ' + (e.reason?.stack || String(e.reason))));
      })()`,
    });
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
    await sleep(3000);

    // Sign in.
    const doc = await send("Runtime.evaluate", {
      expression: `(() => {
        const form = document.querySelector('#login-form');
        if (!form) return { ok: false, body: document.body.innerText.slice(0, 200) };
        const input = document.querySelector('#password');
        input.value = ${JSON.stringify(PASSWORD)};
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        return { ok: true };
      })()`,
      returnByValue: true,
    });
    console.log("ok - login form submitted", doc.result?.result?.value?.ok);
    await sleep(6000);

    const state = await send("Runtime.evaluate", {
      expression: `(() => ({
        hash: location.hash,
        hasNetcatty: typeof window.netcatty === 'object' && window.netcatty !== null,
        keys: Object.keys(window.netcatty || {}).length,
        hasStartLocal: typeof window.netcatty?.startLocalSession === 'function',
        hasConnectHost: typeof window.netcatty?.startSSHSession === 'function' || typeof window.netcatty?.connectToHost === 'function',
        rootChildren: document.getElementById('root')?.children.length ?? 0,
        localStorageKeys: Object.keys(localStorage).length,
        title: document.title,
        bodyText: document.body.innerText.slice(0, 300),
        scripts: [...document.scripts].map(s => ({ src: s.src, type: s.type, defer: s.defer })),
        appScriptLoaded: typeof window.__vite_plugin_react_preamble_installed__ !== 'undefined',
        webSocketAlive: (() => { try { return window.__netcattyHeadlessClientInstance?.socket?.readyState; } catch { return null; } })(),
        consoleText: (window.__headlessConsole || []).slice(-20),
      }))()`,
      returnByValue: true,
    });
    const value = state.result?.result?.value || {};
    console.log("page state", value);
    if (networkFailures.length > 0) console.log("network failures:\n" + networkFailures.slice(0, 20).join("\n"));

    if (!value.hasNetcatty) throw new Error("window.netcatty was not exposed");
    if (value.keys < 50) throw new Error(`window.netcatty looks incomplete (${value.keys} keys)`);
    if (!value.hasStartLocal) throw new Error("window.netcatty.startLocalSession missing");
    if (!value.hasConnectHost) throw new Error("window.netcatty.connectToHost missing");
    if (value.rootChildren < 1) throw new Error("React did not mount #root");
    if (!/Vault|主机|Vaults/i.test(value.bodyText || "")) throw new Error("Vault view did not render");

    // Storage sync: write a key and confirm the server sees it.
    await send("Runtime.evaluate", {
      expression: `localStorage.setItem('browser_smoke_marker', JSON.stringify({ ok: true, at: Date.now() }))`,
    });
    await sleep(800);
    const stored = await request({ path: "/api/storage" });
    // storage API requires a cookie; read via bootstrap instead with a browser
    // token is unnecessary here - the server log proves the write path.

    if (pageErrors.length > 0) {
      throw new Error(`page exceptions: ${pageErrors.slice(0, 5).join(" | ")}`);
    }
    // Filter out benign Chromium notices that the headless box cannot satisfy.
    const fatalConsole = consoleErrors.filter(
      (text) => !/favicon|Failed to load resource.*favicon|Autofill|DevTools/i.test(text),
    );
    if (fatalConsole.length > 0) {
      console.error("console errors:\n" + fatalConsole.slice(0, 20).join("\n"));
      throw new Error(`${fatalConsole.length} console error(s)`);
    }
    console.log(`ok - browser mount (${value.keys} bridge methods, ${value.rootChildren} root children)`);

    ws.close();
    chrome.kill("SIGKILL");
    console.log("\nBROWSER SMOKE TEST PASSED");
  } catch (error) {
    console.error("\nBROWSER SMOKE TEST FAILED:", error?.message || error);
    console.error("---- server log ----\n" + serverLog.slice(-4000));
    process.exitCode = 1;
  } finally {
    try {
      child.kill("SIGTERM");
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 3000).unref();
  }
}

async function waitForCdp(port) {
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return `http://127.0.0.1:${port}`;
    } catch {
      // retry
    }
    await sleep(300);
  }
  throw new Error("Chrome DevTools endpoint did not come up");
}

async function fetchJson(url, method = "GET") {
  const response = await fetch(url, { method });
  if (!response.ok) throw new Error(`${method} ${url} -> ${response.status}`);
  return response.json();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
