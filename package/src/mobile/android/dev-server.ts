import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import {
	HMR_MODULE_PREFIX,
	parseHmrModulePath,
	readHmrManifest,
	rewriteHmrModuleSource,
	type HmrViewManifest,
} from "../hmr.js";

/** Event pushed to the WebView's development client. */
export type DevServerEvent =
	| { type: "reload" }
	| { type: "css"; paths: string[] }
	| { type: "error"; message: string }
	| { type: "clear-error" }
	| {
			type: "hmr-update";
			view: string;
			revision: number;
			changed: string[];
			removed: string[];
			manifest: HmrViewManifest;
	  };

export interface AndroidDevServerOptions {
	/** Packaged renderer output (`build/mobile/web`). */
	assetsDir: string;
	/** Bundled Bun main process served to the device. */
	bunScriptPath?: string;
	/** Start document used for `/`. */
	startHtml?: string;
	/** Loopback bind address. */
	hostname?: string;
	/** 0 picks a free port. */
	port?: number;
	/** Optional development logger. */
	log?: (message: string) => void;
}

export interface AndroidDevServer {
	/** Origin, for example `http://127.0.0.1:53121`. */
	url: string;
	port: number;
	/** Number of WebViews currently connected to the reload stream. */
	clientCount(): number;
	/**
	 * Points static serving at a new directory.
	 *
	 * Used instead of renaming the served folder, which fails on Windows while
	 * the WebView is reading a file from it.
	 */
	setAssetsDir(directory: string): void;
	/** Push an event to every connected WebView. */
	broadcast(event: DevServerEvent): number;
	/** Stop the server and every reload stream. */
	close(): void;
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".mjs": "application/javascript; charset=utf-8",
	".cjs": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".wasm": "application/wasm",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".xml": "application/xml",
	".txt": "text/plain; charset=utf-8",
};

/** Client injected into HTML responses; never written to the packaged APK. */
export const DEV_CLIENT_PATH = "/__electrobun/dev.js";
export const DEV_EVENTS_PATH = "/__electrobun/hmr";
export const DEV_BUN_PATH = "/__electrobun/bun/main.js";

export const DEV_CLIENT_SOURCE = `(function () {
  if (window.__electrobunDevClient) return;
  window.__electrobunDevClient = true;
  var overlay = null;
  function log(message, data) {
    console.log("%c[electrobun dev] " + message, "color:#5eead4", data === undefined ? "" : data);
  }
  function showError(message, title) {
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.setAttribute("data-electrobun-dev-error", "true");
      overlay.style.cssText = [
        "position:fixed", "inset:0", "z-index:2147483647",
        "background:rgba(16,16,22,0.96)", "color:#fca5a5",
        "font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace",
        "padding:24px", "white-space:pre-wrap", "overflow:auto",
        "-webkit-overflow-scrolling:touch"
      ].join(";");
      (document.body || document.documentElement).appendChild(overlay);
    }
    overlay.textContent = "[electrobun dev] " + (title || "build failed") + "\\n\\n" + message;
  }
  function clearError() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
  }
  function swapCss(paths) {
    var links = document.querySelectorAll('link[rel="stylesheet"]');
    var matched = 0;
    for (var i = 0; i < links.length; i++) {
      var link = links[i];
      var absolute = link.href || link.getAttribute("href") || "";
      var pathname = "";
      try {
        pathname = decodeURIComponent(new URL(absolute, location.href).pathname);
      } catch (error) {
        pathname = absolute;
      }
      for (var j = 0; j < paths.length; j++) {
        // Documents usually link "./index.css", while the watcher reports
        // "views/mainview/index.css". Match on the resolved path so a relative
        // href still swaps without reloading the renderer.
        var clean = paths[j];
        if (clean.slice(0, 2) === "./") clean = clean.slice(2);
        while (clean.charAt(0) === "/") clean = clean.slice(1);
        if (pathname.indexOf("/" + clean) !== -1 || pathname.indexOf(clean) !== -1) {
          link.setAttribute("href", absolute.split("?")[0] + "?electrobun=" + Date.now());
          matched++;
          break;
        }
      }
    }
    return matched > 0;
  }
  var HMR_PREFIX = "/__electrobun/mod/";
  var contexts = Object.create(null);
  var dataStore = Object.create(null);
  var hmrState = window.__electrobunHmr = window.__electrobunHmr || {
    revision: 0,
    updateCount: 0,
    reloadFallbackCount: 0,
    lastUpdate: null,
    moduleCount: 0
  };
  function moduleKey(view, id) { return view + "\\u0000" + id; }
  function moduleUrl(view, id, version) {
    var encoded = id.split("/").filter(function (s) { return s.length > 0; }).map(encodeURIComponent).join("/");
    return HMR_PREFIX + encodeURIComponent(view) + "/" + encoded + "?v=" + encodeURIComponent(version);
  }
  function runDispose(ctx) {
    if (!ctx) return;
    var list = ctx.disposers.slice();
    ctx.disposers.length = 0;
    for (var i = 0; i < list.length; i++) {
      try { list[i](ctx.data); } catch (error) { console.error("[electrobun hmr] dispose failed", error); }
    }
  }
  window.__electrobunHotContext = function (view, id) {
    var key = moduleKey(view, id);
    var data = dataStore[key] || (dataStore[key] = {});
    var ctx = {
      id: id,
      view: view,
      data: data,
      selfAccept: false,
      handlers: [],
      disposers: [],
      accept: function (deps, callback) {
        if (deps === undefined) { ctx.selfAccept = true; return; }
        if (typeof deps === "function") { ctx.selfAccept = true; ctx.handlers.push({ deps: null, callback: deps }); return; }
        var list = Array.isArray(deps) ? deps.slice() : [deps];
        ctx.handlers.push({ deps: list, callback: typeof callback === "function" ? callback : null });
      },
      dispose: function (callback) { if (typeof callback === "function") ctx.disposers.push(callback); },
      invalidate: function (message) { ctx.invalidated = message || true; }
    };
    var previous = contexts[key];
    if (previous && previous !== ctx) runDispose(previous);
    contexts[key] = ctx;
    hmrState.moduleCount = Object.keys(contexts).length;
    return ctx;
  };
  function dirnameOf(path) { var i = path.lastIndexOf("/"); return i < 0 ? "" : path.slice(0, i); }
  function normalizePath(path) {
    var parts = path.split("/");
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part || part === ".") continue;
      if (part === "..") { out.pop(); continue; }
      out.push(part);
    }
    return out.join("/");
  }
  function resolveSpecifier(importerId, specifier, manifest) {
    if (!manifest || !manifest.modules) return specifier;
    if (manifest.modules[specifier]) return specifier;
    if (specifier.indexOf(".") !== 0) return specifier;
    var base = normalizePath((dirnameOf(importerId) ? dirnameOf(importerId) + "/" : "") + specifier);
    var suffixes = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.mts", "/index.cts", "/index.js", "/index.jsx", "/index.mjs", "/index.cjs"];
    for (var i = 0; i < suffixes.length; i++) {
      if (manifest.modules[base + suffixes[i]]) return base + suffixes[i];
    }
    return base;
  }
  function acceptingHandlers(ctx, depId, manifest) {
    var matches = [];
    if (!ctx) return matches;
    for (var i = 0; i < ctx.handlers.length; i++) {
      var handler = ctx.handlers[i];
      if (!handler.deps) continue;
      for (var j = 0; j < handler.deps.length; j++) {
        if (resolveSpecifier(ctx.id, handler.deps[j], manifest) === depId) { matches.push(handler); break; }
      }
    }
    return matches;
  }
  function collectPlan(view, id, manifest, seen) {
    var key = moduleKey(view, id);
    var ctx = contexts[key];
    if (!ctx) return { jobs: [] };
    if (ctx.selfAccept) return { jobs: [{ type: "self", view: view, id: id }] };
    var info = manifest.modules[id];
    if (!info) return { jobs: [], reload: true };
    var importers = info.importers || [];
    if (importers.length === 0) return { jobs: [], reload: true };
    var jobs = [];
    var needsReload = false;
    for (var i = 0; i < importers.length; i++) {
      var importerId = importers[i];
      if (seen[key + "->" + importerId]) continue;
      seen[key + "->" + importerId] = true;
      var importerKey = moduleKey(view, importerId);
      var importerCtx = contexts[importerKey];
      if (!importerCtx) continue;
      var handlers = acceptingHandlers(importerCtx, id, manifest);
      if (handlers.length > 0) {
        jobs.push({ type: "dep", view: view, importerId: importerId, depId: id, handlers: handlers });
      } else {
        var sub = collectPlan(view, importerId, manifest, seen);
        if (sub.reload) needsReload = true;
        for (var j = 0; j < sub.jobs.length; j++) jobs.push(sub.jobs[j]);
      }
    }
    return { jobs: needsReload ? [] : jobs, reload: needsReload };
  }
  async function importFresh(view, id, manifest, revision) {
    var info = manifest.modules[id];
    if (!info) throw new Error("Unknown HMR module " + view + ":" + id);
    var url = moduleUrl(view, id, info.version) + "&t=" + revision;
    return await import(url);
  }
  async function applyPlanJobs(jobs, manifest, revision) {
    var applied = 0;
    for (var i = 0; i < jobs.length; i++) {
      var job = jobs[i];
      if (job.type === "self") {
        var key = moduleKey(job.view, job.id);
        var old = contexts[key];
        var handlers = old ? old.handlers.filter(function (h) { return h.deps === null; }).slice() : [];
        runDispose(old);
        var mod;
        try { mod = await importFresh(job.view, job.id, manifest, revision); }
        catch (error) { if (old) contexts[key] = old; throw error; }
        for (var h = 0; h < handlers.length; h++) {
          if (handlers[h].callback) {
            try { handlers[h].callback(mod); }
            catch (error) { console.error("[electrobun hmr] accept callback failed", error); showError(String(error && error.stack || error), "hot update failed (last state kept)"); }
          }
        }
        applied++;
      } else {
        var depKey = moduleKey(job.view, job.depId);
        var oldDep = contexts[depKey];
        runDispose(oldDep);
        var depMod;
        try { depMod = await importFresh(job.view, job.depId, manifest, revision); }
        catch (error) { if (oldDep) contexts[depKey] = oldDep; throw error; }
        for (var k = 0; k < job.handlers.length; k++) {
          var callback = job.handlers[k].callback;
          if (callback) {
            try { callback(depMod); }
            catch (error) { console.error("[electrobun hmr] accept callback failed", error); showError(String(error && error.stack || error), "hot update failed (last state kept)"); }
          }
        }
        applied++;
      }
    }
    return applied;
  }
  async function applyHmrUpdate(data) {
    var manifest = data.manifest;
    if (!manifest || !manifest.modules) { location.reload(); return; }
    hmrState.revision = data.revision;
    var changed = data.changed || [];
    var removed = data.removed || [];
    if (removed.length > 0) {
      hmrState.reloadFallbackCount++;
      hmrState.lastUpdate = { revision: data.revision, view: data.view, changed: changed, removed: removed, applied: 0, fallback: true, at: Date.now() };
      location.reload();
      return;
    }
    var jobs = [];
    var seen = Object.create(null);
    var needsReload = false;
    for (var i = 0; i < changed.length; i++) {
      var plan = collectPlan(data.view, changed[i], manifest, seen);
      if (plan.reload) { needsReload = true; break; }
      for (var j = 0; j < plan.jobs.length; j++) jobs.push(plan.jobs[j]);
    }
    if (needsReload) {
      log("no accepting module boundary; reloading renderer");
      hmrState.reloadFallbackCount++;
      hmrState.lastUpdate = { revision: data.revision, view: data.view, changed: changed, applied: 0, fallback: true, at: Date.now() };
      location.reload();
      return;
    }
    var unique = [];
    var seenJobs = Object.create(null);
    for (var n = 0; n < jobs.length; n++) {
      var job = jobs[n];
      var jobKey = job.type + ":" + job.view + ":" + (job.id || job.depId) + ":" + (job.importerId || "");
      if (seenJobs[jobKey]) continue;
      seenJobs[jobKey] = true;
      unique.push(job);
    }
    try {
      var applied = await applyPlanJobs(unique, manifest, data.revision);
      clearError();
      hmrState.updateCount++;
      hmrState.lastUpdate = { revision: data.revision, view: data.view, changed: changed, applied: applied, fallback: false, at: Date.now() };
      log("hot updated " + changed.join(", "), hmrState.lastUpdate);
    } catch (error) {
      console.error("[electrobun hmr] update failed", error);
      showError(String(error && error.stack || error), "hot update failed (last state kept)");
      hmrState.lastUpdate = { revision: data.revision, view: data.view, changed: changed, applied: 0, fallback: false, error: String(error), at: Date.now() };
    }
  }
  var source = new EventSource("${DEV_EVENTS_PATH}");
  source.onopen = function () {
    clearError();
    log("connected");
  };
  source.onerror = function () {
    log("connection lost; reconnecting");
  };
  source.onmessage = function (event) {
    var data;
    try { data = JSON.parse(event.data); } catch (error) { return; }
    if (data.type === "reload") {
      log("reloading renderer");
      location.reload();
    } else if (data.type === "css") {
      if (swapCss(data.paths || [])) log("updated styles");
      else location.reload();
    } else if (data.type === "error") {
      showError(data.message || "Build failed");
    } else if (data.type === "clear-error") {
      clearError();
    } else if (data.type === "hmr-update") {
      log("updating modules", data.changed || []);
      applyHmrUpdate(data);
    }
  };
})();
`;

export function injectDevClient(html: string): string {
	if (html.includes("/__electrobun/dev.js")) return html;
	const tag = `<script src="/__electrobun/dev.js"></script>`;
	const index = html.toLowerCase().lastIndexOf("</body>");
	if (index === -1) return `${html}\n${tag}\n`;
	return `${html.slice(0, index)}${tag}\n${html.slice(index)}`;
}

/**
 * Serves the renderer over loopback for `android dev`.
 *
 * The device reaches it through `adb reverse`, so the page's own origin is
 * `127.0.0.1`, not the app's packaged `appassets.local`. HTML responses get the
 * reload client injected at request time; the APK never contains it.
 */
export function startAndroidDevServer(
	options: AndroidDevServerOptions,
): AndroidDevServer {
	const log = options.log ?? (() => {});
	let assetsRoot = resolve(options.assetsDir);
	const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
	const encoder = new TextEncoder();

	const send = (event: DevServerEvent): number => {
		const payload = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
		return broadcast(payload);
	};

	const broadcast = (payload: Uint8Array): number => {
		let delivered = 0;
		for (const controller of [...clients]) {
			try {
				controller.enqueue(payload);
				delivered++;
			} catch {
				clients.delete(controller);
			}
		}
		return delivered;
	};

	// Event streams are long-lived; a periodic comment keeps half-open
	// connections detectable and stops the runtime from timing an idle stream
	// out (Bun's default socket idle timeout is 10 seconds).
	const keepalive = setInterval(() => {
		if (clients.size > 0) broadcast(encoder.encode(": ping\n\n"));
	}, 25_000);
	keepalive.unref?.();

	// Bun picks the port during `serve`, but the health response needs it and
	// cannot reference the server before it exists.
	const bound = { port: 0 };
	const server = Bun.serve({
		hostname: options.hostname ?? "127.0.0.1",
		port: options.port ?? 0,
		development: false,
		idleTimeout: 0,
		async fetch(request: Request): Promise<Response> {
			const url = new URL(request.url);
			const pathname = decodeURIComponent(url.pathname);

			if (pathname === DEV_EVENTS_PATH) {
				let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
				const stream = new ReadableStream<Uint8Array>({
					start(next) {
						controller = next;
						clients.add(next);
						next.enqueue(encoder.encode(": connected\n\n"));
					},
					cancel() {
						if (controller) clients.delete(controller);
					},
				});
				return new Response(stream, {
					headers: {
						"content-type": "text/event-stream",
						"cache-control": "no-store",
						connection: "keep-alive",
					},
				});
			}

			if (url.pathname.startsWith(HMR_MODULE_PREFIX)) {
				const parsed = parseHmrModulePath(url.pathname);
				const manifest = parsed ? readHmrManifest(assetsRoot) : undefined;
				const view = parsed ? manifest?.views[parsed.view] : undefined;
				const module = parsed && view ? view.modules[parsed.id] : undefined;
				if (!parsed || !view || !module) {
					return new Response("Unknown HMR module.\n", {
						status: 404,
						headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
					});
				}
				const file = safeAssetPath(assetsRoot, `/${module.file}`);
				if (!file || !existsSync(file)) {
					return new Response("HMR module file is missing.\n", {
						status: 404,
						headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
					});
				}
				try {
					const source = rewriteHmrModuleSource({
						source: readFileSync(file, "utf8"),
						view,
						moduleId: parsed.id,
					});
					return new Response(source, {
						headers: {
							"content-type": "application/javascript; charset=utf-8",
							"cache-control": "no-store",
						},
					});
				} catch (error) {
					return new Response(
						`HMR module rewrite failed: ${error instanceof Error ? error.message : String(error)}\n`,
						{
							status: 500,
							headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
						},
					);
				}
			}

			if (pathname === DEV_CLIENT_PATH) {
				return new Response(DEV_CLIENT_SOURCE, {
					headers: {
						"content-type": "application/javascript; charset=utf-8",
						"cache-control": "no-store",
					},
				});
			}

			if (pathname === DEV_BUN_PATH) {
				const script = options.bunScriptPath;
				if (!script || !existsSync(script)) {
					return new Response("No Bun main process bundle is available.\n", {
						status: 404,
						headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
					});
				}
				return new Response(Bun.file(script), {
					headers: {
						"content-type": "application/javascript; charset=utf-8",
						"cache-control": "no-store",
					},
				});
			}

			if (pathname === "/__electrobun/health") {
				return Response.json({
					ok: true,
					port: bound.port,
					clients: clients.size,
					startHtml: options.startHtml ?? null,
					hmr: readHmrManifest(assetsRoot) !== undefined,
				});
			}

			if (pathname === "/" && options.startHtml) {
				return Response.redirect(`${url.origin}/${options.startHtml}`, 302);
			}

			const file = safeAssetPath(assetsRoot, pathname);
			if (!file || !existsSync(file) || !statSync(file).isFile()) {
				return new Response(`Not found: ${pathname}\n`, {
					status: 404,
					headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
				});
			}

			const extension = extname(file).toLowerCase();
			if (extension === ".html" || extension === ".htm") {
				const html = injectDevClient(readFileSync(file, "utf8"));
				return new Response(html, {
					headers: {
						"content-type": MIME[extension] ?? "text/html; charset=utf-8",
						"cache-control": "no-store",
					},
				});
			}

			return new Response(Bun.file(file), {
				headers: {
					"content-type": MIME[extension] ?? "application/octet-stream",
					"cache-control": "no-store",
				},
			});
		},
	});

	bound.port = server.port ?? 0;
	const port = bound.port;
	log(`dev server ${options.hostname ?? "127.0.0.1"}:${port} serving ${assetsRoot}`);

	return {
		url: `http://${options.hostname ?? "127.0.0.1"}:${port}`,
		port,
		clientCount: () => clients.size,
		setAssetsDir: (directory) => {
			assetsRoot = resolve(directory);
		},
		broadcast: (event) => send(event),
		close: () => {
			clearInterval(keepalive);
			for (const controller of clients) {
				try {
					controller.close();
				} catch {
					// Already closed.
				}
			}
			clients.clear();
			server.stop(true);
		},
	};
}

/** Resolves a URL path inside the asset directory, refusing traversal. */
export function safeAssetPath(assetsDir: string, pathname: string): string | undefined {
	const relative = pathname.replace(/^\/+/, "");
	if (relative.length === 0) return undefined;
	const absolute = resolve(assetsDir, relative);
	if (absolute !== assetsDir && !absolute.startsWith(`${assetsDir}${sep}`)) return undefined;
	return absolute;
}

/** Absolute path for a packaged view file, used by tests. */
export function devAssetPath(assetsDir: string, relative: string): string {
	return join(assetsDir, ...relative.split("/"));
}