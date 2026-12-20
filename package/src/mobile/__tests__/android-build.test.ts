import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	parseBadging,
	validateAabArtifact,
	validateApkArtifact,
} from "../android/build.js";
import { androidChannel, generateAndroidProject } from "../android/project.js";
import { MobileBuildError } from "../types.js";
import {
	normalizeZipSeparators,
	readZipEntries,
} from "../zip.js";
import {
	createElf64,
	createHandledRunner,
	createZipFile,
	resolvedAndroidConfig,
	SAMPLE_BADGING,
	writeDemoProject,
	writeFakeAndroidBun,
	writeFakeAndroidNdk,
} from "./helpers.js";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `electrobun-${label}-`));
	roots.push(dir);
	return dir;
}

function artifactEntries(config = resolvedAndroidConfig(tempDir("apk-config"))): Record<string, string> {
	return {
		"AndroidManifest.xml": "manifest",
		"classes.dex": "dex",
		"resources.arsc": "resources",
		[`assets/www/${config.startHtml}`]: "<html></html>",
		"assets/www/__electrobun/bridge.js": "bridge",
		"res/drawable/app_icon.png": "png",
	};
}

/** Bun configuration on disk, including an ABI runtime header. */
function bunRuntimeConfig(root: string, abi: "arm64-v8a" | "x86_64" = "arm64-v8a") {
	const entrypoint = join(root, "src", "bun", "index.ts");
	mkdirSync(dirname(entrypoint), { recursive: true });
	writeFileSync(
		entrypoint,
		`import { BrowserWindow } from "electrobun/main";\nnew BrowserWindow({ url: "views://mainview/index.html" });\n`,
	);
	const binary = join(root, "bun");
	writeFakeAndroidBun(binary, abi === "arm64-v8a" ? 183 : 62);
	return { entrypoint, binary, abi, aliases: {}, label: "bun" };
}

const SIGNED_VERIFY = `Verifies
Verified using v2 scheme (APK Signature Scheme v2): true
Verified using v3 scheme (APK Signature Scheme v3): true
`;

function apkRunner(input: {
	badging?: string;
	badgingCode?: number;
	verifyCode?: number;
} = {}) {
	return createHandledRunner((_file, args) => {
		if (args[0] === "dump" && args[1] === "badging") {
			return {
				code: input.badgingCode ?? 0,
				stdout: input.badging ?? SAMPLE_BADGING,
			};
		}
		if (args[0] === "verify") {
			return { code: input.verifyCode ?? 0, stdout: (input.verifyCode ?? 0) === 0 ? SIGNED_VERIFY : "" };
		}
		return { code: 0, stdout: "" };
	});
}

describe("zip helpers", () => {
	test("readZipEntries lists stored entries and the file size", () => {
		const file = join(tempDir("zip"), "fixture.zip");
		createZipFile(file, { "a.txt": "a", "dir/b.txt": "b" });
		const { entries, size } = readZipEntries(file);
		expect(entries).toEqual(["a.txt", "dir/b.txt"]);
		expect(size).toBeGreaterThan(0);
	});

	test("readZipEntries rejects non-ZIP data", () => {
		const file = join(tempDir("zip-bad"), "not-a.zip");
		writeFileSync(file, "plain text");
		try {
			readZipEntries(file);
			throw new Error("expected a failure");
		} catch (error) {
			expect(error).toBeInstanceOf(MobileBuildError);
			expect((error as MobileBuildError).code).toBe("validation-failed");
		}
	});

	test("normalizeZipSeparators rewrites central and local entry names", () => {
		const file = join(tempDir("zip-sep"), "separators.zip");
		createZipFile(file, {
			"assets\\www\\index.html": "<html></html>",
			"assets\\www\\views\\main.js": "js",
			"AndroidManifest.xml": "manifest",
		});
		expect(readZipEntries(file).entries.some((entry) => entry.includes("\\"))).toBe(true);
		expect(normalizeZipSeparators(file)).toBe(2);
		expect(readZipEntries(file).entries).toEqual([
			"assets/www/index.html",
			"assets/www/views/main.js",
			"AndroidManifest.xml",
		]);
		// Second pass is a no-op.
		expect(normalizeZipSeparators(file)).toBe(0);
	});
});

describe("parseBadging", () => {
	test("reads package metadata from aapt2 output", () => {
		expect(parseBadging(SAMPLE_BADGING)).toEqual({
			packageName: "com.example.demo",
			versionCode: "10203",
			versionName: "1.2.3",
			minSdk: "24",
			targetSdk: "35",
			launchableActivity: "com.example.demo.ElectrobunActivity",
		});
	});

	test("accepts both sdkVersion and minSdkVersion spellings", () => {
		const parsed = parseBadging("minSdkVersion:'26'\npackage: name='a.b' versionCode='1' versionName='1'\n");
		expect(parsed.minSdk).toBe("26");
		expect(parsed.targetSdk).toBeUndefined();
	});
});

describe("validateApkArtifact", () => {
	test("passes a complete signed APK", () => {
		const config = resolvedAndroidConfig(tempDir("apk-ok"));
		const file = join(tempDir("apk-ok-file"), "app.apk");
		createZipFile(file, artifactEntries(config));
		const runner = apkRunner();

		const result = validateApkArtifact({
			file,
			config,
			runner,
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});

		expect(result.valid).toBe(true);
		expect(result.signed).toBe(true);
		expect(result.details.some((detail) => detail.includes("payload: assets/www/views/mainview/index.html"))).toBe(true);
		expect(result.details.some((detail) => detail.includes("minSdk 24 / targetSdk 35"))).toBe(true);
		expect(runner.commands.some((command) => command.includes("dump badging"))).toBe(true);
	});

	test("fails when the web payload is missing", () => {
		const config = resolvedAndroidConfig(tempDir("apk-payload"));
		const entries = artifactEntries(config);
		delete entries[`assets/www/${config.startHtml}`];
		const file = join(tempDir("apk-payload-file"), "app.apk");
		createZipFile(file, entries);

		const result = validateApkArtifact({
			file,
			config,
			runner: apkRunner(),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});

		expect(result.valid).toBe(false);
		expect(result.details.some((detail) => detail.includes("missing payload"))).toBe(true);
	});

	test("requires the native core when Bun is enabled", () => {
		const root = tempDir("apk-core");
		const config = resolvedAndroidConfig(root, {}, { bun: bunRuntimeConfig(root) });
		const entries: Record<string, string> = {
			...artifactEntries(config),
			"lib/arm64-v8a/libbun.so": "elf",
			"assets/bun/main.js": "main",
		};
		const file = join(tempDir("apk-core-file"), "app.apk");
		createZipFile(file, entries);

		const missing = validateApkArtifact({
			file,
			config,
			runner: apkRunner(),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});
		expect(missing.valid).toBe(false);
		expect(
			missing.details.some((detail) =>
				detail.includes("missing native core: lib/arm64-v8a/libElectrobunCore.so"),
			),
		).toBe(true);

		entries["lib/arm64-v8a/libElectrobunCore.so"] = "elf";
		createZipFile(file, entries);
		const complete = validateApkArtifact({
			file,
			config,
			runner: apkRunner(),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});
		expect(complete.valid).toBe(true);
		expect(
			complete.details.some((detail) =>
				detail.includes("native core: lib/arm64-v8a/libElectrobunCore.so"),
			),
		).toBe(true);
	});

	test("validates x86_64 runtime and core entries for an x86_64 Bun config", () => {
		const root = tempDir("apk-core-x64");
		const config = resolvedAndroidConfig(
			root,
			{},
			{ abis: ["x86_64"], bun: bunRuntimeConfig(root, "x86_64") },
		);
		const entries: Record<string, string> = {
			...artifactEntries(config),
			"lib/x86_64/libbun.so": "elf",
			"assets/bun/main.js": "main",
		};
		const file = join(tempDir("apk-core-x64-file"), "app.apk");
		createZipFile(file, entries);

		const missing = validateApkArtifact({
			file,
			config,
			runner: apkRunner(),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});
		expect(missing.valid).toBe(false);
		expect(
			missing.details.some((detail) =>
				detail.includes("missing native core: lib/x86_64/libElectrobunCore.so"),
			),
		).toBe(true);

		entries["lib/x86_64/libElectrobunCore.so"] = "elf";
		createZipFile(file, entries);
		const complete = validateApkArtifact({
			file,
			config,
			runner: apkRunner(),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});
		expect(complete.valid).toBe(true);
		expect(
			complete.details.some((detail) =>
				detail.includes("bun runtime: lib/x86_64/libbun.so"),
			),
		).toBe(true);
		expect(
			complete.details.some((detail) =>
				detail.includes("native core: lib/x86_64/libElectrobunCore.so"),
			),
		).toBe(true);
	});

	test("fails when the package id does not match the configuration", () => {
		const config = resolvedAndroidConfig(tempDir("apk-package"));
		const file = join(tempDir("apk-package-file"), "app.apk");
		createZipFile(file, artifactEntries(config));
		const badging = SAMPLE_BADGING.replace("com.example.demo", "com.example.other");

		const result = validateApkArtifact({
			file,
			config,
			runner: apkRunner({ badging }),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});

		expect(result.valid).toBe(false);
		expect(result.details.some((detail) => detail.includes("package mismatch"))).toBe(true);
	});

	test("fails when a required signature cannot be verified", () => {
		const config = resolvedAndroidConfig(tempDir("apk-signature"));
		const file = join(tempDir("apk-signature-file"), "app.apk");
		createZipFile(file, artifactEntries(config));

		const result = validateApkArtifact({
			file,
			config,
			runner: apkRunner({ verifyCode: 1 }),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: true,
		});

		expect(result.valid).toBe(false);
		expect(result.details.some((detail) => detail.includes("signature: not verified"))).toBe(true);
	});

	test("accepts an unsigned release APK when signatures are optional", () => {
		const config = resolvedAndroidConfig(tempDir("apk-unsigned"), { mode: "release" });
		const file = join(tempDir("apk-unsigned-file"), "app.apk");
		createZipFile(file, artifactEntries(config));

		const result = validateApkArtifact({
			file,
			config,
			runner: apkRunner({ verifyCode: 1 }),
			aapt2: "aapt2",
			apksigner: "apksigner",
			requireSignature: false,
		});

		expect(result.valid).toBe(true);
		expect(result.signed).toBe(false);
		expect(result.details.some((detail) => detail.includes("unsigned APK"))).toBe(true);
	});
});

describe("validateAabArtifact", () => {
	test("validates the bundle module payload", () => {
		const config = resolvedAndroidConfig(tempDir("aab"));
		const file = join(tempDir("aab-file"), "app.aab");
		createZipFile(file, {
			"BundleConfig.pb": "pb",
			"base/manifest/AndroidManifest.xml": "manifest",
			"base/dex/classes.dex": "dex",
			[`base/assets/www/${config.startHtml}`]: "<html></html>",
		});
		const runner = createHandledRunner((file) =>
			file === "jarsigner" ? { code: 0, stdout: "jar verified." } : {},
		);

		const result = validateAabArtifact({ file, config, runner, jarsigner: "jarsigner" });
		expect(result.valid).toBe(true);
		expect(result.signed).toBe(true);
		expect(result.details.some((detail) => detail.includes("payload: base/assets"))).toBe(true);
	});

	test("reports missing bundle pieces", () => {
		const config = resolvedAndroidConfig(tempDir("aab-bad"));
		const file = join(tempDir("aab-bad-file"), "app.aab");
		createZipFile(file, { "BundleConfig.pb": "pb" });

		const result = validateAabArtifact({ file, config, runner: createHandledRunner(() => ({})) });
		expect(result.valid).toBe(false);
		expect(result.details.some((detail) => detail.includes("base/manifest"))).toBe(true);
		expect(result.details.some((detail) => detail.includes("base/dex"))).toBe(true);
	});
});

describe("generateAndroidProject", () => {
	test("keeps one stable debug keystore outside the wiped build directory", async () => {
		const root = tempDir("debug-key");
		writeDemoProject(root);
		const config = resolvedAndroidConfig(root);
		const { debugKeystorePath } = await import("../android/build.js");
		const keystore = debugKeystorePath(config);

		expect(keystore).toBe(join(root, "build", "mobile", "debug.keystore"));
		expect(keystore.startsWith(join(root, "build", "mobile", "android"))).toBe(false);
		// Same project, same key: a rebuild can update an installed debug app.
		expect(debugKeystorePath({ ...config })).toBe(keystore);
	});

	test("writes a complete project, assets and bridge", async () => {
		const root = tempDir("generate");
		writeDemoProject(root);
		const config = resolvedAndroidConfig(root);
		config.android!.urlSchemes = ["probe-app"];

		const project = await generateAndroidProject(config);

		expect(project.projectDir).toBe(join(root, "build", "mobile", "android"));
		expect(project.artifactName).toBe("demo-1.2.3-debug");
		expect(existsSync(project.manifestPath)).toBe(true);

		const manifest = readFileSync(project.manifestPath, "utf8");
		expect(manifest).toContain('<data android:scheme="probe-app" />');
		expect(manifest).toContain('android:name="android.intent.category.BROWSABLE"');
		expect(manifest).toContain('package="com.example.demo"');
		expect(manifest).toContain('android:name=".ElectrobunActivity"');
		expect(manifest).toContain('android:name="android.permission.INTERNET"');
		expect(manifest).toContain('android:name="android.permission.ACCESS_NETWORK_STATE"');
		expect(manifest).toContain('android:name="android.permission.VIBRATE"');
		expect(manifest).toContain('android:minSdkVersion="24"');
		expect(manifest).toContain('android:targetSdkVersion="35"');
		expect(manifest).toContain('<provider');
		expect(manifest).toContain('android:name=".ElectrobunFileProvider"');
		expect(manifest).toContain('android:authorities="com.example.demo.fileprovider"');

		const strings = readFileSync(
			join(project.projectDir, "app", "src", "main", "res", "values", "strings.xml"),
			"utf8",
		);
		expect(strings).toContain('<string name="app_name">Demo</string>');

		const activityPath = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"kotlin",
			"com",
			"example",
			"demo",
			"ElectrobunActivity.kt",
		);
		expect(existsSync(activityPath)).toBe(true);
		const activity = readFileSync(activityPath, "utf8");
		expect(activity).toContain("package com.example.demo");
		expect(activity).toContain("WebView");
		expect(activity).toContain("appassets.local");
		expect(activity).toContain("onWindowFocusChanged");
		expect(activity).toContain("onConfigurationChanged");
		expect(activity).toContain("onPageCommitVisible");
		expect(activity).toContain("handleNotificationIntent");
		expect(activity).toContain('private val LINK_SCHEMES = setOf<String>("probe-app")');
		expect(activity).toContain('host?.emitAppEvent("open-url", pendingOpenUrls.removeFirst())');
		expect(activity).toContain("pendingNotificationPayloads.addLast(payload)");
		expect(activity).toContain("pendingNotificationPayloads.removeFirst()");
		expect(activity).toContain("if (bunReady");
		const lifecycle = readFileSync(join(dirname(activityPath), "ElectrobunRuntimeLifecycle.kt"), "utf8");
		expect(lifecycle).toContain("if (current != generation) return@post");
		expect(lifecycle).toContain("main.removeCallbacks");
		expect(activity).toContain('outState.putBundle("electrobun.view"');
		expect(activity).toContain("mapped == Manifest.permission.POST_NOTIFICATIONS && Build.VERSION.SDK_INT < 33");
		expect(activity).toContain('"notification-clicked"');
		expect(activity).toContain("host?.allowNavigation(");
		expect(activity).toContain("override fun onReceivedHttpError");
		expect(activity).toContain("effectivePort(url) == effectivePort(target)");
		expect(activity).toContain("applyEdgeToEdge()");
		expect(activity).toContain("window.setDecorFitsSystemWindows(false)");
		expect(activity).toContain("LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS");
		expect(activity).not.toContain("applySystemBarInsets");
		expect(activity).not.toContain("view.setPadding(bars.left");

		const bridgePath = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"kotlin",
			"com",
			"example",
			"demo",
			"ElectrobunBridge.kt",
		);
		expect(existsSync(bridgePath)).toBe(true);
		const bridge = readFileSync(bridgePath, "utf8");
		expect(bridge).toContain("forwardRenderer");
		expect(bridge).toContain("fun getIds()");
		expect(bridge.split("fun reset()")[1]!.split("}")[0]).not.toContain("pendingEmits.clear()");

		const hostPath = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"kotlin",
			"com",
			"example",
			"demo",
			"ElectrobunHost.kt",
		);
		expect(existsSync(hostPath)).toBe(true);
		const host = readFileSync(hostPath, "utf8");
		expect(host).toContain("webviewDeliverRpc");
		expect(host).toContain("createWebview");
		expect(host).toContain('"rulesJson"');
		expect(host).toContain('emitWebviewEvent("will-navigate", JSONObject()');
		expect(host).toContain("webView.width");
		expect(host).toContain("if (pendingPickRequest >= 0)");
		expect(host).toContain("JSONObject.quote(data)");
		expect(host).toContain("manager.notify(notificationId, 0, builder.build())");
		expect(host).toContain("File.createTempFile(");
		expect(host.split("fun onPageStarted")[1]!.split("}")[0]).not.toContain("did-commit-navigation");
		expect(host.split("fun onPageCommitVisible")[1]!.split("}")[0]).toContain("did-commit-navigation");
		expect(host).toContain("openFileDialog");
		expect(host).toContain("showNotification");
		expect(host).toContain("clipboardWriteImage");
		expect(host).toContain("clipboardImageBase64");
		expect(host).toContain("sessionSetCookie");
		expect(host).toContain("sessionRemoveCookie");
		expect(host).toContain('params.optJSONArray("cookies")');
		expect(host).toContain('"=; Max-Age=0; Domain=" + domain + "; Path=" + path + flags');
		expect(host).toContain("openContentUri");
		expect(host).toContain("sendInitialState");
		expect(host).toContain("load-started");
		expect(host).toContain("load-committed");
		expect(host).toContain("load-finished");
		expect(host).toContain("electrobun.notification.id");
		expect(host).toContain('"getAllDisplays" -> respond(requestId, JSONArray().put(displayJson()))');
		expect(manifest).toContain("android.permission.POST_NOTIFICATIONS");

		const provider = readFileSync(
			join(
				project.projectDir,
				"app",
				"src",
				"main",
				"kotlin",
				"com",
				"example",
				"demo",
				"ElectrobunFileProvider.kt",
			),
			"utf8",
		);
		expect(provider).toContain("class ElectrobunFileProvider");
		expect(provider).toContain("uriForFile");
		expect(provider).toContain("MODE_READ_ONLY");
		expect(provider).toContain('"files" -> appContext.filesDir');
		expect(provider).toContain('"cache" -> appContext.cacheDir');

		// Web-only projects have no Bun runtime config, but the Activity still
		// names `BunRuntime?`; without the class kotlinc rejects the project.
		expect(
			existsSync(
				join(
					project.projectDir,
					"app",
					"src",
					"main",
					"kotlin",
					"com",
					"example",
					"demo",
					"BunRuntime.kt",
				),
			),
		).toBe(true);
		expect(activity).toContain("HAS_BUN = false");

		const packagedHtml = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"assets",
			"www",
			"views",
			"mainview",
			"index.html",
		);
		expect(existsSync(packagedHtml)).toBe(true);
		expect(readFileSync(packagedHtml, "utf8")).toContain("data-electrobun-bridge");

		const packagedBridge = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"assets",
			"www",
			"__electrobun",
			"bridge.js",
		);
		expect(existsSync(packagedBridge)).toBe(true);

		const metadata = JSON.parse(
			readFileSync(join(project.projectDir, "electrobun-mobile.json"), "utf8"),
		) as { packageId: string; versionCode: number; startHtml: string };
		expect(metadata.packageId).toBe("com.example.demo");
		expect(metadata.versionCode).toBe(10203);
		expect(metadata.startHtml).toBe("views/mainview/index.html");
	});

	test("writes Gradle files for Android Studio", async () => {
		const root = tempDir("generate-gradle");
		writeDemoProject(root);
		const config = resolvedAndroidConfig(root);
		const project = await generateAndroidProject(config);

		expect(existsSync(join(project.projectDir, "settings.gradle.kts"))).toBe(true);
		expect(existsSync(join(project.projectDir, "build.gradle.kts"))).toBe(true);
		expect(existsSync(join(project.projectDir, "app", "build.gradle.kts"))).toBe(true);
		expect(
			existsSync(join(project.projectDir, "gradle", "wrapper", "gradle-wrapper.properties")),
		).toBe(true);
		expect(readFileSync(join(project.projectDir, "settings.gradle.kts"), "utf8")).toContain(
			'include(":app")',
		);
	});

	test("generates the updater plugin, install permissions and API 31 compile floor", async () => {
		const root = tempDir("generate-updater");
		writeDemoProject(root);
		const config = resolvedAndroidConfig(root);
		config.android!.targetSdk = 30;

		const project = await generateAndroidProject(config);
		const manifest = readFileSync(project.manifestPath, "utf8");
		expect(manifest).toContain('android:name="android.permission.REQUEST_INSTALL_PACKAGES"');
		expect(manifest).toContain(
			'android:name="android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION"',
		);
		expect(manifest).toContain('android:name=".ElectrobunPackageInstallReceiver"');
		expect(manifest).toContain('android:targetSdkVersion="30"');
		expect(manifest).toContain('android:minSdkVersion="24"');

		const gradle = readFileSync(
			join(project.projectDir, "app", "build.gradle.kts"),
			"utf8",
		);
		expect(gradle).toContain("compileSdk = 31");
		expect(gradle).toContain("targetSdk = 30");
		expect(gradle).toContain("minSdk = 24");

		const kotlinDir = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"kotlin",
			"com",
			"example",
			"demo",
		);
		const plugins = readFileSync(join(kotlinDir, "ElectrobunPlugins.kt"), "utf8");
		expect(plugins).toContain('val updater = ElectrobunUpdaterPlugin(context("updater"))');
		expect(plugins).toContain('plugins["updater"] = updater');

		const updater = readFileSync(join(kotlinDir, "ElectrobunUpdaterPlugin.kt"), "utf8");
		expect(updater).toContain("package com.example.demo");
		expect(updater).toContain("PackageInstaller.SessionParams(");
		expect(updater).toContain("MODE_FULL_INSTALL");
		expect(updater).toContain("params.setSize(size)");
		expect(updater).toContain("params.setRequireUserAction(requireUserActionValue(requireAction))");
		expect(updater).toContain("USER_ACTION_UNSPECIFIED");
		expect(updater).toContain("USER_ACTION_REQUIRED");
		expect(updater).toContain("USER_ACTION_NOT_REQUIRED");
		expect(updater).toContain("STATUS_PENDING_USER_ACTION");
		expect(updater).toContain("Intent.EXTRA_INTENT");
		expect(updater).toContain("PendingIntent.FLAG_MUTABLE");
		expect(updater).toContain("Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES");
		expect(updater).toContain('openWrite("base.apk", 0, size)');
		expect(updater).toContain("session.fsync(output)");
		expect(updater).toContain("session.commit(");
		expect(updater).toContain("SharedPreferences");
		expect(updater).toContain("requireContentUri");
		expect(updater).toContain("appContext.filesDir");
		expect(updater).toContain("appContext.cacheDir");
		expect(updater).toContain('"pending-user-action"');
	});

	test("packages the verified native core beside the Bun runtime", async () => {
		const root = tempDir("native-core-project");
		writeDemoProject(root);
		const config = resolvedAndroidConfig(root, {}, { bun: bunRuntimeConfig(root) });
		const zig = join(root, "zig.exe");
		writeFileSync(zig, "");
		const ndk = writeFakeAndroidNdk(join(root, "ndk"));
		const runner = createHandledRunner((_file, args) => {
			const prefixIndex = args.indexOf("--prefix");
			const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] : undefined;
			if (prefix) {
				mkdirSync(join(prefix, "lib"), { recursive: true });
				writeFileSync(
					join(prefix, "lib", "libElectrobunCore.so"),
					createElf64({ needed: ["libc.so", "libdl.so"], soname: "libElectrobunCore.so" }),
				);
			}
			return { code: 0, stdout: "installed libElectrobunCore.so" };
		});

		const project = await generateAndroidProject(config, { runner, zig, ndk });

		const abiDir = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"jniLibs",
			"arm64-v8a",
		);
		expect(existsSync(join(abiDir, "libbun.so"))).toBe(true);
		expect(existsSync(join(abiDir, "libElectrobunCore.so"))).toBe(true);
		expect(project.nativeCore?.abi).toBe("arm64-v8a");
		expect(project.nativeCore?.sha256).toMatch(/^[0-9a-f]{64}$/);

		const metadata = JSON.parse(
			readFileSync(join(project.projectDir, "electrobun-mobile.json"), "utf8"),
		) as {
			bun?: { entry: string };
			nativeCore?: { abi: string; library: string; target: string; exports: string[] };
		};
		expect(metadata.bun?.entry).toBe("assets/bun/main.js");
		expect(metadata.nativeCore).toMatchObject({
			abi: "arm64-v8a",
			library: "libElectrobunCore.so",
			target: "aarch64-linux-android.24",
		});
		expect(metadata.nativeCore?.exports).toContain("insightsConfigure");

		const runtime = readFileSync(
			join(
				project.projectDir,
				"app",
				"src",
				"main",
				"kotlin",
				"com",
				"example",
				"demo",
				"BunRuntime.kt",
			),
			"utf8",
		);
		expect(runtime).toContain('ELECTROBUN_ANDROID_CORE_LIB');
		expect(runtime).toContain('ELECTROBUN_HOST_BRIDGE');
		expect(runtime).toContain('shutdown.ack');
		expect(runtime).toContain('ELECTROBUN_ANDROID_STORAGE');
		expect(runtime).toContain('ELECTROBUN_ANDROID_APP_ID');
		expect(runtime).toContain('ELECTROBUN_ANDROID_BUILD_HASH');
		expect(runtime).toContain('ELECTROBUN_ANDROID_CHANNEL');
		expect(runtime).toContain('ELECTROBUN_ANDROID_APP_NAME');
		expect(runtime).toContain('ELECTROBUN_ANDROID_DISPLAY_NAME');
		expect(runtime).toContain('ELECTROBUN_ANDROID_CACHE_DIR');
		expect(runtime).toContain('ELECTROBUN_ANDROID_FILES_DIR');
		expect(runtime).toContain('ELECTROBUN_ANDROID_NATIVE_LIB_DIR');
		expect(runtime).toContain('ELECTROBUN_ANDROID_DISPLAY_WIDTH');
		expect(runtime).toContain('ELECTROBUN_ANDROID_DISPLAY_HEIGHT');
		expect(runtime).toContain('ELECTROBUN_ANDROID_INSIGHTS_ENABLED');
		expect(runtime).toContain('"com.example.demo"');
		expect(runtime).toContain('libElectrobunCore.so');
		expect(androidChannel(config)).toBe("dev");
	});

	test("packages the x86_64 native core beside the x86_64 Bun runtime", async () => {
		const root = tempDir("native-core-x64-project");
		writeDemoProject(root);
		const config = resolvedAndroidConfig(
			root,
			{},
			{ abis: ["x86_64"], bun: bunRuntimeConfig(root, "x86_64") },
		);
		const zig = join(root, "zig.exe");
		writeFileSync(zig, "");
		const ndk = writeFakeAndroidNdk(join(root, "ndk"));
		const runner = createHandledRunner((_file, args) => {
			const prefixIndex = args.indexOf("--prefix");
			const prefix = prefixIndex >= 0 ? args[prefixIndex + 1] : undefined;
			if (prefix) {
				mkdirSync(join(prefix, "lib"), { recursive: true });
				writeFileSync(
					join(prefix, "lib", "libElectrobunCore.so"),
					createElf64({
						machine: 62,
						needed: ["libc.so", "libdl.so"],
						soname: "libElectrobunCore.so",
					}),
				);
			}
			return { code: 0, stdout: "installed libElectrobunCore.so" };
		});

		const project = await generateAndroidProject(config, { runner, zig, ndk });

		const abiDir = join(
			project.projectDir,
			"app",
			"src",
			"main",
			"jniLibs",
			"x86_64",
		);
		expect(existsSync(join(abiDir, "libbun.so"))).toBe(true);
		expect(existsSync(join(abiDir, "libElectrobunCore.so"))).toBe(true);
		expect(project.nativeCore?.abi).toBe("x86_64");
		const metadata = JSON.parse(
			readFileSync(join(project.projectDir, "electrobun-mobile.json"), "utf8"),
		) as {
			bun?: { abi: string };
			nativeCore?: { abi: string; target: string };
		};
		expect(metadata.bun?.abi).toBe("x86_64");
		expect(metadata.nativeCore).toMatchObject({
			abi: "x86_64",
			target: "x86_64-linux-android.24",
		});

		const runtime = readFileSync(
			join(
				project.projectDir,
				"app",
				"src",
				"main",
				"kotlin",
				"com",
				"example",
				"demo",
				"BunRuntime.kt",
			),
			"utf8",
		);
		expect(runtime).toContain('env["ELECTROBUN_ANDROID_ABI"] = "x86_64"');
	});

	// Real APK build: opt-in because it needs a local Android SDK + Kotlin.
	const integration = process.env["ELECTROBUN_MOBILE_INTEGRATION"] === "1";
	test.skipIf(!integration)("builds a real APK with the bundled toolchain", async () => {
		const { buildAndroidApp } = await import("../android/build.js");
		const { resolveAndroidToolchain } = await import("../sdk/android.js");
		let toolchain: ReturnType<typeof resolveAndroidToolchain>;
		try {
			toolchain = resolveAndroidToolchain({ targetSdk: 35 });
		} catch {
			return;
		}
		if (!toolchain.kotlin) return;

		const root = tempDir("real-apk");
		writeDemoProject(root);
		const config = resolvedAndroidConfig(root, {}, { backend: "toolchain" });
		const result = await buildAndroidApp({ config });

		expect(result.validated).toBe(true);
		expect(existsSync(result.artifact!)).toBe(true);
		expect(result.signing).toBe("debug");
	});
});
