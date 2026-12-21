import { readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

/** Files that are never application source (logs, editor/tool temp files). */
const IGNORED_FILES = /\.(log|err|tmp|swp|idsig)$/i;

/** Directories that never contain application source. */
const ALWAYS_IGNORED = new Set([
	"node_modules",
	".git",
	".hg",
	".svn",
	".zig-cache",
	"zig-out",
	"dist",
	".DS_Store",
	"artifacts",
]);

export interface ProjectSnapshotOptions {
	/** Absolute project root. */
	root: string;
	/** Project-relative or absolute folders to skip (build and artifact folders). */
	ignore?: string[];
}

export type ProjectSnapshot = Map<string, string>;

/**
 * Builds a cheap fingerprint of the project tree: relative POSIX path to
 * `mtimeMs:size`. Generated build output and dependency folders are skipped so
 * a build cannot retrigger the watcher.
 */
export function snapshotProject(options: ProjectSnapshotOptions): ProjectSnapshot {
	const root = resolve(options.root);
	const ignored = new Set(
		(options.ignore ?? []).map((entry) => {
			const absolute = resolve(root, entry);
			return relative(root, absolute).split(sep).join("/");
		}),
	);
	const snapshot: ProjectSnapshot = new Map();
	walk(root, "", ignored, snapshot);
	return snapshot;
}

function walk(
	directory: string,
	prefix: string,
	ignored: Set<string>,
	snapshot: ProjectSnapshot,
): void {
	let entries;
	try {
		entries = readdirSync(directory, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			if (ALWAYS_IGNORED.has(entry.name)) continue;
			if (ignored.has(relativePath)) continue;
			walk(join(directory, entry.name), relativePath, ignored, snapshot);
			continue;
		}
		if (!entry.isFile()) continue;
		if (IGNORED_FILES.test(entry.name) || entry.name === ".DS_Store") continue;
		try {
			const stat = statSync(join(directory, entry.name));
			snapshot.set(relativePath, `${stat.mtimeMs}:${stat.size}`);
		} catch {
			// A file removed during the scan is picked up on the next tick.
		}
	}
}

/** Paths whose fingerprint changed, were added or disappeared. */
export function diffProjectSnapshots(
	previous: ProjectSnapshot,
	next: ProjectSnapshot,
): string[] {
	const changed: string[] = [];
	for (const [path, fingerprint] of next) {
		if (previous.get(path) !== fingerprint) changed.push(path);
	}
	for (const path of previous.keys()) {
		if (!next.has(path)) changed.push(path);
	}
	return changed.sort();
}

export interface ProjectWatcher {
	/** Current fingerprint, used to seed a later watcher. */
	snapshot(): ProjectSnapshot;
	close(): void;
}

export interface StartProjectWatcherOptions extends ProjectSnapshotOptions {
	/** Poll interval in milliseconds. */
	intervalMs?: number;
	/** Receives project-relative POSIX paths. */
	onChange: (paths: string[]) => void;
	/** Runs before each scan; lets the caller refresh ignored folders. */
	beforeScan?: () => void;
}

/**
 * Polls the project tree for changes.
 *
 * Polling is used instead of `fs.watch({recursive})` because recursive watch
 * behaviour differs by platform (and is unsupported for some Bun/node
 * combinations on Linux). A few hundred source files cost little; node_modules
 * and generated folders are skipped.
 */
export function startProjectWatcher(
	options: StartProjectWatcherOptions,
): ProjectWatcher {
	const intervalMs = options.intervalMs ?? 450;
	let previous = snapshotProject(options);
	let closed = false;
	const timer = setInterval(() => {
		if (closed) return;
		try {
			options.beforeScan?.();
		} catch {
			// A refresh failure must not stop the watcher.
		}
		const next = snapshotProject(options);
		const changed = diffProjectSnapshots(previous, next);
		previous = next;
		if (changed.length === 0) return;
		try {
			options.onChange(changed);
		} catch {
			// Callers report their own errors; keep watching.
		}
	}, intervalMs);

	return {
		snapshot: () => previous,
		close: () => {
			closed = true;
			clearInterval(timer);
		},
	};
}