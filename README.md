# omajs

**[Omarchy](https://omarchy.org) — the real one — running in a browser tab.** Try it: **<https://omajs.levlad.cc>** (Chrome or Edge).

No VM, no server, no remote desktop. The tab boots a real Linux kernel compiled to WebAssembly, which boots Arch Linux ARM with Omarchy's own packages. Hyprland, the Omarchy shell, its menus, keybindings, themes and scripts are the unmodified Omarchy binaries. The page only shows the GPU's screen and passes the keyboard and mouse through.

![Omarchy in a browser tab](docs/desktop.png)

> **Built on [unkernel](https://github.com/pithings/unkernel)** by [Pooya Parsa](https://github.com/pi0): the Linux kernel compiled to WebAssembly, with an aarch64 CPU for user programs and a virtio-gpu that renders through WebGL2. Everything here stands on it. omajs adds an Omarchy root image and a page that shows it.

## How it works

```
 Browser tab (Chrome)
 ├─ omajs page            canvas ← the GPU's screen        keyboard/mouse → evdev
 └─ unkernel (Web Worker)
    ├─ Linux 7.3 kernel   compiled to WebAssembly, 4 CPUs
    ├─ kwemu              aarch64 CPU: runs the distro's programs as they are (JIT to WebAssembly)
    └─ virtio-gpu         guest Mesa (virgl) → virglrenderer (wasm) → WebGL2 → the real GPU
       └─ Arch Linux ARM + Omarchy 4.5 (aarch64 packages, unmodified)
          └─ Hyprland → Omarchy shell (Quickshell), foot, btop, Neovim, ...
```

- **Nothing of Omarchy is compiled for the web.** The kernel is WebAssembly; Omarchy is the aarch64 build from Omarchy's own package repository, run by unkernel's CPU. `pacman -Syu` in the guest updates it like any other machine.
- **The GPU is real.** Hyprland's GL calls go through virgl to the page's WebGL2, which runs on the host GPU (ANGLE Metal on a Mac). Drawing is fast; CPU-heavy code is what is slow.
- **Your changes persist.** The image is read-only; everything you change (settings, files, installed packages) is kept in the browser's IndexedDB.

## Requirements

- **To build the image:** Docker that runs `linux/arm64` containers. An Apple Silicon Mac with [OrbStack](https://orbstack.dev) or Docker Desktop runs them natively; an x86 machine needs QEMU user emulation (slow). About 10 GB of free disk.
- **To run it:** Node 24+, pnpm, and Chrome or Edge 137+ (WebAssembly JSPI). Firefox 153+ and Safari 27+ run unkernel too, but omajs is tested in Chrome only.

## Quick start

```sh
pnpm install
pnpm image      # build/distros/omarchy.ext4: Arch Linux ARM + Omarchy (about 10 minutes the first time)
pnpm dev        # http://localhost:5173
```

Open <http://localhost:5173> in Chrome. Use `localhost`, not `127.0.0.1`: the network proxy accepts only known origins.

| What | Local (`pnpm dev`) | omajs.levlad.cc |
| --- | --- | --- |
| Linux boots, Hyprland's first frame | about 4 s | about 80 s |
| Bar and menus usable | about 40 s | about 2.5 min |
| Wallpaper drawn | 1 to 3 min | a few minutes |
| SUPER+RETURN opens a terminal | under 1 s | under 1 s |

Times after page load, M4 Pro, Chrome. Over the internet the boot waits on hundreds of small reads of the image, one after another; see Known issues.

| | |
| --- | --- |
| ![The Omarchy menu](docs/menu.png) | ![The console overlay](docs/console.png) |
| The Omarchy menu (SUPER+SPACE) | The console overlay (Ctrl+Alt+`): kernel console and a shell |

## Using it

It is Omarchy, so Omarchy's [hotkeys](https://learn.omacom.io/2/the-omarchy-manual) apply: SUPER+SPACE for the menu, SUPER+RETURN for a terminal, SUPER+K for the keybindings.

- **SUPER** is Cmd on a Mac. The browser keeps a few Cmd chords (Cmd+W, Cmd+Q, Cmd+Tab) for itself; in fullscreen with Keyboard Lock they reach Omarchy too.
- **Ctrl+Alt+`** opens a console over the screen: the kernel console and a shell (as `user`, with sudo). Logs: `/run/kw-omarchy.log`, `/run/user/1000/omajs-session.log`, `/run/user/1000/hypr/*/hyprland.log`, `/run/user/1000/omarchy-shell.log`.
- **Network:** outbound TCP goes through a [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) proxy. unkernel's own proxy accepts only `localhost` and unkernel's sites, so on any other origin (such as omajs.levlad.cc) the guest has no network unless `?wisp=wss://...` names a proxy of your own. There is no inbound network and no UDP beyond DNS.

| URL option | Does |
| --- | --- |
| `?reset=1` | Delete your changes (the data disk) and boot fresh from the image |
| `?session=0` | Boot without Hyprland: Linux and the console only |
| `?cpus=N` | Guest CPUs (default: half the host's threads, at most 4) |
| `?mem=MiB` | Guest memory (default 3072) |
| `?wisp=wss://...` | The guest's network proxy (default: unkernel's on `localhost`, none elsewhere) |

## Deploy on Cloudflare Workers

The page is Workers static assets; the image (3+ GB) lives in R2, and the Worker in [`worker/index.ts`](worker/index.ts) serves it with HTTP ranges. `wrangler r2 object put` takes at most 315 MB, so [`image/upload.sh`](image/upload.sh) uploads the image in 256 MiB parts plus a manifest, and the Worker maps each range to its part.

```sh
pnpm exec wrangler r2 bucket create omajs
pnpm image:upload   # build/distros/omarchy.ext4 → R2 (the manifest goes last)
pnpm deploy:cf      # vite build && wrangler deploy
```

Change the custom domain in [`wrangler.jsonc`](wrangler.jsonc) (`routes`) to your own zone.

## The image

`image/build.sh` builds `build/distros/omarchy.ext4`:

1. Downloads the official Arch Linux ARM root tarball (in parallel ranges, md5-checked) and imports it as an arm64 build container.
2. `pacstrap`s a fresh root with [`image/packages.txt`](image/packages.txt) from Omarchy's aarch64 repositories ([`image/pacman.conf`](image/pacman.conf): `[omarchy]`, then Arch Linux ARM's `core`, `extra`, `alarm`).
3. Adds unkernel's guest contract and the adapters in [`image/rootfs/`](image/rootfs), creates `user` from Omarchy's `/etc/skel`, and writes an ext4 image labelled `kwroot`.

The package list is Omarchy's desktop without the heavy apps (browsers, office suite, containers, input methods). Install more from inside: `sudo pacman -S <package>`.

### What differs from Omarchy on a laptop

| Difference | Why |
| --- | --- |
| No systemd as PID 1, no sddm, no uwsm | systemd does not come up on unkernel. [`kw-init`](image/rootfs/usr/local/sbin/kw-init) starts dbus, udev, seatd and Hyprland; [`systemd-cat`](image/rootfs/usr/local/bin/systemd-cat), [`uwsm`](image/rootfs/usr/local/bin/uwsm) and [`uwsm-app`](image/rootfs/usr/local/bin/uwsm-app) run commands directly instead of through the journal and systemd units |
| seatd with `SEATD_VTBOUND=0` | unkernel has no virtual terminals |
| Hyprland 0.57 from Arch Linux ARM | Omarchy's aarch64 repository pins 0.56.2, which needs a `libhyprgraphics.so=4` that no repository has now |
| No AI usage polling at login | [`omarchy-agent-usage-update`](image/rootfs/usr/local/bin/omarchy-agent-usage-update) is a no-op: the real one starts about 25 Python processes, a minute of emulated CPU per boot |
| Idle off, monitor scale 1 | No screensaver or lock (`user` has no password), and the monitor is the tab in CSS pixels |
| OpenGL ES 3.0 | virgl on WebGL2. Hyprland asks for 3.2 and falls back to 3.0; apps that need desktop GL 3.3 (Ghostty) do not run, so foot is the terminal |
| No Wi-Fi, Bluetooth, audio or power hardware | It is a browser tab |

## Known issues

- Startup is slow: Quickshell compiles Omarchy's QML on an emulated CPU (about 40 s), and decoding the WebP wallpaper takes minutes, because unkernel runs SIMD code on its interpreter.
- From a server, the boot is slower still: the image is read lazily in 1 MiB ranges, and each miss is a round trip. Laying out the files the boot reads at the front of the image (as unkernel's own erofs images do) would let one prefetch cover them.
- The first-run notifications show again on a later boot.
- Omarchy features that need missing hardware or services (Wi-Fi setup, Bluetooth, audio, screen recording) do not work.

## Layout

| Path | What |
| --- | --- |
| [`src/omarchy.ts`](src/omarchy.ts) | Boots unkernel with the image and the GPU; the screen canvas, input, splash |
| [`src/console.ts`](src/console.ts) | The console overlay (Ctrl+Alt+`) |
| [`vite.config.ts`](vite.config.ts) | Dev server: COOP/COEP headers (the kernel's worker needs shared memory), `/distros/*` served with HTTP ranges; the build emits `virgl.wasm` |
| [`worker/index.ts`](worker/index.ts), [`wrangler.jsonc`](wrangler.jsonc), [`public/_headers`](public/_headers) | Cloudflare Workers deployment: the page as static assets, the image from R2 |
| [`image/`](image) | The image build: scripts, package list, pacman config, files added to the root |

## Credits

- **[unkernel](https://github.com/pithings/unkernel)** by Pooya Parsa ([@pi0](https://github.com/pi0)) — the Linux kernel in WebAssembly, its aarch64 CPU with a JIT, the virtio-gpu over WebGL2, and the SDK this page is built on. This project is a thin layer on top of it.
- **[Omarchy](https://github.com/omacom/omarchy)** by DHH and contributors — the desktop that runs here, from its own aarch64 packages.
- **[Arch Linux ARM](https://archlinuxarm.org)** — the distribution under Omarchy.
- **[Hyprland](https://github.com/hyprwm/Hyprland)**, **[Quickshell](https://git.outfoxxed.me/quickshell/quickshell)**, **[Mesa](https://www.mesa3d.org/)** and **[virglrenderer](https://gitlab.freedesktop.org/virgl/virglrenderer)** — the compositor, the shell toolkit and the GL path.
- Inspired by Farid Zakaria's [“Browser tabs as a container runtime”](https://fzakaria.com/2026/11/25/browser-tabs-as-a-container-runtime), which runs containers on unkernel.

omajs is an independent experiment. It is not affiliated with Omarchy, Basecamp or the unkernel project.

## Licenses

- `image/rootfs/usr/local/sbin/kw-init` is adapted from unkernel's Debian `kw-init` and is GPL-2.0-or-later.
- The [`unkernel`](https://www.npmjs.com/package/unkernel) package is MIT AND GPL-2.0-only (it carries a Linux kernel).
- Omarchy is MIT. The image is built from Omarchy's and Arch Linux ARM's packages, which keep their own licenses; no binaries are distributed in this repository.
