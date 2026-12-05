"use strict";

/**
 * Verify the external MCP HTTP endpoint boots and answers MCP initialize.
 *
 * Usage:
 *   NETCATTY_EXTERNAL_MCP=1 node test/mcp.test.cjs
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const PORT = Number(process.env.NETCATTY_SMOKE_PORT || 18130);
const MCP_PORT = Number(process.env.NETCATTY_EXTERNAL_MCP_PORT || 47391);
const DATA_DIR =
  process.env.NETCATTY_SMOKE_DATA_DIR || path.join(os.tmpdir(), `netcatty-mcp-${Date.now()}`);

function request(options) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function waitForHealth(timeoutMs = 120_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await request({ host: "127.0.0.1", port: PORT, path: "/healthz" });
      if (response.status === 200) return JSON.parse(response.body);
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error("server did not become healthy in time");
}

async function main() {
  const netcattyDir = process.env.NETCATTY_DIR || path.resolve(__dirname, "..", "..", "..", "Netcatty");
  const child = spawn(process.execPath, [path.resolve(__dirname, "..", "src", "server", "start.cjs")], {
    cwd: path.resolve(__dirname, ".."),
    env: {
      ...process.env,
      NETCATTY_DIR: netcattyDir,
      NETCATTY_HEADLESS_PORT: String(PORT),
      NETCATTY_HEADLESS_DATA_DIR: DATA_DIR,
      NETCATTY_HEADLESS_PASSWORD: "mcp-test-password",
      NETCATTY_EXTERNAL_MCP: "1",
      NETCATTY_EXTERNAL_MCP_PORT: String(MCP_PORT),
      NETCATTY_EXTERNAL_MCP_ALLOW_CUSTOM_BIND: "1",
      NETCATTY_EXTERNAL_MCP_LISTEN_ADDRESS: "127.0.0.1",
      NETCATTY_PLUGIN_DEV: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => (log += chunk.toString("utf8")));

  try {
    await waitForHealth();
    console.log("ok - server healthy");

    // Login to obtain the session cookie.
    const login = await request({
      host: "127.0.0.1",
      port: PORT,
      path: "/api/login",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "mcp-test-password" }),
    });
    if (login.status !== 200) throw new Error(`login failed: ${login.body}`);
    const cookie = String(login.headers["set-cookie"] || "").split(";")[0];

    // MCP status should report running on the configured port.
    const mcpStatus = await request({
      host: "127.0.0.1",
      port: PORT,
      path: "/api/mcp",
      headers: { Cookie: cookie },
    });
    const status = JSON.parse(mcpStatus.body);
    if (!status.ok) throw new Error(`mcp status failed: ${mcpStatus.body}`);
    console.log("ok - mcp status", status.status?.http?.state, status.status?.http?.port);

    // The discovery file carries the stdio/TCP bridge port. HTTP clients use
    // the Streamable HTTP port reported by the status API.
    const httpPort = status.status?.http?.port;
    if (!httpPort) throw new Error(`mcp http port missing: ${JSON.stringify(status.status)}`);
    const discoveryPath = path.join(DATA_DIR, "external-mcp", "discovery.json");
    if (!fs.existsSync(discoveryPath)) throw new Error(`discovery file missing: ${discoveryPath}`);
    const discovery = JSON.parse(fs.readFileSync(discoveryPath, "utf8"));
    if (!discovery.token) throw new Error("discovery token missing");
    console.log("ok - discovery file with token; http port", httpPort);

    // MCP initialize over Streamable HTTP.
    const init = await request({
      host: "127.0.0.1",
      port: httpPort,
      path: "/mcp",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${discovery.token}`,
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "netcatty-mcp-smoke", version: "1.0.0" },
        },
      }),
    });
    if (init.status < 200 || init.status >= 300) {
      throw new Error(`mcp initialize failed (${init.status}): ${init.body}`);
    }
    if (!/Netcatty|netcatty/i.test(init.body)) {
      throw new Error(`unexpected MCP initialize payload: ${init.body.slice(0, 200)}`);
    }
    console.log("ok - mcp initialize", init.headers["content-type"]);

    console.log("\nMCP TEST PASSED");
  } catch (error) {
    console.error("\nMCP TEST FAILED:", error?.message || error);
    console.error("---- server log ----\n" + log.slice(-4000));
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

main();
