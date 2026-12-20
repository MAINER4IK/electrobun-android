/**
 * Builds and verifies the Electrobun native core (`libElectrobunCore.so`) for
 * Android.
 *
 * The core is compiled from the same Zig sources as the desktop library, with
 * the NDK sysroot supplied through Zig's libc configuration. AArch64 and
 * x86_64 are supported to match Bun's official Android runtimes; the generated
 * APK ships both libraries in the same ABI directory.
 */

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { outputOf, systemRunner, type CommandRunner } from "../exec.js";
import {
	detectAndroidNdk,
	findOnPath,
	type AndroidNdkInfo,
} from "../sdk/android.js";
import { MobileBuildError, type AndroidNativeAbi } from "../types.js";
import { isAndroidSharedLibraryForAbi, readElfFile } from "./elf.js";

/** Default Android ABI that carries both `libbun.so` and `libElectrobunCore.so`. */
export const ANDROID_NATIVE_CORE_ABI = "arm64-v8a" as const;

/** File name expected by the Android loader and the Bun FFI bridge. */
export const ANDROID_NATIVE_CORE_LIBRARY = "libElectrobunCore.so";

/** Zig target prefixes; the API level is appended as `.24`, `.26`, ... */
export const ANDROID_NATIVE_CORE_TRIPLES: Record<AndroidNativeAbi, string> = {
	"arm64-v8a": "aarch64-linux-android",
	x86_64: "x86_64-linux-android",
};

/** Zig target triple prefix for the default ABI; kept for callers of the old export. */
export const ANDROID_NATIVE_CORE_TRIPLE = ANDROID_NATIVE_CORE_TRIPLES["arm64-v8a"];

const ANDROID_NATIVE_CORE_DESCRIPTIONS: Record<AndroidNativeAbi, string> = {
	"arm64-v8a": "AArch64",
	x86_64: "x86_64",
};

export function isAndroidNativeAbi(abi: string): abi is AndroidNativeAbi {
	return abi === "arm64-v8a" || abi === "x86_64";
}

/**
 * Symbols the Android runtime calls. A library missing any of them is not the
 * core this project expects, so packaging stops instead of failing on the
 * device.
 */
export const ANDROID_NATIVE_CORE_EXPORTS = [
	"electrobun_core_last_error",
	"freeCoreString",
	"getInstallationId",
	"insightsConfigure",
	"insightsFlush",
	"insightsGetState",
	"insightsShutdown",
	"insightsTrack",
	"installationConfigure",
] as const;

/** Shared libraries the Android shared object must link against. */
const REQUIRED_NEEDED = ["libc.so"] as const;

const MIN_ANDROID_API = 21;
const MAX_ANDROID_API = 36;

export interface AndroidNativeCoreArtifact {
	abi: AndroidNativeAbi;
	library: string;
	/** Absolute path of the built shared object. */
	path: string;
	size: number;
	sha256: string;
	minSdk: number;
	/** Zig target string, e.g. `aarch64-linux-android.24`. */
	target: string;
	soname?: string;
	needed: string[];
	/** Exported symbol names, sorted. */
	exports: string[];
	zig: string;
	ndk: AndroidNdkInfo;
}

/** Build metadata written to `electrobun-mobile.json`. */
export interface AndroidNativeCoreMetadata {
	abi: string;
	library: string;
	size: number;
	sha256: string;
	minSdk: number;
	target: string;
	soname?: string;
	needed: string[];
	exports: string[];
	toolchain: {
		zig: string;
		ndk: string;
		ndkSource: string;
	};
}

export interface ZigExecutable {
	path: string;
	source: string;
}

export interface ResolveZigOptions {
	/** Explicit executable (also accepted through `ELECTROBUN_ZIG`). */
	zig?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	home?: string;
	/** Electrobun package root containing `vendors/`. */
	packageRoot?: string;
}

function executableName(name: string, platform: NodeJS.Platform): string {
	return platform === "win32" ? `${name}.exe` : name;
}

/**
 * Finds Zig, in the same order the build tooling documents:
 * `ELECTROBUN_ZIG`, `<package>/vendors/zig/zig`, the local tool cache, PATH.
 */
export function resolveZigExecutable(options: ResolveZigOptions = {}): ZigExecutable {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const home = options.home ?? homedir();
	const packageRoot =
		options.packageRoot ?? resolve(import.meta.dir, "..", "..", "..");
	const exe = executableName("zig", platform);

	const explicit = options.zig ?? env["ELECTROBUN_ZIG"];
	if (explicit) {
		if (!existsSync(explicit)) {
			throw new MobileBuildError(
				"missing-toolchain",
				`ELECTROBUN_ZIG points to ${explicit}, which does not exist.`,
				[
					"Point ELECTROBUN_ZIG at the Zig executable (0.17.0 or newer).",
					"Remove ELECTROBUN_ZIG to let Electrobun search the default locations.",
				],
			);
		}
		return { path: explicit, source: options.zig ? "build option" : "ELECTROBUN_ZIG" };
	}

	const vendored = join(packageRoot, "vendors", "zig", exe);
	if (existsSync(vendored)) return { path: vendored, source: "vendors/zig" };

	const cached = join(home, ".electrobun-tools", "zig-0.17.0", exe);
	if (existsSync(cached)) return { path: cached, source: "~/.electrobun-tools" };

	const onPath = findOnPath("zig", env, platform);
	if (onPath) return { path: onPath, source: "PATH" };

	throw new MobileBuildError(
		"missing-toolchain",
		"Zig was not found; it is required to build the Android native core.",
		[
			"Set ELECTROBUN_ZIG to your zig executable.",
			`Or place it at ${vendored}.`,
			"Or install Zig 0.17.0 and put it on PATH.",
		],
	);
}

export interface ResolveNativeCoreNdkOptions {
	ndk?: string;
	sdkRoot?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	home?: string;
}

/** Finds the NDK used for the core's libc headers and startup objects. */
export function resolveNativeCoreNdk(
	options: ResolveNativeCoreNdkOptions = {},
): AndroidNdkInfo {
	const ndk = detectAndroidNdk({
		...(options.env ? { env: options.env } : {}),
		...(options.platform ? { platform: options.platform } : {}),
		...(options.home ? { home: options.home } : {}),
		...(options.ndk ? { candidates: [options.ndk] } : {}),
		...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
	});
	if (ndk) return ndk;
	throw new MobileBuildError(
		"missing-toolchain",
		"The Android NDK was not found; the native core needs its sysroot.",
		[
			"Set ANDROID_NDK_HOME (or ANDROID_NDK_ROOT) to an installed NDK.",
			'Install one with: sdkmanager "ndk;28.2.13676358"',
		],
	);
}

export interface BuildAndroidNativeCoreOptions {
	/** Absolute directory that receives `<abi>/lib/libElectrobunCore.so`. */
	buildRoot: string;
	/** Android ABI to compile for; defaults to `arm64-v8a`. */
	abi?: AndroidNativeAbi;
	/** API level compiled into the library; defaults to 24. */
	minSdk?: number;
	runner?: CommandRunner;
	/** Explicit Zig executable. */
	zig?: string;
	/** Explicit NDK root. */
	ndk?: string;
	/** Android SDK root used to discover `ndk/<version>`. */
	sdkRoot?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	home?: string;
	packageRoot?: string;
	/** Core source directory override (tests). */
	coreDir?: string;
	/** Remove the previous ABI output first. @default true */
	clean?: boolean;
}

/** Compiles the core for an Android ABI and verifies the resulting ELF. */
export function buildAndroidNativeCore(
	options: BuildAndroidNativeCoreOptions,
): AndroidNativeCoreArtifact {
	const platform = options.platform ?? process.platform;
	const runner = options.runner ?? systemRunner;
	const abi = options.abi ?? ANDROID_NATIVE_CORE_ABI;
	const coreDir = options.coreDir ?? resolve(import.meta.dir, "..", "..", "core");
	if (!existsSync(join(coreDir, "build.zig"))) {
		throw new MobileBuildError(
			"missing-toolchain",
			`The native core sources were not found at ${coreDir}.`,
			["Reinstall Electrobun; the package is missing package/src/core/build.zig."],
		);
	}

	const zig = resolveZigExecutable({
		...(options.zig ? { zig: options.zig } : {}),
		...(options.env ? { env: options.env } : {}),
		platform,
		...(options.home ? { home: options.home } : {}),
		...(options.packageRoot ? { packageRoot: options.packageRoot } : {}),
	});
	const ndk = resolveNativeCoreNdk({
		...(options.ndk ? { ndk: options.ndk } : {}),
		...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
		...(options.env ? { env: options.env } : {}),
		platform,
		...(options.home ? { home: options.home } : {}),
	});

	const minSdk = Math.min(MAX_ANDROID_API, Math.max(MIN_ANDROID_API, options.minSdk ?? 24));
	const target = `${ANDROID_NATIVE_CORE_TRIPLES[abi]}.${minSdk}`;
	const staging = join(resolve(options.buildRoot), abi);
	if (options.clean !== false) rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });

	const result = runner.run(
		zig.path,
		[
			"build",
			`-Dtarget=${target}`,
			"-Doptimize=ReleaseSafe",
			`-Dandroid-ndk=${ndk.root}`,
			"--prefix",
			staging,
		],
		{ cwd: coreDir },
	);
	if (result.code !== 0) {
		const diagnostics = outputOf(result)
			.split(/\r?\n/)
			.filter((line) => line.trim().length > 0)
			.slice(-20);
		throw new MobileBuildError(
			"build-failed",
			`Zig failed to build ${ANDROID_NATIVE_CORE_LIBRARY} for ${target} (exit ${result.code}).`,
			diagnostics,
		);
	}

	const built = join(staging, "lib", ANDROID_NATIVE_CORE_LIBRARY);
	if (!existsSync(built)) {
		throw new MobileBuildError(
			"artifact-missing",
			`Zig finished but ${built} does not exist.`,
			[`Check that ${zig.path} produced a dynamic library for ${target}.`],
		);
	}

	let elf;
	try {
		elf = readElfFile(built);
	} catch (error) {
		throw new MobileBuildError(
			"validation-failed",
			`The Android native core is not a readable ELF object: ${
				error instanceof Error ? error.message : String(error)
			}`,
			[],
		);
	}
	if (!isAndroidSharedLibraryForAbi(elf, abi)) {
		throw new MobileBuildError(
			"validation-failed",
			`The Android native core has the wrong format (${elf.bits}-bit ${elf.machine} ${elf.type}).`,
			[`Expected a 64-bit ${ANDROID_NATIVE_CORE_DESCRIPTIONS[abi]} shared library; rebuild with -Dtarget=${target}.`],
		);
	}
	if (!elf.dynamic) {
		throw new MobileBuildError(
			"validation-failed",
			"The Android native core has no dynamic section and cannot be loaded by Bun's FFI.",
		);
	}
	const exports = new Set(elf.exports.map((symbol) => symbol.name));
	const missingExports = ANDROID_NATIVE_CORE_EXPORTS.filter((name) => !exports.has(name));
	if (missingExports.length > 0) {
		throw new MobileBuildError(
			"validation-failed",
			`The Android native core is missing required exports: ${missingExports.join(", ")}.`,
		);
	}
	const missingNeeded = REQUIRED_NEEDED.filter((name) => !elf.needed.includes(name));
	if (missingNeeded.length > 0) {
		throw new MobileBuildError(
			"validation-failed",
			`The Android native core does not depend on ${missingNeeded.join(", ")}; it may target the wrong platform.`,
		);
	}
	if (elf.soname && elf.soname !== ANDROID_NATIVE_CORE_LIBRARY) {
		throw new MobileBuildError(
			"validation-failed",
			`The Android native core declares SONAME ${elf.soname}, expected ${ANDROID_NATIVE_CORE_LIBRARY}.`,
		);
	}

	const size = statSync(built).size;
	const sha256 = createHash("sha256").update(Uint8Array.from(readFileSync(built))).digest("hex");
	const artifact: AndroidNativeCoreArtifact = {
		abi,
		library: ANDROID_NATIVE_CORE_LIBRARY,
		path: built,
		size,
		sha256,
		minSdk,
		target,
		needed: [...elf.needed],
		exports: elf.exports.map((symbol) => symbol.name),
		zig: zig.path,
		ndk,
	};
	if (elf.soname !== undefined) artifact.soname = elf.soname;
	return artifact;
}

/** Copies the verified library into a generated project's `jniLibs` tree. */
export function stageNativeCoreLibrary(
	artifact: AndroidNativeCoreArtifact,
	jniLibsDir: string,
): string {
	const target = join(jniLibsDir, artifact.abi, artifact.library);
	mkdirSync(join(jniLibsDir, artifact.abi), { recursive: true });
	copyFileSync(artifact.path, target);
	return target;
}

/** Serializable subset written to `electrobun-mobile.json`. */
export function nativeCoreMetadata(
	artifact: AndroidNativeCoreArtifact,
): AndroidNativeCoreMetadata {
	const metadata: AndroidNativeCoreMetadata = {
		abi: artifact.abi,
		library: artifact.library,
		size: artifact.size,
		sha256: artifact.sha256,
		minSdk: artifact.minSdk,
		target: artifact.target,
		needed: [...artifact.needed],
		exports: [...artifact.exports],
		toolchain: {
			zig: basename(artifact.zig),
			ndk: artifact.ndk.version ?? basename(artifact.ndk.root),
			ndkSource: artifact.ndk.source,
		},
	};
	if (artifact.soname !== undefined) metadata.soname = artifact.soname;
	return metadata;
}
