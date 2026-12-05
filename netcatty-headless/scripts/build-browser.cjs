"use strict";

const esbuild = require("esbuild");
const fs = require("node:fs");
const path = require("node:path");

const netcattyDir = path.resolve(
  process.env.NETCATTY_DIR || path.join(__dirname, "..", "..", "..", "Netcatty"),
);
const localDist = path.join(__dirname, "..", "dist", "public");

async function main() {
  if (!fs.existsSync(path.join(netcattyDir, "electron", "preload.cjs"))) {
    throw new Error(`Cannot find Netcatty preload at ${netcattyDir}`);
  }
  fs.mkdirSync(localDist, { recursive: true });

  // 1) Headless runtime bootstrap files.
  await esbuild.build({
    entryPoints: {
      "headless-boot": path.join(__dirname, "..", "src", "browser", "boot.js"),
      "headless-storage": path.join(__dirname, "..", "src", "browser", "storage.js"),
      client: path.join(__dirname, "..", "src", "browser", "client.js"),
    },
    bundle: true,
    format: "iife",
    target: "es2020",
    outdir: localDist,
    sourcemap: false,
    logLevel: "info",
  });

  // 2) Netcatty's own preload, aliased to the browser electron shim. This is
  // what gives the web UI the full `window.netcatty` API surface.
  await esbuild.build({
    entryPoints: [path.join(netcattyDir, "electron", "preload.cjs")],
    bundle: true,
    format: "iife",
    globalName: "NetcattyPreloadBundle",
    target: "es2020",
    platform: "browser",
    outfile: path.join(localDist, "netcatty-preload.js"),
    alias: {
      electron: path.join(__dirname, "..", "src", "browser", "electron-module.js"),
    },
    define: {
      "process.env.VITE_DEV_SERVER_URL": "undefined",
    },
    sourcemap: false,
    logLevel: "info",
  });

  // The preload exposes the privileged bridge only to `app://netcatty` (and an
  // optional Vite dev server). In the browser the page itself is the trusted
  // origin, so replace the exposure condition with a headless-aware one that
  // accepts the page origin (and keeps `app://netcatty` for parity).
  const preloadPath = path.join(localDist, "netcatty-preload.js");
  let preload = fs.readFileSync(preloadPath, "utf8");
  const guard = 'if (process.isMainFrame !== false && isTrustedRendererLocation(allowedOrigins)) {';
  if (!preload.includes(guard)) {
    throw new Error("preload bundle does not contain the expected trust guard");
  }
  // Keep the original `else` branch: wrap the existing if/else in a new guard
  // that trusts the page origin.
  const patched = `if (process.isMainFrame !== false) {
        const __pageOrigin = (typeof location !== "undefined" && location.origin) ? location.origin : "";
        const __isPageTrusted = __pageOrigin === "app://netcatty"
          || __pageOrigin.startsWith("http://")
          || __pageOrigin.startsWith("https://");
        if (__isPageTrusted) {`;
  preload = preload.replace(guard, patched);
  // Close the extra `if (__isPageTrusted)` wrapper before the original guard's
  // closing brace. The original guard ends with the `} else { ... }` block
  // followed by a single `}` that closed the old if.
  const tailMarker = `        } catch {
        }
      }
    }
  });
  return require_preload();`;
  if (!preload.includes(tailMarker)) {
    throw new Error("preload bundle tail not found");
  }
  const tailReplacement = `        } catch {
        }
        }
      }
    }
  });
  return require_preload();`;
  preload = preload.replace(tailMarker, tailReplacement);
  fs.writeFileSync(preloadPath, preload);

  // 3) Headless CSS overrides.
  fs.copyFileSync(
    path.join(__dirname, "..", "src", "browser", "headless-ui.css"),
    path.join(localDist, "headless-ui.css"),
  );

  console.log("headless browser bundles written to", localDist);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
