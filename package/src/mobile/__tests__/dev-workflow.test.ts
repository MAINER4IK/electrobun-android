import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMobileArgs } from "../cli.js";
import {
	formatDiagnostics,
	inspectApk,
	isPackageForeground,
	parseBunReadyLog,
	parseDumpsysPackage,
	type AndroidDiagnostics,
} from "../android/diagnostics.js";
import { hashTree, isApkInput } from "../android/dev.js";
import {
	DEV_CLIENT_PATH,
	injectDevClient,
	safeAssetPath,
	startAndroidDevServer,
} from "../android/dev-server.js";
import { buildLogcatArgs } from "../android/devices.js";
import {
	apksignerEnvironment,
	resolveAndroidSigning,
	SIGNING_ENV,
} from "../android/signing.js";
import { diffProjectSnapshots, snapshotProject } from "../android/watch.js";
import { createZipFile, resolvedAndroidConfig } from "./helpers.js";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `electrobun-workflow-${label}-`));
	roots.push(dir);
	return dir;
}

describe("resolveAndroidSigning", () => {
	test("returns undefined without config or environment", () => {
		expect(resolveAndroidSigning({ root: tempDir("none"), env: {} })).toBeUndefined();
	});

	test("prefers environment values for the keystore and alias", () => {
		const root = tempDir("signing-env");
		const keystore = join(root, "release.jks");
		writeFileSync(keystore, "keystore");
		const resolved = resolveAndroidSigning({
			root,
			env: {
				[SIGNING_ENV.keystore]: "release.jks",
				[SIGNING_ENV.keyAlias]: "env-alias",
				[SIGNING_ENV.storePassword]: "store-secret",
				[SIGNING_ENV.keyPassword]: "key-secret",
			},
		});
		expect(resolved).toEqual({
			keystore,
			keyAlias: "env-alias",
			storePassword: "store-secret",
			keyPassword: "key-secret",
			source: "environment",
		});
	});

	test("falls back to the configured key password", () => {
		const root = tempDir("signing-fallback");
		writeFileSync(join(root, "release.jks"), "keystore");
		const resolved = resolveAndroidSigning({
			root,
			env: {},
			signing: {
				keystore: "release.jks",
				keyAlias: "release",
				storePassword: "store-secret",
			},
		});
		expect(resolved?.keyPassword).toBe("store-secret");
		expect(resolved?.source).toBe("config");
	});

	test("reports a missing alias and password", () => {
		const root = tempDir("signing-errors");
		writeFileSync(join(root, "release.jks"), "keystore");
		expect(() =>
			resolveAndroidSigning({
				root,
				env: { [SIGNING_ENV.keystore]: "release.jks" },
			}),
		).toThrow(/key alias/);
		expect(() =>
			resolveAndroidSigning({
				root,
				env: {
					[SIGNING_ENV.keystore]: "release.jks",
					[SIGNING_ENV.keyAlias]: "release",
				},
			}),
		).toThrow(/keystore password/);
	});

	test("requireKeystore false allows generation without the file", () => {
		const root = tempDir("signing-generate");
		const resolved = resolveAndroidSigning({
			root,
			env: {},
			requireKeystore: false,
			signing: { keystore: "missing.jks", keyAlias: "release", storePassword: "x" },
		});
		expect(resolved?.keystore).toBe(join(root, "missing.jks"));
	});

	test("hands passwords to the child environment, not the command", () => {
		const env = apksignerEnvironment(
			{ storePassword: "store-secret", keyPassword: "key-secret" },
			{ JAVA_HOME: "/jdk" },
		);
		expect(env).toEqual({
			JAVA_HOME: "/jdk",
			[SIGNING_ENV.storePassword]: "store-secret",
			[SIGNING_ENV.keyPassword]: "key-secret",
		});
	});
});

describe("project watcher", () => {
	test("ignores dependency and build folders", () => {
		const root = tempDir("watch");
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
		mkdirSync(join(root, "build", "mobile"), { recursive: true });
		writeFileSync(join(root, "src", "index.ts"), "one");
		writeFileSync(join(root, "node_modules", "pkg", "index.js"), "one");
		writeFileSync(join(root, "build", "mobile", "out.js"), "one");

		const previous = snapshotProject({ root, ignore: ["build"] });
		expect([...previous.keys()].sort()).toEqual(["src/index.ts"]);

		writeFileSync(join(root, "node_modules", "pkg", "index.js"), "two");
		writeFileSync(join(root, "build", "mobile", "out.js"), "two");
		writeFileSync(join(root, "src", "index.ts"), "two");
		// Filesystem timestamp granularity on Windows can coalesce both writes
		// into one fingerprint; force a distinct mtime so the change is observed.
		const touched = new Date(Date.now() + 2000);
		utimesSync(join(root, "src", "index.ts"), touched, touched);
		const next = snapshotProject({ root, ignore: ["build"] });
		expect(diffProjectSnapshots(previous, next)).toEqual(["src/index.ts"]);
	});

	test("reports removed files", () => {
		const root = tempDir("watch-removed");
		writeFileSync(join(root, "a.ts"), "a");
		const previous = snapshotProject({ root });
		rmSync(join(root, "a.ts"));
		expect(diffProjectSnapshots(previous, snapshotProject({ root }))).toEqual(["a.ts"]);
	});
});

describe("development server", () => {
	test("serves assets, injects the reload client and refuses traversal", async () => {
		const assets = tempDir("server-assets");
		writeFileSync(
			join(assets, "index.html"),
			"<!doctype html><html><body><h1>Demo</h1></body></html>",
		);
		writeFileSync(join(assets, "style.css"), "body { color: red; }");
		writeFileSync(join(assets, "app.js"), "console.log('hi');");
		const bunDir = tempDir("server-bun");
		const bunScript = join(bunDir, "main.js");
		writeFileSync(bunScript, "// bun main marker");

		const server = startAndroidDevServer({
			assetsDir: assets,
			bunScriptPath: bunScript,
			startHtml: "index.html",
		});
		try {
			expect(server.port).toBeGreaterThan(0);
			const health = await fetch(`${server.url}/__electrobun/health`);
			expect(health.status).toBe(200);
			const payload = (await health.json()) as { ok: boolean; port: number };
			expect(payload.ok).toBe(true);
			expect(payload.port).toBe(server.port);

			const redirect = await fetch(`${server.url}/`, { redirect: "manual" });
			expect(redirect.status).toBe(302);
			expect(redirect.headers.get("location")).toContain("/index.html");

			const html = await (await fetch(`${server.url}/index.html`)).text();
			expect(html).toContain(DEV_CLIENT_PATH);
			expect(html).toContain("<h1>Demo</h1>");

			const css = await fetch(`${server.url}/style.css`);
			expect(css.headers.get("content-type")).toContain("text/css");
			expect(await css.text()).toContain("color: red");

			const bun = await (await fetch(`${server.url}/__electrobun/bun/main.js`)).text();
			expect(bun).toContain("bun main marker");

			expect(await fetch(`${server.url}/missing.js`).then((response) => response.status)).toBe(404);
			expect(await (await fetch(`${server.url}/__electrobun/dev.js`)).text()).toContain(
				"__electrobunDevClient",
			);
		} finally {
			server.close();
		}
	});

	test("returns 404 for the Bun script when none is configured", async () => {
		const assets = tempDir("server-no-bun");
		writeFileSync(join(assets, "index.html"), "<html></html>");
		const server = startAndroidDevServer({ assetsDir: assets });
		try {
			const response = await fetch(`${server.url}/__electrobun/bun/main.js`);
			expect(response.status).toBe(404);
		} finally {
			server.close();
		}
	});

	test("injects the client only once and only into HTML", () => {
		const html = "<html><body>hi</body></html>";
		const injected = injectDevClient(html);
		expect(injected.match(/__electrobun\/dev\.js/g)).toHaveLength(1);
		expect(injectDevClient(injected)).toBe(injected);
		expect(injectDevClient("<p>fragment</p>")).toContain(DEV_CLIENT_PATH);
	});

	test("safeAssetPath rejects escapes", () => {
		const assets = tempDir("server-safe");
		expect(safeAssetPath(assets, "/../secret")).toBeUndefined();
		expect(safeAssetPath(assets, "/")).toBeUndefined();
		expect(safeAssetPath(assets, "/index.html")).toBe(join(assets, "index.html"));
	});
});

describe("logcat filters", () => {
	test("defaults keep app tags and silence the rest", () => {
		const args = buildLogcatArgs();
		expect(args).toContain("ElectrobunBun:I");
		expect(args).toContain("ElectrobunHost:I");
		expect(args).toContain("AndroidRuntime:E");
		expect(args.at(-1)).toBe("*:S");
	});

	test("accepts a priority, tags and a pid", () => {
		const args = buildLogcatArgs({ level: "warn", tags: ["MyApp"], pid: 4242 });
		expect(args.slice(0, 3)).toEqual(["logcat", "-v", "threadtime"]);
		expect(args).toContain("--pid");
		expect(args).toContain("4242");
		expect(args).toContain("MyApp:W");
	});

	test("all disables tag filtering", () => {
		const args = buildLogcatArgs({ all: true });
		expect(args.at(-1)).toBe("*:V");
		expect(args).not.toContain("ElectrobunBun:I");
	});
});

describe("diagnostics parsers", () => {
	test("parses package metadata and requested permissions", () => {
		const parsed = parseDumpsysPackage(`Packages:
  Package [com.example.demo] (9f1):
    versionCode=10203 minSdk=24 targetSdk=35
    versionName=1.2.3
    codePath=/data/app/com.example.demo/base.apk
    requested permissions:
      android.permission.INTERNET
      android.permission.POST_NOTIFICATIONS
    install permissions:
      android.permission.INTERNET: granted=true
`);
		expect(parsed.installed).toBe(true);
		expect(parsed.versionName).toBe("1.2.3");
		expect(parsed.versionCode).toBe("10203");
		expect(parsed.apkPath).toBe("/data/app/com.example.demo/base.apk");
		expect(parsed.permissions.map((permission) => permission.name)).toEqual([
			"android.permission.INTERNET",
			"android.permission.POST_NOTIFICATIONS",
		]);
	});

	test("detects the foreground activity", () => {
		const output = "mResumedActivity: ActivityRecord{1 u0 com.example.demo/.ElectrobunActivity t42}";
		expect(isPackageForeground(output, "com.example.demo")).toBe(true);
		expect(isPackageForeground(output, "com.example.other")).toBe(false);
	});

	test("reads the Bun ready frame", () => {
		const runtime = parseBunReadyLog(
			`I/ElectrobunBun: ready {"runtime":{"version":"1.5.0","revision":"abc","pid":900,"nativeCore":{"available":true,"configured":true,"enabled":true}}}`,
		);
		expect(runtime).toMatchObject({
			bunVersion: "1.5.0",
			bunRevision: "abc",
			pid: 900,
			nativeCore: { available: true, enabled: true },
		});
	});

	test("inspects the packaged APK layout", () => {
		const file = join(tempDir("inspect"), "demo.apk");
		createZipFile(file, {
			"AndroidManifest.xml": "manifest",
			"classes.dex": "dex",
			"resources.arsc": "resources",
			"assets/www/views/mainview/index.html": "<html></html>",
			"assets/bun/main.js": "main",
			"lib/arm64-v8a/libbun.so": "bun",
			"lib/arm64-v8a/libElectrobunCore.so": "core",
		});
		const apk = inspectApk({
			file,
			startHtml: "views/mainview/index.html",
			bun: true,
		});
		expect(apk.abis).toEqual(["arm64-v8a"]);
		expect(apk.hasManifest).toBe(true);
		expect(apk.hasDex).toBe(true);
		expect(apk.hasWebPayload).toBe(true);
		expect(apk.hasBunRuntime).toBe(true);
		expect(apk.hasBunMain).toBe(true);
		expect(apk.hasNativeCore).toBe(true);
	});

	test("reports x86_64 ABIs from the packaged layout", () => {
		const file = join(tempDir("inspect-x64"), "demo-x64.apk");
		createZipFile(file, {
			"AndroidManifest.xml": "manifest",
			"classes.dex": "dex",
			"resources.arsc": "resources",
			"assets/www/views/mainview/index.html": "<html></html>",
			"assets/bun/main.js": "main",
			"lib/x86_64/libbun.so": "bun",
			"lib/x86_64/libElectrobunCore.so": "core",
		});
		const apk = inspectApk({
			file,
			startHtml: "views/mainview/index.html",
			bun: true,
			bunAbi: "x86_64",
		});
		expect(apk.abis).toEqual(["x86_64"]);
		expect(apk.hasBunRuntime).toBe(true);
		expect(apk.hasNativeCore).toBe(true);
	});

	test("formats a diagnostics report without leaking the keystore", () => {
		const config = resolvedAndroidConfig(tempDir("diag-config"), {}, {
			signing: { keystore: "secret/release.jks", keyAlias: "release", storePassword: "pw" },
		});
		const report: AndroidDiagnostics = {
			device: {
				serial: "a0f14bed",
				model: "RMX3472",
				manufacturer: "realme",
				androidVersion: "16",
				sdk: 36,
				abis: ["arm64-v8a"],
			},
			app: { packageId: config.android!.packageId, installed: false, permissions: [] },
			runtime: {},
			apk: {
				abis: [],
				hasManifest: false,
				hasDex: false,
				hasBunRuntime: false,
				hasBunMain: false,
				hasNativeCore: false,
				hasWebPayload: false,
				payloadPath: "assets/www/views/mainview/index.html",
			},
			config: {
				packageId: config.android!.packageId,
				versionName: config.android!.versionName,
				versionCode: config.android!.versionCode,
				minSdk: config.android!.minSdk,
				targetSdk: config.android!.targetSdk,
				abis: config.android!.abis,
				backend: config.android!.backend,
				format: config.android!.format,
				signing: "configured (keystore path not shown)",
			},
		};
		const text = formatDiagnostics(report).join("\n");
		expect(text).toContain("device: realme RMX3472 (a0f14bed)");
		expect(text).toContain("apk: not built");
		expect(text).not.toContain("release.jks");
		expect(text).not.toContain("pw");
	});
});

describe("hash helpers", () => {
	test("hashes a tree by relative POSIX path", () => {
		const root = tempDir("hashes");
		mkdirSync(join(root, "nested"), { recursive: true });
		writeFileSync(join(root, "a.txt"), "a");
		writeFileSync(join(root, "nested", "b.txt"), "b");
		const hashes = hashTree(root);
		expect([...hashes.keys()].sort()).toEqual(["a.txt", "nested/b.txt"]);
		expect(hashes.get("a.txt")).toHaveLength(64);
	});

	test("classifies inputs that need an APK rebuild", () => {
		const config = resolvedAndroidConfig(tempDir("apk-input"), {}, {
			icon: "src/icon.png",
			splash: "./src/splash.png",
		});
		expect(isApkInput("electrobun.config.ts", config)).toBe(true);
		expect(isApkInput("src/icon.png", config)).toBe(true);
		expect(isApkInput("src/splash.png", config)).toBe(true);
		expect(isApkInput("src/mainview/index.ts", config)).toBe(false);
	});
});

describe("parseMobileArgs workflow flags", () => {
	test("parses dev hot reload options", () => {
		const options = parseMobileArgs([
			"android",
			"dev",
			"--no-watch",
			"--port=5199",
			"--level=warn",
			"--tag=MyApp",
			"--tag=ElectrobunHost",
			"--all-logs",
		]);
		expect(options.command).toBe("dev");
		expect(options.watch).toBe(false);
		expect(options.port).toBe(5199);
		expect(options.logLevel).toBe("warn");
		expect(options.logTags).toEqual(["MyApp", "ElectrobunHost"]);
		expect(options.logAll).toBe(true);
	});

	test("accepts install, logs and diag", () => {
		for (const command of ["install", "logs", "diag"] as const) {
			const options = parseMobileArgs(["android", command]);
			expect(options.command).toBe(command);
			expect(options.target).toBe("android");
		}
	});

	test("clean --all is distinct from --all-logs", () => {
		const options = parseMobileArgs(["android", "clean", "--all"]);
		expect(options.cleanAll).toBe(true);
		expect(options.logAll).toBe(false);
	});

	test("rejects invalid ports and levels", () => {
		expect(() => parseMobileArgs(["dev", "--port=0"])).toThrow(/Invalid --port/);
		expect(() => parseMobileArgs(["dev", "--port=70000"])).toThrow(/Invalid --port/);
		expect(() => parseMobileArgs(["logs", "--level=loud"])).toThrow(/Unsupported --level/);
	});
});
