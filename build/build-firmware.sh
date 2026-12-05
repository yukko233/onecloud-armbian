#!/usr/bin/env bash
#
# Build the Armbian image for OneCloud with the Netcatty headless runtime.
#
# Run this on a Linux host. It needs the Armbian build framework at
# F:\github\build (or set ARMBIAN_BUILD_DIR), Docker or a native toolchain,
# and a Netcatty checkout at ../Netcatty (or set NETCATTY_SOURCE_DIR).
#
# Usage:
#   ./build/build-firmware.sh
#   ./build/build-firmware.sh --skip-netcatty-build
#   ./build/build-firmware.sh --arch armhf --release trixie

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARMBIAN_BUILD_DIR="${ARMBIAN_BUILD_DIR:-${ROOT_DIR}/../build}"
NETCATTY_SOURCE_DIR="${NETCATTY_SOURCE_DIR:-${ROOT_DIR}/../Netcatty}"
ARCH="${NETCATTY_TARGET_ARCH:-armhf}"
RELEASE="${NETCATTY_RELEASE:-trixie}"
SKIP_NETCATTY_BUILD=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --arch armhf|arm64|x86_64   Target architecture (default: armhf)
  --release trixie|bookworm   Debian release (default: trixie)
  --skip-netcatty-build       Reuse build/artifacts/netcatty-runtime-*.tar.gz
  -h, --help                  Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch) ARCH="$2"; shift 2 ;;
    --release) RELEASE="$2"; shift 2 ;;
    --skip-netcatty-build) SKIP_NETCATTY_BUILD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

[[ -f "${ARMBIAN_BUILD_DIR}/compile.sh" ]] || {
  echo "Armbian build framework not found at ${ARMBIAN_BUILD_DIR}" >&2
  exit 1
}

mkdir -p "${ROOT_DIR}/userpatches/artifacts"

# ── 1. Netcatty runtime package ───────────────────────────────────
if [[ "${SKIP_NETCATTY_BUILD}" != "1" ]]; then
  echo "[build-firmware] building Netcatty runtime for ${ARCH}"
  NETCATTY_SOURCE_DIR="${NETCATTY_SOURCE_DIR}" \
  NETCATTY_TARGET_ARCH="${ARCH}" \
    "${ROOT_DIR}/build/netcatty-package.sh" --arch "${ARCH}"
fi

RUNTIME_PKG="${ROOT_DIR}/userpatches/artifacts/netcatty-runtime-0.0.0-${ARCH}.tar.gz"
[[ -f "${RUNTIME_PKG}" ]] || {
  echo "Runtime package missing: ${RUNTIME_PKG}" >&2
  exit 1
}

# ── 2. Armbian image ──────────────────────────────────────────────
echo "[build-firmware] building Armbian image for onecloud/${RELEASE}"
cd "${ARMBIAN_BUILD_DIR}"
USERPATCHES_PATH="${ROOT_DIR}/userpatches" \
  ./compile.sh \
  "userpatches/config-netcatty.conf" \
  RELEASE="${RELEASE}" \
  BOARD=onecloud \
  BRANCH=current \
  BUILD_MINIMAL=yes \
  ENABLE_EXTENSIONS=netcatty-headless

echo "[build-firmware] image written to ${ARMBIAN_BUILD_DIR}/output/images/"
