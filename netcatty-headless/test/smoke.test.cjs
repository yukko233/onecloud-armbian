"use strict";

/**
 * End-to-end smoke test for the headless runtime.
 *
 * Usage:
 *   node test/smoke.test.cjs
 *
 * Requires NETCATTY_DIR to point at a built Netcatty checkout and a running
 * server (or spawns one using a temporary data directory).
 */
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { WebSocket } = require("ws");

const PASSWORD = process.env.NETCATTY_HEADLESS_PASSWORD || "smoke-test-password";
const PORT = Number(process.env.NETCATTY_SMOKE_PORT || 18099);
const DATA_DIR =
  process.env.NETCATTY_SMOKE_DATA_DIR || path.join(os.tmpdir(), `netcatty-headless-smoke-${Date.now()}`);

function request({ method = "GET", path: requestPath, headers = {}, body }) {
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
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("server did not become healthy in time");
}

function connectRpc(cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/rpc`, {
      headers: cookie ? { Cookie: cookie } : {},
    });
    const pending = new Map();
    let hello = null;
    let nextId = 1;
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString("utf8"));
      if (message.type === "hello") {
        hello = message;
        resolve(api);
        return;
      }
      if (message.type === "rpc:result") {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        if (message.ok) entry.resolve(message.value);
        else entry.reject(new Error(message.error));
        return;
      }
      if (message.type === "rpc:event") {
        const listeners = eventListeners.get(message.channel);
        if (listeners) {
          for (const listener of listeners) listener(message.args || [], message);
        }
      }
    });
    ws.on("error", reject);
    ws.on("close", () => reject(new Error("rpc closed")));
    const eventListeners = new Map();
    const api = {
      get hello() {
        return hello;
      },
      invoke(channel, ...args) {
        const id = `smoke:${nextId++}`;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          ws.send(JSON.stringify({ type: "rpc:invoke", id, channel, args }));
          setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            reject(new Error(`timeout: ${channel}`));
          }, 60_000);
        });
      },
      send(channel, ...args) {
        ws.send(JSON.stringify({ type: "rpc:send", channel, args }));
      },
      onEvent(channel, listener) {
        const set = eventListeners.get(channel) || new Set();
        set.add(listener);
        eventListeners.set(channel, set);
      },
      close() {
        ws.close();
      },
    };
  });
}

async function main() {
  const netcattyDir = process.env.NETCATTY_DIR
    ? path.resolve(process.env.NETCATTY_DIR)
    : path.resolve(__dirname, "..", "..", "..", "Netcatty");
  assert.ok(fs.existsSync(path.join(netcattyDir, "dist", "index.html")), "Netcatty dist/ must exist");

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
  let childLog = "";
  child.stdout.on("data", (chunk) => {
    childLog += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    childLog += chunk.toString("utf8");
  });

  try {
    const health = await waitForHealth();
    assert.strictEqual(health.ok, true);
    console.log("ok - healthz", health.node);

    // Unauthenticated static access redirects to /login.
    const unauth = await request({ path: "/" });
    assert.strictEqual(unauth.status, 302);
    assert.strictEqual(unauth.headers.location, "/login");
    console.log("ok - auth redirect");

    const login = await request({
      method: "POST",
      path: "/api/login",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.strictEqual(login.status, 200, login.body);
    const cookie = String(login.headers["set-cookie"] || "").split(";")[0];
    assert.ok(cookie.startsWith("netcatty_session="), "session cookie issued");
    console.log("ok - login");

    const index = await request({ path: "/", headers: { Cookie: cookie } });
    assert.strictEqual(index.status, 200);
    assert.ok(index.body.includes("/nc/client.js"), "bootstrap scripts injected");
    assert.ok(index.body.includes("/nc/netcatty-preload.js"), "preload bundle injected");
    console.log("ok - index injection");

    const preload = await request({ path: "/nc/netcatty-preload.js", headers: { Cookie: cookie } });
    assert.strictEqual(preload.status, 200);
    assert.ok(preload.body.length > 10_000, "preload bundle non-trivial");
    console.log("ok - preload bundle");

    const bootstrap = await request({ path: "/api/bootstrap", headers: { Cookie: cookie } });
    assert.strictEqual(bootstrap.status, 200);
    const bootstrapPayload = JSON.parse(bootstrap.body);
    assert.ok(bootstrapPayload.state, "state present");
    console.log("ok - bootstrap state");

    const rpc = await connectRpc(cookie);
    assert.ok(rpc.hello?.webContentsId, "hello handshake");
    const appInfo = await rpc.invoke("netcatty:app:getInfo");
    assert.strictEqual(appInfo.headless, true);
    console.log("ok - ipc app info", appInfo.version);

    const mcpStatus = await rpc.invoke("netcatty:external-mcp:get-status");
    assert.ok(mcpStatus && typeof mcpStatus === "object", "mcp status object");
    console.log("ok - external mcp status", mcpStatus.state);

    // Local shell session: Windows uses pwsh/cmd, Linux uses bash.
    const started = await rpc.invoke("netcatty:local:start", {
      sessionId: "smoke-shell-1",
      cols: 100,
      rows: 30,
    });
    assert.ok(started?.sessionId === "smoke-shell-1", JSON.stringify(started));
    console.log("ok - local pty started");

    const output = await new Promise((resolve) => {
      let buffer = "";
      const timer = setTimeout(() => resolve(buffer), 8000);
      rpc.onEvent("netcatty:data", (args) => {
        const payload = args[0];
        if (payload?.sessionId !== "smoke-shell-1") return;
        buffer += payload.data || "";
        if (buffer.length > 20) {
          clearTimeout(timer);
          resolve(buffer);
        }
      });
      // Nudge the shell so it emits a prompt/echo.
      setTimeout(() => {
        rpc.send("netcatty:write", {
          sessionId: "smoke-shell-1",
          data: "echo netcatty-smoke\r",
        });
      }, 500);
    });
    assert.ok(output.length > 0, "terminal produced output");
    console.log("ok - terminal data", JSON.stringify(output.slice(0, 60)));

    rpc.send("netcatty:close", { sessionId: "smoke-shell-1" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    rpc.close();
    console.log("\nSMOKE TEST PASSED");
  } catch (error) {
    console.error("\nSMOKE TEST FAILED:", error?.message || error);
    console.error("---- server log ----\n" + childLog);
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

void main();
