// The console overlay (Ctrl+Alt+`), for when the desktop does not come up:
// the kernel console (hvc0: boot messages and a login shell) on the left,
// a shell on its own pty (as `user`, with sudo) on the right. xterm.js.
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { KernelHandle, Pty } from "unkernel/web";

/** Tokyo Night, Omarchy's default theme. */
const THEME: ITheme = {
	background: "#1a1b26", foreground: "#a9b1d6", cursor: "#c0caf5", cursorAccent: "#1a1b26", selectionBackground: "#33467c",
	black: "#32344a", red: "#f7768e", green: "#9ece6a", yellow: "#e0af68", blue: "#7aa2f7", magenta: "#ad8ee6", cyan: "#449dab", white: "#787c99",
	brightBlack: "#444b6a", brightRed: "#ff7a93", brightGreen: "#b9f27c", brightYellow: "#ff9e64", brightBlue: "#7da6ff", brightMagenta: "#bb9af7", brightCyan: "#0db9d7", brightWhite: "#acb0d0",
};

const LOGS = "/run/kw-omarchy.log, /run/user/1000/omajs-session.log, /run/user/1000/hypr/*/hyprland.log, /run/user/1000/omarchy-shell.log";

function pane(parent: HTMLElement, title: string): { term: Terminal; fit: FitAddon } {
	const box = document.createElement("section");
	box.className = "console-pane";
	const head = document.createElement("header");
	head.textContent = title;
	const body = document.createElement("div");
	body.className = "console-term";
	box.append(head, body);
	parent.append(box);
	const term = new Terminal({
		fontFamily: '"JetBrains Mono Variable", ui-monospace, monospace',
		fontSize: 13,
		scrollback: 5000,
		theme: THEME,
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	term.open(body);
	return { term, fit };
}

export class ConsoleOverlay {
	private readonly root: HTMLElement;
	/** What the console printed before the overlay first opened (the last 1 MiB). */
	private early: Uint8Array[] = [];
	private earlyBytes = 0;
	private kernel: { term: Terminal; fit: FitAddon } | null = null;
	private shell: { term: Terminal; fit: FitAddon } | null = null;
	private pty: Pty | null = null;

	constructor(private readonly vm: KernelHandle, host: HTMLElement) {
		this.root = document.createElement("div");
		this.root.id = "console";
		this.root.hidden = true;
		host.append(this.root);
		vm.onOutput((b) => {
			if (this.kernel) { this.kernel.term.write(b); return; }
			this.early.push(b.slice());
			this.earlyBytes += b.length;
			while (this.earlyBytes > 1 << 20 && this.early.length > 1) this.earlyBytes -= this.early.shift()!.length;
		});
		addEventListener("resize", () => this.fitAll());
	}

	get open(): boolean { return !this.root.hidden; }

	toggle(): void {
		this.root.hidden = !this.root.hidden;
		if (this.root.hidden) return;
		if (!this.kernel) this.build();
		requestAnimationFrame(() => { this.fitAll(); this.shell?.term.focus(); });
	}

	private build(): void {
		this.kernel = pane(this.root, "Kernel console (hvc0)");
		for (const c of this.early) this.kernel.term.write(c);
		this.early = [];
		this.kernel.term.onData((d) => this.vm.write(d));
		this.shell = pane(this.root, "Shell (user, with sudo)");
		this.shell.term.write(`\x1b[2mLogs: ${LOGS}\x1b[0m\r\n`);
		const shell = this.shell;
		void (async () => {
			try {
				this.pty = await this.vm.spawn(undefined, [], { cols: shell.term.cols, rows: shell.term.rows });
				shell.term.onData((d) => void this.pty?.write(d));
				const reader = this.pty.output.getReader();
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					shell.term.write(value);
				}
				shell.term.write("\r\n\x1b[2m[the shell ended]\x1b[0m\r\n");
			} catch (e) {
				shell.term.write(`\r\n\x1b[31m${(e as Error)?.message ?? e}\x1b[0m\r\n`);
			}
		})();
	}

	private fitAll(): void {
		if (this.root.hidden) return;
		for (const p of [this.kernel, this.shell]) {
			if (!p) continue;
			try { p.fit.fit(); } catch { /* not laid out yet */ }
		}
		if (this.kernel) this.vm.resize(this.kernel.term.cols, this.kernel.term.rows);
		if (this.shell && this.pty) this.pty.resize(this.shell.term.cols, this.shell.term.rows);
	}
}
