import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CommandRunner } from "../exec.js";
import { formatBytes, readZipEntries } from "../zip.js";
import type { ResolvedMobileConfig } from "../types.js";
import {
	dumpLogcat,
	readAppPid,
	readDeviceInfo,
	type AndroidDeviceInfo,
} from "./devices.js";

export interface InstalledPackageInfo {
	installed: boolean;
	versionName?: string;
	versionCode?: string;
	apkPath?: string;
	permissions: Array<{ name: string; granted?: boolean }>;
}

export interface RuntimeInfo {
	bunVersion?: string;
	bunRevision?: string;
	pid?: number;
	nativeCore?: {
		available?: boolean;
		configured?: boolean;
		enabled?: boolean;
		error?: string | null;
	};
	connected?: boolean;
}

export interface ApkDiagnostics {
	path?: string;
	size?: number;
	sizeLabel?: string;
	abis: string[];
	hasManifest: boolean;
	hasDex: boolean;
	hasBunRuntime: boolean;
	hasBunMain: boolean;
	hasNativeCore: boolean;
	hasWebPayload: boolean;
	payloadPath: string;
}

export interface AndroidDiagnostics {
	device: AndroidDeviceInfo;
	app: InstalledPackageInfo & {
		packageId: string;
		pid?: number;
		foreground?: boolean;
	};
	runtime: RuntimeInfo;
	apk: ApkDiagnostics;
	config: {
		packageId: string;
		versionName: string;
		versionCode: number;
		minSdk: number;
		targetSdk: number;
		abis: string[];
		backend: string;
		format: string;
		signing: string;
	};
}

/** Parses the `dumpsys package <pkg>` fields the diagnostics care about. */
export function parseDumpsysPackage(stdout: string): InstalledPackageInfo {
	const versionName = /versionName=([^\s]+)/.exec(stdout)?.[1];
	const versionCode = /versionCode=(\d+)/.exec(stdout)?.[1];
	const apkPath = /codePath=([^\s]+)/.exec(stdout)?.[1];
	const permissions: Array<{ name: string; granted?: boolean }> = [];
	let inPermissions = false;
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line === "requested permissions:") {
			inPermissions = true;
			continue;
		}
		if (
			inPermissions &&
			(line.startsWith("install permissions:") ||
				line.startsWith("User 0:") ||
				line.startsWith("android.permission.") === false)
		) {
			inPermissions = false;
		}
		if (!inPermissions) continue;
		const match = /^(android\.permission\.[A-Za-z0-9_.]+)(?::\s*granted=(true|false))?/.exec(line);
		if (match?.[1]) {
			permissions.push({
				name: match[1],
				...(match[2] ? { granted: match[2] === "true" } : {}),
			});
		}
	}
	return {
		installed: stdout.trim().length > 0,
		...(versionName ? { versionName } : {}),
		...(versionCode ? { versionCode } : {}),
		...(apkPath ? { apkPath } : {}),
		permissions,
	};
}

/** True when the package's activity is the resumed/top activity. */
export function isPackageForeground(stdout: string, packageId: string): boolean {
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.includes(packageId)) continue;
		if (/topResumedActivity|ResumedActivity|mResumedActivity/.test(line)) return true;
	}
	return false;
}

interface BunReadyFrame {
	runtime?: {
		version?: string;
		revision?: string;
		pid?: number;
		nativeCore?: {
			available?: boolean;
			configured?: boolean;
			enabled?: boolean;
			error?: string | null;
		};
	};
}

/**
 * Extracts the last `ready {json}` frame the Bun main process logged.
 *
 * This is real device state (the runtime reports it on connect), not a value
 * recomputed from the project config.
 */
export function parseBunReadyLog(stdout: string): RuntimeInfo {
	let runtime: RuntimeInfo = {};
	for (const line of stdout.split(/\r?\n/)) {
		const index = line.indexOf("ready {");
		if (index < 0) continue;
		const json = line.slice(index + "ready ".length).trim();
		try {
			const frame = JSON.parse(json) as BunReadyFrame;
			const info = frame.runtime ?? {};
			runtime = {
				...(info.version ? { bunVersion: info.version } : {}),
				...(info.revision ? { bunRevision: info.revision } : {}),
				...(info.pid ? { pid: info.pid } : {}),
				...(info.nativeCore ? { nativeCore: info.nativeCore } : {}),
			};
		} catch {
			// A truncated log line is ignored; the next ready frame wins.
		}
	}
	if (stdout.includes("Bun runtime connected on 127.0.0.1:")) runtime.connected = true;
	return runtime;
}

/** Reads the packaged APK structure without running the Android toolchain. */
export function inspectApk(input: {
	file?: string;
	startHtml: string;
	bun: boolean;
	/** ABI of the packaged Bun runtime/native core; defaults to arm64-v8a. */
	bunAbi?: string;
}): ApkDiagnostics {
	const payloadPath = `assets/www/${input.startHtml.replace(/\\/g, "/")}`;
	const result: ApkDiagnostics = {
		...(input.file ? { path: input.file } : {}),
		abis: [],
		hasManifest: false,
		hasDex: false,
		hasBunRuntime: false,
		hasBunMain: false,
		hasNativeCore: false,
		hasWebPayload: false,
		payloadPath,
	};
	if (!input.file) return result;

	const { entries, size } = readZipEntries(input.file);
	result.size = size;
	result.sizeLabel = formatBytes(size);
	result.abis = [
		...new Set(
			entries
				.map((entry) => /^lib\/([^/]+)\//.exec(entry)?.[1])
				.filter((abi): abi is string => Boolean(abi)),
		),
	].sort();
	result.hasManifest = entries.includes("AndroidManifest.xml");
	result.hasDex = entries.some((entry) => /^classes\d*\.dex$/.test(entry));
	result.hasWebPayload = entries.includes(payloadPath);
	if (input.bun) {
		const abi = input.bunAbi ?? "arm64-v8a";
		result.hasBunRuntime = entries.includes(`lib/${abi}/libbun.so`);
		result.hasBunMain = entries.includes("assets/bun/main.js");
		result.hasNativeCore = entries.includes(`lib/${abi}/libElectrobunCore.so`);
	}
	return result;
}

/** Newest APK under `<artifactFolder>/android`. */
export function newestArtifact(config: ResolvedMobileConfig): string | undefined {
	const directory = resolve(config.root, config.artifactFolder, "android");
	try {
		const apks = readdirSync(directory)
			.filter((name) => name.toLowerCase().endsWith(".apk"))
			.map((name) => join(directory, name))
			.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs);
		return apks[0];
	} catch {
		return undefined;
	}
}

export interface CollectDiagnosticsInput {
	config: ResolvedMobileConfig;
	adb: string;
	serial: string;
	runner: CommandRunner;
	/** Override the artifact probed for structure. */
	apk?: string;
}

/**
 * Collects a device + app + artifact report.
 *
 * Only package metadata, process state and artifact structure are read; file
 * contents, keystore material and environment secrets are never included.
 */
export function collectAndroidDiagnostics(
	input: CollectDiagnosticsInput,
): AndroidDiagnostics {
	const { config, runner, adb, serial } = input;
	const android = config.android!;
	const device = readDeviceInfo(runner, adb, serial);

	const packageResult = runner.run(adb, ["-s", serial, "shell", "dumpsys", "package", android.packageId]);
	const installed = parseDumpsysPackage(packageResult.code === 0 ? packageResult.stdout : "");
	const pmPath = runner.run(adb, ["-s", serial, "shell", "pm", "path", android.packageId]);
	const pmApk = pmPath.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.startsWith("package:"))
		?.slice("package:".length);

	const pid = readAppPid(runner, adb, serial, android.packageId);
	const activity = runner.run(adb, ["-s", serial, "shell", "dumpsys", "activity", "activities"]);
	const log = dumpLogcat(runner, adb, serial, { lines: 800 });
	const runtime = parseBunReadyLog(log);
	if (pid !== undefined) runtime.pid = pid;

	const apk = input.apk ?? newestArtifact(config);
	const apkPath = installed.apkPath ?? pmApk;
	return {
		device,
		app: {
			...installed,
			packageId: android.packageId,
			...(apkPath ? { apkPath } : {}),
			...(pid !== undefined ? { pid } : {}),
			foreground: isPackageForeground(activity.stdout, android.packageId),
		},
		runtime,
		apk: inspectApk({
			...(apk ? { file: apk } : {}),
			startHtml: config.startHtml,
			bun: Boolean(android.bun),
			...(android.bun ? { bunAbi: android.bun.abi } : {}),
		}),
		config: {
			packageId: android.packageId,
			versionName: android.versionName,
			versionCode: android.versionCode,
			minSdk: android.minSdk,
			targetSdk: android.targetSdk,
			abis: android.abis,
			backend: android.backend,
			format: android.format,
			signing: android.signing ? "configured (keystore path not shown)" : "debug/none",
		},
	};
}

/** Renders diagnostics as terminal lines. */
export function formatDiagnostics(report: AndroidDiagnostics): string[] {
	const lines: string[] = [];
	const device = report.device;
	lines.push(`device: ${device.manufacturer ?? ""} ${device.model ?? ""} (${device.serial})`.trim());
	lines.push(
		`  android ${device.androidVersion ?? "?"} (API ${device.sdk ?? "?"}) · ${device.abis.join(", ") || "unknown abi"}${device.debuggable ? " · debuggable" : ""}`,
	);
	const app = report.app;
	lines.push(`app: ${app.packageId}`);
	lines.push(
		app.installed
			? `  installed: ${app.versionName ?? "?"} (versionCode ${app.versionCode ?? "?"})`
			: "  installed: no",
	);
	if (app.pid !== undefined) {
		lines.push(`  process: pid ${app.pid}${app.foreground ? " · foreground" : ""}`);
	} else if (app.installed) {
		lines.push("  process: not running");
	}
	if (app.permissions.length > 0) {
		const granted = app.permissions.filter((permission) => permission.granted).length;
		lines.push(`  permissions: ${app.permissions.length} requested, ${granted} granted`);
	}
	const runtime = report.runtime;
	lines.push("runtime:");
	lines.push(
		`  bun: ${runtime.bunVersion ?? "not reported"}${runtime.connected ? " · connected" : runtime.pid ? " · starting" : " · stopped"}`,
	);
	if (runtime.nativeCore) {
		lines.push(
			`  native core: ${runtime.nativeCore.available ? "available" : "unavailable"}${runtime.nativeCore.error ? ` (${runtime.nativeCore.error})` : ""}`,
		);
	} else {
		lines.push("  native core: not reported");
	}
	const apk = report.apk;
	lines.push(`apk: ${apk.path ?? "not built"}`);
	if (apk.size !== undefined) {
		lines.push(`  size: ${apk.sizeLabel} · abis ${apk.abis.join(", ") || "none"}`);
		lines.push(
			`  payload: ${apk.hasWebPayload ? apk.payloadPath : "MISSING"} · manifest ${apk.hasManifest ? "ok" : "MISSING"} · dex ${apk.hasDex ? "ok" : "MISSING"}`,
		);
		if (report.config.packageId) {
			// Only meaningful for Bun builds, where the native libraries ship.
			const bun = apk.hasBunRuntime || apk.hasNativeCore || apk.hasBunMain;
			if (bun) {
				lines.push(
					`  native: libbun.so ${apk.hasBunRuntime ? "ok" : "MISSING"} · libElectrobunCore.so ${apk.hasNativeCore ? "ok" : "MISSING"} · assets/bun/main.js ${apk.hasBunMain ? "ok" : "MISSING"}`,
				);
			}
		}
	}
	const config = report.config;
	lines.push(
		`config: ${config.packageId} · ${config.versionName} (${config.versionCode}) · minSdk ${config.minSdk}/targetSdk ${config.targetSdk}`,
	);
	lines.push(`  abis ${config.abis.join(", ")} · backend ${config.backend} · format ${config.format} · signing ${config.signing}`);
	return lines;
}