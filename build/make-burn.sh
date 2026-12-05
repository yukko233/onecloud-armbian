#!/usr/bin/env bash
#
# Build an Amlogic "burn" image (.burn.img) from an Armbian image.
#
# This mirrors the official hzyitc/armbian-onecloud CI flow:
#   1. unpack the u-boot burn image (eMMC.burn.img) with AmlImg
#   2. extract boot + rootfs partitions from the Armbian .img
#   3. convert both to Android sparse images (img2simg)
#   4. write VERIFY files and append partition commands
#   5. pack everything with AmlImg
#
# Usage:
#   ./build/make-burn.sh --img output/images/*.img \
#       --uboot eMMC.burn.img --amlimg AmlImg --out out/name.burn.img
#
# Requirements: AmlImg (x86_64 Linux), img2simg (android-sdk-libsparse-utils),
# python3, dd, sha1sum.

set -euo pipefail

IMG=""
UBOOT=""
AMLIMG=""
OUT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --img) IMG="$2"; shift 2 ;;
    --uboot) UBOOT="$2"; shift 2 ;;
    --amlimg) AMLIMG="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

[[ -f "$IMG" ]] || { echo "image not found: $IMG" >&2; exit 1; }
[[ -f "$UBOOT" ]] || { echo "u-boot burn image not found: $UBOOT" >&2; exit 1; }
[[ -x "$AMLIMG" ]] || { echo "AmlImg not executable: $AMLIMG" >&2; exit 1; }
[[ -n "$OUT" ]] || { echo "--out is required" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

echo "== unpack u-boot burn image =="
mkdir -p "$WORK/burn"
"$AMLIMG" unpack "$UBOOT" "$WORK/burn/"
ls -la "$WORK/burn/"

echo "== extract Armbian partitions =="
python3 - "$IMG" "$WORK" <<'PY'
import struct
import subprocess
import sys

img, work = sys.argv[1], sys.argv[2]
with open(img, "rb") as f:
    mbr = f.read(512)

parts = []
for i in range(4):
    e = mbr[446 + 16 * i : 446 + 16 * (i + 1)]
    if not any(e):
        continue
    lba, nsec = struct.unpack("<II", e[8:16])
    parts.append((i, lba, nsec))

if len(parts) < 2:
    raise SystemExit(f"expected 2 partitions, found {len(parts)}")

for index, (name, sector, count) in enumerate([("boot", parts[0][1], parts[0][2]), ("rootfs", parts[1][1], parts[1][2])]):
    dst = f"{work}/burn/{name}.img"
    print(f"{name}: start={sector} sectors={count} -> {dst}")
    subprocess.run(
        ["dd", f"if={img}", f"of={dst}", "bs=512", f"skip={sector}", f"count={count}", "status=none"],
        check=True,
    )
PY

echo "== sparse convert =="
img2simg "$WORK/burn/boot.img" "$WORK/burn/boot.simg"
img2simg "$WORK/burn/rootfs.img" "$WORK/burn/rootfs.simg"
rm -f "$WORK/burn/boot.img" "$WORK/burn/rootfs.img"

echo "== verify files =="
echo -n "sha1sum $(sha1sum "$WORK/burn/boot.simg" | awk '{print $1}')" > "$WORK/burn/boot.VERIFY"
echo -n "sha1sum $(sha1sum "$WORK/burn/rootfs.simg" | awk '{print $1}')" > "$WORK/burn/rootfs.VERIFY"
cat "$WORK/burn/boot.VERIFY" "$WORK/burn/rootfs.VERIFY"

echo "== commands =="
cat >> "$WORK/burn/commands.txt" <<'EOF'
PARTITION:boot:sparse:boot.simg
VERIFY:boot:normal:boot.VERIFY
PARTITION:rootfs:sparse:rootfs.simg
VERIFY:rootfs:normal:rootfs.VERIFY
EOF
cat "$WORK/burn/commands.txt"

echo "== pack =="
mkdir -p "$(dirname "$OUT")"
rm -f "$OUT"
"$AMLIMG" pack "$OUT" "$WORK/burn/"
ls -la "$OUT"
sha256sum "$OUT"
