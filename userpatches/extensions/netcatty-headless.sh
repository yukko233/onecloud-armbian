# @description Installs the Netcatty headless Web UI + external MCP runtime into /opt/netcatty, with a systemd unit, zram boot tuning and a first-boot Web password. Requires a Debian Minimal image on an armhf board (OneCloud/玩客云).

function extension_prepare_config__netcatty_headless() {
	case "${DISTRIBUTION}" in
		Debian) ;;
		*) exit_with_error "Netcatty headless is only supported on Debian (got ${DISTRIBUTION})" ;;
	esac
	case "${RELEASE}" in
		trixie|bookworm) ;;
		*) exit_with_error "Netcatty headless requires Debian trixie or bookworm (got ${RELEASE})" ;;
	esac
	case "${ARCH}" in
		armhf) ;;
		*) exit_with_error "Netcatty headless targets 32-bit ARM (armhf); got ${ARCH}" ;;
	esac
	[[ "${MINIMAL}" == "yes" ]] || display_alert "Netcatty headless" "A Minimal image is recommended; the panel is browser-only." "wrn"

	EXTRA_IMAGE_SUFFIXES+=("-netcatty")
	display_alert "Netcatty headless" "Web UI :8080 + optional MCP :47391 on ${BOARD_NAME}" "info"
}

function pre_customize_image__netcatty_headless_zram() {
	# OneCloud (Amlogic S805) has 1 GB RAM. Ask the kernel for zswap so the
	# Node runtime and the browser tab stay responsive. Armbian's own zram
	# generator remains in charge when it is installed.
	if [[ -f "${SDCARD}/boot/armbianEnv.txt" ]]; then
		if ! grep -q "zswap.enabled" "${SDCARD}/boot/armbianEnv.txt"; then
			printf 'extraargs+=zswap.enabled=1 zswap.max_pool_percent=25\n' >> "${SDCARD}/boot/armbianEnv.txt"
		fi
	fi
}

function post_repo_customize_image__netcatty_headless() {
	display_alert "Netcatty headless" "installing runtime into /opt/netcatty" "info"

	local pkg="${SRC}/userpatches/artifacts/netcatty-runtime-${NETCATTY_VERSION:-0.0.0}-${ARCH}.tar.gz"
	if [[ ! -f "${pkg}" ]]; then
		# Convenience fallback: build the runtime from the Netcatty checkout.
		# Set NETCATTY_SOURCE_DIR to a built checkout (dist/ + node_modules).
		display_alert "Netcatty headless" "runtime tarball missing; attempting to build it" "wrn"
		if [[ -n "${NETCATTY_SOURCE_DIR:-}" && -f "${NETCATTY_SOURCE_DIR}/dist/index.html" ]]; then
			mkdir -p "${SRC}/userpatches/artifacts"
			NETCATTY_SOURCE_DIR="${NETCATTY_SOURCE_DIR}" NETCATTY_TARGET_ARCH="${ARCH}" \
				"${SRC}/../armbian/build/netcatty-package.sh" --arch "${ARCH}"
		fi
	fi
	if [[ ! -f "${pkg}" ]]; then
		exit_with_error "Netcatty runtime package missing: ${pkg}" "Build it with build/netcatty-package.sh --arch ${ARCH}"
	fi

	install -d -m 0755 "${SDCARD}"/opt/netcatty
	tar -C "${SDCARD}"/opt/netcatty -xzf "${pkg}"
	chroot_sdcard chmod 0755 /opt/netcatty/headless/server/start.cjs
	chroot_sdcard chmod 0755 /opt/netcatty/headless/mcp-stdio 2>/dev/null || true

	# ── Node.js 22 for armhf ─────────────────────────────────────────
	if ! chroot_sdcard node --version >/dev/null 2>&1; then
		install_node_armhf
	fi

	# ── Service + defaults ───────────────────────────────────────────
	install -m 0644 "${SRC}/userpatches/extensions/netcatty-headless/netcatty-headless.service" \
		"${SDCARD}"/etc/systemd/system/netcatty-headless.service
	install -m 0644 "${SRC}/userpatches/extensions/netcatty-headless/netcatty-headless.env" \
		"${SDCARD}"/etc/default/netcatty-headless
	install -d -m 0755 "${SDCARD}"/var/lib/netcatty

	chroot_sdcard systemctl enable netcatty-headless.service >/dev/null 2>&1 || true

	# ── First-boot password (printed in the service log) ─────────────
	if [[ -n "${NETCATTY_HEADLESS_PASSWORD:-}" ]]; then
		chroot_sdcard sh -c "printf '%s\n' '${NETCATTY_HEADLESS_PASSWORD}' > /var/lib/netcatty/web-password && chmod 0600 /var/lib/netcatty/web-password"
		display_alert "Netcatty headless" "Web UI password preconfigured" "info"
	else
		display_alert "Netcatty headless" "First boot generates a password in the service log" "wrn"
	fi

	# ── Firewall hints (no-op when ufw is absent) ────────────────────
	if chroot_sdcard sh -c 'command -v ufw >/dev/null 2>&1'; then
		chroot_sdcard ufw allow 8080/tcp comment 'Netcatty Web UI' >/dev/null 2>&1 || true
		chroot_sdcard ufw allow 47391/tcp comment 'Netcatty external MCP' >/dev/null 2>&1 || true
	fi

	display_alert "Netcatty headless" "installed: http://<board-ip>:8080  MCP: http://<board-ip>:47391/mcp" "info"
}

function install_node_armhf() {
	display_alert "Netcatty headless" "installing Node.js 22 LTS for armhf" "info"
	local node_version="${NETCATTY_NODE_VERSION:-v22.23.5}"
	local node_arch="linux-armv7l"
	local base="https://nodejs.org/dist/${node_version}"
	local tarball="node-${node_version}-${node_arch}.tar.xz"
	local cache_dir="${SRC}/cache"
	mkdir -p "${cache_dir}"

	if [[ ! -f "${cache_dir}/${tarball}" ]]; then
		run_host_command_logged curl --fail --location --max-time 120 \
			"${base}/${tarball}" --output "${cache_dir}/${tarball}"
	fi
	run_host_command_logged curl --fail --location --max-time 120 \
		"${base}/SHASUMS256.txt" --output "${cache_dir}/SHASUMS256-${node_version}.txt"
	grep " ${tarball}\$" "${cache_dir}/SHASUMS256-${node_version}.txt" > "${cache_dir}/${tarball}.sha256"
	(
		cd "${cache_dir}"
		run_host_command_logged sha256sum --check "${tarball}.sha256"
	)

	chroot_sdcard apt-get update
	chroot_sdcard apt-get install -y --no-install-recommends xz-utils ca-certificates

	install -d -m 0755 "${SDCARD}"/usr/local/lib/nodejs
	tar -C "${SDCARD}"/usr/local/lib/nodejs -xJf "${cache_dir}/${tarball}"
	local node_dir="/usr/local/lib/nodejs/node-${node_version}-${node_arch}"
	chroot_sdcard ln -sf "${node_dir}/bin/node" /usr/local/bin/node
	chroot_sdcard ln -sf "${node_dir}/bin/npm" /usr/local/bin/npm
	chroot_sdcard ln -sf "${node_dir}/bin/npx" /usr/local/bin/npx
	chroot_sdcard node --version
}
