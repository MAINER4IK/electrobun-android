import { existsSync } from "node:fs";
import { join } from "node:path";
import { outputOf, type CommandRunner } from "../exec.js";
import { MobileBuildError, type ResolvedAndroidConfig } from "../types.js";

/** A device reported by `adb devices -l`. */
export interface AndroidDevice {
	serial: string;
	state: "device" | "unauthorized" | "offline" | "unknown" | string;
	product?: string;
	model?: string;
	device?: string;
}

/** Facts read from `adb shell getprop`. */
export interface AndroidDeviceInfo {
	serial: string;
	model?: string;
	manufacturer?: string;
	androidVersion?: string;
	sdk?: number;
	abis: string[];
	buildId?: string;
	debuggable?: boolean;
}

/** Finds adb from the resolved toolchain, the SDK root, or PATH. */
export function resolveAdbPath(input: { adb?: string; sdkRoot?: string }): string | undefined {
	const executable = process.platform === "win32" ? "adb.exe" : "adb";
	const roots = [input.sdkRoot, process.env["ANDROID_HOME"], process.env["ANDROID_SDK_ROOT"]];
	for (const root of roots) {
		if (!root) continue;
		const candidate = join(root, "platform-tools", executable);
		if (existsSync(candidate)) return candidate;
	}
	return input.adb;
}

/** Parses `adb devices -l` output. */
export function parseAdbDevices(stdout: string): AndroidDevice[] {
	const devices: AndroidDevice[] = [];
	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("List of devices")) continue;
		if (trimmed.startsWith("*")) continue;
		const [serial, state, ...attributes] = trimmed.split(/\s+/);
		if (!serial || !state) continue;
		const device: AndroidDevice = { serial, state };
		for (const attribute of attributes) {
			const separator = attribute.indexOf(":");
			if (separator <= 0) continue;
			const key = attribute.slice(0, separator);
			const value = attribute.slice(separator + 1);
			if (key === "product" || key === "model" || key === "device") {
				device[key] = value;
			}
		}
		devices.push(device);
	}
	return devices;
}

/** Lists connected devices through adb. */
export function listAdbDevices(runner: CommandRunner, adb: string): AndroidDevice[] {
	const result = runner.run(adb, ["devices", "-l"]);
	if (result.code !== 0) {
		throw new MobileBuildError("missing-toolchain", "adb devices failed.", [
			outputOf(result),
		]);
	}
	return parseAdbDevices(result.stdout);
}

/**
 * Picks the device to work with.
 *
 * - `--device=<serial>` selects exactly that device.
 * - A single authorized device is used automatically.
 * - Multiple authorized devices are an error: guessing could install on the
 *   wrong phone.
 * - An unauthorized/offline device produces an actionable error.
 */
export function selectDevice(
	devices: AndroidDevice[],
	requested?: string,
): AndroidDevice {
	const authorized = devices.filter((device) => device.state === "device");
	if (requested) {
		const match = devices.find((device) => device.serial === requested);
		if (!match) {
			throw new MobileBuildError("missing-toolchain", `No Android device with serial ${requested}.`, [
				`Connected: ${devices.map((device) => device.serial).join(", ") || "none"}`,
			]);
		}
		if (match.state !== "device") {
			throw new MobileBuildError(
				"missing-toolchain",
				`Device ${match.serial} is ${match.state}.`,
				["Unlock the device and accept the USB debugging prompt."],
			);
		}
		return match;
	}
	if (authorized.length === 1) return authorized[0]!;
	if (authorized.length > 1) {
		throw new MobileBuildError(
			"invalid-config",
			"Multiple Android devices are connected.",
			[
				`Choose one with --device=<serial>: ${authorized.map((device) => device.serial).join(", ")}`,
			],
		);
	}
	const pending = devices.find((device) => device.state === "unauthorized");
	if (pending) {
		throw new MobileBuildError(
			"missing-toolchain",
			`Device ${pending.serial} is unauthorized.`,
			["Unlock the device and tap “Allow” in the USB debugging prompt."],
		);
	}
	throw new MobileBuildError("missing-toolchain", "No Android device is connected.", [
		"Connect a device over USB, enable developer options, and run `adb devices`.",
	]);
}

/** Parses `getprop` output into a key/value map. */
export function parseGetprop(stdout: string): Record<string, string> {
	const values: Record<string, string> = {};
	for (const line of stdout.split(/\r?\n/)) {
		const match = /^\[([^\]]+)\]:\s*\[(.*)\]\s*$/.exec(line.trim());
		if (match?.[1] !== undefined) values[match[1]] = match[2] ?? "";
	}
	return values;
}

/** Reads model, Android version and ABI list from a device. */
export function readDeviceInfo(
	runner: CommandRunner,
	adb: string,
	serial: string,
): AndroidDeviceInfo {
	const result = runner.run(adb, [
		"-s",
		serial,
		"shell",
		"getprop",
	]);
	if (result.code !== 0) {
		throw new MobileBuildError("missing-toolchain", `Could not read properties from ${serial}.`, [
			outputOf(result),
		]);
	}
	const values = parseGetprop(result.stdout);
	const abis = (values["ro.product.cpu.abilist"] ?? values["ro.product.cpu.abi"] ?? "")
		.split(",")
		.map((abi) => abi.trim())
		.filter(Boolean);
	const sdk = Number.parseInt(values["ro.build.version.sdk"] ?? "", 10);
	return {
		serial,
		...(values["ro.product.model"] ? { model: values["ro.product.model"] } : {}),
		...(values["ro.product.manufacturer"]
			? { manufacturer: values["ro.product.manufacturer"] }
			: {}),
		...(values["ro.build.version.release"]
			? { androidVersion: values["ro.build.version.release"] }
			: {}),
		...(Number.isFinite(sdk) ? { sdk } : {}),
		abis,
		...(values["ro.build.id"] ? { buildId: values["ro.build.id"] } : {}),
		...(values["ro.debuggable"] ? { debuggable: values["ro.debuggable"] === "1" } : {}),
	};
}

/**
 * Rejects a device that cannot run the configured APK before installing it.
 *
 * The ABI check only applies when native libraries are packaged (the Bun
 * runtime and the native core share the runtime's ABI).
 */
export function assertDeviceCompatible(
	info: AndroidDeviceInfo,
	android: ResolvedAndroidConfig,
): void {
	if (info.sdk !== undefined && info.sdk < android.minSdk) {
		throw new MobileBuildError(
			"unsupported-platform",
			`${info.model ?? info.serial} runs Android API ${info.sdk}; ${android.packageId} needs API ${android.minSdk}+.`,
			["Raise the device's Android version or lower build.android.minSdk."],
		);
	}
	if (!android.bun) return;
	const abi = android.bun.abi;
	if (info.abis.length > 0 && !info.abis.includes(abi)) {
		throw new MobileBuildError(
			"unsupported-platform",
			`${info.model ?? info.serial} does not support ${abi} (reported: ${info.abis.join(", ")}).`,
			[
				`The bundled Bun runtime and libElectrobunCore are built for ${abi}.`,
				`Use a ${abi} device/emulator or rebuild with a Bun binary for this device's ABI.`,
			],
		);
	}
}

/** Creates the loopback reverse tunnel used by the development server. */
export function adbReverse(
	runner: CommandRunner,
	adb: string,
	serial: string,
	port: number,
): void {
	const result = runner.run(adb, [
		"-s",
		serial,
		"reverse",
		`tcp:${port}`,
		`tcp:${port}`,
	]);
	if (result.code !== 0) {
		throw new MobileBuildError("missing-toolchain", "adb reverse failed.", [
			outputOf(result),
			"adb reverse needs Android 5+ (API 21) and USB or wireless debugging.",
		]);
	}
}

/** Removes the development reverse tunnel; missing tunnels are ignored. */
export function removeAdbReverse(
	runner: CommandRunner,
	adb: string,
	serial: string,
	port: number,
): void {
	runner.run(adb, ["-s", serial, "reverse", "--remove", `tcp:${port}`]);
}

/** Installs (or updates) an APK on a device. */
export function installApk(
	runner: CommandRunner,
	adb: string,
	serial: string,
	apk: string,
): void {
	const result = runner.run(adb, ["-s", serial, "install", "-r", apk]);
	if (result.code !== 0) {
		const output = outputOf(result);
		throw new MobileBuildError("build-failed", "adb install failed.", [
			output,
			"If the app is already installed with another signature, uninstall it first.",
		]);
	}
}

export interface LaunchOptions {
	/** Extra string values passed as `--es <key> <value>`. */
	extras?: Record<string, string>;
	/** `-W` waits for the launch and reports timings. */
	wait?: boolean;
}

export interface LaunchResult {
	/** `TotalTime` from `am start -W`, in milliseconds. */
	totalTimeMs?: number;
}

/** Launches a component, e.g. `dev.electrobun.app/.ElectrobunActivity`. */
export function launchComponent(
	runner: CommandRunner,
	adb: string,
	serial: string,
	component: string,
	options: LaunchOptions = {},
): LaunchResult {
	const args = ["-s", serial, "shell", "am", "start"];
	if (options.wait) args.push("-W");
	args.push("-n", component);
	for (const [key, value] of Object.entries(options.extras ?? {})) {
		args.push("--es", key, value);
	}
	const result = runner.run(adb, args);
	if (result.code !== 0 || /Error:|Exception/i.test(result.stdout)) {
		throw new MobileBuildError("build-failed", "adb am start failed.", [outputOf(result)]);
	}
	const match = /TotalTime:\s*(\d+)/.exec(result.stdout);
	return match?.[1] ? { totalTimeMs: Number(match[1]) } : {};
}

/** Stops the app before relaunching so the new build actually starts. */
export function forceStopApp(
	runner: CommandRunner,
	adb: string,
	serial: string,
	packageId: string,
): void {
	runner.run(adb, ["-s", serial, "shell", "am", "force-stop", packageId]);
}

/** Parses `pidof` output; returns the first pid. */
export function parsePidof(stdout: string): number | undefined {
	const value = stdout.trim().split(/\s+/)[0];
	if (!value) return undefined;
	const pid = Number.parseInt(value, 10);
	return Number.isFinite(pid) ? pid : undefined;
}

/** Reads the running app process id, if any. */
export function readAppPid(
	runner: CommandRunner,
	adb: string,
	serial: string,
	packageId: string,
): number | undefined {
	const result = runner.run(adb, ["-s", serial, "shell", "pidof", packageId]);
	if (result.code !== 0) return undefined;
	return parsePidof(result.stdout);
}

export interface LogcatHandle {
	stop: () => void;
}

export type LogcatLevel =
	| "verbose"
	| "debug"
	| "info"
	| "warn"
	| "error"
	| "fatal"
	| "silent";

const PRIORITY: Record<LogcatLevel, string> = {
	verbose: "V",
	debug: "D",
	info: "I",
	warn: "W",
	error: "E",
	fatal: "F",
	silent: "S",
};

/** Tags emitted by the generated host, Bun, the native core and the WebView. */
export const DEFAULT_LOGCAT_TAGS = [
	"ElectrobunBun",
	"ElectrobunCore",
	"ElectrobunHost",
	"ElectrobunWebView",
	"ElectrobunDev",
	"chromium",
] as const;

export interface LogcatFilterOptions {
	/** Additional tags (for example your own `console.log` tag). */
	tags?: string[];
	/** Minimum priority for the application tags. Default: info. */
	level?: LogcatLevel;
	/** Restrict to one process. */
	pid?: number;
	/** Include every tag at verbose (`*:V`); useful for Android system logs. */
	all?: boolean;
}

/**
 * Builds the `logcat` argument list.
 *
 * The defaults keep Bun, the Kotlin host, the native core, the WebView console
 * and Android crashes, while silencing the noisy rest of the system.
 */
export function buildLogcatArgs(options: LogcatFilterOptions = {}): string[] {
	const args = ["logcat", "-v", "threadtime"];
	if (options.pid !== undefined) args.push("--pid", String(options.pid));
	if (options.all) return [...args, "*:V"];
	const level = PRIORITY[options.level ?? "info"];
	const tags = [...DEFAULT_LOGCAT_TAGS, ...(options.tags ?? [])];
	for (const tag of tags) args.push(`${tag}:${level}`);
	args.push("AndroidRuntime:E", "System.err:W", "*:S");
	return args;
}

/**
 * Streams logcat to the current process until stopped.
 */
export function streamLogcat(input: {
	adb: string;
	serial: string;
	options?: LogcatFilterOptions;
	extraArgs?: string[];
}): LogcatHandle {
	if (input.options?.all === false) {
		// `all` false is the default filter set; nothing special to do.
	}
	const child = Bun.spawn(
		[input.adb, "-s", input.serial, ...buildLogcatArgs(input.options ?? {}), ...(input.extraArgs ?? [])],
		{ stdio: ["ignore", "inherit", "inherit"] },
	);
	return {
		stop: () => {
			try {
				child.kill();
			} catch {
				// The stream may already have ended.
			}
		},
	};
}

/** Clears the device log buffer. */
export function clearLogcat(runner: CommandRunner, adb: string, serial: string): void {
	runner.run(adb, ["-s", serial, "logcat", "-c"]);
}

/** Dumps recent logcat output without following it. */
export function dumpLogcat(
	runner: CommandRunner,
	adb: string,
	serial: string,
	options: LogcatFilterOptions & { lines?: number } = {},
): string {
	const result = runner.run(adb, [
		"-s",
		serial,
		...buildLogcatArgs(options),
		"-d",
		"-t",
		String(options.lines ?? 500),
	]);
	return outputOf(result);
}