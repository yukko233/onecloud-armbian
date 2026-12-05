# onecloud-armbian

Armbian **OneCloud (玩客云)** firmware with the **Netcatty headless** web panel
preinstalled. Builds run on GitHub Actions and produce:

- `Armbian-...-Onecloud_trixie_current_*-netcatty_minimal.img.xz` — flashable SD/eMMC image
- `onecloud-netcatty.burn.img` — Amlogic burn package for the snail card / AML burning tool

Board: Amlogic S805 (armhf, 1 GB RAM, 8 GB eMMC) · Base: Debian Trixie Minimal · No desktop.

---

## What gets installed

| Path | Content |
| --- | --- |
| `/opt/netcatty` | Netcatty renderer + Electron bridges (headless Node runtime) |
| `/opt/netcatty/headless/server` | WebSocket RPC + Electron shim + state store |
| `/etc/systemd/system/netcatty-headless.service` | systemd unit |
| `/etc/default/netcatty-headless` | runtime environment |
| `/var/lib/netcatty` | vault/settings state, logs, generated web password |

- Web UI: `http://<board-ip>:8080` (password auth, generated on first boot)
- External MCP: `http://<board-ip>:47391/mcp` (off by default, enable in Settings → AI)
- stdio MCP: `/opt/netcatty/headless/mcp-stdio`

---

## Build (GitHub Actions)

1. Push this repo to GitHub.
2. Actions → **OneCloud Netcatty Headless** → Run workflow.
   - `release`: `trixie` (default) or `bookworm`
   - `netcatty_ref`: Netcatty branch/tag (default `main`)
3. Download artifacts from the run.

The workflow does three things:

1. builds Netcatty's renderer and the armhf headless runtime (native addons compiled in an armhf container under QEMU),
2. runs Armbian `compile.sh` for `BOARD=onecloud`,
3. extracts boot/rootfs and packs `onecloud-netcatty.burn.img` with [AmlImg](https://github.com/hzyitc/AmlImg) using the [u-boot-onecloud](https://github.com/hzyitc/u-boot-onecloud) bootloader.

---

## Build locally (Linux + Docker)

```bash
# 1. Netcatty renderer + arms runtime
NETCATTY_SOURCE_DIR=/path/to/Netcatty ./build/netcatty-package.sh --arch armhf
mkdir -p userpatches/artifacts
cp build/artifacts/netcatty-runtime-0.0.0-armhf.tar.gz userpatches/artifacts/

# 2. Armbian image
git clone --depth 1 https://github.com/armbian/build.git ../armbian-build
cd ../armbian-build
USERPATCHES_PATH=$OLDPWD/userpatches ./compile.sh netcatty

# 3. Burn package (optional)
cd -
./build/make-burn.sh --img ../armbian-build/output/images/*.img \
  --uboot eMMC.burn.img --amlimg AmlImg --out output/onecloud-netcatty.burn.img
```

---

## First boot

- Default login: `root` / `1234` (Armbian first-login flow; change it on first login)
- Web UI password: generated on first service start
  ```bash
  journalctl -u netcatty-headless | grep -A4 "first-boot Web UI password"
  cat /var/lib/netcatty/web-password
  ```

## Flash

- **SD/eMMC**: write the `.img.xz` with balenaEtcher (or `xzcat ... | dd`).
- **Burn package**: use the snail card / AML burning tool with `onecloud-netcatty.burn.img`.

## Layout

```
netcatty-headless/    headless Web + MCP runtime (Node, no Electron)
userpatches/          Armbian extension + build config
build/                runtime packaging, burn packaging, service templates
.github/workflows/    CI build
```

## Notes

- The Armbian side only uses upstream `armbian/build`; the OneCloud board support
  lives there already (`BOARD=onecloud`).
- `KERNEL_BTF=no` and `KERNEL_GIT=shallow` keep the 4 GB build host and CI fast.
- `FIXED_IMAGE_SIZE=4096` is required: the rootfs is ~3.2 GiB.
