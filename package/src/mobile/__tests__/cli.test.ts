import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	findProjectRoot,
	parseMobileArgs,
	runMobileCli,
	type CliIo,
} from "../cli.js";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `electrobun-cli-${label}-`));
	roots.push(dir);
	return dir;
}

function capture(): { io: CliIo; stdout: string[]; stderr: string[] } {
	const stdout: string[] = [];
	const stderr: string[] = [];
	return {
		stdout,
		stderr,
		io: {
			stdout: (message) => stdout.push(message),
			stderr: (message) => stderr.push(message),
		},
	};
}

function writeProject(root: string, options: { android?: string } = {}): void {
	mkdirSync(join(root, "src", "mainview"), { recursive: true });
	writeFileSync(
		join(root, "src", "mainview", "index.ts"),
		'const message: string = "hello";\ndocument.title = message;\n',
	);
	writeFileSync(
		join(root, "src", "mainview", "index.html"),
		"<!doctype html><html><head><title>Demo</title></head><body><h1>Demo</h1></body></html>",
	);
	writeFileSync(
		join(root, "electrobun.config.ts"),
		`export default {
	app: { name: "Cli Demo", identifier: "com.example.cli", version: "0.1.0" },
	build: {
		views: { mainview: { entrypoint: "src/mainview/index.ts" } },
		copy: { "src/mainview/index.html": "views/mainview/index.html" },
		${options.android ? `android: ${options.android},` : ""}
	},
};
`,
	);
}

describe("parseMobileArgs", () => {
	test("defaults to help with debug mode", () => {
		const options = parseMobileArgs([]);
		expect(options.command).toBe("help");
		expect(options.mode).toBe("debug");
		expect(options.env).toBe(process.env["ELECTROBUN_BUILD_ENV"] ?? "dev");
		expect(options.json).toBe(false);
		expect(options.projectOnly).toBe(false);
	});

	test("parses a release AAB build", () => {
		const options = parseMobileArgs([
			"build",
			"--target=android",
			"--mode=release",
			"--format=aab",
			"--backend=gradle",
			"--out=dist",
			"--view=settings",
			"--json",
			"--verbose",
		]);
		expect(options).toMatchObject({
			command: "build",
			target: "android",
			mode: "release",
			format: "aab",
			backend: "gradle",
			out: "dist",
			startView: "settings",
			json: true,
			verbose: true,
		});
	});

	test("accepts space-separated values", () => {
		const options = parseMobileArgs(["generate", "--target", "android", "--root", "/tmp/app"]);
		expect(options.target).toBe("android");
		expect(options.root).toBe("/tmp/app");
	});

	test("rejects unknown options and values", () => {
		expect(() => parseMobileArgs(["build", "--nope"])).toThrow(/Unknown option/);
		expect(() => parseMobileArgs(["build", "--target=windows"])).toThrow(/Unsupported --target/);
		expect(() => parseMobileArgs(["build", "--mode=fast"])).toThrow(/Unsupported --mode/);
		expect(() => parseMobileArgs(["build", "--format=zip"])).toThrow(/Unsupported --format/);
		expect(() => parseMobileArgs(["build", "--backend=ant"])).toThrow(/Unsupported --backend/);
		expect(() => parseMobileArgs(["build", "--target"])).toThrow(/requires a value/);
	});

	test("rejects unknown commands and extra arguments", () => {
		expect(() => parseMobileArgs(["deploy"])).toThrow(/Unknown command/);
		expect(() => parseMobileArgs(["build", "extra"])).toThrow(/Unexpected argument/);
	});

	test("--help wins over other options", () => {
		const options = parseMobileArgs(["build", "--target=android", "--help"]);
		expect(options.command).toBe("help");
		expect(options.target).toBeUndefined();
	});

	test("accepts the android command group", () => {
		const options = parseMobileArgs(["android", "dev", "--device=a0f14bed", "--no-logs"]);
		expect(options.command).toBe("dev");
		expect(options.target).toBe("android");
		expect(options.device).toBe("a0f14bed");
		expect(options.stream).toBe(false);
	});

	test("android init defaults to the android target", () => {
		const options = parseMobileArgs(["android", "init"]);
		expect(options.command).toBe("init");
		expect(options.target).toBe("android");
	});

	test("--apk and --aab are format shorthands", () => {
		expect(parseMobileArgs(["android", "build", "--apk"]).format).toBe("apk");
		expect(parseMobileArgs(["android", "build", "--aab"]).format).toBe("aab");
	});

	test("dev and run accept --no-build", () => {
		expect(parseMobileArgs(["android", "run", "--no-build"]).noBuild).toBe(true);
	});

	test("keeps the mobile command group", () => {
		const options = parseMobileArgs(["mobile", "generate", "--target=android"]);
		expect(options.command).toBe("generate");
		expect(options.target).toBe("android");
	});

	test("rejects any non-Android target", () => {
		expect(() => parseMobileArgs(["dev", "--target=ios"])).toThrow(/Unsupported --target/);
		expect(() => parseMobileArgs(["generate", "--target=ios"])).toThrow(/Unsupported --target/);
	});
});

describe("findProjectRoot", () => {
	test("walks up to the nearest electrobun.config.ts", () => {
		const root = tempDir("root");
		const nested = join(root, "packages", "app", "src");
		mkdirSync(nested, { recursive: true });
		writeFileSync(join(root, "electrobun.config.ts"), "export default {};");
		expect(findProjectRoot(nested)).toBe(root);
	});

	test("returns undefined when no project exists", () => {
		const root = tempDir("no-project");
		expect(findProjectRoot(root)).toBeUndefined();
	});
});

describe("runMobileCli", () => {
	test("prints usage for help", async () => {
		const { io, stdout } = capture();
		expect(await runMobileCli([], io)).toBe(0);
		expect(stdout.join("\n")).toContain("electrobun mobile");
	});

	test("generates an Android project", async () => {
		const root = tempDir("generate-android");
		writeProject(root);
		const { io, stdout, stderr } = capture();

		const code = await runMobileCli(["generate", "--target=android", "--root", root], io);

		expect(stderr).toEqual([]);
		expect(code).toBe(0);
		expect(stdout.join("\n")).toContain("Generated the android project.");
		expect(stdout.join("\n")).toContain("project:");
	});

	test("emits JSON for generated projects", async () => {
		const root = tempDir("generate-json");
		writeProject(root);
		const { io, stdout } = capture();

		expect(await runMobileCli(["generate", "--target=android", "--root", root, "--json"], io)).toBe(0);
		const payload = JSON.parse(stdout.join("\n")) as {
			ok: boolean;
			platform: string;
			generated: boolean;
			projectDir: string;
		};
		expect(payload.ok).toBe(true);
		expect(payload.platform).toBe("android");
		expect(payload.generated).toBe(true);
		expect(payload.projectDir.endsWith(join("build", "mobile", "android"))).toBe(true);
	});

	test("reports invalid targets with exit code 2", async () => {
		const { io, stderr } = capture();
		expect(await runMobileCli(["build", "--target=windows"], io)).toBe(2);
		expect(stderr.join("\n")).toContain("Unsupported --target");
	});

	test("reports a missing project config with exit code 2", async () => {
		const root = tempDir("empty-project");
		const { io, stderr } = capture();
		expect(await runMobileCli(["generate", "--target=android", "--root", root], io)).toBe(2);
		expect(stderr.join("\n")).toContain("No electrobun.config.ts");
	});

	test("requires --target for build and generate", async () => {
		const { io, stdout, stderr } = capture();
		expect(await runMobileCli(["build"], io)).toBe(2);
		expect(stdout.join("\n")).toContain("electrobun mobile");
		expect(stderr.join("\n")).toContain("--target is required");
	});

	test("android clean removes generated output but keeps runtime caches", async () => {
		const root = tempDir("clean");
		writeProject(root);
		expect(await runMobileCli(["android", "generate", "--root", root], capture().io)).toBe(0);
		expect(existsSync(join(root, "build", "mobile", "android"))).toBe(true);

		const runtime = join(root, "build", "mobile", "runtime", "arm64-v8a", "bun");
		mkdirSync(dirname(runtime), { recursive: true });
		writeFileSync(runtime, "runtime");
		const keystore = join(root, "build", "mobile", "debug.keystore");
		writeFileSync(keystore, "key");

		const { io, stdout } = capture();
		expect(await runMobileCli(["android", "clean", "--root", root], io)).toBe(0);
		expect(stdout.join("\n")).toContain("Removed generated Android files");
		expect(existsSync(join(root, "build", "mobile", "android"))).toBe(false);
		expect(existsSync(join(root, "build", "mobile", "web"))).toBe(false);
		// Deleting these would force a re-download and break update installs.
		expect(existsSync(runtime)).toBe(true);
		expect(existsSync(keystore)).toBe(true);
	});

	test("android clean --all removes the runtime and debug keystore", async () => {
		const root = tempDir("clean-all");
		writeProject(root);
		expect(await runMobileCli(["android", "generate", "--root", root], capture().io)).toBe(0);
		const runtime = join(root, "build", "mobile", "runtime", "arm64-v8a", "bun");
		mkdirSync(dirname(runtime), { recursive: true });
		writeFileSync(runtime, "runtime");
		const keystore = join(root, "build", "mobile", "debug.keystore");
		writeFileSync(keystore, "key");

		expect(await runMobileCli(["android", "clean", "--all", "--root", root], capture().io)).toBe(0);
		expect(existsSync(runtime)).toBe(false);
		expect(existsSync(keystore)).toBe(false);
	});

	test("dev refuses release mode before touching a device", async () => {
		const root = tempDir("dev-release");
		writeProject(root);
		const { io, stderr } = capture();
		expect(await runMobileCli(["android", "dev", "--mode=release", "--root", root], io)).toBe(2);
		expect(stderr.join("\n")).toContain("debug APK");
	});
});
