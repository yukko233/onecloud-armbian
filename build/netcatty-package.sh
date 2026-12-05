#!/usr/bin/env bash
#
# Build the Netcatty headless runtime for the target board.
#
# Netcatty's renderer is a static Vite build (any host can produce it). Native
# addons (`node-pty`, `serialport`, `re2js`) must be compiled for the target
# ABI, so this script runs the final `npm rebuild` inside a Debian armhf
# container. It runs on a Linux host with Docker Buildx/QEMU or natively on an
# armhf/arm64 host.
#
# Usage:
#   ./build/netcatty-package.sh [--arch armhf|arm64|x86_64] [--skip-native]
#
# Output:
#   build/artifacts/netcatty-runtime-<version>-<arch>.tar.gz

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
ARTIFACT_DIR="${ROOT_DIR}/build/artifacts"
STAGE_DIR="${ROOT_DIR}/build/stage/netcatty"
HEADLESS_DIR="${ROOT_DIR}/netcatty-headless"

ARCH="${NETCATTY_TARGET_ARCH:-armhf}"
SKIP_NATIVE="${NETCATTY_SKIP_NATIVE:-0}"
DOCKER_IMAGE="debian:trixie"

usage() {
  cat <<EOF
Usage: $(basename "$0") [--arch armhf|arm64|x86_64] [--skip-native]

Environment:
  NETCATTY_SOURCE_DIR  Path to a full Netcatty checkout (default: ../Netcatty)
  NETCATTY_TARGET_ARCH Target architecture. Default: armhf
  NETCATTY_SKIP_NATIVE Skip the armhf native addon rebuild (for CI smoke runs)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch) ARCH="$2"; shift 2 ;;
    --skip-native) SKIP_NATIVE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

NETCATTY_SOURCE_DIR="${NETCATTY_SOURCE_DIR:-$(cd "${ROOT_DIR}/.." && pwd)/Netcatty}"
[[ -d "${NETCATTY_SOURCE_DIR}" ]] || { echo "Netcatty source not found: ${NETCATTY_SOURCE_DIR}" >&2; exit 1; }
[[ -f "${NETCATTY_SOURCE_DIR}/dist/index.html" ]] || {
  echo "Netcatty dist/ is missing. Run: (cd \"${NETCATTY_SOURCE_DIR}\" && npm install && npm run build)" >&2
  exit 1
}

VERSION="$(node -e "const p=require('${NETCATTY_SOURCE_DIR}/package.json'); process.stdout.write(p.version || '0.0.0')" 2>/dev/null || echo "0.0.0")"
ARTIFACT="${ARTIFACT_DIR}/netcatty-runtime-${VERSION}-${ARCH}.tar.gz"

log() { echo "[netcatty-package] $*"; }

run_native_install() {
  local target_arch="$1"
  local container_arch="${target_arch}"
  case "${target_arch}" in
    armhf) container_arch="arm/v7" ;;
    arm64) container_arch="arm64" ;;
    x86_64) container_arch="amd64" ;;
  esac

  if command -v docker >/dev/null 2>&1; then
    docker build \
      --platform "linux/${container_arch}" \
      --build-arg "ARCH=${target_arch}" \
      --build-arg "NODE_VERSION=22.23.5" \
      --target runtime-deps \
      -f "${ROOT_DIR}/build/Dockerfile.netcatty-runtime" \
      -t "netcatty-runtime-${target_arch}" \
      "${ROOT_DIR}"
    log "rebuilding native addons in linux/${container_arch}"
    docker run --rm \
      -v "${STAGE_DIR}:/workspace" \
      "netcatty-runtime-${target_arch}" \
      bash -lc 'cd /workspace && npm rebuild --omit=dev node-pty serialport'
    return
  fi

  # Native fallback: run on an armhf/arm64 host.
  (cd "${STAGE_DIR}" && npm rebuild --omit=dev node-pty serialport)
}

rm -rf "${STAGE_DIR}"
mkdir -p "${STAGE_DIR}/electron" "${STAGE_DIR}/dist" "${ARTIFACT_DIR}"

# ── Renderer + preload ────────────────────────────────────────────
log "copying renderer build"
cp -a "${NETCATTY_SOURCE_DIR}/dist/." "${STAGE_DIR}/dist/"
cp -a "${NETCATTY_SOURCE_DIR}/electron/." "${STAGE_DIR}/electron/"
# Skills are read by the AI bridge from app.asar.unpacked equivalents.
[[ -d "${NETCATTY_SOURCE_DIR}/skills" ]] && cp -a "${NETCATTY_SOURCE_DIR}/skills" "${STAGE_DIR}/skills"
[[ -f "${NETCATTY_SOURCE_DIR}/package.json" ]] && cp "${NETCATTY_SOURCE_DIR}/package.json" "${STAGE_DIR}/package.json"
[[ -f "${NETCATTY_SOURCE_DIR}/package-lock.json" ]] && cp "${NETCATTY_SOURCE_DIR}/package-lock.json" "${STAGE_DIR}/package-lock.json"

# ── Headless runtime ──────────────────────────────────────────────
log "building headless browser bundles"
if [[ ! -d "${HEADLESS_DIR}/node_modules/esbuild" ]]; then
  log "installing headless build dependencies (esbuild)"
  (cd "${HEADLESS_DIR}" && npm ci --no-audit --no-fund)
fi
(
  cd "${HEADLESS_DIR}"
  NETCATTY_DIR="${NETCATTY_SOURCE_DIR}" node scripts/build-browser.cjs
)
mkdir -p "${STAGE_DIR}/headless"
cp -a "${HEADLESS_DIR}/dist/public/." "${STAGE_DIR}/headless/public/"
mkdir -p "${STAGE_DIR}/headless/server"
cp -a "${HEADLESS_DIR}/src/server/." "${STAGE_DIR}/headless/server/"
cp -a "${HEADLESS_DIR}/src/browser/." "${STAGE_DIR}/headless/browser-src/"
mkdir -p "${STAGE_DIR}/headless/scripts"
cp "${HEADLESS_DIR}/scripts/build-browser.cjs" "${STAGE_DIR}/headless/scripts/" 2>/dev/null || true
cp "${HEADLESS_DIR}/scripts/set-password.cjs" "${STAGE_DIR}/headless/scripts/"
cp "${HEADLESS_DIR}/scripts/mcp-stdio.cjs" "${STAGE_DIR}/headless/scripts/"
cp "${HEADLESS_DIR}/package.json" "${STAGE_DIR}/headless/package.json"
cp "${HEADLESS_DIR}/package-lock.json" "${STAGE_DIR}/headless/package-lock.json" 2>/dev/null || true
# stdio MCP launcher sits at /opt/netcatty/headless/mcp-stdio for clients.
cp "${HEADLESS_DIR}/scripts/mcp-stdio.cjs" "${STAGE_DIR}/headless/mcp-stdio"
chmod 0755 "${STAGE_DIR}/headless/mcp-stdio"

# ── Production node_modules ───────────────────────────────────────
log "installing production dependencies"
if [[ "${SKIP_NATIVE}" == "1" ]]; then
  (cd "${STAGE_DIR}" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
else
  # Install the JS tree on the host, then rebuild native addons inside the
  # target ABI container so node-pty/serialport link against armhf libc.
  (cd "${STAGE_DIR}" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  run_native_install "${ARCH}"
fi

# Strip build-only packages that the runtime never imports. This keeps the
# image small on a 1 GB board.
log "pruning unused packages"
node "${SCRIPT_DIR}/prune-node-modules.cjs" "${STAGE_DIR}"

# ── Service + config ──────────────────────────────────────────────
mkdir -p "${STAGE_DIR}/service"
cp -a "${ROOT_DIR}/build/service/." "${STAGE_DIR}/service/"

# ── Pack ──────────────────────────────────────────────────────────
log "packing ${ARTIFACT}"
tar -C "${STAGE_DIR}" -czf "${ARTIFACT}" .
log "done: ${ARTIFACT} ($(du -h "${ARTIFACT}" | cut -f1))"

