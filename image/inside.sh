#!/bin/bash
# The image build, inside the arm64 build container (image/build.sh): the
# container is Arch Linux ARM's root tarball; it pacstraps a fresh root
# with image/packages.txt, adds unkernel's guest contract and Omarchy's user,
# and writes /out/distros/omarchy.ext4 (labelled kwroot: unkernel's base
# mounts the disk with that label read-only under its overlay root).
set -euo pipefail
say() { echo "== $*"; }
stage=/rootfs
out=/out/distros
KEYRING=omarchy-keyring-20251027-1-any.pkg.tar.zst
KEYRING_SHA256=cce48c07cfc2b97e198df1bc81705db2921685032fe39f18b4ddfd84264b5967

say "build environment: mirrors and keyrings"
cp /work/pacman.conf /etc/pacman.conf
: > /etc/pacman.d/mirrorlist
for m in ${ALARM_MIRRORS:-http://mirror.archlinuxarm.org}; do echo "Server = $m/\$arch/\$repo" >> /etc/pacman.d/mirrorlist; done
rm -rf /etc/pacman.d/gnupg
pacman-key --init >/dev/null
pacman-key --populate archlinuxarm >/dev/null
curl -fsSL -o "/tmp/$KEYRING" "https://pkgs.omarchy.org/stable/aarch64/$KEYRING"
echo "$KEYRING_SHA256  /tmp/$KEYRING" | sha256sum -c -
pacman -U --noconfirm "/tmp/$KEYRING" >/dev/null
pacman-key --populate omarchy >/dev/null
pacman -Sy --noconfirm --needed arch-install-scripts e2fsprogs >/dev/null

say "pacstrap"
rm -rf "$stage"
mkdir -p "$stage"
mapfile -t packages < <(grep -v -E '^\s*(#|$)' /work/packages.txt)
# -c: the container's package cache (a volume: kept between builds); -P: our pacman.conf in the image.
# Without -G and -M the image gets this keyring (with Omarchy's keys) and the mirror list.
pacstrap -c -P "$stage" "${packages[@]}"

say "Caelestia's locked ARM64 shell, CLI, Qt and native QML modules"
[ "$(uname -m)" = aarch64 ] || { echo 'The builder must execute aarch64 programs' >&2; exit 1; }
pacman -S --needed --noconfirm nix git
export NIX_REMOTE=local
export NIX_CONFIG=$'experimental-features = nix-command flakes\nsandbox = false\nbuild-users-group =\nmax-jobs = 1\ncores = 2'
# Keep the release's own flake.lock intact: qs plugins must not load the rolling Arch Qt.
ref=github:caelestia-dots/shell/d999d4878ee4cec134168e60d913714566a8cfa6
shell=$(nix build --no-write-lock-file --no-link --print-out-paths "$ref#with-cli")
[ -x "$shell/bin/caelestia-shell" ]
mkdir -p "$stage/nix/store" "$stage/usr/local/bin" "$stage/usr/share/caelestia-build"
nix-store -qR "$shell" > "$stage/usr/share/caelestia-build/closure.txt"
while IFS= read -r path; do cp -a "$path" "$stage/nix/store/"; done < "$stage/usr/share/caelestia-build/closure.txt"
ln -s "$shell/bin/caelestia-shell" "$stage/usr/local/bin/caelestia-shell"
cli=$(find "$stage/nix/store" -path '*/bin/caelestia' -print -quit)
test -n "$cli"
ln -s "${cli#"$stage"}" "$stage/usr/local/bin/caelestia"
arch-chroot "$stage" /usr/local/bin/caelestia --help >/dev/null
arch-chroot "$stage" /usr/local/bin/caelestia-shell --help >/dev/null

say "unkernel's guest contract"
cp -a /work/rootfs/. "$stage/"
chown -R root:root "$stage/usr/local" "$stage/etc/sudoers.d"
chmod 440 "$stage/etc/sudoers.d/kw-user"
echo omarchy > "$stage/usr/lib/kw-distro"
version=$(cat "$stage/usr/share/omarchy/version" 2>/dev/null || echo unknown)
echo "omarchy-$version-$(date -u +%Y%m%d%H%M)" > "$stage/usr/lib/kw-image"
# Interactive shells get the kw layer's settings (unkernel's Debian does the same).
echo '[ -r /usr/lib/kw/shrc ] && . /usr/lib/kw/shrc' >> "$stage/etc/bash.bashrc"

say "system settings"
echo omarchy > "$stage/etc/hostname"
sed -i 's/^#\(en_US.UTF-8 UTF-8\)/\1/' "$stage/etc/locale.gen"
arch-chroot "$stage" locale-gen >/dev/null
echo LANG=en_US.UTF-8 > "$stage/etc/locale.conf"
ln -sf /usr/share/zoneinfo/UTC "$stage/etc/localtime"
# kw-init writes a machine id per machine.
: > "$stage/etc/machine-id"

say "the user (uid 1000, Omarchy's /etc/skel)"
groups=wheel,audio,video,input,users
# seatd's group: its socket is for this group (kw-init runs seatd -g seat).
if arch-chroot "$stage" getent group seat >/dev/null; then groups="$groups,seat"; fi
arch-chroot "$stage" useradd -m -u 1000 -U -G "$groups" -s /bin/bash user
arch-chroot "$stage" passwd -d user >/dev/null
chmod 700 "$stage/home/user"
say "the user's Omarchy settings for a browser tab"
# Idle off: no screensaver, no lock (the user has no password to unlock with; 0 disables each).
arch-chroot "$stage" jq '.idle.screensaver = 0 | .idle.lock = 0' /home/user/.config/omarchy/shell.json > /tmp/shell.json
install -o 1000 -g 1000 -m 644 /tmp/shell.json "$stage/home/user/.config/omarchy/shell.json"
# Scale 1: the page offers the tab's size in CSS pixels as the monitor's mode.
cat >> "$stage/home/user/.config/hypr/monitors.lua" <<'EOF'

-- omajs: the monitor is the browser tab, in CSS pixels; Hyprland's automatic scale would enlarge it.
hl.monitor({ output = "", mode = "preferred", position = "auto", scale = 1 })
hl.env("GDK_SCALE", "1")
EOF
# Select a single startup graph: the stock config also starts Omarchy's shell.
install -o 1000 -g 1000 -m 644 /work/caelestia/hyprland.lua "$stage/home/user/.config/hypr/hyprland.lua"
install -d -o 1000 -g 1000 "$stage/home/user/.config/caelestia"
install -o 1000 -g 1000 -m 644 /work/caelestia/shell.json "$stage/home/user/.config/caelestia/shell.json"
# foot as the terminal (xdg-terminal-exec reads this list first).
install -d -o 1000 -g 1000 "$stage/home/user/.config"
echo foot.desktop > "$stage/home/user/.config/xdg-terminals.list"
chown 1000:1000 "$stage/home/user/.config/xdg-terminals.list"

say "cleaning"
rm -rf "$stage/var/cache/pacman/pkg/"* "$stage/var/lib/pacman/sync/"* "$stage/var/log/"*.log
find "$stage/usr/share/man" -mindepth 1 -maxdepth 1 ! -name 'man*' -exec rm -rf {} + 2>/dev/null || true

say "image"
bytes=$(du -sb "$stage" | cut -f1)
files=$(find "$stage" | wc -l)
blocks=$(( (bytes * 13 / 10 + 512 * 1024 * 1024) / 4096 ))
mkdir -p "$out"
rm -f "$out/omarchy.ext4.tmp"
mke2fs -q -F -t ext4 -b 4096 -m 0 -N $((files + 65536)) -L kwroot -d "$stage" "$out/omarchy.ext4.tmp" "$blocks"
e2fsck -fn "$out/omarchy.ext4.tmp" >/dev/null
# As small as the files allow: the image is read-only (the guest's changes go to its data disk), and smaller is less to upload.
e2fsck -fy "$out/omarchy.ext4.tmp" >/dev/null 2>&1 || true
resize2fs -M "$out/omarchy.ext4.tmp" >/dev/null 2>&1
blocks=$(dumpe2fs -h "$out/omarchy.ext4.tmp" 2>/dev/null | awk -F: '/^Block count/ { gsub(/ /, "", $2); print $2 }')
truncate -s $((blocks * 4096)) "$out/omarchy.ext4.tmp"
e2fsck -fn "$out/omarchy.ext4.tmp" >/dev/null
mv "$out/omarchy.ext4.tmp" "$out/omarchy.ext4"
cat "$stage/usr/lib/kw-image" > "$out/omarchy.id"
say "done: $(cat "$out/omarchy.id"), $((bytes / 1048576)) MiB of files, $(du -h "$out/omarchy.ext4" | cut -f1) image"
