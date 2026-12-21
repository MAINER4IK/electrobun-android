import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const temporaryDirectories: string[] = [];

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

interface AndroidSdkResult {
	paths: Record<string, string>;
	build: Record<string, unknown>;
	platform: string;
}

/**
 * Runs the SDK in a child process so `IS_ANDROID` is computed from a clean
 * environment, exactly as it is inside the Bun process on a phone.
 */
function readAndroidSdk(overrides: Record<string, string> = {}): AndroidSdkResult {
	const root = mkdtempSync(join(tmpdir(), "electrobun-android-paths-"));
	temporaryDirectories.push(root);
	const utilsUrl = pathToFileURL(join(import.meta.dirname, "Utils.ts")).href;
	const buildUrl = pathToFileURL(join(import.meta.dirname, "BuildConfig.ts")).href;
	const script = `
		const { paths, notificationCapabilities, exitProcess } = await import(${JSON.stringify(utilsUrl)});
		const { BuildConfig } = await import(${JSON.stringify(buildUrl)});
		const { IS_ANDROID } = await import(${JSON.stringify(
			pathToFileURL(join(import.meta.dirname, "..", "..", "..", "shared", "platform.ts")).href,
		)});
		console.log(JSON.stringify({
			platform: IS_ANDROID ? "android" : process.platform,
			paths: {
				home: paths.home,
				appData: paths.appData,
				config: paths.config,
				cache: paths.cache,
				logs: paths.logs,
			},
			build: { ...BuildConfig.getSync(), notificationCapabilities },
		}));
		exitProcess(0);
	`;
	const result = spawnSync(process.execPath, ["--eval", script], {
		cwd: root,
		encoding: "utf8",
		env: {
			...process.env,
			ELECTROBUN_HOST_BRIDGE: "1",
			ELECTROBUN_ANDROID_STORAGE: "/data/user/0/demo/files",
			ELECTROBUN_ANDROID_CACHE_DIR: "/data/user/0/demo/cache",
			ELECTROBUN_ANDROID_FILES_DIR: "/data/user/0/demo/files",
			ELECTROBUN_ANDROID_APP_ID: "com.example.demo",
			ELECTROBUN_ANDROID_APP_NAME: "Demo",
			ELECTROBUN_ANDROID_DISPLAY_NAME: "Demo App",
			ELECTROBUN_ANDROID_VERSION: "1.2.3",
			ELECTROBUN_ANDROID_BUILD_HASH: "abc123",
			ELECTROBUN_ANDROID_CHANNEL: "dev",
			ELECTROBUN_ANDROID_INSIGHTS_ENABLED: "false",
			TMPDIR: root,
			TEMP: root,
			TMP: root,
			...overrides,
		},
		timeout: 60_000,
	});
	expect(result.error).toBeUndefined();
	expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
	const parsed = JSON.parse(result.stdout.trim()) as AndroidSdkResult;
	return parsed;
}

describe("Android SDK environment", () => {
	test("uses app-private storage and cache paths", () => {
		const sdk = readAndroidSdk();
		expect(sdk.platform).toBe("android");
		expect(sdk.paths).toEqual({
			home: "/data/user/0/demo/files",
			appData: "/data/user/0/demo/files",
			config: join("/data/user/0/demo/files", "config"),
			cache: "/data/user/0/demo/cache",
			logs: join("/data/user/0/demo/files", "logs"),
		});
		expect(sdk.build).toMatchObject({
			channel: "dev",
			isPackaged: false,
			insights: { appId: "com-example-demo", enabled: false },
		});
		expect(sdk.build["notificationCapabilities"]).toEqual({
			clickEvents: true,
			foregroundPresentation: true,
		});
	});

	test("honours an Android Insights app id and channel", () => {
		const sdk = readAndroidSdk({
			ELECTROBUN_ANDROID_CHANNEL: "stable",
			ELECTROBUN_ANDROID_INSIGHTS_ENABLED: "true",
			ELECTROBUN_ANDROID_INSIGHTS_APP_ID: "demo.insights",
		});
		expect(sdk.build).toMatchObject({
			channel: "stable",
			isPackaged: true,
			insights: { appId: "demo-insights", enabled: true },
		});
	});
});
