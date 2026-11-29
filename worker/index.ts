// omajs on Cloudflare Workers.
//
// The page is static assets (dist/, with public/_headers for the COOP/COEP
// headers). This Worker runs only for /distros/* (wrangler.jsonc
// run_worker_first): the root image, which unkernel reads lazily with HTTP
// Range requests. The image is larger than a static asset or a single
// `wrangler r2 object put` may be, so image/upload.sh stores it in R2 as
// parts of `partSize` bytes, `distros/NAME/000`, `001`, ..., with a
// manifest `distros/NAME.json`. A range maps to the part (or the parts) that
// hold it.

interface Env {
	ASSETS: Fetcher;
	IMAGES: R2Bucket;
}

interface Manifest {
	/** The image's size in bytes. */
	size: number;
	/** Every part is this many bytes, except the last. */
	partSize: number;
	parts: number;
	/** Quoted; changes with the image (unkernel checks that the image did not change under it). */
	etag: string;
}

const ISOLATION = {
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Embedder-Policy": "require-corp",
	"Cross-Origin-Resource-Policy": "same-origin",
};

/** Manifests by image name, for this isolate's life (a new upload gets a new isolate on the next deploy, or within minutes). */
const manifests = new Map<string, { m: Manifest; at: number }>();
const MANIFEST_TTL_MS = 60_000;

async function manifest(env: Env, name: string): Promise<Manifest | null> {
	const hit = manifests.get(name);
	if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.m;
	const obj = await env.IMAGES.get(`distros/${name}.json`);
	if (!obj) return null;
	const m = (await obj.json()) as Manifest;
	manifests.set(name, { m, at: Date.now() });
	return m;
}

const partKey = (name: string, i: number) => `distros/${name}/${String(i).padStart(3, "0")}`;

/** bytes=A-B, bytes=A-, bytes=-N (one range), clamped to the size; null: not a satisfiable single range. */
function parseRange(header: string, size: number): [number, number] | null | undefined {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m || (m[1] === "" && m[2] === "")) return undefined; // not one we read: send the whole image
	let start: number, end: number;
	if (m[1] === "") {
		start = Math.max(0, size - Number(m[2]));
		end = size - 1;
	} else {
		start = Number(m[1]);
		end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
	}
	return start <= end && start < size ? [start, end] : null;
}

/** The bytes [start, end] of the image, read from its parts in order, as one stream of known length. */
function readRange(env: Env, name: string, m: Manifest, start: number, end: number): ReadableStream {
	const length = end - start + 1;
	const first = Math.floor(start / m.partSize), last = Math.floor(end / m.partSize);
	const { readable, writable } = new FixedLengthStream(length);
	const copy = async () => {
		for (let i = first; i <= last; i++) {
			const from = i === first ? start - i * m.partSize : 0;
			const to = i === last ? end - i * m.partSize : m.partSize - 1;
			const obj = await env.IMAGES.get(partKey(name, i), { range: { offset: from, length: to - from + 1 } });
			if (!obj) throw new Error(`missing part ${partKey(name, i)}`);
			await obj.body.pipeTo(writable, { preventClose: true });
		}
		await writable.close();
	};
	copy().catch((e) => writable.abort(e));
	return readable;
}

/**
 * A range through the edge cache. The boot of every visitor asks the same
 * chunk-aligned ranges, so they are kept at the edge, keyed by the image's
 * ETag (a new upload never meets old entries). The Cache API does not keep
 * 206 responses: an entry is the range's bytes as a 200 under its own key.
 */
const MAX_CACHED_RANGE = 8 * 1048576;
async function cachedRange(env: Env, ctx: ExecutionContext, name: string, m: Manifest, start: number, end: number): Promise<ReadableStream> {
	if (end - start + 1 > MAX_CACHED_RANGE) return readRange(env, name, m, start, end);
	const cache = caches.default;
	const key = new Request(`https://omajs-image-cache.invalid/${encodeURIComponent(name)}/${encodeURIComponent(m.etag)}/${start}-${end}`);
	const hit = await cache.match(key);
	if (hit?.body) return hit.body;
	const [mine, theirs] = readRange(env, name, m, start, end).tee();
	ctx.waitUntil(cache.put(key, new Response(theirs, { headers: { "Content-Length": String(end - start + 1), "Cache-Control": "public, max-age=604800" } })));
	return mine;
}

async function image(request: Request, env: Env, ctx: ExecutionContext, name: string): Promise<Response> {
	if (!/^[a-z0-9._-]+$/.test(name)) return new Response("Not found", { status: 404, headers: ISOLATION });
	if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...ISOLATION, Allow: "GET, HEAD" } });
	const m = await manifest(env, name);
	if (!m) return new Response("Not found", { status: 404, headers: ISOLATION });
	const headers: Record<string, string> = {
		...ISOLATION,
		"Accept-Ranges": "bytes",
		ETag: m.etag,
		"Content-Type": "application/octet-stream",
		// The image changes in place on a new upload; the ETag says which one a range came from.
		"Cache-Control": "no-cache",
	};
	const rangeHeader = request.headers.get("Range");
	const ifRange = request.headers.get("If-Range");
	const range = rangeHeader && (!ifRange || ifRange === m.etag) ? parseRange(rangeHeader, m.size) : undefined;
	if (range === null) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${m.size}` } });
	const [start, end] = range ?? [0, m.size - 1];
	const length = end - start + 1;
	headers["Content-Length"] = String(length);
	if (range) headers["Content-Range"] = `bytes ${start}-${end}/${m.size}`;
	const status = range ? 206 : 200;
	if (request.method === "HEAD") return new Response(null, { status, headers });
	const body = range ? await cachedRange(env, ctx, name, m, start, end) : readRange(env, name, m, start, end);
	return new Response(body, { status, headers });
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname.startsWith("/distros/")) return image(request, env, ctx, decodeURIComponent(url.pathname.slice("/distros/".length)));
		return env.ASSETS.fetch(request);
	},
} satisfies ExportedHandler<Env>;
