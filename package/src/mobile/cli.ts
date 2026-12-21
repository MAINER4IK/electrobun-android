#!/usr/bin/env bun
/**
 * `electrobun mobile` CLI.
 *
 * Commands:
 *   dev       Build (debug), install, launch, hot reload and stream logs.
 *   run       Install the existing APK and launch it.
 *   install   Alias for `run`.
 *   build     Build an Android APK or AAB.
 *   logs      Stream or filter logcat.
 *   diag      Report device, app, runtime and artifact state.
 *   generate  Write the Android project (and bundled web payload) without building.
 *   clean     Remove generated projects, payloads and artifacts.
 *   doctor    Report the local Android SDK and toolchain.
 *
 * The CLI is part of the devkit and also runs directly with Bun:
 *   bun .hutch/devkit/api/mobile/cli.ts build --target=android
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ElectrobunConfig } from "../config/ElectrobunConfig.js";
import {
	assertNoLegacyBunVersionConfig,
	assertValidVersionPins,
} from "../config/validate.js";
import { resolveMobileConfig } from "./config.js";
import { androidArtifactDir, buildAndroidApp } from "./android/build.js";
import {
	cleanAndroid,
	newestApk,
	startAndroidDev,
	type AndroidDevSession,
} from "./android/dev.js";
import {
	assertDeviceCompatible,
	forceStopApp,
	installApk,
	launchComponent,
	listAdbDevices,
	readDeviceInfo,
	resolveAdbPath,
	selectDevice,
	streamLogcat,
	type AndroidDevice,
	type AndroidDeviceInfo,
	type LogcatLevel,
} from "./android/devices.js";
import {
	collectAndroidDiagnostics,
	formatDiagnostics,
} from "./android/diagnostics.js";
import { generateAndroidProject } from "./android/project.js";
import {
	describeAndroidToolchain,
	detectAndroidSdk,
	resolveAndroidToolchain,
} from "./sdk/android.js";
import { systemRunner } from "./exec.js";
import {
	MobileBuildError,
	type AndroidArtifactFormat,
	type AndroidBackend,
	type MobileBuildMode,
	type MobilePlatform,
} from "./types.js";

const USAGE = `electrobun android <command> [options]
electrobun mobile  <command> [options]

Commands:
  init        Generate the Android project (alias: generate)
  generate    Generate the Android project without building
  dev         Build (debug), install, launch, hot reload and stream logs
  run         Install the existing APK and launch it
  install     Alias for run
  build       Build an Android APK or AAB
  logs        Stream logcat for the app
  diag        Show device, app, runtime and artifact diagnostics
  clean       Remove generated projects, payloads and artifacts
  doctor      Show Android SDK / toolchain status

Options:
  --target=android       Mobile target (default: android for the "android" group)
  --mode=debug|release   Build mode (default: debug; dev always uses debug)
  --env=<name>           Electrobun build environment (default: ELECTROBUN_BUILD_ENV or "dev")
  --view=<name>          build.views entry to load first
  --backend=auto|toolchain|gradle   Android backend (default: build.android.backend)
  --format=apk|aab       Android artifact format (default: build.android.format)
  --apk / --aab          Shorthand for --format=apk / --format=aab
  --device=<serial>      adb device serial for dev/run/install/logs/diag
  --no-build             dev/run/install: use the existing APK instead of rebuilding
  --no-logs              dev: do not stream logcat
  --watch / --no-watch   dev: reload on file changes (default: on)
  --port=<n>             dev: loopback development server port (default: random)
  --level=<priority>     logs/dev: logcat priority (verbose..silent, default info)
  --tag=<tag>            logs/dev: extra logcat tag (repeatable)
  --all-logs             logs/dev: logcat without tag filtering
  --all                  clean: also remove the Bun runtime and debug keystore
  --out=<dir>            Artifact output directory
  --root=<dir>           Project root (default: nearest folder with electrobun.config.ts)
  --sdk=<dir>            Android SDK root override
  --project-only         Generate the Android project without building
  --json                 Machine-readable output
  --verbose              Print command details and error stacks
  --help                 Show this help

Examples:
  electrobun android init
  electrobun android dev
  electrobun android dev --no-watch
  electrobun android build --apk
  electrobun android build --aab --backend=gradle
  electrobun android run --device=a0f14bed
  electrobun android logs --level=warn --tag=MyApp
  electrobun android diag
  electrobun android clean --all

Exit codes:
  0 success | 1 build failure | 2 invalid usage or configuration
  3 platform not supported | 4 missing SDK or toolchain
`;

export interface MobileCliOptions {
	command:
		| "build"
		| "generate"
		| "init"
		| "dev"
		| "run"
		| "install"
		| "logs"
		| "diag"
		| "clean"
		| "doctor"
		| "help";
	target?: MobilePlatform;
	env: string;
	mode: MobileBuildMode;
	startView?: string;
	backend?: AndroidBackend;
	format?: AndroidArtifactFormat;
	device?: string;
	noBuild: boolean;
	stream: boolean;
	watch: boolean;
	port?: number;
	logLevel?: LogcatLevel;
	logTags: string[];
	logAll: boolean;
	cleanAll: boolean;
	out?: string;
	root?: string;
	sdk?: string;
	projectOnly: boolean;
	json: boolean;
	verbose: boolean;
}

export interface CliIo {
	stdout: (message: string) => void;
	stderr: (message: string) => void;
}

const defaultIo: CliIo = {
	stdout: (message) => console.log(message),
	stderr: (message) => console.error(message),
};

/** Parses CLI arguments without any dependency. Throws `MobileBuildError` for usage errors. */
export function parseMobileArgs(argv: string[]): MobileCliOptions {
	const options: MobileCliOptions = {
		command: "help",
		env: process.env["ELECTROBUN_BUILD_ENV"] ?? "dev",
		mode: "debug",
		noBuild: false,
		stream: true,
		watch: true,
		logTags: [],
		logAll: false,
		cleanAll: false,
		projectOnly: false,
		json: false,
		verbose: false,
	};
	const positionals: string[] = [];

	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index]!;
		if (!argument.startsWith("--")) {
			positionals.push(argument);
			continue;
		}
		const separator = argument.indexOf("=");
		const name = separator >= 0 ? argument.slice(2, separator) : argument.slice(2);
		const inline = separator >= 0 ? argument.slice(separator + 1) : undefined;
		const takeValue = (): string => {
			if (inline !== undefined) return inline;
			const next = argv[++index];
			if (next === undefined || next.startsWith("--")) {
				throw usageError(`--${name} requires a value`);
			}
			return next;
		};

		switch (name) {
			case "target": {
				const value = takeValue();
				if (value !== "android") {
					throw usageError(`Unsupported --target: ${value}`, [
						'Use "--target=android". Android is the only mobile target.',
					]);
				}
				options.target = value;
				break;
			}
			case "mode": {
				const value = takeValue();
				if (value !== "debug" && value !== "release") {
					throw usageError(`Unsupported --mode: ${value}`, ['Use "debug" or "release".']);
				}
				options.mode = value;
				break;
			}
			case "env":
				options.env = takeValue();
				break;
			case "view":
				options.startView = takeValue();
				break;
			case "backend": {
				const value = takeValue();
				if (value !== "auto" && value !== "toolchain" && value !== "gradle") {
					throw usageError(`Unsupported --backend: ${value}`, [
						'Use "auto", "toolchain" or "gradle".',
					]);
				}
				options.backend = value;
				break;
			}
			case "format": {
				const value = takeValue();
				if (value !== "apk" && value !== "aab") {
					throw usageError(`Unsupported --format: ${value}`, ['Use "apk" or "aab".']);
				}
				options.format = value;
				break;
			}
			case "apk":
				options.format = "apk";
				break;
			case "aab":
				options.format = "aab";
				break;
			case "device":
				options.device = takeValue();
				break;
			case "no-build":
				options.noBuild = true;
				break;
			case "no-logs":
				options.stream = false;
				break;
			case "watch":
				options.watch = true;
				break;
			case "no-watch":
				options.watch = false;
				break;
			case "port": {
				const value = Number.parseInt(takeValue(), 10);
				if (!Number.isInteger(value) || value < 1 || value > 65535) {
					throw usageError(`Invalid --port: ${inline ?? value}`, [
						"Use a port between 1 and 65535.",
					]);
				}
				options.port = value;
				break;
			}
			case "level": {
				const value = takeValue();
				const levels: readonly LogcatLevel[] = [
					"verbose",
					"debug",
					"info",
					"warn",
					"error",
					"fatal",
					"silent",
				];
				if (!(levels as readonly string[]).includes(value)) {
					throw usageError(`Unsupported --level: ${value}`, [
						`Use one of: ${levels.join(", ")}.`,
					]);
				}
				options.logLevel = value as LogcatLevel;
				break;
			}
			case "tag":
				options.logTags.push(takeValue());
				break;
			case "all-logs":
				options.logAll = true;
				break;
			case "all":
				options.cleanAll = true;
				break;
			case "out":
				options.out = takeValue();
				break;
			case "root":
				options.root = takeValue();
				break;
			case "sdk":
				options.sdk = takeValue();
				break;
			case "project-only":
				options.projectOnly = true;
				break;
			case "json":
				options.json = true;
				break;
			case "verbose":
				options.verbose = true;
				break;
			case "help":
				options.command = "help";
				delete options.target;
				return options;
			default:
				throw usageError(`Unknown option: --${name}`, ["Run `electrobun mobile --help`."]);
		}
	}

	const [first, ...rest] = positionals;
	if (first === undefined) return options;

	const isGroup = first === "android" || first === "mobile";
	if (first === "android") options.target = "android";
	const command = isGroup ? rest[0] : first;
	const extra = isGroup ? rest[1] : rest[0];
	if (command === undefined) return options;

	const commands = [
		"build",
		"generate",
		"init",
		"dev",
		"run",
		"install",
		"logs",
		"diag",
		"clean",
		"doctor",
	] as const;
	if (!(commands as readonly string[]).includes(command)) {
		throw usageError(`Unknown command: ${command}`, [
			`Use one of: ${commands.join(", ")}.`,
		]);
	}
	if (extra !== undefined) throw usageError(`Unexpected argument: ${extra}`);

	options.command = command as MobileCliOptions["command"];
	if (
		command === "init" ||
		command === "dev" ||
		command === "run" ||
		command === "install" ||
		command === "logs" ||
		command === "diag" ||
		command === "clean"
	) {
		options.target = "android";
	}
	return options;
}

function usageError(message: string, hints: string[] = []): MobileBuildError {
	return new MobileBuildError("invalid-config", message, hints);
}

/** Walks up from `start` to the nearest Electrobun project. */
export function findProjectRoot(start: string = process.cwd()): string | undefined {
	let current = resolve(start);
	while (true) {
		if (existsSync(join(current, "electrobun.config.ts"))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

async function loadElectrobunConfig(
	root: string,
	env: string,
): Promise<ElectrobunConfig> {
	const path = join(root, "electrobun.config.ts");
	if (!existsSync(path)) {
		throw new MobileBuildError(
			"invalid-config",
			`No electrobun.config.ts found in ${root}.`,
			["Run the command from your app folder or pass --root=<dir>."],
		);
	}
	process.env["ELECTROBUN_BUILD_ENV"] = env;
	const module = (await import(pathToFileURL(path).href)) as {
		default?: ElectrobunConfig;
		config?: ElectrobunConfig;
	};
	const config = module.default ?? module.config;
	if (!config) {
		throw new MobileBuildError(
			"invalid-config",
			`electrobun.config.ts did not export a configuration object.`,
		);
	}
	assertNoLegacyBunVersionConfig(config);
	assertValidVersionPins(config);
	return config;
}

function resolveTarget(options: MobileCliOptions, io: CliIo): MobilePlatform {
	if (options.target === "android") return options.target;
	io.stdout(USAGE);
	throw usageError("--target is required.", ['Add "--target=android".']);
}

interface DeviceContext {
	adb: string;
	device: AndroidDevice;
	info: AndroidDeviceInfo;
}

/** Resolves adb + exactly one compatible device for device commands. */
function resolveDeviceContext(
	config: ReturnType<typeof resolveMobileConfig>,
	options: MobileCliOptions,
): DeviceContext {
	const android = config.android;
	if (!android) throw new MobileBuildError("invalid-config", "Android configuration was not resolved.");
	const toolchain = resolveAndroidToolchain({
		targetSdk: android.targetSdk,
		...(options.sdk ? { sdkRoot: options.sdk } : {}),
	});
	const adb = resolveAdbPath({
		...(toolchain.adb ? { adb: toolchain.adb } : {}),
		sdkRoot: toolchain.sdk.root,
	});
	if (!adb) {
		throw new MobileBuildError("missing-toolchain", "adb was not found.", [
			"Install Android platform-tools or point ANDROID_HOME at the SDK.",
		]);
	}
	const device = selectDevice(listAdbDevices(systemRunner, adb), options.device);
	const info = readDeviceInfo(systemRunner, adb, device.serial);
	assertDeviceCompatible(info, android);
	return { adb, device, info };
}

interface SignalHost {
	once(event: "SIGINT" | "SIGTERM", listener: () => void): void;
	removeListener(event: "SIGINT" | "SIGTERM", listener: () => void): void;
}

/** Bun's process typings narrow these overloads to signal-like names. */
const signalHost = process as unknown as SignalHost;

/** Waits for Ctrl+C, removing the signal listeners when it fires. */
function waitForSignal(): Promise<void> {
	return new Promise<void>((resolvePromise) => {
		const done = (): void => {
			signalHost.removeListener("SIGINT", done);
			signalHost.removeListener("SIGTERM", done);
			resolvePromise();
		};
		signalHost.once("SIGINT", done);
		signalHost.once("SIGTERM", done);
	});
}

/** Runs the development session until Ctrl+C and then tears it down. */
async function waitForDevSession(
	session: AndroidDevSession,
	io: CliIo,
): Promise<void> {
	let stopping = false;
	const stop = (): void => {
		if (stopping) return;
		stopping = true;
		io.stdout("  stopping");
		void session.stop();
	};
	signalHost.once("SIGINT", stop);
	signalHost.once("SIGTERM", stop);
	try {
		await session.done;
	} finally {
		signalHost.removeListener("SIGINT", stop);
		signalHost.removeListener("SIGTERM", stop);
	}
}

/** Runs the CLI and returns the process exit code. */
export async function runMobileCli(
	argv: string[],
	io: CliIo = defaultIo,
): Promise<number> {
	let options: MobileCliOptions;
	try {
		options = parseMobileArgs(argv);
	} catch (error) {
		return reportError(error, { json: argv.includes("--json"), verbose: false }, io);
	}

	if (options.command === "help") {
		io.stdout(USAGE);
		return 0;
	}

	try {
		if (options.command === "doctor") {
			await runDoctor(options, io);
			return 0;
		}

		const target = resolveTarget(options, io);
		const root = options.root ? resolve(options.root) : findProjectRoot();
		if (!root) {
			throw new MobileBuildError(
				"invalid-config",
				"Could not find an Electrobun project (electrobun.config.ts).",
				["Run the command from your app folder or pass --root=<dir>."],
			);
		}

		const config = await loadElectrobunConfig(root, options.env);
		const dev = options.command === "dev";
		if (dev && options.mode === "release") {
			throw usageError("android dev always builds a debug APK.", [
				"Release builds are not debuggable and ignore the development URL, so they cannot hot reload.",
				'Use "electrobun android build --mode=release" for a release artifact.',
			]);
		}
		const mode: MobileBuildMode = dev ? "debug" : options.mode;
		const resolved = resolveMobileConfig({
			root,
			platform: target,
			mode,
			config,
			...(options.startView ? { startView: options.startView } : {}),
		});
		const reloadConfig = async () =>
			resolveMobileConfig({
				root,
				platform: "android",
				mode: "debug",
				config: await loadElectrobunConfig(root, options.env),
				...(options.startView ? { startView: options.startView } : {}),
			});

		const generateOnly = options.command === "generate" || options.command === "init" || options.projectOnly;
		if (options.command === "clean") {
			const removed = cleanAndroid(resolved, { all: options.cleanAll });
			if (options.json) {
				io.stdout(JSON.stringify({ ok: true, removed }, null, 2));
			} else {
				io.stdout(removed.length > 0 ? "Removed generated Android files:" : "Nothing to clean.");
				for (const path of removed) io.stdout(`  ${path}`);
			}
			return 0;
		}

		if (dev) {
			const session = await startAndroidDev({
				config: resolved,
				...(options.device ? { device: options.device } : {}),
				...(options.sdk ? { sdkRoot: options.sdk } : {}),
				...(options.out ? { outDir: options.out } : {}),
				...(options.port !== undefined ? { port: options.port } : {}),
				...(options.logLevel ? { logLevel: options.logLevel } : {}),
				...(options.logTags.length > 0 ? { logTags: options.logTags } : {}),
				rebuild: !options.noBuild,
				stream: options.stream,
				watch: options.watch,
				reloadConfig,
				io,
			});
			if (options.json) {
				io.stdout(
					JSON.stringify(
						{
							ok: true,
							apk: session.apk,
							serial: session.device.serial,
							component: session.component,
							devUrl: session.server.url,
							watch: options.watch,
						},
						null,
						2,
					),
				);
			}
			await waitForDevSession(session, io);
			return 0;
		}

		if (options.command === "run" || options.command === "install") {
			const context = resolveDeviceContext(resolved, options);
			const directory = options.out ? resolve(options.out) : androidArtifactDir(resolved);
			const apk = newestApk(directory);
			if (!apk) {
				throw new MobileBuildError("artifact-missing", `No APK found in ${directory}.`, [
					"Run `electrobun android build --apk` first.",
				]);
			}
			installApk(systemRunner, context.adb, context.device.serial, apk);
			forceStopApp(systemRunner, context.adb, context.device.serial, resolved.android!.packageId);
			const launch = launchComponent(
				systemRunner,
				context.adb,
				context.device.serial,
				`${resolved.android!.packageId}/.ElectrobunActivity`,
				{ wait: true },
			);
			if (options.json) {
				io.stdout(
					JSON.stringify(
						{
							ok: true,
							apk,
							serial: context.device.serial,
							...(launch.totalTimeMs !== undefined ? { launchMs: launch.totalTimeMs } : {}),
						},
						null,
						2,
					),
				);
			} else {
				io.stdout(
					`Installed ${apk} on ${context.device.serial}${launch.totalTimeMs !== undefined ? ` (launch ${launch.totalTimeMs} ms)` : ""}.`,
				);
			}
			return 0;
		}

		if (options.command === "logs") {
			const context = resolveDeviceContext(resolved, options);
			const handle = streamLogcat({
				adb: context.adb,
				serial: context.device.serial,
				options: {
					...(options.logLevel ? { level: options.logLevel } : {}),
					...(options.logTags.length > 0 ? { tags: options.logTags } : {}),
					...(options.logAll ? { all: true } : {}),
				},
			});
			if (!options.json) {
				io.stdout(
					`logcat · ${context.device.serial}${options.logAll ? " · all tags" : ""} (Ctrl+C to stop)`,
				);
			}
			await waitForSignal();
			handle.stop();
			return 0;
		}

		if (options.command === "diag") {
			const context = resolveDeviceContext(resolved, options);
			const report = collectAndroidDiagnostics({
				config: resolved,
				adb: context.adb,
				serial: context.device.serial,
				runner: systemRunner,
			});
			if (options.json) {
				io.stdout(JSON.stringify(report, null, 2));
			} else {
				for (const line of formatDiagnostics(report)) io.stdout(line);
			}
			return 0;
		}

		if (generateOnly) {
			const project = await generateAndroidProject(resolved, {
				buildFolder: resolved.buildFolder,
			});
			if (options.json) {
				io.stdout(
					JSON.stringify(
						{
							ok: true,
							platform: target,
							generated: true,
							projectDir: project.projectDir,
							assetsDir: project.assetsDir,
						},
						null,
						2,
					),
				);
			} else {
				io.stdout(`Generated the ${target} project.`);
				io.stdout(`  project: ${project.projectDir}`);
				io.stdout(`  assets:  ${project.assetsDir}`);
			}
			return 0;
		}

		const result = await buildAndroidApp({
			config: resolved,
			...(options.backend ? { backend: options.backend } : {}),
			...(options.format ? { format: options.format } : {}),
			...(options.out ? { outDir: options.out } : {}),
			...(options.sdk ? { sdkRoot: options.sdk } : {}),
		});

		if (options.json) {
			io.stdout(JSON.stringify({ ok: true, ...result }, null, 2));
		} else {
			io.stdout(`Built ${result.platform} ${result.mode} artifact.`);
			io.stdout(`  artifact: ${result.artifact}`);
			io.stdout(`  project:  ${result.projectDir}`);
			io.stdout(`  assets:   ${result.assetsDir}`);
			if (result.signing) io.stdout(`  signing:  ${result.signing}`);
			for (const detail of result.details) io.stdout(`  - ${detail}`);
			for (const warning of result.warnings) io.stdout(`  warning: ${warning}`);
			io.stdout(
				result.validated
					? "Validation passed."
					: "Validation incomplete: see warnings above.",
			);
		}
		return 0;
	} catch (error) {
		return reportError(error, options, io);
	}
}

async function runDoctor(options: MobileCliOptions, io: CliIo): Promise<void> {
	const lines: string[] = [];
	const json: Record<string, unknown> = { ok: true };

	const targets = options.target === "android" ? [options.target] : (["android"] as const);

	if (targets.includes("android")) {
		lines.push("Android");
		const sdk = detectAndroidSdk();
		if (!sdk) {
			lines.push("  SDK: not found");
			lines.push("  hint: set ANDROID_HOME or install the Android SDK with Android Studio.");
			json["android"] = { found: false };
		} else {
			try {
				const toolchain = resolveAndroidToolchain({ targetSdk: 36 });
				const description = describeAndroidToolchain(toolchain, systemRunner);
				for (const line of description) lines.push(`  ${line}`);
				json["android"] = {
					found: true,
					sdk: toolchain.sdk.root,
					buildTools: toolchain.buildTools.version,
					platform: toolchain.platform.api,
					java: toolchain.java,
					kotlin: toolchain.kotlin?.compilerJar,
					gradle: toolchain.gradle,
					adb: toolchain.adb,
				};
			} catch (error) {
				if (!(error instanceof MobileBuildError)) throw error;
				lines.push(`  SDK: ${sdk.root}`);
				lines.push(`  error [${error.code}]: ${error.message}`);
				for (const hint of error.hints) lines.push(`  hint: ${hint}`);
				json["android"] = { found: true, sdk: sdk.root, error: error.message };
			}
		}
	}

	const root = options.root ? resolve(options.root) : findProjectRoot();
	if (root) {
		lines.push(`Project: ${root}`);
		try {
			const config = await loadElectrobunConfig(root, options.env);
			const android = resolveMobileConfig({
				root,
				platform: "android",
				config,
				mode: options.mode,
			});
			lines.push(
				`  android: ${android.android!.packageId} (versionCode ${android.android!.versionCode}, ${android.android!.format}, ${android.android!.backend})`,
			);
			json["project"] = {
				root,
				android: {
					packageId: android.android!.packageId,
					versionCode: android.android!.versionCode,
					format: android.android!.format,
					backend: android.android!.backend,
					startHtml: android.startHtml,
				},
			};
		} catch (error) {
			if (error instanceof MobileBuildError) {
				lines.push(`  config error [${error.code}]: ${error.message}`);
				for (const hint of error.hints) lines.push(`  hint: ${hint}`);
				json["project"] = { root, error: error.message };
			} else {
				throw error;
			}
		}
	}

	if (options.json) {
		io.stdout(JSON.stringify(json, null, 2));
	} else {
		for (const line of lines) io.stdout(line);
	}
}

function reportError(
	error: unknown,
	options: { json: boolean; verbose: boolean },
	io: CliIo,
): number {
	if (error instanceof MobileBuildError) {
		if (options.json) {
			io.stdout(
				JSON.stringify(
					{
						ok: false,
						code: error.code,
						message: error.message,
						hints: error.hints,
					},
					null,
					2,
				),
			);
		} else {
			io.stderr(`error [${error.code}]: ${error.message}`);
			for (const hint of error.hints) io.stderr(`  hint: ${hint}`);
		}
		if (error.code === "invalid-config") return 2;
		if (error.code === "unsupported-platform") return 3;
		if (error.code === "missing-sdk" || error.code === "missing-toolchain") return 4;
		return 1;
	}

	const message = error instanceof Error ? error.message : String(error);
	if (options.json) {
		io.stdout(JSON.stringify({ ok: false, code: "build-failed", message }, null, 2));
	} else {
		io.stderr(`error: ${message}`);
		if (options.verbose && error instanceof Error && error.stack) {
			io.stderr(error.stack);
		}
	}
	return 1;
}

if (import.meta.main) {
	process.exit(await runMobileCli(process.argv.slice(2)));
}
