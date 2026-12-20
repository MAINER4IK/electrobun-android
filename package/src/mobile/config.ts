import { existsSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve, relative, sep } from "node:path";
import type { ElectrobunConfig } from "../config/ElectrobunConfig.js";
import {
	ANDROID_ABIS,
	ANDROID_ARTIFACT_FORMATS,
	type AndroidAbi,
	type AndroidArtifactFormat,
	type AndroidBackend,
	type AndroidNativeAbi,
	type MobileBuildMode,
	type MobileOrientation,
	type MobilePlatform,
	type ResolvedAndroidConfig,
	type ResolvedAndroidBunConfig,
	type ResolvedMobileConfig,
	type ResolvedView,
	MobileBuildError,
} from "./types.js";

const DEFAULT_ANDROID_MIN_SDK = 24;
const DEFAULT_ANDROID_TARGET_SDK = 36;
const DEFAULT_ANDROID_ABIS: AndroidAbi[] = ["arm64-v8a"];

/** Short permission names accepted in `build.android.permissions`. */
const ANDROID_PERMISSIONS: Record<string, string> = {
	camera: "android.permission.CAMERA",
	microphone: "android.permission.RECORD_AUDIO",
	recordAudio: "android.permission.RECORD_AUDIO",
	location: "android.permission.ACCESS_FINE_LOCATION",
	coarseLocation: "android.permission.ACCESS_COARSE_LOCATION",
	notifications: "android.permission.POST_NOTIFICATIONS",
	bluetooth: "android.permission.BLUETOOTH_CONNECT",
	internet: "android.permission.INTERNET",
	networkState: "android.permission.ACCESS_NETWORK_STATE",
	vibrate: "android.permission.VIBRATE",
	storage: "android.permission.READ_MEDIA_IMAGES",
};

const ORIENTATIONS: readonly MobileOrientation[] = ["any", "portrait", "landscape"];
const ANDROID_BACKENDS: readonly AndroidBackend[] = ["auto", "toolchain", "gradle"];

/**
 * Sanitizes an application identifier into a valid Android package id.
 * Android requires at least two segments, lowercase segments that start with
 * a letter, and only letters, digits and underscores.
 */
export function sanitizeAndroidPackageId(identifier: string): string {
	const segments = identifier
		.replace(/[^a-zA-Z0-9]/g, ".")
		.split(".")
		.map((segment) => segment.trim())
		.filter((segment) => segment.length > 0)
		.map((segment) => (/^[0-9]/.test(segment) ? `a${segment}` : segment))
		.map((segment) => segment.toLowerCase());

	if (segments.length === 0) {
		return "dev.electrobun.app";
	}
	if (segments.length === 1) {
		segments.push("app");
	}
	return segments.join(".");
}

/** Derives an Android versionCode from a SemVer-ish application version. */
export function deriveVersionCode(version: string): number {
	const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim());
	if (!match) return 1;
	const major = Number(match[1] ?? 0);
	const minor = Number(match[2] ?? 0);
	const patch = Number(match[3] ?? 0);
	if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
		return 1;
	}
	const code = major * 10_000 + minor * 100 + patch;
	return Math.min(Math.max(code, 1), 2_100_000_000);
}

export interface ResolveMobileConfigOptions {
	root: string;
	platform: MobilePlatform;
	mode?: MobileBuildMode;
	config: ElectrobunConfig;
	/** Overrides `build.android.startView` from the CLI. */
	startView?: string;
}

/**
 * Merges `build.android` with project-level defaults into the resolved shape
 * used by the native project generators.
 */
export function resolveMobileConfig(
	options: ResolveMobileConfigOptions,
): ResolvedMobileConfig {
	const root = resolve(options.root);
	const platform = options.platform;
	if (platform !== "android") {
		throw new MobileBuildError(
			"invalid-config",
			`Unsupported mobile target: ${String(platform)}`,
			['The only supported mobile target is "android".'],
		);
	}

	const config = options.config;
	const app = config?.app;
	if (!app || typeof app.name !== "string" || app.name.length === 0) {
		throw new MobileBuildError("invalid-config", "electrobun.config.ts is missing app.name");
	}
	if (typeof app.identifier !== "string" || app.identifier.length === 0) {
		throw new MobileBuildError("invalid-config", "electrobun.config.ts is missing app.identifier");
	}
	if (typeof app.version !== "string" || app.version.length === 0) {
		throw new MobileBuildError("invalid-config", "electrobun.config.ts is missing app.version");
	}

	const build = config.build ?? {};
	const views = resolveViews(build.views ?? {});
	const copy = resolveCopyMap(build.copy ?? {});
	const androidConfig = build.android;
	const requestedStartView = options.startView ?? androidConfig?.startView;
	const startView = resolveStartView(views, requestedStartView);
	const startHtml = resolveStartHtml({ root, copy, startView });

	const resolved: ResolvedMobileConfig = {
		root,
		platform,
		mode: options.mode ?? "debug",
		buildFolder: resolveOutputFolder("buildFolder", build.buildFolder ?? "build"),
		artifactFolder: resolveOutputFolder(
			"artifactFolder",
			build.artifactFolder ?? "artifacts",
		),
		app: {
			name: app.name,
			displayName: app.name,
			identifier: app.identifier,
			version: app.version,
		},
		startView,
		startHtml,
		views,
		copy,
		...(config.insights
			? {
					insights: {
						appId: config.insights.appId,
						enabled: config.insights.enabled === true,
					},
				}
			: {}),
	};

	resolved.android = resolveAndroidConfig({
		config: androidConfig,
		app,
		sharedBun: build.bun,
		mainProcess: build.mainProcess,
		startView,
		root,
		buildFolder: resolved.buildFolder,
	});
	resolved.app.displayName = resolved.android.displayName;

	return resolved;
}

function resolveViews(
	views: NonNullable<ElectrobunConfig["build"]>["views"] & object,
): ResolvedView[] {
	return Object.entries(views).map(([name, view]) => {
		if (!view || typeof view.entrypoint !== "string" || view.entrypoint.length === 0) {
			throw new MobileBuildError(
				"invalid-config",
				`build.views.${name}.entrypoint must be a non-empty string`,
			);
		}
		const {
			entrypoint,
			format,
			external,
			define,
			alias,
			minify,
			sourcemap,
			target,
		} = view;
		return {
			name,
			entrypoint,
			bundler: {
				...(format ? { format } : {}),
				...(external ? { external } : {}),
				...(define ? { define } : {}),
				...(alias ? { alias } : {}),
				...(minify !== undefined ? { minify } : {}),
				...(sourcemap !== undefined ? { sourcemap } : {}),
				...(target ? { target } : {}),
			},
		};
	});
}

function resolveOutputFolder(field: string, value: string): string {
	if (isAbsolute(value)) {
		throw new MobileBuildError(
			"invalid-config",
			`build.${field} must be project-relative, got ${value}`,
		);
	}
	const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
	if (
		normalized.length === 0 ||
		normalized.split("/").some((part) => part === ".." || part === ".")
	) {
		throw new MobileBuildError(
			"invalid-config",
			`build.${field} must be a safe relative folder, got ${value}`,
		);
	}
	return normalized;
}

function resolveCopyMap(copy: Record<string, string>): Record<string, string> {
	const resolved: Record<string, string> = {};
	for (const [source, destination] of Object.entries(copy)) {
		if (isAbsolute(destination)) {
			throw new MobileBuildError(
				"invalid-config",
				`build.copy destination must be project-relative: ${destination}`,
			);
		}
		const normalized = destination.replace(/\\/g, "/").replace(/^\.\//, "");
		if (normalized.split("/").some((part) => part === ".." || part === ".")) {
			throw new MobileBuildError(
				"invalid-config",
				`build.copy destination may not contain "." or ".." segments: ${destination}`,
			);
		}
		resolved[source] = normalized;
	}
	return resolved;
}

function resolveStartView(views: ResolvedView[], requested?: string): string {
	if (views.length === 0) {
		throw new MobileBuildError(
			"invalid-config",
			"No build.views entries are configured; mobile builds load an existing Electrobun view.",
			["Add a build.views entry (for example mainview) that points at your frontend entrypoint."],
		);
	}
	const name = requested ?? views[0]?.name;
	if (!name || !views.some((view) => view.name === name)) {
		throw new MobileBuildError(
			"invalid-config",
			`Unknown start view "${String(requested)}"; configured views: ${views
				.map((view) => view.name)
				.join(", ")}`,
		);
	}
	return name;
}

/**
 * Finds the HTML document the native host should load. Electrobun projects
 * copy their HTML through `build.copy`, so the destination path is the source
 * of truth for where the document lands inside the packaged frontend.
 */
export function resolveStartHtml(input: {
	root: string;
	copy: Record<string, string>;
	startView: string;
}): string {
	const htmlDestinations = Object.values(input.copy).filter((destination) =>
		destination.toLowerCase().endsWith(".html"),
	);
	if (htmlDestinations.length === 0) {
		throw new MobileBuildError(
			"invalid-config",
			"No HTML document is copied into the app. Mobile builds need an entry document.",
			[
				'Add your view HTML to build.copy, for example: { "src/mainview/index.html": "views/mainview/index.html" }.',
			],
		);
	}

	const preferred = htmlDestinations.find(
		(destination) =>
			destination === `views/${input.startView}/index.html` ||
			destination === `views/${input.startView}.html` ||
			destination === `${input.startView}/index.html`,
	);
	if (preferred) return preferred;

	const underView = htmlDestinations.find((destination) =>
		destination.startsWith(`views/${input.startView}/`),
	);
	if (underView) return underView;

	if (htmlDestinations.length === 1) {
		return htmlDestinations[0]!;
	}

	throw new MobileBuildError(
		"invalid-config",
		`Could not determine which HTML document belongs to view "${input.startView}".`,
		[
			`Copied HTML files: ${htmlDestinations.join(", ")}`,
			"Set build.android.startView or copy the view document to views/<view>/index.html.",
		],
	);
}

function resolveAndroidConfig(input: {
	config: NonNullable<ElectrobunConfig["build"]>["android"];
	app: NonNullable<ElectrobunConfig["app"]>;
	sharedBun: NonNullable<ElectrobunConfig["build"]>["bun"];
	mainProcess: NonNullable<ElectrobunConfig["build"]>["mainProcess"];
	startView: string;
	root: string;
	buildFolder: string;
}): ResolvedAndroidConfig {
	const config = input.config ?? {};
	const pluginId = /^[a-z][a-z0-9-]*$/;
	const command = /^[a-z][a-z0-9-]*:[a-zA-Z][a-zA-Z0-9-]*$/;
	const sources = new Set<string>();
	const plugins = Object.fromEntries(Object.entries(config.plugins ?? {}).map(([id, plugin]) => {
		if (!pluginId.test(id) || id === "saf" || id === "updater" ||
			!/^([a-zA-Z_][a-zA-Z0-9_]*\.)+[a-zA-Z_][a-zA-Z0-9_]*$/.test(plugin.className) ||
			!Array.isArray(plugin.sources) || !plugin.sources.length) {
			throw new MobileBuildError("invalid-config", `Invalid Kotlin plugin registration: ${id}`);
		}
		return [id, { className: plugin.className, sources: plugin.sources.map(source => {
			const path = resolve(input.root, source);
			const key = relative(input.root, path);
			if (isAbsolute(source) || key === ".." || key.startsWith(`..${sep}`) ||
				isAbsolute(key) || !key.endsWith(".kt") || sources.has(path)) {
				throw new MobileBuildError("invalid-config", `Invalid or duplicated Kotlin source: ${source}`);
			}
			sources.add(path);
			return path;
		}) }];
	}));
	for (const [id, capability] of Object.entries(config.capabilities ?? {})) {
		const validList = (list: unknown, pattern: RegExp) =>
			Array.isArray(list) && list.every(entry => typeof entry === "string" && pattern.test(entry));
		if (!pluginId.test(id) || !validList(capability.allow, command) ||
			(capability.deny !== undefined && !validList(capability.deny, command)) ||
			(capability.authorities !== undefined && !validList(capability.authorities, /^(\*|[A-Za-z0-9_.-]+)$/))) {
			throw new MobileBuildError("invalid-config", `Invalid Android capability: ${id}`);
		}
		for (const permission of [...capability.allow, ...capability.deny ?? []]) {
			const name = permission.split(":")[0]!;
			if (name !== "saf" && name !== "updater" && !Object.hasOwn(plugins, name)) {
				throw new MobileBuildError("invalid-config", `Capability ${id} refers to an unregistered plugin: ${name}`);
			}
		}
	}
	const packageId = sanitizeAndroidPackageId(config.packageId ?? input.app.identifier);
	assertAndroidPackageId(packageId);
	const configuredSchemes = input.app.urlSchemes ?? [];
	if (!Array.isArray(configuredSchemes) || configuredSchemes.some(scheme => typeof scheme !== "string")) {
		throw new MobileBuildError("invalid-config", "app.urlSchemes must be a string array");
	}
	const urlSchemes = [...new Set(configuredSchemes.map(scheme => scheme.toLowerCase()))];
	for (const scheme of urlSchemes) {
		if (!/^[a-z][a-z0-9+.-]*$/.test(scheme) ||
			["http", "https", "file", "content", "intent", "javascript", "data", "about", "views"].includes(scheme)) {
			throw new MobileBuildError("invalid-config", `Unsupported Android URL scheme: ${scheme}`);
		}
	}

	const minSdk = config.minSdk ?? DEFAULT_ANDROID_MIN_SDK;
	if (!Number.isInteger(minSdk) || minSdk < 21 || minSdk > 36) {
		throw new MobileBuildError(
			"invalid-config",
			`build.android.minSdk must be an integer between 21 and 36, got ${String(minSdk)}`,
		);
	}
	const targetSdk = config.targetSdk ?? DEFAULT_ANDROID_TARGET_SDK;
	if (!Number.isInteger(targetSdk) || targetSdk < minSdk || targetSdk > 36) {
		throw new MobileBuildError(
			"invalid-config",
			`build.android.targetSdk must be an integer between minSdk (${minSdk}) and 36, got ${String(targetSdk)}`,
		);
	}
	const versionCode = config.versionCode ?? deriveVersionCode(input.app.version);
	if (!Number.isInteger(versionCode) || versionCode < 1 || versionCode > 2_100_000_000) {
		throw new MobileBuildError(
			"invalid-config",
			`build.android.versionCode must be an integer between 1 and 2100000000, got ${String(versionCode)}`,
		);
	}

	const abis = config.abis ?? DEFAULT_ANDROID_ABIS;
	for (const abi of abis) {
		if (!ANDROID_ABIS.includes(abi)) {
			throw new MobileBuildError(
				"invalid-config",
				`Unsupported Android ABI: ${String(abi)}`,
				[`Supported ABIs: ${ANDROID_ABIS.join(", ")}`],
			);
		}
	}

	const orientation = config.orientation ?? "any";
	assertOrientation(orientation, "android");

	const backend = config.backend ?? "auto";
	if (!ANDROID_BACKENDS.includes(backend)) {
		throw new MobileBuildError(
			"invalid-config",
			`Unsupported build.android.backend: ${String(backend)}`,
			[`Supported backends: ${ANDROID_BACKENDS.join(", ")}`],
		);
	}

	const format: AndroidArtifactFormat = config.format ?? "apk";
	if (!ANDROID_ARTIFACT_FORMATS.includes(format)) {
		throw new MobileBuildError(
			"invalid-config",
			`Unsupported build.android.format: ${String(format)}`,
			[`Supported formats: ${ANDROID_ARTIFACT_FORMATS.join(", ")}`],
		);
	}

	const sharedBun = !input.mainProcess || input.mainProcess === "bun" ? input.sharedBun : undefined;
	const bun = config.bun !== false && (config.bun !== undefined || sharedBun !== undefined)
		? resolveAndroidBunConfig({
				config: config.bun ?? {},
				sharedBun,
				root: input.root,
				buildFolder: input.buildFolder,
				abis,
			})
		: undefined;

	return {
		packageId,
		displayName: config.displayName ?? input.app.name,
		minSdk,
		targetSdk,
		versionCode,
		versionName: input.app.version,
		abis: [...abis],
		...(config.icon
			? { icon: resolveProjectPath("android.icon", config.icon) }
			: {}),
		...(config.splash
			? { splash: resolveProjectPath("android.splash", config.splash) }
			: {}),
		permissions: resolveAndroidPermissions(config.permissions ?? []),
		...(urlSchemes.length ? { urlSchemes } : {}),
		...(Object.keys(plugins).length ? { plugins } : {}),
		...(config.capabilities ? { capabilities: config.capabilities } : {}),
		orientation,
		backend,
		format,
		...(config.signing ? { signing: config.signing } : {}),
		...(bun ? { bun } : {}),
	};
}

/**
 * Resolves the Bun runtime a mobile app ships to the device.
 *
 * The binary must be Bun's official Android build for a supported ABI:
 * `bun-linux-aarch64-android.zip` for arm64-v8a or `bun-linux-x64-android.zip`
 * (or its `-baseline` variant) for x86_64. The resolver refuses a foreign ELF
 * so a Linux desktop binary cannot be mistaken for Android support.
 */
function resolveAndroidBunConfig(input: {
	config: Exclude<NonNullable<NonNullable<NonNullable<ElectrobunConfig["build"]>["android"]>["bun"]>, false>;
	sharedBun: NonNullable<ElectrobunConfig["build"]>["bun"];
	root: string;
	buildFolder: string;
	abis: AndroidAbi[];
}): ResolvedAndroidBunConfig {
	const config = input.config;
	const entrypoint = config.entrypoint ?? input.sharedBun?.entrypoint ?? "src/bun/index.ts";
	if (typeof entrypoint !== "string" || entrypoint.trim().length === 0) {
		throw new MobileBuildError(
			"invalid-config",
			"build.android.bun.entrypoint must be a non-empty string",
			['Point it at your shared main process, for example "src/bun/index.ts".'],
		);
	}
	const absoluteEntrypoint = resolve(input.root, resolveProjectPath("android.bun.entrypoint", entrypoint));
	if (!existsSync(absoluteEntrypoint)) {
		throw new MobileBuildError(
			"invalid-config",
			`build.android.bun.entrypoint does not exist: ${entrypoint}`,
		);
	}

	const requested = config.binary ?? process.env["ELECTROBUN_BUN_ANDROID"];
	const configuredNativeAbis = input.abis.filter(
		(abi): abi is AndroidNativeAbi => abi === "arm64-v8a" || abi === "x86_64",
	);
	const defaultAbi: AndroidNativeAbi | undefined = requested
		? undefined
		: configuredNativeAbis.includes("arm64-v8a")
			? "arm64-v8a"
			: configuredNativeAbis[0];
	if (!requested && !defaultAbi) {
		throw new MobileBuildError(
			"invalid-config",
			'build.android.bun requires the "arm64-v8a" or "x86_64" ABI.',
			[
				"Bun's Android runtime is available for arm64-v8a and x86_64 only.",
				`Add "arm64-v8a" or "x86_64" to build.android.abis (configured: ${input.abis.join(", ")}).`,
			],
		);
	}
	const candidate =
		requested ??
		join(input.root, input.buildFolder, "mobile", "runtime", defaultAbi!, "bun");
	const binary = isAbsolute(candidate) ? candidate : resolve(input.root, candidate);
	if (!existsSync(binary)) {
		const asset = defaultAbi === "x86_64"
			? "bun-linux-x64-android.zip"
			: "bun-linux-aarch64-android.zip";
		const runtimeDir = join(input.buildFolder, "mobile", "runtime", defaultAbi ?? "arm64-v8a");
		throw new MobileBuildError(
			"missing-toolchain",
			`No Bun Android ${defaultAbi ?? "arm64-v8a"} binary at ${binary}`,
			[
				`Download https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/${asset}`,
				`Unzip it and place \`bun\` at ${runtimeDir}/bun, or point build.android.bun.binary (or ELECTROBUN_BUN_ANDROID) at the \`bun\` file.`,
				...(defaultAbi === "x86_64"
					? ["For older x86_64 CPUs use bun-linux-x64-android-baseline.zip instead."]
					: []),
			],
		);
	}

	const header = readFileSync(binary).subarray(0, 20);
	const isElf = header.length >= 20 && header.readUInt32BE(0) === 0x7f454c46;
	const isElf64 = header[4] === 2;
	const isLittleEndian = header[5] === 1;
	const machine = header.length >= 20 ? header.readUInt16LE(18) : -1;
	const runtimeAbi: AndroidNativeAbi | undefined =
		machine === 183 ? "arm64-v8a" : machine === 62 ? "x86_64" : undefined;
	if (!isElf || !isElf64 || !isLittleEndian || !runtimeAbi) {
		throw new MobileBuildError(
			"invalid-config",
			`${binary} is not an arm64-v8a or x86_64 ELF64 Android binary (e_machine ${machine}).`,
			[
				"Use Bun's official Android build for the configured ABI.",
				"arm64-v8a: bun-linux-aarch64-android.zip; x86_64: bun-linux-x64-android.zip or bun-linux-x64-android-baseline.zip.",
			],
		);
	}
	if (!input.abis.includes(runtimeAbi)) {
		throw new MobileBuildError(
			"invalid-config",
			`build.android.bun requires the "${runtimeAbi}" ABI (the runtime is ${runtimeAbi}, configured: ${input.abis.join(", ")}).`,
			[
				`Add "${runtimeAbi}" to build.android.abis.`,
				`Or point build.android.bun.binary at a Bun Android binary for ${input.abis.join(" / ")}.`,
			],
		);
	}

	return {
		entrypoint: absoluteEntrypoint,
		binary,
		abi: runtimeAbi,
		aliases: { ...input.sharedBun?.alias, ...config.alias },
		bundler: {
			...(input.sharedBun?.external !== undefined ? { external: input.sharedBun.external } : {}),
			...(input.sharedBun?.define !== undefined ? { define: input.sharedBun.define } : {}),
			...(input.sharedBun?.minify !== undefined ? { minify: input.sharedBun.minify } : {}),
			...(input.sharedBun?.sourcemap !== undefined ? { sourcemap: input.sharedBun.sourcemap } : {}),
		},
		label: basename(binary),
	};
}

function assertOrientation(
	orientation: MobileOrientation,
	platform: MobilePlatform,
): void {
	if (!ORIENTATIONS.includes(orientation)) {
		throw new MobileBuildError(
			"invalid-config",
			`Unsupported build.${platform}.orientation: ${String(orientation)}`,
			[`Supported orientations: ${ORIENTATIONS.join(", ")}`],
		);
	}
}

function assertAndroidPackageId(packageId: string): void {
	if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(packageId)) {
		throw new MobileBuildError(
			"invalid-config",
			`"${packageId}" is not a valid Android package id.`,
			[
				"Set build.android.packageId to a reverse-DNS id with at least two lowercase segments, for example com.example.myapp.",
			],
		);
	}
}

function resolveAndroidPermissions(permissions: string[]): string[] {
	const resolved = new Set<string>(["android.permission.INTERNET"]);
	for (const permission of permissions) {
		if (typeof permission !== "string" || permission.length === 0) {
			throw new MobileBuildError(
				"invalid-config",
				"build.android.permissions entries must be non-empty strings",
			);
		}
		const mapped = permission.includes(".")
			? permission
			: (ANDROID_PERMISSIONS[permission] ??
				`android.permission.${permission.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase()}`);
		resolved.add(mapped);
	}
	return [...resolved];
}

/** Resolves a project-relative icon path; absolute paths are rejected for safety. */
export function resolveProjectPath(field: string, value: string): string {
	if (isAbsolute(value)) {
		throw new MobileBuildError(
			"invalid-config",
			`build.${field} must be project-relative, got ${value}`,
		);
	}
	return value;
}

/** Returns the project-relative icon path resolved against the project root. */
export function iconAbsolutePath(root: string, relative: string, field = "icon"): string {
	const absolute = join(root, relative);
	if (!existsSync(absolute)) {
		throw new MobileBuildError(
			"invalid-config",
			`Configured ${field} does not exist: ${relative}`,
			[`Create the ${field} file or remove the setting to use the default.`],
		);
	}
	return absolute;
}
