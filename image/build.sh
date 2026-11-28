#!/usr/bin/env bash
# Build the Omarchy root image for unkernel: build/distros/omarchy.ext4.
#
# Arch Linux ARM (aarch64, the architecture unkernel runs) with Omarchy's
# packages from its aarch64 repository, plus unkernel's guest contract
# (image/rootfs: kw-init, the power commands, sudo for `user`). The build
# runs in an arm64 Linux container (Docker: OrbStack or Docker Desktop on an
# Apple Silicon Mac runs it natively), started from the official Arch Linux
# ARM root tarball.
#
#   image/build.sh          # build (the tarball and the package cache are kept)
#   image/build.sh --clean  # drop the build container image first
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
out="$root/build"
cache="$out/cache"
mkdir -p "$cache" "$out/distros"

# Arch Linux ARM mirrors, fastest first (the geo redirect of mirror.archlinuxarm.org
# can pick a slow one). The first one serves the tarball; all go into the
# build's and the image's mirror list.
ALARM_MIRRORS=${ALARM_MIRRORS:-"http://dk.mirror.archlinuxarm.org http://de4.mirror.archlinuxarm.org http://fl.us.mirror.archlinuxarm.org http://mirror.archlinuxarm.org"}
url="${ALARM_MIRRORS%% *}/os/ArchLinuxARM-aarch64-latest.tar.gz"
tarball="$cache/ArchLinuxARM-aarch64-latest.tar.gz"
if [ ! -s "$tarball" ]; then
	# One connection to a mirror is slow (hundreds of KB/s): fetch PARTS byte
	# ranges at once from TARBALL_MIRRORS (default: the first, fastest mirror),
	# join them and check the md5 the first mirror publishes.
	size=$(curl -fsIL "$url" | tr -d '\r' | awk 'tolower($1) == "content-length:" { n = $2 } END { print n }')
	[ -n "$size" ] && [ "$size" -gt 0 ] || { echo "no size for $url" >&2; exit 1; }
	want=$(curl -fsL "$url.md5" | cut -d' ' -f1)
	read -r -a mirrors <<< "${TARBALL_MIRRORS:-${ALARM_MIRRORS%% *}}"
	parts=${PARTS:-16}
	chunk=$(( (size + parts - 1) / parts ))
	echo "== downloading $((size / 1048576)) MiB in $parts ranges from ${#mirrors[@]} mirrors"
	pids=()
	for i in $(seq 0 $((parts - 1))); do
		from=$((i * chunk)); to=$((from + chunk - 1)); [ $to -lt $size ] || to=$((size - 1))
		m=${mirrors[$((i % ${#mirrors[@]}))]}
		curl -fsSL --retry 5 --retry-all-errors -r "$from-$to" -o "$tarball.$i" "$m/os/ArchLinuxARM-aarch64-latest.tar.gz" &
		pids+=($!)
	done
	for p in "${pids[@]}"; do wait "$p"; done
	cat $(for i in $(seq 0 $((parts - 1))); do echo "$tarball.$i"; done) > "$tarball.part"
	got=$( (md5sum "$tarball.part" 2>/dev/null || md5 -r "$tarball.part") | cut -d' ' -f1)
	if [ "$want" != "$got" ]; then echo "md5 mismatch: want $want, got $got" >&2; rm -f "$tarball.part" "$tarball".[0-9]*; exit 1; fi
	rm -f "$tarball".[0-9]*
	mv "$tarball.part" "$tarball"
fi

image=omajs-alarm-build
[ "${1:-}" != --clean ] || docker image rm -f "$image" >/dev/null 2>&1 || true
if ! docker image inspect "$image" >/dev/null 2>&1; then
	echo "== importing the Arch Linux ARM root as $image"
	docker import --platform linux/arm64 "$tarball" "$image"
fi

echo "== building in the container"
docker run --rm --privileged --platform linux/arm64 -e ALARM_MIRRORS="$ALARM_MIRRORS" \
	-v "$here:/work:ro" -v "$out:/out" -v omajs-pacman-cache:/var/cache/pacman/pkg \
	"$image" /bin/bash /work/inside.sh
ls -lh "$out/distros/"
