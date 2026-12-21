import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { systemRunner, type CommandRunner } from "../exec.js";
import { resolveAndroidToolchain } from "../sdk/android.js";
import { MobileBuildError, type ResolvedMobileConfig } from "../types.js";
import { buildMobileAssets } from "../views.js";
import { androidArtifactDir, buildAndroidApp } from "./build.js";
import {
	adbReverse,
	assertDeviceCompatible,
	forceStopApp,
	installApk,
	launchComponent,
	listAdbDevices,
	readDeviceInfo,
	removeAdbReverse,
	resolveAdbPath,
	selectDevice,
	streamLogcat,
	type AndroidDevice,
	type LogcatHandle,
	type LogcatLevel,
} from "./devices.js";
import { diffHmrManifests, type HmrManifest } from "../hmr.js";
import { startAndroidDevServer, type AndroidDevServer } from "./dev-server.js";
import { bundleBunMainProcess } from "./project.js";
import { startProjectWatcher } from "./watch.js";

export interface DevIo {
	stdout: (message: string) => void;
	stderr: (message: string) => void;
}

export interface DevAndroidOptions {
	config: ResolvedMobileConfig;
	runner?: CommandRunner;
	/** `--device=<serial>` */
	device?: string;
	/** `--sdk=<dir>` */
	sdkRoot?: string;
	/** Exact artifact directory; defaults to `<artifactFolder>/android`. */
	outDir?: string;
	/** `--no-build` installs the existing APK instead of rebuilding. */
	rebuild?: boolean;
	/** Stream logcat. Defaults to true. */
	stream?: boolean;
	/** Watch the project and hot-reload the renderer / restart Bun. */
	watch?: boolean;
	/** Dev server port. 0 (default) picks a free port. */
	port?: number;
	/** Logcat priority for the application tags. */
	logLevel?: LogcatLevel;
	/** Extra logcat tags. */
	logTags?: string[];
	/** Reloads `electrobun.config.ts`; provided by the CLI. */
	reloadConfig?: () => Promise<ResolvedMobileConfig>;
	io?: DevIo;
}

export interface AndroidDevSession {
	apk: string;
	device: AndroidDevice;
	component: string;
	server: AndroidDevServer;
	logcat: LogcatHandle | null;
	/** Resolves when dev mode stops (Ctrl+C or an unrecoverable setup error). */
	done: Promise<void>;
	/** Stops watchers, logcat, the server and the reverse tunnel. */
	stop: () => Promise<void>;
}

interface SessionState {
	config: ResolvedMobileConfig;
	apk: string;
	device: AndroidDevice;
	/** Directory the development server currently serves. */
	webDir: string;
	webHashes: Map<string, string>;
	hmr?: HmrManifest;
	bunHash?: string;
	stopped: boolean;
	logcat: LogcatHandle | null;
}

/**
 * `electrobun android dev`: build, install, launch, stream logs and (by
 * default) hot reload.
 *
 * The device is resolved and checked before the build so a disconnected,
 * unauthorized or incompatible phone fails fast instead of after a multi-second
 * APK assembly.
 */
export async function startAndroidDev(
	options: DevAndroidOptions,
): Promise<AndroidDevSession> {
	const io = options.io ?? { stdout: console.log, stderr: console.error };
	const runner = options.runner ?? systemRunner;
	let config = options.config;
	const android = config.android;
	if (!android) {
		throw new MobileBuildError("invalid-config", "Android configuration was not resolved.");
	}

	const toolchain = resolveAndroidToolchain({
		targetSdk: android.targetSdk,
		...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
	});
	const resolvedAdb = resolveAdbPath({
		...(toolchain.adb ? { adb: toolchain.adb } : {}),
		sdkRoot: toolchain.sdk.root,
	});
	if (!resolvedAdb) {
		throw new MobileBuildError("missing-toolchain", "adb was not found.", [
			"Install Android platform-tools or point ANDROID_HOME at the SDK.",
		]);
	}
	const adb = resolvedAdb;

	const devices = listAdbDevices(runner, adb);
	const device = selectDevice(devices, options.device);
	const info = readDeviceInfo(runner, adb, device.serial);
	assertDeviceCompatible(info, android);

	io.stdout(
		`android dev · ${device.model ?? info.model ?? "device"} (${device.serial}) · Android ${info.androidVersion ?? "?"} · ${info.abis.join(", ") || "unknown abi"}`,
	);

	const artifactDir = options.outDir ?? androidArtifactDir(config);
	let apk: string;
	if (options.rebuild === false) {
		const existing = newestApk(artifactDir);
		if (!existing) {
			throw new MobileBuildError("build-failed", `No APK in ${artifactDir}.`, [
				"Run the command without --no-build to produce one.",
			]);
		}
		apk = existing;
		io.stdout(`  apk: ${apk} (existing)`);
	} else {
		const started = Date.now();
		const result = await buildAndroidApp({
			config,
			runner,
			...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
			...(options.outDir ? { outDir: options.outDir } : {}),
		});
		if (!result.artifact) {
			throw new MobileBuildError("build-failed", "The build did not produce an APK.");
		}
		apk = result.artifact;
		io.stdout(`  apk: ${apk} (${Date.now() - started} ms)`);
	}

	const component = `${android.packageId}/.ElectrobunActivity`;
	const mobileRoot = resolve(config.root, config.buildFolder, "mobile");
	const webDir = join(mobileRoot, "web");
	const devBunDir = join(mobileRoot, "dev", "bun");
	const devBunScript = join(devBunDir, "main.js");

	if (!existsSync(join(webDir, ...config.startHtml.split("/")))) {
		// A `--no-build` run can point at an artifact whose payload was cleaned.
		await buildMobileAssets({ config, outDir: webDir });
	}
	const bunHash = android.bun ? await rebuildBunBundle(config, mobileRoot, devBunScript) : undefined;

	let initialWeb: { dir: string; hashes: Map<string, string>; hmr?: HmrManifest } = {
		dir: webDir,
		hashes: hashTree(webDir),
	};
	try {
		initialWeb = await rebuildWebAssets(config, mobileRoot, { hmr: true });
	} catch (error) {
		io.stdout(
			`  per-module HMR build unavailable; using coarse reload: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const server = startAndroidDevServer({
		assetsDir: initialWeb.dir,
		...(android.bun ? { bunScriptPath: devBunScript } : {}),
		startHtml: config.startHtml,
		...(options.port !== undefined ? { port: options.port } : {}),
		log: (message) => io.stdout(`  dev server: ${message}`),
	});

	const state: SessionState = {
		config,
		apk,
		device,
		webDir: initialWeb.dir,
		webHashes: initialWeb.hashes,
		...(initialWeb.hmr ? { hmr: initialWeb.hmr } : {}),
		...(bunHash ? { bunHash } : {}),
		stopped: false,
		logcat: null,
	};

	let logcat: LogcatHandle | null = null;
	const startLogs = (): void => {
		logcat?.stop();
		logcat = options.stream === false
			? null
			: streamLogcat({
					adb,
					serial: device.serial,
					options: {
						...(options.logLevel ? { level: options.logLevel } : {}),
						...(options.logTags ? { tags: options.logTags } : {}),
					},
				});
		state.logcat = logcat;
	};

	adbReverse(runner, adb, device.serial, server.port);
	installApk(runner, adb, device.serial, apk);
	forceStopApp(runner, adb, device.serial, android.packageId);
	const launch = launchComponent(runner, adb, device.serial, component, {
		wait: true,
		extras: { "electrobun.devUrl": server.url },
	});
	io.stdout(
		`  installed and launched${launch.totalTimeMs !== undefined ? ` (${launch.totalTimeMs} ms)` : ""}`,
	);
	if (options.stream !== false) io.stdout("  streaming logcat (Ctrl+C to stop)");
	startLogs();

	let resolveDone: () => void = () => {};
	const done = new Promise<void>((resolvePromise) => {
		resolveDone = resolvePromise;
	});

	const cleanup: Array<() => void | Promise<void>> = [];
	let stopPromise: Promise<void> | null = null;
	const stop = async (): Promise<void> => {
		if (stopPromise) return stopPromise;
		stopPromise = (async () => {
			state.stopped = true;
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			await chain.catch(() => {});
			for (const task of cleanup.reverse()) {
				try {
					await task();
				} catch {
					// Cleanup is best-effort; the process is going away.
				}
			}
			removeAdbReverse(runner, adb, device.serial, server.port);
			server.close();
			resolveDone();
		})();
		return stopPromise;
	};

	const watcherHost: { queue: (paths: string[]) => void } = { queue: () => {} };
	const watcher = options.watch
		? startProjectWatcher({
				root: config.root,
				ignore: [config.buildFolder, config.artifactFolder],
				onChange: (paths) => watcherHost.queue(paths),
			})
		: undefined;
	if (watcher) {
		io.stdout("  watching for changes (Ctrl+C to stop)");
		cleanup.push(() => watcher.close());
	}

	const monitor = options.watch
		? startDeviceMonitor({
				runner,
				adb,
				serial: device.serial,
				onLost: () => {
					io.stderr(`  device ${device.serial} disconnected; waiting for it to return`);
					logcat?.stop();
				},
				onBack: async () => {
					io.stdout(`  device ${device.serial} reconnected; reinstalling`);
					adbReverse(runner, adb, device.serial, server.port);
					installApk(runner, adb, device.serial, state.apk);
					forceStopApp(runner, adb, device.serial, state.config.android!.packageId);
					launchComponent(runner, adb, device.serial, component, {
						extras: { "electrobun.devUrl": server.url },
					});
					startLogs();
					server.broadcast({ type: "reload" });
				},
			})
		: undefined;
	if (monitor) cleanup.push(() => monitor.close());
	cleanup.push(() => logcat?.stop());

	let pending: string[] = [];
	let timer: ReturnType<typeof setTimeout> | null = null;
	let chain: Promise<void> = Promise.resolve();
	const schedule = (paths: string[]): void => {
		pending.push(...paths);
		if (timer) return;
		timer = setTimeout(() => {
			timer = null;
			const batch = [...new Set(pending)];
			pending = [];
			chain = chain.then(() => handleChanges(batch)).catch((error) => reportChangeError(error));
		}, 80);
	};
	cleanup.push(() => {
		if (timer) clearTimeout(timer);
		timer = null;
	});
	watcherHost.queue = schedule;

	async function handleChanges(paths: string[]): Promise<void> {
		if (state.stopped || paths.length === 0) return;
		const started = Date.now();
		const needsApk = paths.some((path) => isApkInput(path, state.config));
		io.stdout(`  change: ${summarize(paths)}`);

		if (needsApk) {
			await rebuildApk();
			return;
		}

		try {
			const previousWeb = state.webHashes;
			const previousManifest = state.hmr;
			const rebuiltWeb = await rebuildWebAssets(state.config, mobileRoot, { hmr: true });
			const webChanged = !sameHashes(previousWeb, rebuiltWeb.hashes);
			const changedFiles = changedKeys(previousWeb, rebuiltWeb.hashes);
			const removedFiles = hasRemovedKeys(previousWeb, rebuiltWeb.hashes);

			if (webChanged) {
				const previousDir = state.webDir;
				state.webDir = rebuiltWeb.dir;
				state.webHashes = rebuiltWeb.hashes;
				if (rebuiltWeb.hmr) state.hmr = rebuiltWeb.hmr;
				else delete state.hmr;
				// Switch the served folder instead of renaming over it: Windows
				// refuses to move a directory the WebView is reading from.
				server.setAssetsDir(rebuiltWeb.dir);
				discardWebDir(previousDir, webDir);
			} else {
				state.webHashes = previousWeb;
				discardWebDir(rebuiltWeb.dir, webDir);
			}

			let bunChanged = false;
			if (state.config.android?.bun) {
				const nextBun = await rebuildBunBundle(state.config, mobileRoot, devBunScript);
				bunChanged = nextBun !== undefined && nextBun !== state.bunHash;
				if (nextBun !== undefined) state.bunHash = nextBun;
			}

			if (bunChanged) {
				io.stdout("  bun main process changed; restarting Bun");
				launchComponent(runner, adb, device.serial, component, {
					extras: {
						"electrobun.devUrl": server.url,
						"electrobun.devCommand": "restart-bun",
					},
				});
			}

			if (webChanged) {
				const cssOnly =
					changedFiles.length > 0 &&
					changedFiles.every((file) => file.toLowerCase().endsWith(".css")) &&
					!removedFiles;
				if (cssOnly) {
					server.broadcast({ type: "clear-error" });
					const delivered = server.broadcast({ type: "css", paths: changedFiles });
					io.stdout(`  styles updated (${delivered} client${delivered === 1 ? "" : "s"})`);
				} else {
					const hmrDiff = diffHmrManifests(previousManifest, rebuiltWeb.hmr, changedFiles);
					const canHotUpdate =
						previousManifest !== undefined &&
						rebuiltWeb.hmr !== undefined &&
						!hmrDiff.reloadRequired &&
						hmrDiff.views.length > 0;
					const removedCss = [...previousWeb.keys()].filter(
						(file) =>
							file.toLowerCase().endsWith(".css") && !rebuiltWeb.hashes.has(file),
					);
					if (canHotUpdate && removedCss.length === 0) {
						const cssChanged = changedFiles.filter((file) =>
							file.toLowerCase().endsWith(".css"),
						);
						if (cssChanged.length > 0) {
							server.broadcast({ type: "css", paths: cssChanged });
							io.stdout(
								`  styles updated (${cssChanged.length} file${cssChanged.length === 1 ? "" : "s"})`,
							);
						}
						// Clear a previous build-error overlay before the update is applied;
						// a failed hot update re-shows its own overlay without reloading.
						server.broadcast({ type: "clear-error" });
						const revision = ++hmrRevision;
						let delivered = 0;
						let moduleCount = 0;
						for (const viewUpdate of hmrDiff.views) {
							const manifest = rebuiltWeb.hmr?.views[viewUpdate.view];
							if (!manifest) continue;
							moduleCount += viewUpdate.changed.length;
							delivered += server.broadcast({
								type: "hmr-update",
								view: viewUpdate.view,
								revision,
								changed: viewUpdate.changed,
								removed: viewUpdate.removed,
								manifest,
							});
						}
						const updateMs = Date.now() - started;
						io.stdout(
							`  renderer update sent (${moduleCount} module${moduleCount === 1 ? "" : "s"} changed, ${delivered} client${delivered === 1 ? "" : "s"}, ${updateMs} ms)`,
						);
					} else {
						server.broadcast({ type: "clear-error" });
						const delivered = server.broadcast({ type: "reload" });
						const reloadMs = Date.now() - started;
						io.stdout(
							`  renderer reloaded (${delivered} client${delivered === 1 ? "" : "s"}, ${reloadMs} ms)`,
						);
					}
				}
			} else if (!bunChanged) {
				io.stdout("  no packaged output changed");
			}
			if (!webChanged) server.broadcast({ type: "clear-error" });
		} catch (error) {
			reportChangeError(error);
		}
	}

	async function rebuildApk(): Promise<void> {
		io.stdout("  configuration or native input changed; rebuilding the APK");
		if (options.reloadConfig) {
			state.config = await options.reloadConfig();
			config = state.config;
		}
		const started = Date.now();
		const result = await buildAndroidApp({
			config: state.config,
			runner,
			...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
			...(options.outDir ? { outDir: options.outDir } : {}),
		});
		const rebuilt = result.artifact;
		if (!rebuilt) throw new MobileBuildError("build-failed", "The rebuild produced no APK.");
		state.apk = rebuilt;
		const previousWebDir = state.webDir;
		let rebuiltWeb: { dir: string; hashes: Map<string, string>; hmr?: HmrManifest };
		try {
			rebuiltWeb = await rebuildWebAssets(state.config, mobileRoot, { hmr: true });
		} catch {
			rebuiltWeb = { dir: webDir, hashes: hashTree(webDir) };
		}
		state.webDir = rebuiltWeb.dir;
		state.webHashes = rebuiltWeb.hashes;
		if (rebuiltWeb.hmr) state.hmr = rebuiltWeb.hmr;
		else delete state.hmr;
		server.setAssetsDir(rebuiltWeb.dir);
		discardWebDir(previousWebDir, webDir);
		if (state.config.android?.bun) {
			const nextBun = await rebuildBunBundle(state.config, mobileRoot, devBunScript);
			if (nextBun !== undefined) state.bunHash = nextBun;
		}
		installApk(runner, adb, device.serial, state.apk);
		forceStopApp(runner, adb, device.serial, state.config.android!.packageId);
		const launch = launchComponent(runner, adb, device.serial, component, {
			wait: true,
			extras: { "electrobun.devUrl": server.url },
		});
		io.stdout(
			`  APK rebuilt and reinstalled (${Date.now() - started} ms${launch.totalTimeMs !== undefined ? `, launch ${launch.totalTimeMs} ms` : ""})`,
		);
		server.broadcast({ type: "clear-error" });
		server.broadcast({ type: "reload" });
	}

	function reportChangeError(error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		const hints =
			error instanceof MobileBuildError && error.hints.length > 0
				? `\n${error.hints.join("\n")}`
				: "";
		io.stderr(`  build failed: ${message}${hints ? `\n${hints}` : ""}`);
		server.broadcast({ type: "error", message: `${message}${hints}` });
	}

	return {
		apk,
		device,
		component,
		server,
		get logcat() {
			return logcat;
		},
		done,
		stop,
	};
}

/** Newest APK in a directory, if any. */
export function newestApk(directory: string): string | undefined {
	if (!existsSync(directory)) return undefined;
	const apks = readdirSync(directory)
		.filter((name) => name.toLowerCase().endsWith(".apk"))
		.map((name) => join(directory, name));
	if (apks.length === 0) return undefined;
	apks.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
	return apks[0];
}

/**
 * `electrobun android clean`: remove generated projects, payloads and artifacts.
 *
 * The Bun runtime under `<buildFolder>/mobile/runtime` and the stable debug
 * keystore are kept by default: deleting them would force a re-download and
 * break `adb install -r` against an already installed debug app. `--all`
 * removes them explicitly.
 */
export function cleanAndroid(
	config: ResolvedMobileConfig,
	options: { all?: boolean } = {},
): string[] {
	const mobile = resolve(config.root, config.buildFolder, "mobile");
	const targets = [
		join(mobile, "android"),
		join(mobile, "web"),
		join(mobile, "dev"),
		resolve(config.root, config.artifactFolder, "android"),
		...(options.all
			? [join(mobile, "runtime"), join(mobile, "debug.keystore")]
			: []),
	];
	const removed: string[] = [];
	for (const target of targets) {
		if (!existsSync(target)) continue;
		rmSync(target, { recursive: true, force: true });
		removed.push(target);
	}
	return removed;
}

/**
 * Rebuilds the renderer into a fresh folder and returns it.
 *
 * The caller points the development server at the new folder and then discards
 * the previous one, so a failed compilation keeps the last good payload on
 * screen and Windows never has to rename a directory that is being served.
 */
export async function rebuildWebAssets(
	config: ResolvedMobileConfig,
	mobileRoot: string,
	options: { hmr?: boolean } = {},
): Promise<{ dir: string; hashes: Map<string, string>; hmr?: HmrManifest }> {
	webGeneration += 1;
	const dir = join(mobileRoot, "dev", `web-${webGeneration}`);
	rmSync(dir, { recursive: true, force: true });
	const built = await buildMobileAssets({
		config,
		outDir: dir,
		...(options.hmr ? { hmr: true } : {}),
	});
	return {
		dir,
		hashes: hashTree(dir),
		...(built.hmr ? { hmr: built.hmr } : {}),
	};
}

let webGeneration = 0;
let hmrRevision = 0;

/** Removes an old renderer folder; the baseline folder is kept. */
function discardWebDir(directory: string, baseline: string): void {
	if (resolve(directory) === resolve(baseline)) return;
	try {
		rmSync(directory, { recursive: true, force: true });
	} catch {
		// A file may still be open on Windows; it is recreated/cleaned later.
	}
}

/** Rebuilds the Bun main-process bundle and replaces it atomically. */
export async function rebuildBunBundle(
	config: ResolvedMobileConfig,
	mobileRoot: string,
	scriptPath: string,
): Promise<string | undefined> {
	const bun = config.android?.bun;
	if (!bun) return undefined;
	const staging = join(mobileRoot, "dev", "bun.next");
	rmSync(staging, { recursive: true, force: true });
	await bundleBunMainProcess({ config, bun, outDir: staging });
	const built = join(staging, "main.js");
	if (!existsSync(built)) {
		throw new MobileBuildError("build-failed", "The Bun bundle did not produce main.js.", [
			`Inspect ${staging}.`,
		]);
	}
	mkdirSync(dirname(scriptPath), { recursive: true });
	copyFileSync(built, `${scriptPath}.next`);
	renameSync(`${scriptPath}.next`, scriptPath);
	rmSync(staging, { recursive: true, force: true });
	return hashFile(scriptPath);
}

/** SHA-256 of a file, or undefined when it does not exist. */
export function hashFile(path: string): string | undefined {
	if (!existsSync(path)) return undefined;
	return createHash("sha256").update(new Uint8Array(readFileSync(path))).digest("hex");
}

/** Relative POSIX path to SHA-256 for every file in a tree. */
export function hashTree(directory: string, prefix = ""): Map<string, string> {
	const hashes = new Map<string, string>();
	if (!existsSync(directory)) return hashes;
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
		const absolute = join(directory, entry.name);
		if (entry.isDirectory()) {
			for (const [path, hash] of hashTree(absolute, relativePath)) hashes.set(path, hash);
			continue;
		}
		if (!entry.isFile()) continue;
		hashes.set(relativePath, hashFile(absolute) ?? "");
	}
	return hashes;
}

function sameHashes(left: Map<string, string>, right: Map<string, string>): boolean {
	if (left.size !== right.size) return false;
	for (const [path, hash] of left) {
		if (right.get(path) !== hash) return false;
	}
	return true;
}

function changedKeys(left: Map<string, string>, right: Map<string, string>): string[] {
	const changed: string[] = [];
	for (const [path, hash] of right) {
		if (left.get(path) !== hash) changed.push(path);
	}
	return changed.sort();
}

function hasRemovedKeys(left: Map<string, string>, right: Map<string, string>): boolean {
	for (const path of left.keys()) {
		if (!right.has(path)) return true;
	}
	return false;
}

function summarize(paths: string[]): string {
	const first = paths.slice(0, 3).join(", ");
	return paths.length > 3 ? `${first} (+${paths.length - 3})` : first;
}

/** Files that require an APK rebuild instead of a renderer reload. */
export function isApkInput(relativePath: string, config: ResolvedMobileConfig): boolean {
	const normalized = relativePath.replace(/\\/g, "/");
	const android = config.android;
	if (normalized === "electrobun.config.ts" || normalized.endsWith("/electrobun.config.ts")) {
		return true;
	}
	for (const configured of [android?.icon, android?.splash]) {
		if (!configured) continue;
		if (normalized === configured.replace(/\\/g, "/").replace(/^\.\//, "")) return true;
	}
	return false;
}

export interface DeviceMonitor {
	close(): void;
}

/**
 * Polls adb so a USB disconnect does not end the session. When the device
 * returns, the caller reinstalls, relaunches and reopens logs.
 */
export function startDeviceMonitor(input: {
	runner: CommandRunner;
	adb: string;
	serial: string;
	onLost: () => void;
	onBack: () => void | Promise<void>;
	intervalMs?: number;
}): DeviceMonitor {
	let online = true;
	let busy = false;
	const timer = setInterval(() => {
		if (busy) return;
		busy = true;
		try {
			const devices = listAdbDevices(input.runner, input.adb);
			const device = devices.find((candidate) => candidate.serial === input.serial);
			const present = device?.state === "device";
			if (!present && online) {
				online = false;
				input.onLost();
			} else if (present && !online) {
				online = true;
				void Promise.resolve(input.onBack()).catch(() => {
					// A failed reinstall is reported by the next poll.
				});
			}
		} catch {
			if (online) {
				online = false;
				input.onLost();
			}
		} finally {
			busy = false;
		}
	}, input.intervalMs ?? 2000);
	return {
		close: () => clearInterval(timer),
	};
}