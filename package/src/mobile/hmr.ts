import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

/** One local application module in the development HMR graph. */
export interface HmrModuleInfo {
	/** Project-relative POSIX source path, e.g. `src/mainview/world.ts`. */
	id: string;
	/** Asset-relative POSIX path of the emitted JavaScript chunk. */
	file: string;
	/** Short content hash of the emitted chunk. */
	version: string;
	/** Local modules imported by this module. */
	imports: string[];
	/** Local modules that import this module (filled in after graph build). */
	importers: string[];
}

/** HMR metadata for one view. */
export interface HmrViewManifest {
	view: string;
	/** Module id of the view entrypoint. */
	entry: string;
	/** Asset-relative path of the entry chunk. */
	entryFile: string;
	/** Emitted JavaScript files belonging to this view's HMR build. */
	artifacts: string[];
	/** Local modules keyed by module id. */
	modules: Record<string, HmrModuleInfo>;
}

/** Manifest written next to development HMR assets. */
export interface HmrManifest {
	version: 1;
	views: Record<string, HmrViewManifest>;
}

/** Asset-relative path of the HMR manifest. */
export const HMR_MANIFEST_PATH = "__electrobun/hmr.json";

/** URL prefix for development modules served with rewritten imports. */
export const HMR_MODULE_PREFIX = "/__electrobun/mod/";

/** Builds the URL for a module, keeping each path segment safe. */
export function hmrModulePath(view: string, id: string): string {
	const encoded = id
		.split("/")
		.filter((segment) => segment.length > 0)
		.map((segment) => encodeURIComponent(segment))
		.join("/");
	return `${HMR_MODULE_PREFIX}${encodeURIComponent(view)}/${encoded}`;
}

/** Parses an HMR module URL pathname back into a view and module id. */
export function parseHmrModulePath(
	pathname: string,
): { view: string; id: string } | undefined {
	if (!pathname.startsWith(HMR_MODULE_PREFIX)) return undefined;
	const rest = pathname.slice(HMR_MODULE_PREFIX.length);
	const segments = rest.split("/").filter((segment) => segment.length > 0);
	if (segments.length < 2) return undefined;
	try {
		const view = decodeURIComponent(segments[0]!);
		const id = segments
			.slice(1)
			.map((segment) => decodeURIComponent(segment))
			.join("/");
		return { view, id };
	} catch {
		return undefined;
	}
}

/** Reads the current HMR manifest from an assets directory, if present. */
export function readHmrManifest(assetsDir: string): HmrManifest | undefined {
	const file = join(assetsDir, ...HMR_MANIFEST_PATH.split("/"));
	if (!existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as HmrManifest;
		if (parsed.version !== 1 || typeof parsed.views !== "object" || !parsed.views) {
			return undefined;
		}
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * Rewrites an emitted module chunk for the development server:
 * - local module imports become versioned `/__electrobun/mod/...` URLs
 * - other relative chunk imports become absolute asset URLs
 * - `import.meta.hot` becomes a call into the injected HMR runtime
 *
 * The chunk itself stays build output; no source transformation happens.
 */
export function rewriteHmrModuleSource(input: {
	source: string;
	view: HmrViewManifest;
	moduleId: string;
}): string {
	const { source, view, moduleId } = input;
	const module = view.modules[moduleId];
	if (!module) {
		throw new Error(`Unknown HMR module: ${moduleId}`);
	}

	const byFile = new Map<string, HmrModuleInfo>();
	for (const candidate of Object.values(view.modules)) {
		byFile.set(candidate.file, candidate);
	}
	const baseDir = posix.dirname(module.file);
	const base = baseDir === "." ? "" : baseDir;
	const allowed = new Set(module.imports);
	const resolveSpecifier = (specifier: string): string =>
		posix.normalize(base.length > 0 ? posix.join(base, specifier) : specifier);

	// Bun's splitting build makes the entry chunk import every extra
	// entrypoint as a side effect. Those edges are not real module imports and
	// would create a second module instance after a hot update, so drop them.
	const withoutHoistedImports = source.replace(
		/(^|\n)import\s*(["'])(\.\.?\/[^"']+)\2\s*;?/g,
		(match, prefix: string, _quote: string, specifier: string) => {
			const dependency = byFile.get(resolveSpecifier(specifier));
			if (dependency && !allowed.has(dependency.id)) return prefix;
			return match;
		},
	);

	const rewritten = withoutHoistedImports.replace(
		/(\b(?:from|import)\s*\(?\s*)(["'])(\.\.?\/[^"']+)\2/g,
		(_match, prefix: string, quote: string, specifier: string) => {
			const resolved = posix.normalize(
				base.length > 0 ? posix.join(base, specifier) : specifier,
			);
			const dependency = byFile.get(resolved);
			if (dependency) {
				return `${prefix}${quote}${hmrModulePath(view.view, dependency.id)}?v=${dependency.version}${quote}`;
			}
			const clean = resolved.replace(/^\.\//, "");
			return `${prefix}${quote}/${clean}${quote}`;
		},
	);

	const hotContext = `__electrobunHotContext(${JSON.stringify(view.view)}, ${JSON.stringify(moduleId)})`;
	const withContext = `const __electrobunHot = globalThis.__electrobunHotContext ? ${hotContext} : undefined;\n${rewritten.replace(/\bimport\.meta\.hot\b/g, "__electrobunHot")}`;
	return withContext;
}

export interface HmrViewDiff {
	view: string;
	changed: string[];
	removed: string[];
	added: string[];
}

export interface HmrManifestDiff {
	views: HmrViewDiff[];
	/** True when a full renderer reload is required (entry/view changes, removals). */
	reloadRequired: boolean;
	/** Asset-relative files that changed and are not HMR-managed module output. */
	unmanagedFiles: string[];
}

/**
 * Compares two HMR builds.
 *
 * A module is changed when its emitted chunk hash changes. Views whose entry
 * module or file set changed require a reload; module removals are not patched
 * in place. Unmanaged files (HTML, copied assets, bridge/preload) are reported
 * so the caller can reload instead of silently ignoring them.
 */
export function diffHmrManifests(
	previous: HmrManifest | undefined,
	next: HmrManifest | undefined,
	changedFiles: string[] = [],
): HmrManifestDiff {
	const views: HmrViewDiff[] = [];
	let reloadRequired = false;
	const managed = new Set<string>([HMR_MANIFEST_PATH]);

	const recordManaged = (manifest: HmrManifest | undefined): void => {
		if (!manifest) return;
		for (const view of Object.values(manifest.views)) {
			for (const artifact of view.artifacts) {
				managed.add(artifact);
				managed.add(`${artifact}.map`);
			}
			for (const module of Object.values(view.modules)) managed.add(module.file);
		}
	};
	recordManaged(previous);
	recordManaged(next);

	if (!previous || !next) {
		return {
			views,
			reloadRequired: true,
			unmanagedFiles: changedFiles.filter((file) => !managed.has(file)),
		};
	}

	const previousViews = previous.views;
	const nextViews = next.views;
	for (const name of new Set([...Object.keys(previousViews), ...Object.keys(nextViews)])) {
		const before = previousViews[name];
		const after = nextViews[name];
		if (!before || !after) {
			reloadRequired = true;
			continue;
		}
		if (before.entry !== after.entry || before.entryFile !== after.entryFile) {
			reloadRequired = true;
		}
		const changed: string[] = [];
		const removed: string[] = [];
		const added: string[] = [];
		for (const id of new Set([
			...Object.keys(before.modules),
			...Object.keys(after.modules),
		])) {
			const oldModule = before.modules[id];
			const newModule = after.modules[id];
			if (oldModule && !newModule) removed.push(id);
			else if (!oldModule && newModule) added.push(id);
			else if (oldModule && newModule && oldModule.version !== newModule.version) {
				changed.push(id);
			}
		}
		if (removed.length > 0 || added.length > 0) reloadRequired = true;
		if (changed.length > 0) {
			views.push({
				view: name,
				changed: changed.sort(),
				removed: removed.sort(),
				added: added.sort(),
			});
		}
	}

	const unmanagedFiles = changedFiles
		.filter((file) => !managed.has(file) && !file.toLowerCase().endsWith(".css"))
		.sort();
	if (unmanagedFiles.length > 0) reloadRequired = true;

	return { views, reloadRequired, unmanagedFiles };
}
