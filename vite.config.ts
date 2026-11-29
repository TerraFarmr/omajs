import { createReadStream, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { defineConfig, type Connect, type Plugin } from "vite";

// The kernel runs in a Web Worker on shared memory, which needs a
// cross-origin isolated page (COOP + COEP). What the page loads from other
// origins (the network proxy, the package mirror) is fetched with CORS.
const isolation = {
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "require-corp",
};

/**
 * /distros/NAME: the root images image/build.sh writes to build/distros,
 * with single-range requests (unkernel reads an image lazily, by range) and
 * one ETag for 200 and 206 (it checks that the image did not change under it).
 */
function distros(): Plugin {
	const dir = path.resolve(import.meta.dirname, "build/distros");
	const handler: Connect.NextHandleFunction = (req: IncomingMessage, res: ServerResponse, next) => {
		const name = decodeURIComponent((req.url ?? "/").split("?")[0]).replace(/^\/+/, "");
		if (!/^[a-z0-9._-]+\.(ext4|erofs)$/.test(name)) return next();
		const file = path.join(dir, name);
		let st;
		try { st = statSync(file); } catch { res.statusCode = 404; res.end(); return; }
		const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
		const headers: Record<string, string> = {
			"Accept-Ranges": "bytes",
			ETag: etag,
			"Cache-Control": "no-cache",
			"Content-Type": "application/octet-stream",
			"Cross-Origin-Resource-Policy": "same-origin",
		};
		const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ""));
		const ifRange = req.headers["if-range"];
		if (range && (!ifRange || ifRange === etag)) {
			let start = range[1] === "" ? st.size - Number(range[2]) : Number(range[1]);
			let end = range[1] === "" ? st.size - 1 : range[2] === "" ? st.size - 1 : Number(range[2]);
			start = Math.max(0, start);
			end = Math.min(end, st.size - 1);
			if (start > end) {
				res.writeHead(416, { ...headers, "Content-Range": `bytes */${st.size}` }).end();
				return;
			}
			res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": String(end - start + 1) });
			if (req.method === "HEAD") { res.end(); return; }
			createReadStream(file, { start, end }).pipe(res);
			return;
		}
		res.writeHead(200, { ...headers, "Content-Length": String(st.size) });
		if (req.method === "HEAD") { res.end(); return; }
		createReadStream(file).pipe(res);
	};
	return {
		name: "omajs:distros",
		configureServer(server) { server.middlewares.use("/distros", handler); },
		configurePreviewServer(server) { server.middlewares.use("/distros", handler); },
	};
}

/**
 * The guest GL renderer: unkernel's virgl.mjs loads virgl.wasm from next to
 * itself (new URL("virgl.wasm", import.meta.url)), which the bundler does not
 * see. A build emits virgl.mjs into assets/, so put virgl.wasm there too.
 */
function virglWasm(): Plugin {
	return {
		name: "omajs:virgl-wasm",
		apply: "build",
		generateBundle() {
			const file = createRequire(import.meta.url).resolve("unkernel/virgl.wasm");
			this.emitFile({ type: "asset", fileName: "assets/virgl.wasm", source: readFileSync(file) });
		},
	};
}

export default defineConfig({
	plugins: [distros(), virglWasm()],
	// localhost (not 127.0.0.1): the unkernel Wisp proxy and mirror accept this origin.
	server: { host: "localhost", port: 5173, strictPort: true, headers: isolation, watch: { ignored: ["**/build/**", "**/image/**"] } },
	preview: { host: "localhost", port: 4173, headers: isolation },
	// unkernel finds its wasm and worker files next to its own
	// modules (import.meta.url); the dep optimizer would move them.
	optimizeDeps: { exclude: ["unkernel"] },
	worker: { format: "es" },
	build: { target: "es2023" },
});
