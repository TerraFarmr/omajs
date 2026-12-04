// Omarchy itself in the tab. The guest is the Omarchy root image
// (image/build.sh: Arch Linux ARM with Omarchy's aarch64 packages), booted
// by unkernel with a virtio-gpu device whose 3D runs on this page's WebGL2
// (virgl). The image's init (kw-init) starts Hyprland with Omarchy's config
// when the command line has kw.session=hyprland; Hyprland and Omarchy's
// Quickshell shell draw on the GPU, and this page only:
// - shows the scanout on a canvas that fills the page (drawFrame: no readback),
// - offers the canvas's size as the screen's mode (a hotplug on resize),
// - sends the keyboard and the pointer as evdev devices (an absolute pointer
//   where the guest opened one, else a relative mouse),
// - shows the boot's progress, and a console (Ctrl+Alt+`) for when the
//   session does not come up.
import {
	DEFAULT_WISP_SERVERS,
	bundledBoot,
	bundledKernelUrl,
	checkSupport,
	createKernel,
	domButtonToLinux,
	domCodeToLinux,
	loadKernelModule,
	resetDataDisk,
	type BootProgress,
	type WorkerKernel,
} from "unkernel/web";
import { ConsoleOverlay } from "./console.ts";

/** The image the dev server serves from build/distros (vite.config.ts). */
const IMAGE = "/distros/omarchy.ext4";
/** Its own data disk: the guest's changes (Omarchy's state, installs, $HOME) over the read-only image. */
const DATA_DISK = "omajs-caelestia-v1";
const DATA_DISK_SIZE = 16 * 2 ** 30;
/** The kernel caps a mode at 1M pixels (it divides by an integer): offer at most that. */
const MAX_PIXELS = 1 << 20;
const ROUTES: Record<string, string> = { "mirror.unkernel.dev": "https://mirror.unkernel.dev" };

const screen = document.getElementById("screen")!;
const canvas = document.createElement("canvas");
canvas.id = "omarchy-screen";
canvas.tabIndex = 0;
const status = document.createElement("div");
status.id = "omarchy-status";
screen.append(canvas, status);
const splashStage = document.getElementById("splash-stage")!;
const splash = document.getElementById("splash")!;

const logLines: string[] = [];
function log(line: string): void {
	logLines.push(`[${(performance.now() / 1000).toFixed(1)}] ${line}`);
	if (logLines.length > 3000) logLines.shift();
}
const stage = (text: string) => { splashStage.textContent = text; status.textContent = text; log(`[stage] ${text}`); };

let vm: WorkerKernel | null = null;

// --- The screen ---------------------------------------------------------------

/** The mode to offer: the page's size in CSS pixels, scaled down to the kernel's cap. */
function displaySize(): { width: number; height: number } {
	const w = Math.max(320, innerWidth), h = Math.max(240, innerHeight);
	const k = Math.min(1, Math.sqrt(MAX_PIXELS / (w * h)));
	return { width: Math.floor((w * k) / 8) * 8, height: Math.floor((h * k) / 2) * 2 };
}

const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true })!;
let shown = false;
function draw(): void {
	requestAnimationFrame(draw);
	const gpu = vm?.gl?.gpu;
	const sc = gpu?.scanout;
	if (gpu && sc) {
		if (canvas.width !== sc.width || canvas.height !== sc.height) { canvas.width = sc.width; canvas.height = sc.height; }
		if (gpu.drawFrame(ctx) && !shown) firstFrame();
		return;
	}
	// No GL client on the scanout (the console's framebuffer, a 2D client): read it back.
	const f = vm?.frame();
	if (f) {
		if (canvas.width !== f.width || canvas.height !== f.height) { canvas.width = f.width; canvas.height = f.height; }
		ctx.putImageData(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height), 0, 0); // a copy: the frame may be on shared memory
	}
}

/**
 * Hyprland's first frame is black: Caelestia Shell (Quickshell) draws the
 * wallpaper and the bar, and it takes a while to load its QML on the
 * emulated CPU. Keep the splash until the screen has content: sample the
 * canvas once a second (a 64x40 scaled copy, cheap) for lit pixels.
 */
let revealed = false;
const probe = document.createElement("canvas");
probe.width = 64;
probe.height = 40;
const probeCtx = probe.getContext("2d", { willReadFrequently: true })!;
function hasContent(): boolean {
	probeCtx.drawImage(canvas, 0, 0, probe.width, probe.height);
	const d = probeCtx.getImageData(0, 0, probe.width, probe.height).data;
	let lit = 0;
	for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] > 48) lit++;
	return lit / (d.length / 4) > 0.02;
}

function firstFrame(): void {
	shown = true;
	log(`[omarchy] first frame on the scanout (${((performance.now() - bootStart) / 1000).toFixed(1)} s)`);
	splashStage.textContent = "Hyprland is up. Starting Caelestia Shell";
	const wait = setInterval(() => {
		if (!hasContent()) return;
		clearInterval(wait);
		reveal();
	}, 1000);
}

function reveal(): void {
	if (revealed) return;
	revealed = true;
	log(`[omarchy] the desktop has content (${((performance.now() - bootStart) / 1000).toFixed(1)} s)`);
	splash.classList.add("gone");
	setTimeout(() => splash.remove(), 400);
	status.textContent = "";
	canvas.focus();
}
// The splash also goes on a click or a key: the user may want to see the screen as it is.
splash.addEventListener("pointerdown", () => { if (shown) reveal(); });
const bootStart = performance.now();

let resizeTimer = 0;
addEventListener("resize", () => {
	clearTimeout(resizeTimer);
	// A hotplug with the new preferred mode once the size settles (Hyprland takes it).
	resizeTimer = window.setTimeout(() => vm?.updateDisplaySize(displaySize()), 300);
});

// --- Input --------------------------------------------------------------------

const held = new Set<number>();
const metaHeld = new Set<number>();
function key(e: KeyboardEvent, down: boolean): void {
	if (!vm || consoleOverlay?.open) return;
	// The page's own chord: Ctrl+Alt+` toggles the console.
	if (down && e.ctrlKey && e.altKey && e.code === "Backquote") return;
	const code = domCodeToLinux(e.code);
	if (!code || !vm.evdev?.keyboardOpen) return;
	e.preventDefault();
	if (down) {
		held.add(code);
		if (e.metaKey && e.key !== "Meta") metaHeld.add(code);
	} else {
		held.delete(code);
	}
	vm.evdev.key(code, down);
	// macOS sends no keyup for keys released while Cmd is held: release them with Cmd.
	if (!down && (e.key === "Meta" || e.code.startsWith("Meta"))) {
		for (const c of metaHeld) { vm.evdev.key(c, false); held.delete(c); }
		metaHeld.clear();
	}
}
addEventListener("keydown", (e) => key(e, true), { capture: true });
addEventListener("keyup", (e) => key(e, false), { capture: true });
addEventListener("blur", () => { if (vm?.evdev) { vm.evdev.releaseAll(); held.clear(); metaHeld.clear(); } });

function pointerPos(e: PointerEvent | WheelEvent): [number, number] {
	const r = canvas.getBoundingClientRect();
	return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
}
canvas.addEventListener("pointermove", (e) => {
	const ev = vm?.evdev;
	if (!ev) return;
	if (ev.tabletOpen) { const [x, y] = pointerPos(e); ev.moveTo(x, y); }
	else if (ev.mouseOpen) ev.move(e.movementX, e.movementY);
});
const button = (e: PointerEvent, down: boolean) => {
	const ev = vm?.evdev;
	const b = domButtonToLinux(e.button);
	if (!ev || b === undefined || b === null) return;
	e.preventDefault();
	if (down) canvas.setPointerCapture(e.pointerId);
	if (ev.tabletOpen) { const [x, y] = pointerPos(e); ev.moveTo(x, y); ev.tabletButton(b, down); }
	else ev.button(b, down);
};
canvas.addEventListener("pointerdown", (e) => { canvas.focus(); button(e, true); });
canvas.addEventListener("pointerup", (e) => button(e, false));
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("wheel", (e) => {
	const ev = vm?.evdev;
	if (!ev) return;
	e.preventDefault();
	const clicks = Math.sign(-e.deltaY);
	if (!clicks) return;
	if (ev.tabletOpen) ev.tabletWheel(clicks); else ev.wheel(clicks);
}, { passive: false });

// --- The console (Ctrl+Alt+`): the kernel console and a shell, for when the session fails ---

let consoleOverlay: ConsoleOverlay | null = null;
function toggleConsole(): void {
	if (!consoleOverlay) return;
	consoleOverlay.toggle();
	if (!consoleOverlay.open) canvas.focus();
}
addEventListener("keydown", (e) => {
	if (e.ctrlKey && e.altKey && e.code === "Backquote") { e.preventDefault(); e.stopImmediatePropagation(); toggleConsole(); }
}, { capture: true });

// --- Boot ---------------------------------------------------------------------

function describe(p: BootProgress): string {
	const s = p as { stage: string; loaded?: number; total?: number };
	const mib = (n: number) => `${(n / 2 ** 20).toFixed(1)} MiB`;
	if (typeof s.loaded === "number") return `Downloading the kernel ${s.total ? `${mib(s.loaded)} of ${mib(s.total)}` : mib(s.loaded)}`;
	return ({ worker: "Starting the kernel worker", compile: "Compiling the kernel", compiled: "Kernel compiled", memory: "Reserving guest memory", instantiate: "Instantiating the kernel", start: "Booting Linux" } as Record<string, string>)[s.stage] ?? s.stage;
}

function holdDiskLock(): Promise<boolean> {
	if (!navigator.locks) return Promise.resolve(true);
	return new Promise((resolve) => {
		void navigator.locks.request(`omajs:${DATA_DISK}`, { ifAvailable: true }, (lock) => {
			resolve(!!lock);
			return lock ? new Promise<void>(() => {}) : undefined;
		});
	});
}

async function boot(): Promise<void> {
	const params = new URLSearchParams(location.search);
	if (params.get("reset") === "1") {
		stage("Resetting the Linux disk");
		await resetDataDisk({ name: DATA_DISK });
		params.delete("reset");
		history.replaceState(null, "", `${location.pathname}${params.size ? `?${params}` : ""}`);
	}
	if (!crossOriginIsolated) throw new Error("This page is not cross-origin isolated (vite.config.ts sets COOP and COEP).");
	const support = await checkSupport();
	if (!support.ok) throw new Error(support.problems.join("\n"));
	const head = await fetch(IMAGE, { method: "HEAD" });
	if (!head.ok) throw new Error(`${IMAGE}: ${head.status}. Build the image first: image/build.sh`);

	const cpus = Number(params.get("cpus")) || Math.max(1, Math.min(4, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
	stage("Loading the kernel");
	const kernel = await loadKernelModule(bundledKernelUrl, { smp: cpus > 1, onProgress: (p) => stage(describe(p as BootProgress)) });
	const session = params.get("session") === "0" ? "" : " kw.session=hyprland";
	const cmdline = `${bundledBoot(kernel).cmdline ?? ""}${session}${params.get("renderer") === "software" ? " kw.qtsoftware=1" : ""}`.trim();
	const persistent = await holdDiskLock();
	// The guest's network goes through a Wisp proxy. unkernel's own accepts only its sites and
	// localhost; anywhere else the guest has no network unless ?wisp= names a proxy of your own.
	const local = ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
	const wisp = params.get("wisp") ?? (local ? DEFAULT_WISP_SERVERS[0] : "");
	if (!wisp) log("[omarchy] no network: unkernel's Wisp proxy accepts only localhost here (?wisp=wss://... for your own)");
	const t0 = performance.now();
	vm = await createKernel({
		worker: true,
		kernel,
		cpus,
		cmdline,
		memoryMiB: Number(params.get("mem")) || 3072,
		memoryFallbackMiB: [2048, 1536],
		// Read in 1 MiB chunks (the SDK's default is 256 KiB): over the internet each miss is a round
		// trip, and the files a boot reads together are mostly near each other in the image.
		distro: { kind: "http", url: new URL(IMAGE, location.href).href, chunkSize: (Number(params.get("chunk")) || 1024) * 1024 },
		disks: [{ kind: "data", template: "bundled", name: DATA_DISK, mode: persistent ? "persistent" : "snapshot", size: DATA_DISK_SIZE }],
		...(wisp ? { net: { kind: "net" as const, backend: { kind: "wisp" as const, servers: [wisp], routes: ROUTES } } } : {}),
		gl: true,
		gpu: true,
		shm: true,
		vsock: true,
		display: () => displaySize(),
		log,
		onProgress: (p) => stage(describe(p)),
	});
	log(`[omarchy] kernel up in ${((performance.now() - t0) / 1000).toFixed(2)} s on ${vm.stats().cpus} CPU(s); cmdline: ${cmdline}`);
	consoleOverlay = new ConsoleOverlay(vm, screen);
	void vm.exited.then((r) => { stage(`Linux stopped: ${r.reason ?? r.kind ?? r.code}. Reload to boot again.`); splash.classList.remove("gone"); });
	stage(session ? "Starting Caelestia (Hyprland)" : "Linux is up (no session: ?session=0). Ctrl+Alt+` opens the console.");
	// The guest's own progress until Hyprland's first frame, then the shell's, until the desktop shows.
	const watch = setInterval(async () => {
		if (revealed || !vm) { clearInterval(watch); return; }
		const secs = Math.round((performance.now() - bootStart) / 1000);
		if (shown) {
			const r = await vm.exec("sh", ["-c", "pgrep -x quickshell >/dev/null && echo running"]).catch(() => null);
			const running = r ? String(r.stdout).includes("running") : false;
			if (!revealed) splashStage.textContent = `Hyprland is up. ${running ? "Caelestia Shell is loading its QML" : "Starting Caelestia Shell"} (${secs} s; the first boot takes longest). Click to see the screen now.`;
			return;
		}
		const r = await vm.exec("sh", ["-c", "tail -n 1 /run/kw-omarchy.log 2>/dev/null"]).catch(() => null);
		const text = r ? String(r.stdout).trim() : "";
		if (text && !shown) splashStage.textContent = `Starting Caelestia (${secs} s): ${text.replace(/^\[[0-9.]+\] /, "").slice(0, 120)}`;
	}, 2000);
}

requestAnimationFrame(draw);
boot().catch((e: unknown) => {
	const msg = (e as Error)?.message ?? String(e);
	stage(`Could not start: ${msg}`);
	splash.classList.add("failed");
	log(`[omarchy] boot failed: ${msg}`);
});

Object.assign(globalThis, { omajs: { log: () => logLines.join("\n"), get vm() { return vm; }, console: toggleConsole } });
