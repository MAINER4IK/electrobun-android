import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	androidSdkCandidates,
	describeAndroidToolchain,
	describeSdk,
	detectAndroidSdk,
	detectGradle,
	detectJava,
	detectKotlinCompiler,
	findOnPath,
	resolveAndroidToolchain,
} from "../sdk/android.js";
import { MobileBuildError } from "../types.js";
import { createHandledRunner } from "./helpers.js";

const platform = process.platform;
const exe = platform === "win32" ? ".exe" : "";
const roots: string[] = [];

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `electrobun-${label}-`));
	roots.push(dir);
	return dir;
}

afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function touch(file: string, content = ""): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, content);
}

/** Creates a plausible SDK tree; `tools` is the build-tools version to create. */
function makeSdk(
	root: string,
	options: { tools?: string[]; platforms?: string[]; withAapt2?: boolean } = {},
): void {
	for (const version of options.tools ?? ["35.0.0"]) {
		const dir = join(root, "build-tools", version);
		if (options.withAapt2 === false) {
			mkdirSync(dir, { recursive: true });
			touch(join(dir, `d8${platform === "win32" ? ".bat" : ""}`));
			continue;
		}
		touch(join(dir, `aapt2${exe}`));
		touch(join(dir, `d8${platform === "win32" ? ".bat" : ""}`));
		touch(join(dir, `zipalign${exe}`));
		touch(join(dir, `apksigner${platform === "win32" ? ".bat" : ""}`));
	}
	for (const api of options.platforms ?? ["35"]) {
		touch(join(root, "platforms", `android-${api}`, "android.jar"), "jar");
	}
}

function envWith(overrides: Record<string, string>): NodeJS.ProcessEnv {
	return { PATH: "", ...overrides };
}

/** True when this machine has an SDK in a location detection also probes. */
const systemSdk = detectAndroidSdk({ candidates: [], env: {}, platform });

describe("androidSdkCandidates", () => {
	test("prefers explicit environment variables and de-duplicates", () => {
		const candidates = androidSdkCandidates(
			{
				ANDROID_HOME: "/sdk/a",
				ANDROID_SDK_ROOT: "/sdk/a",
			},
			"linux",
			"/home/demo",
		);
		expect(candidates[0]).toEqual({ root: "/sdk/a", source: "ANDROID_HOME" });
		expect(candidates.filter((candidate) => candidate.root === "/sdk/a")).toHaveLength(1);
	});

	test("uses platform-specific defaults", () => {
		const windows = androidSdkCandidates({ LOCALAPPDATA: "C:/Users/x/AppData/Local" }, "win32", "C:/Users/x");
		expect(windows.some((candidate) => candidate.root.endsWith("Android\\Sdk") || candidate.root.endsWith("Android/Sdk"))).toBe(true);

		const mac = androidSdkCandidates({}, "darwin", "/Users/demo");
		expect(mac.some((candidate) => candidate.root.includes("Library"))).toBe(true);

		const linux = androidSdkCandidates({}, "linux", "/home/demo");
		expect(linux.some((candidate) => candidate.root === "/opt/android-sdk")).toBe(true);
	});
});

describe("detectAndroidSdk", () => {
	test("detects an explicit root and lists platforms and build tools", () => {
		const root = tempDir("sdk");
		makeSdk(root, { tools: ["34.0.0", "35.0.0"], platforms: ["33", "35"] });

		const sdk = detectAndroidSdk({ candidates: [root], env: envWith({}), platform });
		expect(sdk?.root).toBe(root);
		expect(sdk?.platforms.map((entry) => entry.api)).toEqual([35, 33]);
		expect(sdk?.buildTools.map((entry) => entry.version)).toEqual(["35.0.0", "34.0.0"]);
	});

	test.skipIf(Boolean(systemSdk))("returns undefined when nothing looks like an SDK", () => {
		const root = tempDir("empty");
		expect(detectAndroidSdk({ candidates: [root], env: envWith({}), platform })).toBeUndefined();
	});

	test("describeSdk requires android.jar for a platform", () => {
		const root = tempDir("partial");
		mkdirSync(join(root, "platforms", "android-35"), { recursive: true });
		expect(describeSdk(root).platforms).toEqual([]);
	});
});

describe("resolveAndroidToolchain", () => {
	test.skipIf(Boolean(systemSdk))("fails with missing-sdk when no SDK exists", () => {
		const env = envWith({});
		try {
			resolveAndroidToolchain({ targetSdk: 35, env, platform, sdkRoot: tempDir("no-sdk") });
			throw new Error("expected a failure");
		} catch (error) {
			expect(error).toBeInstanceOf(MobileBuildError);
			expect((error as MobileBuildError).code).toBe("missing-sdk");
		}
	});

	test("fails with missing-sdk when build-tools have no aapt2", () => {
		const root = tempDir("sdk-no-aapt2");
		makeSdk(root, { withAapt2: false });
		try {
			resolveAndroidToolchain({ targetSdk: 35, env: envWith({}), platform, sdkRoot: root });
			throw new Error("expected a failure");
		} catch (error) {
			expect((error as MobileBuildError).code).toBe("missing-sdk");
			expect((error as MobileBuildError).message).toContain("build-tools");
		}
	});

	test("fails with missing-sdk when no platform is installed", () => {
		const root = tempDir("sdk-no-platform");
		makeSdk(root, { platforms: [] });
		try {
			resolveAndroidToolchain({ targetSdk: 35, env: envWith({}), platform, sdkRoot: root });
			throw new Error("expected a failure");
		} catch (error) {
			expect((error as MobileBuildError).code).toBe("missing-sdk");
			expect((error as MobileBuildError).message).toContain("platform");
		}
	});

	test("fails with missing-toolchain when Java is unavailable", () => {
		const root = tempDir("sdk-no-java");
		makeSdk(root);
		try {
			resolveAndroidToolchain({ targetSdk: 35, env: envWith({}), platform, sdkRoot: root });
			throw new Error("expected a failure");
		} catch (error) {
			expect((error as MobileBuildError).code).toBe("missing-toolchain");
			expect((error as MobileBuildError).message).toContain("Java");
		}
	});

	test("resolves tool paths, Java, Kotlin, Gradle and adb", () => {
		const root = tempDir("sdk-full");
		const javaHome = join(root, "jdk");
		const kotlinHome = join(root, "kotlin");
		const gradleHome = join(root, "gradle");
		const pathBin = join(root, "bin");
		makeSdk(root, { tools: ["34.0.0", "35.0.0"], platforms: ["33", "35"] });
		touch(join(javaHome, "bin", `java${exe}`));
		touch(join(kotlinHome, "lib", "kotlin-compiler.jar"));
		touch(join(kotlinHome, "lib", "kotlin-stdlib.jar"));
		const gradleName = platform === "win32" ? "gradle.bat" : "gradle";
		touch(join(gradleHome, "bin", gradleName));
		touch(join(pathBin, `adb${exe}`));

		const toolchain = resolveAndroidToolchain({
			targetSdk: 35,
			env: envWith({
				JAVA_HOME: javaHome,
				KOTLIN_HOME: kotlinHome,
				GRADLE_HOME: gradleHome,
				PATH: pathBin,
			}),
			platform,
			sdkRoot: root,
		});

		expect(toolchain.buildTools.version).toBe("35.0.0");
		expect(toolchain.platform.api).toBe(35);
		expect(toolchain.aapt2).toContain(`aapt2${exe}`);
		expect(toolchain.java).toContain(`java${exe}`);
		expect(toolchain.kotlin?.source).toBe("KOTLIN_HOME");
		expect(toolchain.gradle).toBe(join(gradleHome, "bin", gradleName));
		expect(toolchain.adb).toBe(join(pathBin, `adb${exe}`));
	});

	test("prefers the newest platform that satisfies targetSdk", () => {
		const root = tempDir("sdk-target");
		const javaHome = join(root, "jdk");
		makeSdk(root, { platforms: ["33", "35"] });
		touch(join(javaHome, "bin", `java${exe}`));
		const toolchain = resolveAndroidToolchain({
			targetSdk: 34,
			env: envWith({ JAVA_HOME: javaHome }),
			platform,
			sdkRoot: root,
		});
		expect(toolchain.platform.api).toBe(35);
	});

	test("compiles with at least API 31 when targetSdk is lower", () => {
		const root = tempDir("sdk-compile-floor");
		const javaHome = join(root, "jdk");
		makeSdk(root, { platforms: ["31"] });
		touch(join(javaHome, "bin", `java${exe}`));
		const toolchain = resolveAndroidToolchain({
			targetSdk: 30,
			env: envWith({ JAVA_HOME: javaHome }),
			platform,
			sdkRoot: root,
		});
		expect(toolchain.platform.api).toBe(31);

		const old = tempDir("sdk-compile-floor-old");
		makeSdk(old, { platforms: ["29"] });
		try {
			resolveAndroidToolchain({
				targetSdk: 30,
				env: envWith({ JAVA_HOME: javaHome }),
				platform,
				sdkRoot: old,
			});
			throw new Error("expected a failure");
		} catch (error) {
			expect(error).toBeInstanceOf(MobileBuildError);
			expect((error as MobileBuildError).code).toBe("missing-sdk");
			expect((error as MobileBuildError).message).toContain("android-31");
		}
	});
});

describe("tool detection", () => {
	test("findOnPath finds executables and ignores missing ones", () => {
		const bin = tempDir("path");
		const tool = join(bin, `demo-tool${exe}`);
		touch(tool);
		const separator = platform === "win32" ? ";" : ":";
		expect(
			findOnPath("demo-tool", envWith({ PATH: [bin, bin].join(separator) }), platform),
		).toBe(tool);
		expect(findOnPath("nope-tool", envWith({ PATH: bin }), platform)).toBeUndefined();
	});

	test("detectJava honors JAVA_HOME before PATH", () => {
		const root = tempDir("java");
		const javaHome = join(root, "jdk");
		const pathBin = join(root, "bin");
		touch(join(javaHome, "bin", `java${exe}`));
		touch(join(pathBin, `java${exe}`));
		expect(detectJava(envWith({ JAVA_HOME: javaHome, PATH: pathBin }), platform)).toBe(
			join(javaHome, "bin", `java${exe}`),
		);
	});

	test("detectGradle honors GRADLE_HOME", () => {
		const root = tempDir("gradle");
		const gradleHome = join(root, "gradle");
		const name = platform === "win32" ? "gradle.bat" : "gradle";
		touch(join(gradleHome, "bin", name));
		expect(detectGradle(envWith({ GRADLE_HOME: gradleHome }), platform)).toBe(
			join(gradleHome, "bin", name),
		);
	});

	test("detectKotlinCompiler needs both jars", () => {
		const root = tempDir("kotlin");
		const kotlinHome = join(root, "kotlin");
		touch(join(kotlinHome, "lib", "kotlin-compiler.jar"));
		const partial = detectKotlinCompiler({
			env: envWith({ KOTLIN_HOME: kotlinHome }),
			platform,
		});
		expect(partial?.source).not.toBe("KOTLIN_HOME");
		touch(join(kotlinHome, "lib", "kotlin-stdlib.jar"));
		expect(detectKotlinCompiler({ env: envWith({ KOTLIN_HOME: kotlinHome }), platform })).toMatchObject({
			source: "KOTLIN_HOME",
			compilerJar: join(kotlinHome, "lib", "kotlin-compiler.jar"),
			stdlibJar: join(kotlinHome, "lib", "kotlin-stdlib.jar"),
		});
	});

	test("describeAndroidToolchain reports java version", () => {
		const root = tempDir("describe");
		const javaHome = join(root, "jdk");
		makeSdk(root);
		touch(join(javaHome, "bin", `java${exe}`));
		const toolchain = resolveAndroidToolchain({
			targetSdk: 35,
			env: envWith({ JAVA_HOME: javaHome }),
			platform,
			sdkRoot: root,
		});
		const runner = createHandledRunner((file) =>
			file === toolchain.java ? { code: 0, stderr: 'openjdk version "17.0.1"' } : {},
		);
		const lines = describeAndroidToolchain(toolchain, runner);
		expect(lines.some((line) => line.includes("SDK:"))).toBe(true);
		expect(lines.some((line) => line.includes("build-tools: 35.0.0"))).toBe(true);
		expect(lines.some((line) => line.includes("java version: openjdk version"))).toBe(true);
		expect(lines.some((line) => line.startsWith("kotlin:"))).toBe(true);
	});
});

