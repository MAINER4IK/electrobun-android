import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ANDROID_MIN_COMPILE_SDK, MobileBuildError } from "../types.js";
import type { CommandRunner } from "../exec.js";

export interface AndroidPlatform {
	api: number;
	name: string;
	dir: string;
	androidJar: string;
}

export interface AndroidBuildTools {
	version: string;
	dir: string;
}

export interface AndroidSdkInfo {
	root: string;
	platforms: AndroidPlatform[];
	buildTools: AndroidBuildTools[];
}

export interface AndroidNdkInfo {
	root: string;
	/** `Pkg.Revision` from source.properties, when present. */
	version?: string;
	/** Where the path came from, e.g. "ANDROID_NDK_HOME" or "SDK". */
	source: string;
}

export interface KotlinCompilerInfo {
	/** Path to kotlin-compiler.jar (invoked through java). */
	compilerJar: string;
	/** Path to kotlin-stdlib.jar, merged into the dex. */
	stdlibJar: string;
	/** Human readable source, e.g. "ANDROID_STUDIO" or "PATH". */
	source: string;
}

export interface AndroidToolchain {
	sdk: AndroidSdkInfo;
	buildTools: AndroidBuildTools;
	platform: AndroidPlatform;
	/** Detected NDK; required only when the native core is compiled. */
	ndk?: AndroidNdkInfo;
	aapt2: string;
	d8: string;
	zipalign: string;
	apksigner: string;
	java: string;
	kotlin?: KotlinCompilerInfo;
	gradle?: string;
	adb?: string;
}

export interface AndroidSdkCandidate {
	root: string;
	source: string;
}

/** Candidate SDK roots in priority order. */
export function androidSdkCandidates(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	home: string = homedir(),
): AndroidSdkCandidate[] {
	const candidates: AndroidSdkCandidate[] = [];
	const push = (root: string | undefined, source: string) => {
		if (!root) return;
		if (candidates.some((candidate) => candidate.root === root)) return;
		candidates.push({ root, source });
	};

	push(env["ANDROID_HOME"], "ANDROID_HOME");
	push(env["ANDROID_SDK_ROOT"], "ANDROID_SDK_ROOT");

	if (platform === "win32") {
		const localAppData = env["LOCALAPPDATA"];
		push(localAppData ? join(localAppData, "Android", "Sdk") : undefined, "LOCALAPPDATA");
		push(join(home, "AppData", "Local", "Android", "Sdk"), "home");
		push("C:\\Android\\Sdk", "default");
	} else if (platform === "darwin") {
		push(join(home, "Library", "Android", "sdk"), "home");
	} else {
		push(join(home, "Android", "Sdk"), "home");
		push("/usr/lib/android-sdk", "system");
		push("/opt/android-sdk", "system");
	}

	return candidates;
}

function isSdkRoot(root: string): boolean {
	return (
		existsSync(join(root, "platforms")) ||
		existsSync(join(root, "build-tools")) ||
		existsSync(join(root, "cmdline-tools"))
	);
}

/** Locates an installed Android SDK without running any SDK tooling. */
export function detectAndroidSdk(
	options: {
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		home?: string;
		candidates?: string[];
	} = {},
): AndroidSdkInfo | undefined {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const explicit = options.candidates ?? [];
	for (const root of explicit) {
		if (isSdkRoot(root)) return describeSdk(root);
	}
	for (const candidate of androidSdkCandidates(env, platform, options.home)) {
		if (isSdkRoot(candidate.root)) return describeSdk(candidate.root);
	}
	return undefined;
}

export function describeSdk(root: string): AndroidSdkInfo {
	return {
		root,
		platforms: listPlatforms(root),
		buildTools: listBuildTools(root),
	};
}

export interface DetectAndroidNdkOptions {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	home?: string;
	/** Extra NDK roots checked first. */
	candidates?: string[];
	/** SDK root whose `ndk/<version>` directories are scanned. */
	sdkRoot?: string;
}

function isNdkRoot(root: string): boolean {
	return (
		existsSync(join(root, "source.properties")) &&
		existsSync(join(root, "toolchains", "llvm", "prebuilt"))
	);
}

function readNdkVersion(root: string): string | undefined {
	try {
		const properties = readFileSync(join(root, "source.properties"), "utf8");
		const match = /^\s*Pkg\.Revision\s*=\s*(\S+)\s*$/m.exec(properties);
		return match?.[1];
	} catch {
		return undefined;
	}
}

function listNdkInstallations(sdkRoot: string): AndroidSdkCandidate[] {
	const directory = join(sdkRoot, "ndk");
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.filter((name) => statSync(join(directory, name)).isDirectory())
		.sort((a, b) => compareVersions(b, a))
		.map((name) => ({ root: join(directory, name), source: "SDK" }));
}

/** Candidate NDK roots in priority order: explicit, environment, then SDK installs. */
export function androidNdkCandidates(
	options: DetectAndroidNdkOptions = {},
): AndroidSdkCandidate[] {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const home = options.home ?? homedir();
	const candidates: AndroidSdkCandidate[] = [];
	const push = (root: string | undefined, source: string) => {
		if (!root) return;
		if (candidates.some((candidate) => candidate.root === root)) return;
		candidates.push({ root, source });
	};

	for (const explicit of options.candidates ?? []) push(explicit, "explicit");
	push(env["ELECTROBUN_ANDROID_NDK"], "ELECTROBUN_ANDROID_NDK");
	push(env["ANDROID_NDK_HOME"], "ANDROID_NDK_HOME");
	push(env["ANDROID_NDK_ROOT"], "ANDROID_NDK_ROOT");
	push(env["ANDROID_NDK"], "ANDROID_NDK");

	const sdkRoots = options.sdkRoot
		? [options.sdkRoot]
		: androidSdkCandidates(env, platform, home)
				.map((candidate) => candidate.root)
				.filter((root) => existsSync(root));
	for (const root of sdkRoots) {
		for (const candidate of listNdkInstallations(root)) push(candidate.root, candidate.source);
	}

	return candidates;
}

/** Locates an installed Android NDK without running sdkmanager. */
export function detectAndroidNdk(
	options: DetectAndroidNdkOptions = {},
): AndroidNdkInfo | undefined {
	for (const candidate of androidNdkCandidates(options)) {
		if (!isNdkRoot(candidate.root)) continue;
		const version = readNdkVersion(candidate.root);
		return {
			root: candidate.root,
			...(version ? { version } : {}),
			source: candidate.source,
		};
	}
	return undefined;
}

function listPlatforms(root: string): AndroidPlatform[] {
	const directory = join(root, "platforms");
	if (!existsSync(directory)) return [];
	const entries = readdirSync(directory).filter((name) => {
		const dir = join(directory, name);
		return statSync(dir).isDirectory() && existsSync(join(dir, "android.jar"));
	});
	return entries
		.map((name) => ({
			api: Number.parseInt(name.replace(/^android-/, ""), 10),
			name,
			dir: join(directory, name),
			androidJar: join(directory, name, "android.jar"),
		}))
		.filter((platform) => Number.isFinite(platform.api))
		.sort((a, b) => b.api - a.api);
}

function listBuildTools(root: string): AndroidBuildTools[] {
	const directory = join(root, "build-tools");
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.filter((name) => statSync(join(directory, name)).isDirectory())
		.map((name) => ({ version: name, dir: join(directory, name) }))
		.sort((a, b) => compareVersions(b.version, a.version));
}

function compareVersions(a: string, b: string): number {
	const left = a.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
	const right = b.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
	const length = Math.max(left.length, right.length);
	for (let index = 0; index < length; index++) {
		const diff = (left[index] ?? 0) - (right[index] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

/** Absolute paths for a tool inside a build-tools directory, honouring Windows extensions. */
function toolPath(directory: string, name: string, platform: NodeJS.Platform): string {
	const extensions = platform === "win32" ? [".exe", ".bat", ".cmd", ""] : [""];
	for (const extension of extensions) {
		const candidate = join(directory, `${name}${extension}`);
		if (existsSync(candidate)) return candidate;
	}
	return join(directory, platform === "win32" ? `${name}.exe` : name);
}

/** Finds an executable on PATH. */
export function findOnPath(
	name: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const pathValue = env["PATH"] ?? env["Path"] ?? "";
	const directories = pathValue.split(platform === "win32" ? ";" : ":");
	const extensions = platform === "win32" ? [".exe", ".bat", ".cmd", ""] : [""];
	for (const directory of directories) {
		if (!directory) continue;
		for (const extension of extensions) {
			const candidate = join(directory, `${name}${extension}`);
			try {
				if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
			} catch {
				// Unreadable PATH entries are ignored.
			}
		}
	}
	return undefined;
}

export function detectKotlinCompiler(
	options: {
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
	} = {},
): KotlinCompilerInfo | undefined {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;

	const candidates: Array<{ lib: string; source: string }> = [];
	const kotlinHome = env["KOTLIN_HOME"];
	if (kotlinHome) candidates.push({ lib: join(kotlinHome, "lib"), source: "KOTLIN_HOME" });

	const kotlinc = findOnPath("kotlinc", env, platform);
	if (kotlinc) candidates.push({ lib: join(dirname(kotlinc), "..", "lib"), source: "PATH" });

	if (platform === "win32") {
		const programFiles = env["ProgramFiles"] ?? "C:\\Program Files";
		candidates.push({
			lib: join(programFiles, "Android", "Android Studio", "plugins", "Kotlin", "kotlinc", "lib"),
			source: "Android Studio",
		});
	} else if (platform === "darwin") {
		candidates.push({
			lib: "/Applications/Android Studio.app/Contents/plugins/Kotlin/kotlinc/lib",
			source: "Android Studio",
		});
	} else {
		candidates.push({ lib: "/opt/android-studio/plugins/Kotlin/kotlinc/lib", source: "Android Studio" });
		candidates.push({
			lib: join(homedir(), "android-studio", "plugins", "Kotlin", "kotlinc", "lib"),
			source: "Android Studio",
		});
	}

	for (const candidate of candidates) {
		const compilerJar = join(candidate.lib, "kotlin-compiler.jar");
		const stdlibJar = join(candidate.lib, "kotlin-stdlib.jar");
		if (existsSync(compilerJar) && existsSync(stdlibJar)) {
			return { compilerJar, stdlibJar, source: candidate.source };
		}
	}
	return undefined;
}

export function detectJava(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const javaHome = env["JAVA_HOME"];
	if (javaHome) {
		const candidate = join(javaHome, "bin", platform === "win32" ? "java.exe" : "java");
		if (existsSync(candidate)) return candidate;
	}
	return findOnPath("java", env, platform);
}

export function detectGradle(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	const gradleHome = env["GRADLE_HOME"];
	if (gradleHome) {
		const candidate = join(gradleHome, "bin", platform === "win32" ? "gradle.bat" : "gradle");
		if (existsSync(candidate)) return candidate;
	}
	return findOnPath("gradle", env, platform);
}

export interface ResolveAndroidToolchainOptions {
	targetSdk: number;
	/** Explicit SDK root; defaults to detection. */
	sdkRoot?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}

/**
 * Resolves everything the bundled-toolchain Android builder needs, with
 * actionable errors naming the missing SDK package.
 */
export function resolveAndroidToolchain(
	options: ResolveAndroidToolchainOptions,
): AndroidToolchain {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const sdk = detectAndroidSdk({
		env,
		platform,
		...(options.sdkRoot ? { candidates: [options.sdkRoot] } : {}),
	});

	if (!sdk) {
		throw new MobileBuildError(
			"missing-sdk",
			"Android SDK not found.",
			[
				"Set ANDROID_HOME (or ANDROID_SDK_ROOT) to your SDK path.",
				"Install it with Android Studio or `sdkmanager` (platform-tools, platforms;android-35, build-tools;35.0.0).",
			],
		);
	}

	const buildTools = sdk.buildTools.find((tools) => existsSync(join(tools.dir, "aapt2" + (platform === "win32" ? ".exe" : ""))));
	if (!buildTools) {
		throw new MobileBuildError(
			"missing-sdk",
			`Android build-tools were not found under ${sdk.root}.`,
			['Install them with: sdkmanager "build-tools;35.0.0"'],
		);
	}

	// Generated projects compile against at least API 31 so the updater can call
	// PackageInstaller.SessionParams.setRequireUserAction; targetSdk is separate.
	const compileSdk = Math.max(options.targetSdk, ANDROID_MIN_COMPILE_SDK);
	const targetPlatform = sdk.platforms.find((candidate) => candidate.api >= compileSdk);
	if (!targetPlatform) {
		throw new MobileBuildError(
			"missing-sdk",
			`No Android platform (android-${compileSdk} or newer) is installed under ${sdk.root}/platforms.`,
			[`Install one with: sdkmanager "platforms;android-${compileSdk}"`],
		);
	}

	const java = detectJava(env, platform);
	if (!java) {
		throw new MobileBuildError(
			"missing-toolchain",
			"Java was not found; Android builds need a JDK 17+.",
			["Install a JDK 17+ and set JAVA_HOME, or run Android Studio once to install its bundled JBR."],
		);
	}

	const kotlin = detectKotlinCompiler({ env, platform });
	const gradle = detectGradle(env, platform);
	const adb = findOnPath("adb", env, platform);
	const ndk = detectAndroidNdk({
		env,
		platform,
		...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
	});

	return {
		sdk,
		buildTools,
		platform: targetPlatform,
		...(ndk ? { ndk } : {}),
		aapt2: toolPath(buildTools.dir, "aapt2", platform),
		d8: toolPath(buildTools.dir, "d8", platform),
		zipalign: toolPath(buildTools.dir, "zipalign", platform),
		apksigner: toolPath(buildTools.dir, "apksigner", platform),
		java,
		...(kotlin ? { kotlin } : {}),
		...(gradle ? { gradle } : {}),
		...(adb ? { adb } : {}),
	};
}

/** Human-readable toolchain report for `mobile doctor`. */
export function describeAndroidToolchain(
	toolchain: AndroidToolchain,
	runner: CommandRunner,
): string[] {
	const lines: string[] = [];
	lines.push(`SDK: ${toolchain.sdk.root}`);
	lines.push(`build-tools: ${toolchain.buildTools.version} (${basename(toolchain.buildTools.dir)})`);
	lines.push(`platform: android-${toolchain.platform.api}`);
	if (toolchain.ndk) {
		lines.push(
			`ndk: ${toolchain.ndk.version ?? basename(toolchain.ndk.root)} (${toolchain.ndk.root})`,
		);
	} else {
		lines.push("ndk: not found (required for the native core)");
	}
	lines.push(`java: ${toolchain.java}`);
	if (toolchain.kotlin) {
		lines.push(`kotlin: ${toolchain.kotlin.source}`);
	} else {
		lines.push("kotlin: not found (install a JDK + Kotlin compiler, or use the Gradle backend)");
	}
	lines.push(`gradle: ${toolchain.gradle ?? "not found (optional)"}`);
	lines.push(`adb: ${toolchain.adb ?? "not found (optional)"}`);
	const javaVersion = runner.run(toolchain.java, ["-version"]);
	if (javaVersion.code === 0) {
		const firstLine = `${javaVersion.stdout}${javaVersion.stderr}`.split(/\r?\n/)[0];
		if (firstLine) lines.push(`java version: ${firstLine.trim()}`);
	}
	return lines;
}
