import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { preloadScript } from "../preload/.generated/compiled.js";
import { bridgeRelativePath, renderBridgeScript } from "./bridge.js";
import {
	HMR_MANIFEST_PATH,
	hmrModulePath,
	type HmrManifest,
	type HmrModuleInfo,
	type HmrViewManifest,
} from "./hmr.js";
import { aliasPlugin } from "./runtime/alias-plugin.js";
import { describeBunBuildError, describeBunBuildMessages } from "./bun-errors.js";
import { MobileBuildError, type ResolvedMobileConfig } from "./types.js";

export interface BuildMobileAssetsOptions {
	config: ResolvedMobileConfig;
	/** Absolute output directory for the packaged frontend. */
	outDir: string;
	/**
	 * Development-only per-module HMR build: every reachable local module is
	 * emitted as a separately addressable chunk plus a manifest. Production
	 * builds never enable this.
	 */
	hmr?: boolean;
}

export interface MobileAssetsResult {
	assetsDir: string;
	/** Relative paths (POSIX separators) of everything written, sorted. */
	files: string[];
	startHtml: string;
	/** Development HMR manifest when `hmr` was requested. */
	hmr?: HmrManifest;
}

/**
 * Produces the web payload a mobile host loads:
 * - each `build.views` entry is bundled with Bun (same bundler as desktop views)
 * - `build.copy` entries are copied with the same destination semantics
 * - the shared mobile bridge is written and injected into every HTML document
 */
export async function buildMobileAssets(
	options: BuildMobileAssetsOptions,
): Promise<MobileAssetsResult> {
	const { config } = options;
	const assetsDir = resolve(options.outDir);
	mkdirSync(assetsDir, { recursive: true });

	const viewScripts = new Map<string, string[]>();
	const hmrScripts = new Map<string, Array<{ src: string; replaceFile?: string }>>();
	const hmrManifest: HmrManifest | undefined = options.hmr
		? { version: 1, views: {} }
		: undefined;
	for (const view of config.views) {
		if (hmrManifest) {
			const built = await bundleViewHmr({ config, view, assetsDir });
			hmrManifest.views[view.name] = built.manifest;
			hmrScripts.set(view.name, [
				{ src: built.entryUrl, replaceFile: built.manifest.entryFile },
			]);
		} else {
			viewScripts.set(view.name, await bundleView({ config, view, assetsDir }));
		}
	}

	if (hmrManifest) {
		const manifestFile = join(assetsDir, ...HMR_MANIFEST_PATH.split("/"));
		mkdirSync(dirname(manifestFile), { recursive: true });
		writeFileSync(manifestFile, JSON.stringify(hmrManifest, null, 2));
	}

	for (const [source, destination] of Object.entries(config.copy)) {
		copyConfiguredPath({ root: config.root, source, destination, assetsDir });
	}

	injectViewScripts({
		assetsDir,
		viewScripts,
		...(hmrManifest ? { hmrScripts } : {}),
	});
	writeBridge({ config, assetsDir });
	writePreload(assetsDir);
	injectBridge(assetsDir);

	const files = listFiles(assetsDir).sort();
	if (!files.includes(config.startHtml)) {
		throw new MobileBuildError(
			"build-failed",
			`The start document ${config.startHtml} was not produced by the build.`,
			[
				"Check that build.copy maps your HTML document to the path used by build.<platform>.startView.",
			],
		);
	}

	return {
		assetsDir,
		files,
		startHtml: config.startHtml,
		...(hmrManifest ? { hmr: hmrManifest } : {}),
	};
}

async function bundleView(input: {
	config: ResolvedMobileConfig;
	view: ResolvedMobileConfig["views"][number];
	assetsDir: string;
}): Promise<string[]> {
	const { config, view, assetsDir } = input;
	const entrypoint = resolve(config.root, view.entrypoint);
	if (!existsSync(entrypoint)) {
		throw new MobileBuildError(
			"invalid-config",
			`View "${view.name}" entrypoint does not exist: ${view.entrypoint}`,
			["Fix build.views." + view.name + ".entrypoint."],
		);
	}

	const aliases = viewAliases(view);

	let result: Awaited<ReturnType<typeof Bun.build>>;
	try {
		result = await Bun.build({
			entrypoints: [entrypoint],
			outdir: join(assetsDir, "views", view.name),
			target: (view.bundler.target as never) ?? "browser",
			format: view.bundler.format ?? "esm",
			plugins: [aliasPlugin(aliases)],
			...(view.bundler.external ? { external: view.bundler.external } : {}),
			...(view.bundler.define ? { define: view.bundler.define } : {}),
			...(view.bundler.minify !== undefined ? { minify: view.bundler.minify } : {}),
			...(view.bundler.sourcemap !== undefined
				? { sourcemap: view.bundler.sourcemap }
				: {}),
		});
	} catch (error) {
		throw new MobileBuildError(
			"build-failed",
			`Failed to bundle view "${view.name}".`,
			describeBunBuildError(error),
		);
	}

	if (!result.success) {
		const details = describeBunBuildMessages(result.logs);
		throw new MobileBuildError(
			"build-failed",
			`Failed to bundle view "${view.name}".`,
			details.length > 0 ? details : ["Bun produced no diagnostics."],
		);
	}

	return result.outputs
		.filter((output) => output.kind === "entry-point" && /\.[cm]?js$/.test(output.path))
		.map((output) => relative(assetsDir, output.path).split(sep).join("/"));
}

function viewAliases(view: ResolvedMobileConfig["views"][number]): Record<string, string> {
	return {
		/**
		 * Android bundles the real renderer SDK, just like a desktop view. The
		 * injected preload provides the bridge globals the SDK expects, so
		 * `Electroview`/RPC/events work unchanged in the system WebView. Project
		 * aliases still win because they are spread last.
		 */
		"electrobun/view": join(import.meta.dir, "..", "browser", "index.ts"),
		...(view.bundler.alias ?? {}),
	};
}

function canonicalPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return resolve(path);
	}
}

function localModuleId(rootCanonical: string, absolute: string): string | undefined {
	const relativePath = relative(rootCanonical, absolute).split(sep).join("/");
	if (
		relativePath.length === 0 ||
		relativePath.startsWith("..") ||
		isAbsolute(relativePath) ||
		relativePath.split("/").includes("node_modules")
	) {
		return undefined;
	}
	return relativePath;
}

function resolveMetaInput(
	key: string,
	outdir: string,
	rootCanonical: string,
): { absolute: string; id: string } | undefined {
	const candidates = [
		resolve(process.cwd(), key),
		resolve(outdir, key),
		resolve(rootCanonical, key),
	];
	let found = candidates.find((candidate) => existsSync(candidate));
	if (!found) {
		const raw = canonicalPath(candidates[0]!);
		if (existsSync(raw)) found = raw;
	}
	if (!found) return undefined;
	// Bun reports metafile paths relative to the output directory. On Windows
	// that can surface an 8.3 short path (MAINER~1) while the project root is
	// long; canonicalize before comparing so the module is not rejected.
	const absolute = canonicalPath(found);
	const id = localModuleId(rootCanonical, absolute);
	return id ? { absolute, id } : undefined;
}

/**
 * Development-only per-module build.
 *
 * Bun is first run once to discover the reachable local module graph, then
 * every reachable local source file is passed as an entrypoint with code
 * splitting. That makes Bun emit a separately addressable chunk for each local
 * module while still sharing third-party dependencies. Production bundling is
 * untouched and still produces one bundle per view.
 */
async function bundleViewHmr(input: {
	config: ResolvedMobileConfig;
	view: ResolvedMobileConfig["views"][number];
	assetsDir: string;
}): Promise<{ entryUrl: string; manifest: HmrViewManifest }> {
	const { config, view, assetsDir } = input;
	const entrypoint = resolve(config.root, view.entrypoint);
	if (!existsSync(entrypoint)) {
		throw new MobileBuildError(
			"invalid-config",
			`View "${view.name}" entrypoint does not exist: ${view.entrypoint}`,
			["Fix build.views." + view.name + ".entrypoint."],
		);
	}
	const aliases = viewAliases(view);
	const outdir = join(assetsDir, "views", view.name);
	const discoveryDir = join(assetsDir, ".hmr-discovery", view.name);
	const rootCanonical = canonicalPath(config.root);
	const entryCanonical = canonicalPath(entrypoint);
	const common = {
		target: (view.bundler.target as never) ?? "browser",
		format: "esm" as const,
		plugins: [aliasPlugin(aliases)],
		...(view.bundler.external ? { external: view.bundler.external } : {}),
		define: {
			...(view.bundler.define ?? {}),
			// Bun folds `import.meta.hot` to undefined in regular browser
			// builds. In the HMR build keep it as a free binding that the dev
			// server replaces with the per-module hot context.
			"import.meta.hot": "__electrobunHot",
		},
		sourcemap: view.bundler.sourcemap ?? true,
	};

	const runBuild = async (
		entrypoints: string[],
		targetOutdir: string,
	): Promise<Awaited<ReturnType<typeof Bun.build>>> => {
		let result: Awaited<ReturnType<typeof Bun.build>>;
		try {
			result = await Bun.build({
				...common,
				entrypoints,
				outdir: targetOutdir,
				splitting: true,
				metafile: true,
			});
		} catch (error) {
			throw new MobileBuildError(
				"build-failed",
				`Failed to bundle view "${view.name}".`,
				describeBunBuildError(error),
			);
		}
		if (!result.success) {
			const details = describeBunBuildMessages(result.logs);
			throw new MobileBuildError(
				"build-failed",
				`Failed to bundle view "${view.name}".`,
				details.length > 0 ? details : ["Bun produced no diagnostics."],
			);
		}
		return result;
	};

	rmSync(discoveryDir, { recursive: true, force: true });
	// Every entrypoint passed to Bun must use the same canonical path form
	// (long paths on Windows). Mixing 8.3 and long paths makes Bun treat the
	// same module as two files and skip code splitting.
	const discovery = await runBuild([entryCanonical], discoveryDir);
	const discovered = new Map<string, string>();
	// Source-level import graph. The splitting build makes the entry chunk
	// import every extra entrypoint as a side effect, which would otherwise look
	// like a direct importer and force reloads; HMR propagation follows the
	// modules the source actually imports.
	const sourceImports = new Map<string, Set<string>>();
	const moduleSource = /\.(?:[cm]?[jt]sx?)$/i;
	for (const [inputKey, input] of Object.entries(discovery.metafile!.inputs)) {
		if (!moduleSource.test(inputKey)) continue;
		const resolved = resolveMetaInput(inputKey, discoveryDir, rootCanonical);
		if (!resolved) continue;
		discovered.set(resolved.absolute, resolved.id);
		const dependencies = new Set<string>();
		for (const imported of input.imports ?? []) {
			if (!moduleSource.test(imported.path)) continue;
			const target = resolveMetaInput(imported.path, discoveryDir, rootCanonical);
			if (target && target.id !== resolved.id) dependencies.add(target.id);
		}
		sourceImports.set(resolved.id, dependencies);
	}
	rmSync(join(assetsDir, ".hmr-discovery"), { recursive: true, force: true });
	discovered.set(entryCanonical, localModuleId(rootCanonical, entryCanonical) ?? view.entrypoint);
	const discoveredIds = new Set(discovered.values());

	const entryId = localModuleId(rootCanonical, entryCanonical) ?? view.entrypoint;
	const extraEntrypoints = [...discovered.entries()]
		.filter(([absolute]) => absolute !== entryCanonical)
		.sort((left, right) => left[1].localeCompare(right[1]))
		.map(([absolute]) => absolute);

	rmSync(outdir, { recursive: true, force: true });
	const built = await runBuild([entryCanonical, ...extraEntrypoints], outdir);
	const metafile = built.metafile!;

	const outputFiles = new Map<string, string>();
	for (const output of built.outputs) {
		const fromOutdir = relative(outdir, output.path).split(sep).join("/");
		const fromAssets = relative(assetsDir, output.path).split(sep).join("/");
		outputFiles.set(fromOutdir, fromAssets);
	}
	const keyFile = (key: string): string => {
		const normalized = key.replace(/^\.\//, "");
		return outputFiles.get(normalized) ?? `views/${view.name}/${normalized}`;
	};
	const normalizeKey = (key: string): string => posix.normalize(key.replace(/^\.\//, ""));

	interface Candidate {
		key: string;
		file: string;
		meta: (typeof metafile.outputs)[string];
	}
	const candidates = new Map<string, Candidate[]>();
	const facadeFiles = new Map<string, string>();
	for (const [key, meta] of Object.entries(metafile.outputs)) {
		if (!/\.[cm]?js$/.test(key)) continue;
		const normalized = normalizeKey(key);
		const inputs = Object.keys(meta.inputs ?? {});
		if (meta.entryPoint) {
			const entryResolved = resolveMetaInput(meta.entryPoint, outdir, rootCanonical);
			if (entryResolved) {
				facadeFiles.set(entryResolved.id, keyFile(key));
			}
		}
		if (inputs.length === 0) continue;
		const localIds = new Set<string>();
		for (const input of inputs) {
			const resolved = resolveMetaInput(input, outdir, rootCanonical);
			if (resolved) localIds.add(resolved.id);
		}
		for (const id of localIds) {
			const list = candidates.get(id) ?? [];
			list.push({ key: normalized, file: keyFile(key), meta });
			candidates.set(id, list);
		}
	}

	const chosen = new Map<string, Candidate>();
	for (const id of discovered.values()) {
		const list = candidates.get(id) ?? [];
		if (list.length === 0) continue;
		const implementation = list.find((candidate) => !candidate.meta.entryPoint);
		chosen.set(id, implementation ?? list[0]!);
	}
	const entryCandidate = chosen.get(entryId);
	if (!entryCandidate) {
		throw new MobileBuildError(
			"build-failed",
			`HMR build for view "${view.name}" did not emit the entry module.`,
		);
	}
	chosen.set(entryId, entryCandidate);

	// Bun emits a small facade for each non-entry module entrypoint that
	// re-exports public names. Append those aliases to the implementation chunk
	// so HMR accept callbacks receive the module's public exports while internal
	// chunk imports keep using Bun's mangled names.
	for (const [id, candidate] of chosen) {
		const facadeFile = facadeFiles.get(id);
		if (!facadeFile || facadeFile === candidate.file) continue;
		const facadePath = join(assetsDir, ...facadeFile.split("/"));
		if (!existsSync(facadePath)) continue;
		const facadeSource = readFileSync(facadePath, "utf8");
		const facadeKey = normalizeKey(facadeFile.replace(/^views\/[^/]+\//, ""));
		const importedFrom = new Map<string, string>();
		for (const match of facadeSource.matchAll(
			/import\s*\{([\s\S]*?)\}\s*from\s*["']([^"']+)["']/g,
		)) {
			const specifier = match[2]!;
			const resolved = posix.normalize(posix.join(posix.dirname(facadeKey), specifier));
			for (const piece of match[1]!.split(",")) {
				const cleaned = piece.trim().replace(/^type\s+/, "");
				if (!cleaned) continue;
				const [original, local] = cleaned.split(/\s+as\s+/).map((part) => part.trim());
				importedFrom.set(local ?? original ?? "", resolved);
			}
		}
		const aliasesToAdd = new Set<string>();
		for (const match of facadeSource.matchAll(
			/export\s*\{([\s\S]*?)\}(?:\s*from\s*["']([^"']+)["'])?\s*;?/g,
		)) {
			const fromSpecifier = match[2];
			const exportSource = fromSpecifier
				? posix.normalize(posix.join(posix.dirname(facadeKey), fromSpecifier))
				: undefined;
			for (const piece of match[1]!.split(",")) {
				const cleaned = piece.trim();
				if (!cleaned) continue;
				const [local, exported] = cleaned.split(/\s+as\s+/).map((part) => part.trim());
				const publicName = exported ?? local ?? "";
				const localName = local ?? "";
				const source = exportSource ?? importedFrom.get(localName);
				if (source !== candidate.key) continue;
				if (!publicName || publicName === localName) continue;
				aliasesToAdd.add(`${localName} as ${publicName}`);
			}
		}
		if (aliasesToAdd.size > 0) {
			const chunkPath = join(assetsDir, ...candidate.file.split("/"));
			const existing = readFileSync(chunkPath, "utf8");
			writeFileSync(
				chunkPath,
				`${existing}\nexport { ${[...aliasesToAdd].join(", ")} };\n`,
			);
		}
	}

	const modules: Record<string, HmrModuleInfo> = {};
	for (const id of [...discovered.values()].sort()) {
		const candidate = chosen.get(id);
		if (!candidate) continue;
		const imports = new Set<string>();
		for (const targetId of sourceImports.get(id) ?? []) {
			if (discoveredIds.has(targetId)) imports.add(targetId);
		}
		const chunkPath = join(assetsDir, ...candidate.file.split("/"));
		// Chunk content includes the hashed filenames of imported chunks, so a
		// dependency edit would otherwise change every importer's version and
		// bubble all the way up to the entry. Normalize local dependency
		// references before hashing so a module's version tracks its own code.
		let hashSource = readFileSync(chunkPath, "utf8");
		// The sourcemap comment contains this chunk's own content-hashed name,
		// which Bun changes whenever a dependency's chunk name changes.
		hashSource = hashSource.replace(/^\/\/# sourceMappingURL=.*$/gm, "");
		const dependencyRefs: Array<{ specifier: string; marker: string }> = [];
		for (const [otherId, other] of chosen) {
			if (otherId === id) continue;
			const relativePath = posix.relative(posix.dirname(candidate.file), other.file);
			const specifier = relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
			dependencyRefs.push({
				specifier,
				marker: `__electrobun_hmr_dep_${otherId.replace(/[^a-zA-Z0-9]/g, "_")}__`,
			});
		}
		dependencyRefs.sort((left, right) => right.specifier.length - left.specifier.length);
		for (const dependency of dependencyRefs) {
			hashSource = hashSource.split(dependency.specifier).join(dependency.marker);
		}
		const version = createHash("sha256").update(hashSource).digest("hex").slice(0, 12);
		modules[id] = {
			id,
			file: candidate.file,
			version,
			imports: [...imports].sort(),
			importers: [],
		};
	}
	for (const module of Object.values(modules)) {
		for (const dependency of module.imports) {
			const target = modules[dependency];
			if (target && !target.importers.includes(module.id)) target.importers.push(module.id);
		}
	}
	for (const module of Object.values(modules)) module.importers.sort();

	const artifacts = built.outputs
		.filter((output) => /\.[cm]?js$/.test(output.path))
		.map((output) => relative(assetsDir, output.path).split(sep).join("/"))
		.sort();

	const entryModule = modules[entryId];
	if (!entryModule) {
		throw new MobileBuildError(
			"build-failed",
			`HMR build for view "${view.name}" is missing entry module ${entryId}.`,
		);
	}

	const manifest: HmrViewManifest = {
		view: view.name,
		entry: entryId,
		entryFile: entryModule.file,
		artifacts,
		modules,
	};
	return {
		entryUrl: `${hmrModulePath(view.name, entryId)}?v=${entryModule.version}`,
		manifest,
	};
}

/**
 * Injects `<script type="module">` tags for each bundled view entrypoint.
 *
 * Desktop Electrobun projects do not hand-write the script tag: the viewer
 * loads the bundle produced from `build.views.<name>.entrypoint`. Mobile builds
 * do the same, so a document that only links its CSS still boots its view code.
 */
function injectViewScripts(input: {
	assetsDir: string;
	viewScripts: Map<string, string[]>;
	hmrScripts?: Map<string, Array<{ src: string; replaceFile?: string }>>;
}): void {
	const { assetsDir, viewScripts, hmrScripts } = input;
	const views = new Set([...viewScripts.keys(), ...(hmrScripts?.keys() ?? [])]);
	for (const view of views) {
		const hmr = hmrScripts?.get(view);
		const scripts = hmr ?? viewScripts.get(view) ?? [];
		if (scripts.length === 0) continue;
		for (const file of listFiles(assetsDir)) {
			if (!file.toLowerCase().endsWith(".html")) continue;
			if (!file.startsWith(`views/${view}/`)) continue;

			const absolute = join(assetsDir, ...file.split("/"));
			let html = readFileSync(absolute, "utf8");
			if (hmr) {
				for (const script of hmr) {
					if (!script.replaceFile) continue;
					const expected = script.replaceFile.slice(script.replaceFile.lastIndexOf("/") + 1);
					html = html.replace(
						/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>\s*<\/script>/gi,
						(tag, src: string) => {
							const clean = src.split("?")[0] ?? src;
							const base = clean.slice(clean.lastIndexOf("/") + 1);
							return base === expected ? `<script type="module" src="${script.src}"></script>` : tag;
						},
					);
				}
			}
			const missing = hmr
				? hmr.filter((script) => !html.includes(`src="${script.src}"`))
				: (scripts as string[]).filter((script) => {
						const name = script.slice(script.lastIndexOf("/") + 1);
						return !new RegExp(
							`<script\\b[^>]*\\bsrc\\s*=\\s*["'][^"']*${escapeRegExp(name)}`,
							"i",
						).test(html);
					});
			if (missing.length === 0) {
				writeFileSync(absolute, html);
				continue;
			}

			const directory = file.slice(0, file.lastIndexOf("/"));
			const tags = missing
				.map((script) => {
					if (hmr) return `<script type="module" src="${(script as { src: string }).src}"></script>`;
					const relativePath = relative(directory, script as string).split(sep).join("/");
					const src = relativePath.startsWith(".") ? relativePath : `./${relativePath}`;
					return `<script type="module" src="${src}"></script>`;
				})
				.join("\n");

			writeFileSync(absolute, insertBeforeBodyEnd(html, tags));
		}
	}
}

function insertBeforeBodyEnd(html: string, tags: string): string {
	const index = html.toLowerCase().lastIndexOf("</body>");
	if (index === -1) return `${html}\n${tags}\n`;
	return `${html.slice(0, index)}${tags}\n${html.slice(index)}`;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function copyConfiguredPath(input: {
	root: string;
	source: string;
	destination: string;
	assetsDir: string;
}): void {
	const { root, source, destination, assetsDir } = input;
	if (isAbsolute(source)) {
		throw new MobileBuildError(
			"invalid-config",
			`build.copy source must be project-relative: ${source}`,
		);
	}

	if (/[*?[\]{}]/.test(source)) {
		const matches = [...new Bun.Glob(source).scanSync({ cwd: root })].sort();
		if (matches.length === 0) {
			throw new MobileBuildError(
				"build-failed",
				`build.copy glob matched no files: ${source}`,
			);
		}
		const prefix = globPrefix(source);
		for (const match of matches) {
			const relativeFromPrefix = prefix
				? relative(prefix, match).split(sep).join("/")
				: match.split(sep).join("/");
			const target = join(assetsDir, destination, ...relativeFromPrefix.split("/"));
			mkdirSync(dirname(target), { recursive: true });
			cpSync(join(root, match), target);
		}
		return;
	}

	const absoluteSource = join(root, source);
	if (!existsSync(absoluteSource)) {
		throw new MobileBuildError(
			"build-failed",
			`build.copy source does not exist: ${source}`,
		);
	}

	const target = join(assetsDir, ...destination.split("/"));
	if (statSync(absoluteSource).isDirectory()) {
		mkdirSync(target, { recursive: true });
		cpSync(absoluteSource, target, { recursive: true });
		return;
	}
	mkdirSync(dirname(target), { recursive: true });
	cpSync(absoluteSource, target);
}

/** Directory portion of a glob before the first wildcard segment. */
function globPrefix(pattern: string): string {
	const segments = pattern.split(/[\\/]/);
	const firstWildcard = segments.findIndex((segment) => /[*?[\]{}]/.test(segment));
	if (firstWildcard <= 0) return "";
	return segments.slice(0, firstWildcard).join(sep);
}

function writeBridge(input: {
	config: ResolvedMobileConfig;
	assetsDir: string;
}): void {
	const { config, assetsDir } = input;
	const target = join(assetsDir, ...bridgeRelativePath().split("/"));
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(
		target,
		renderBridgeScript({
			platform: config.platform,
			name: config.app.name,
			identifier: config.android?.packageId ?? config.app.identifier,
			version: config.app.version,
		}),
	);
}

const BRIDGE_MARKER = "data-electrobun-bridge";
const PRELOAD_MARKER = "data-electrobun-preload";
const PRELOAD_FILE = "__electrobun/preload.js";

/**
 * Writes the renderer preload: a bootstrap that gives the SDK its host bridge
 * globals, followed by the compiled desktop preload. This is the same preload
 * the desktop host injects; Android only supplies the transport underneath it.
 */
function writePreload(assetsDir: string): void {
	const target = join(assetsDir, ...PRELOAD_FILE.split("/"));
	mkdirSync(dirname(target), { recursive: true });
	const bootstrap = `(function () {
  var api = window.__electrobunAndroid;
  function ids() { try { return JSON.parse(api.getIds()); } catch (error) { return {}; } }
  function bridge(channel) {
    return {
      postMessage: function (message) {
        try { api.postMessage(JSON.stringify({ id: "", channel: channel, payload: message })); }
        catch (error) { console.error("[electrobun] bridge post failed", error); }
      }
    };
  }
  var meta = ids();
  window.__electrobunPlatform = "android";
  window.__electrobunWebviewId = meta.webviewId;
  window.__electrobunWindowId = meta.windowId;
  window.__electrobunEventBridge = bridge("__electrobun.event");
  window.__electrobunInternalBridge = bridge("__electrobun.internal");
  window.__electrobunHostBridge = bridge("__electrobun.rpc");
  window.__electrobunBunBridge = window.__electrobunHostBridge;
})();
`;
	writeFileSync(target, `${bootstrap};${preloadScript}\n`);
}

function injectBridge(assetsDir: string): void {
	const bridgePath = join(assetsDir, ...bridgeRelativePath().split("/"));
	const preloadPath = join(assetsDir, ...PRELOAD_FILE.split("/"));
	for (const file of listFiles(assetsDir)) {
		if (!file.toLowerCase().endsWith(".html")) continue;
		const absolute = join(assetsDir, ...file.split("/"));
		const html = readFileSync(absolute, "utf8");
		const directory = dirname(absolute);
		const tags: string[] = [];
		if (!html.includes(PRELOAD_MARKER)) {
			const relativePreload = relative(directory, preloadPath).split(sep).join("/");
			tags.push(`<script ${PRELOAD_MARKER}="true" src="${relativePreload}"></script>`);
		}
		if (!html.includes(BRIDGE_MARKER) && !html.includes(bridgeRelativePath())) {
			const relativeBridge = relative(directory, bridgePath).split(sep).join("/");
			tags.push(`<script ${BRIDGE_MARKER}="true" src="${relativeBridge}"></script>`);
		}
		if (tags.length === 0) continue;

		const head = /<head\b[^>]*>/i.exec(html);
		const block = tags.join("\n");
		const injected = head
			? `${html.slice(0, head.index + head[0].length)}\n${block}${html.slice(head.index + head[0].length)}`
			: `${block}\n${html}`;
		writeFileSync(absolute, injected);
	}
}

export function listFiles(directory: string, prefix = ""): string[] {
	if (!existsSync(directory)) return [];
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
		const absolute = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...listFiles(absolute, relativePath));
		} else if (entry.isFile()) {
			files.push(relativePath);
		}
	}
	return files;
}
