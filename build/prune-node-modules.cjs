"use strict";

/**
 * Remove build-only packages from the staged runtime.
 *
 * The runtime is Node.js + a static Vite bundle. It never imports devDependencies
 * such as Vite, TypeScript, ESLint, React tooling, or test frameworks. Deleting
 * them keeps the image small on a 1 GB board and removes packages that would
 * otherwise contain x86 build tools.
 */
const fs = require("node:fs");
const path = require("node:path");

const stage = path.resolve(process.argv[2] || ".");
const nodeModules = path.join(stage, "node_modules");
const packageJsonPath = path.join(stage, "package.json");

const ROOT_DEV_DEPENDENCIES = [
  "vite",
  "@vitejs/plugin-react",
  "typescript",
  "tsx",
  "eslint",
  "eslint-plugin-react-hooks",
  "eslint-plugin-unused-imports",
  "sass",
  "tailwindcss",
  "@tailwindcss/vite",
  "electron-builder",
  "patch-package",
  "prettier",
  "prettier-plugin-tailwindcss",
  "npm-run-all",
  "npm-run-all2",
  "concurrently",
  "cross-env",
  "wait-on",
  "rimraf",
  "del-cli",
  "webpack",
  "rollup",
  "esbuild",
  "vite-node",
  "vitest",
  "jest",
  "mocha",
  "playwright",
  "puppeteer",
  "chromedriver",
  "webdriverio",
  "storybook",
  "@storybook/react",
  "nodemon",
  "pm2",
  "forever",
  "ts-node",
  "babel-jest",
  "@babel/core",
  "babel-loader",
  "css-loader",
  "style-loader",
  "html-webpack-plugin",
  "copy-webpack-plugin",
  "mini-css-extract-plugin",
  "postcss",
  "autoprefixer",
  "less",
  "stylus",
  "stylus-loader",
  "node-gyp",
  "node-gyp-build",
  "prebuild-install",
  "prebuildify",
  "node-pre-gyp",
  "@electron/rebuild",
  "electron-rebuild",
  "electron-installer-debian",
  "electron-packager",
  "electron-notarize",
  "electron-osx-sign",
  "electron-builder-squirrel-windows",
  "electron-builder-lib",
  "electron-publish",
  "app-builder-lib",
  "builder-util",
  "builder-util-runtime",
  "dmg-builder",
  "dmg-license",
  "iconv-lite", // keep: used by bridge
];

const REMOVE = new Set(ROOT_DEV_DEPENDENCIES.filter((name) => name !== "iconv-lite"));

function walkTopLevel(dir) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.filter((entry) => entry.isDirectory() && entry.name !== ".bin" && entry.name !== ".cache");
}

let removed = 0;
let kept = 0;
for (const entry of walkTopLevel(nodeModules)) {
  const scopeDir = entry.name.startsWith("@");
  if (!scopeDir) {
    if (REMOVE.has(entry.name)) {
      fs.rmSync(path.join(nodeModules, entry.name), { recursive: true, force: true });
      removed += 1;
    } else {
      kept += 1;
    }
    continue;
  }
  const scopePath = path.join(nodeModules, entry.name);
  const children = fs.readdirSync(scopePath, { withFileTypes: true }).filter((c) => c.isDirectory());
  for (const child of children) {
    const pkgName = `${entry.name}/${child.name}`;
    if (REMOVE.has(pkgName)) {
      fs.rmSync(path.join(scopePath, child.name), { recursive: true, force: true });
      removed += 1;
    } else {
      kept += 1;
    }
  }
  if (fs.readdirSync(scopePath).length === 0) {
    fs.rmSync(scopePath, { recursive: true, force: true });
  }
}

console.log(`[prune] kept ${kept} top-level packages, removed ${removed}`);
