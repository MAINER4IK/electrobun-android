import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	ANDROID_NATIVE_CORE_EXPORTS,
	ANDROID_NATIVE_CORE_LIBRARY,
	buildAndroidNativeCore,
	nativeCoreMetadata,
	resolveNativeCoreNdk,
	resolveZigExecutable,
	stageNativeCoreLibrary,
} from "../android/native-core.js";
import { MobileBuildError } from "../types.js";
import {
	createElf64,
	createHandledRunner,
	writeFakeAndroidNdk,
} from "./helpers.js";

const roots: string[] = [];
const CORE_DIR = resolve(import.meta.dir, "..", "..", "core");

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `electrobun-${label}-`));
	roots.push(dir);
	return dir;
}

function fakeZig(root: string): string {
	const executable = join(root, "zig.exe");
	writeFileSync(executable, "");
	return executable;
}

function coreRunner(options: {
	elf?: Uint8Array;
	code?: number;
	message?: string;
} = {}) {
	return createHandledRunner((_file, args) => {
		const prefixIndex = args.indexOf("--prefix");
		const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] : undefined;
		if (prefix) {
			mkdirSync(join(prefix, "lib"), { recursive: true });
			writeFileSync(
				join(prefix, "lib", ANDROID_NATIVE_CORE_LIBRARY),
				options.elf ??
					createElf64({
						needed: ["libc.so", "libdl.so"],
						soname: ANDROID_NATIVE_CORE_LIBRARY,
					}),
			);
		}
		return {
			code: options.code ?? 0,
			stdout: options.code ? "" : "installed libElectrobunCore.so",
			stderr: options.message ?? "",
		};
	});
}

function buildInput(root: string) {
	return {
		buildRoot: join(root, "native-core"),
		minSdk: 24,
		zig: fakeZig(root),
		ndk: writeFakeAndroidNdk(join(root, "ndk")),
		coreDir: CORE_DIR,
		platform: "win32" as const,
		env: {},
		home: join(root, "home"),
	};
}

describe("resolveZigExecutable", () => {
	test("uses ELECTROBUN_ZIG first", () => {
		const root = tempDir("zig-explicit");
		const zig = fakeZig(root);
		const resolved = resolveZigExecutable({
			env: { ELECTROBUN_ZIG: zig },
			platform: "win32",
			home: root,
		});
		expect(resolved.path).toBe(zig);
		expect(resolved.source).toBe("ELECTROBUN_ZIG");
	});

	test("falls back to ~/.electrobun-tools", () => {
		const root = tempDir("zig-cache");
		const cached = join(root, ".electrobun-tools", "zig-0.17.0", "zig.exe");
		mkdirSync(join(root, ".electrobun-tools", "zig-0.17.0"), { recursive: true });
		writeFileSync(cached, "");
		const resolved = resolveZigExecutable({
			env: {},
			platform: "win32",
			home: root,
			packageRoot: join(root, "empty-package"),
		});
		expect(resolved.path).toBe(cached);
		expect(resolved.source).toBe("~/.electrobun-tools");
	});

	test("reports an explicit path that does not exist", () => {
		const root = tempDir("zig-missing");
		expect(() =>
			resolveZigExecutable({
				env: { ELECTROBUN_ZIG: join(root, "nope.exe") },
				platform: "win32",
				home: root,
			}),
		).toThrow(MobileBuildError);
	});
});

describe("resolveNativeCoreNdk", () => {
	test("detects an explicit NDK and its revision", () => {
		const root = tempDir("ndk");
		const ndk = writeFakeAndroidNdk(join(root, "ndk"));
		const resolved = resolveNativeCoreNdk({ ndk, env: {}, platform: "win32", home: root });
		expect(resolved.root).toBe(ndk);
		expect(resolved.version).toBe("28.2.13676358");
	});

	test("fails with an actionable error when no NDK exists", () => {
		const root = tempDir("ndk-missing");
		expect(() =>
			resolveNativeCoreNdk({ env: {}, platform: "win32", home: root }),
		).toThrow(MobileBuildError);
	});
});

describe("buildAndroidNativeCore", () => {
	test("builds, verifies and describes the ARM64 library", () => {
		const root = tempDir("core-ok");
		const input = buildInput(root);
		const runner = coreRunner();

		const artifact = buildAndroidNativeCore({ ...input, runner });

		expect(artifact.abi).toBe("arm64-v8a");
		expect(artifact.library).toBe(ANDROID_NATIVE_CORE_LIBRARY);
		expect(artifact.target).toBe("aarch64-linux-android.24");
		expect(artifact.size).toBeGreaterThan(0);
		expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(artifact.soname).toBe(ANDROID_NATIVE_CORE_LIBRARY);
		expect(artifact.needed).toEqual(["libc.so", "libdl.so"]);
		for (const name of ANDROID_NATIVE_CORE_EXPORTS) {
			expect(artifact.exports).toContain(name);
		}
		expect(existsSync(artifact.path)).toBe(true);

		const command = runner.commands[0] ?? "";
		expect(command).toContain("-Dtarget=aarch64-linux-android.24");
		expect(command).toContain("-Dandroid-ndk=");
		expect(command).toContain("-Doptimize=ReleaseSafe");
		expect(command).toContain("--prefix");
		expect(runner.options[0]?.cwd).toBe(CORE_DIR);

		const metadata = nativeCoreMetadata(artifact);
		expect(metadata.toolchain.zig).toBe(basename(input.zig));
		expect(metadata.toolchain.ndk).toBe("28.2.13676358");
		expect(metadata.toolchain.ndkSource).toBe("explicit");
		expect(metadata.exports).toEqual(artifact.exports);
	});

	test("stages the verified library under jniLibs/<abi>", () => {
		const root = tempDir("core-stage");
		const artifact = buildAndroidNativeCore({ ...buildInput(root), runner: coreRunner() });
		const jniLibs = join(root, "jniLibs");

		const target = stageNativeCoreLibrary(artifact, jniLibs);

		expect(target).toBe(join(jniLibs, "arm64-v8a", ANDROID_NATIVE_CORE_LIBRARY));
		expect(existsSync(target)).toBe(true);
		expect(readFileSync(target).toString("hex")).toBe(
			readFileSync(artifact.path).toString("hex"),
		);
	});

	test("builds, verifies and stages an x86_64 library", () => {
		const root = tempDir("core-x64");
		const input = buildInput(root);
		const runner = coreRunner({
			elf: createElf64({
				machine: 62,
				needed: ["libc.so", "libdl.so"],
				soname: ANDROID_NATIVE_CORE_LIBRARY,
			}),
		});

		const artifact = buildAndroidNativeCore({ ...input, abi: "x86_64", runner });

		expect(artifact.abi).toBe("x86_64");
		expect(artifact.target).toBe("x86_64-linux-android.24");
		expect(runner.commands[0] ?? "").toContain("-Dtarget=x86_64-linux-android.24");
		const target = stageNativeCoreLibrary(artifact, join(root, "jniLibs"));
		expect(target).toBe(join(root, "jniLibs", "x86_64", ANDROID_NATIVE_CORE_LIBRARY));
		expect(existsSync(target)).toBe(true);
	});

	test("rejects an x86_64 binary for the arm64 target and vice versa", () => {
		const root = tempDir("core-abi-mismatch");
		const arm64Elf = createElf64({
			needed: ["libc.so", "libdl.so"],
			soname: ANDROID_NATIVE_CORE_LIBRARY,
		});
		mkdirSync(join(root, "x64"), { recursive: true });
		expect(() =>
			buildAndroidNativeCore({
				...buildInput(join(root, "x64")),
				abi: "x86_64",
				runner: coreRunner({ elf: arm64Elf }),
			}),
		).toThrow(/wrong format/);

		const x64Elf = createElf64({
			machine: 62,
			needed: ["libc.so", "libdl.so"],
			soname: ANDROID_NATIVE_CORE_LIBRARY,
		});
		mkdirSync(join(root, "arm64"), { recursive: true });
		expect(() =>
			buildAndroidNativeCore({
				...buildInput(join(root, "arm64")),
				abi: "arm64-v8a",
				runner: coreRunner({ elf: x64Elf }),
			}),
		).toThrow(/wrong format/);
	});

	test("honours minSdk in the Zig target", () => {
		const root = tempDir("core-min-sdk");
		const artifact = buildAndroidNativeCore({
			...buildInput(root),
			minSdk: 26,
			runner: coreRunner(),
		});
		expect(artifact.target).toBe("aarch64-linux-android.26");
	});

	test("surfaces Zig diagnostics when the build fails", () => {
		const root = tempDir("core-fail");
		const runner = coreRunner({ code: 1, message: "error: unknown target" });

		try {
			buildAndroidNativeCore({ ...buildInput(root), runner });
			throw new Error("expected the build to fail");
		} catch (error) {
			expect(error).toBeInstanceOf(MobileBuildError);
			const buildError = error as MobileBuildError;
			expect(buildError.code).toBe("build-failed");
			expect(buildError.hints.join("\n")).toContain("unknown target");
		}
	});

	test("rejects a library built for the wrong architecture", () => {
		const root = tempDir("core-arch");
		const runner = coreRunner({ elf: createElf64({ machine: 40 }) });

		try {
			buildAndroidNativeCore({ ...buildInput(root), runner });
			throw new Error("expected validation to fail");
		} catch (error) {
			expect(error).toBeInstanceOf(MobileBuildError);
			expect((error as MobileBuildError).code).toBe("validation-failed");
			expect((error as MobileBuildError).message).toContain("wrong format");
		}
	});

	test("rejects a library missing required exports", () => {
		const root = tempDir("core-exports");
		const runner = coreRunner({
			elf: createElf64({ exports: ["installationConfigure"], needed: ["libc.so"] }),
		});

		try {
			buildAndroidNativeCore({ ...buildInput(root), runner });
			throw new Error("expected validation to fail");
		} catch (error) {
			expect(error).toBeInstanceOf(MobileBuildError);
			expect((error as MobileBuildError).message).toContain("missing required exports");
		}
	});

	test("rejects a library that does not link the Android C runtime", () => {
		const root = tempDir("core-libc");
		const runner = coreRunner({ elf: createElf64({ needed: ["libm.so"] }) });

		try {
			buildAndroidNativeCore({ ...buildInput(root), runner });
			throw new Error("expected validation to fail");
		} catch (error) {
			expect(error).toBeInstanceOf(MobileBuildError);
			expect((error as MobileBuildError).message).toContain("libc.so");
		}
	});

	test("rebuilds cleanly over a previous artifact", () => {
		const root = tempDir("core-repeat");
		const input = buildInput(root);
		buildAndroidNativeCore({ ...input, runner: coreRunner() });
		const artifact = buildAndroidNativeCore({ ...input, runner: coreRunner() });
		expect(existsSync(artifact.path)).toBe(true);
	});
});
