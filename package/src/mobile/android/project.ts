import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, isAbsolute, join, resolve } from "node:path";
import { renderAndroidPlugins } from "./native-plugins.js";
import { renderSafPlugin } from "./saf-plugin.js";
import { renderUpdaterPlugin } from "./updater-plugin.js";
import { renderRuntimeLifecycle } from "./runtime-lifecycle.js";
import { aliasPlugin } from "../runtime/alias-plugin.js";
import { describeBunBuildError, describeBunBuildMessages } from "../bun-errors.js";
import { iconAbsolutePath } from "../config.js";
import { buildMobileAssets } from "../views.js";
import {
	ANDROID_MIN_COMPILE_SDK,
	MobileBuildError,
	type ResolvedMobileConfig,
} from "../types.js";
import { sanitizeArtifactName } from "../naming.js";
import {
	buildAndroidNativeCore,
	nativeCoreMetadata,
	stageNativeCoreLibrary,
	type AndroidNativeCoreArtifact,
} from "./native-core.js";

const DEFAULT_ICON = join(import.meta.dir, "..", "assets", "app-icon.png");

/** Build toggles that change the packaged native core and its Insights identity. */
export function androidBuildHash(config: ResolvedMobileConfig): string {
	return createHash("sha256")
		.update(
			[
				config.android?.packageId ?? "",
				config.app.version,
				config.mode,
				String(config.android?.versionCode ?? 0),
				String(config.android?.targetSdk ?? 0),
			].join(":"),
		)
		.digest("hex")
		.slice(0, 16);
}

/** Release channel reported to the native core (collection stays off by default). */
export function androidChannel(config: ResolvedMobileConfig): "dev" | "canary" | "stable" {
	if (config.mode === "debug") return "dev";
	return config.app.version.includes("-") ? "canary" : "stable";
}

export interface AndroidProject {
	projectDir: string;
	assetsDir: string;
	manifestPath: string;
	packageId: string;
	startHtml: string;
	artifactName: string;
	/** Present when `build.android.bun` is configured and the core was built. */
	nativeCore?: AndroidNativeCoreArtifact;
}

export function androidBuildRoot(config: ResolvedMobileConfig, buildFolder = "build"): string {
	return resolve(config.root, buildFolder, "mobile");
}

export interface BundledBunMainProcess {
	/** Asset path inside the APK. */
	entry: string;
	/** ABI of the packaged Bun runtime and native core. */
	abi: string;
	/** Runtime label recorded in build metadata. */
	version: string;
	/** Import specifiers that were remapped while bundling. */
	aliases: string[];
}

/**
 * Bundles the app's main process for the Bun runtime that ships inside the APK.
 *
 * The bundle targets `bun` and runs on the device, so it uses the same module
 * graph as the desktop `build.bun.entrypoint`. `electrobun/main` is aliased to
 * the Android backend because the desktop binding needs `bun:ffi` and
 * `libNativeWrapper`, neither of which exists on Android.
 *
 * Exported for `android dev`, which rebundles the same entrypoint and serves it
 * to the running host so Bun can restart without rebuilding the APK.
 */
export async function bundleBunMainProcess(input: {
	config: ResolvedMobileConfig;
	bun: NonNullable<NonNullable<ResolvedMobileConfig["android"]>["bun"]>;
	outDir: string;
}): Promise<BundledBunMainProcess> {
	const { config, bun } = input;
	const runtimeDir = join(import.meta.dir, "..", "runtime");
	const aliases: Record<string, string> = {
		"electrobun/main": join(runtimeDir, "android-main.ts"),
	};
	for (const [specifier, target] of Object.entries(bun.aliases)) {
		aliases[specifier] = isAbsolute(target)
			? target
			: target.startsWith(".")
				? resolve(config.root, target)
				: target;
	}

	mkdirSync(input.outDir, { recursive: true });
	let result: Awaited<ReturnType<typeof Bun.build>>;
	try {
		result = await Bun.build({
			entrypoints: [bun.entrypoint],
			outdir: input.outDir,
			target: "bun",
			format: "esm",
			splitting: false,
			naming: "main.js",
			...bun.bundler,
			plugins: [aliasPlugin(aliases)],
		});
	} catch (error) {
		throw new MobileBuildError(
			"build-failed",
			"Failed to bundle the Android Bun main process.",
			describeBunBuildError(error),
		);
	}
	if (!result.success) {
		const details = describeBunBuildMessages(result.logs);
		throw new MobileBuildError(
			"build-failed",
			"Failed to bundle the Android Bun main process.",
			details.length > 0 ? details : ["Bun produced no diagnostics."],
		);
	}

	return {
		entry: "assets/bun/main.js",
		abi: bun.abi,
		version: bun.label,
		aliases: Object.keys(aliases),
	};
}


/**
 * Generates a standalone Android Gradle project under `<build>/mobile/android`.
 * The bundled-toolchain builder consumes the same sources, so a generated
 * project can be opened in Android Studio without regenerating anything.
 */
export async function generateAndroidProject(
	config: ResolvedMobileConfig,
	options: {
		buildFolder?: string;
		/** Injectable toolchain runner (tests, verbose builds). */
		runner?: import("../exec.js").CommandRunner;
		/** Android SDK root used to discover the NDK. */
		sdkRoot?: string;
		/** Explicit Zig executable. */
		zig?: string;
		/** Explicit NDK root. */
		ndk?: string;
	} = {},
): Promise<AndroidProject> {
	const android = config.android;
	if (!android) {
		throw new MobileBuildError("invalid-config", "Android configuration was not resolved");
	}

	const mobileRoot = androidBuildRoot(config, options.buildFolder ?? "build");
	const projectDir = join(mobileRoot, "android");
	const appDir = join(projectDir, "app");
	const mainDir = join(appDir, "src", "main");
	const assetsDir = join(mobileRoot, "web");

	await buildMobileAssets({ config, outDir: assetsDir });

	const packagePath = android.packageId.split(".").join("/");
	const kotlinDir = join(mainDir, "kotlin", ...packagePath.split("/"));
	mkdirSync(kotlinDir, { recursive: true });
	mkdirSync(join(mainDir, "res", "values"), { recursive: true });
	mkdirSync(join(mainDir, "res", "drawable"), { recursive: true });
	mkdirSync(join(mainDir, "res", "xml"), { recursive: true });
	mkdirSync(join(projectDir, "gradle", "wrapper"), { recursive: true });

	// Frontend payload
	cpSync(assetsDir, join(mainDir, "assets", "www"), { recursive: true });

	// Electrobun main process on the real Bun runtime, plus the runtime itself.
	const bunDir = join(mainDir, "assets", "bun");
	const jniLibsDir = join(mainDir, "jniLibs");
	let bunInfo: { entry: string; version: string; aliases: string[] } | undefined;
	let nativeCore: AndroidNativeCoreArtifact | undefined;
	if (android.bun) {
		bunInfo = await bundleBunMainProcess({
			config,
			bun: android.bun,
			outDir: bunDir,
		});
		/**
		 * Android only executes binaries from the app's native library folder, so
		 * the Bun runtime is packaged as lib/<abi>/libbun.so and started from
		 * applicationInfo.nativeLibraryDir. The ABI comes from the ELF header of
		 * the checked Bun binary; the native core is compiled for the same ABI.
		 */
		const bunAbi = android.bun.abi;
		mkdirSync(join(jniLibsDir, bunAbi), { recursive: true });
		cpSync(android.bun.binary, join(jniLibsDir, bunAbi, "libbun.so"));

		// Same Zig sources as desktop, compiled for Android with the NDK sysroot.
		nativeCore = buildAndroidNativeCore({
			buildRoot: join(mobileRoot, "native-core"),
			abi: bunAbi,
			minSdk: android.minSdk,
			...(options.runner ? { runner: options.runner } : {}),
			...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
			...(options.zig ? { zig: options.zig } : {}),
			...(options.ndk ? { ndk: options.ndk } : {}),
		});
		stageNativeCoreLibrary(nativeCore, jniLibsDir);
	}

	// Icon (configured PNG or the bundled default). Android scales one drawable.
	const iconSource = android.icon ? iconAbsolutePath(config.root, android.icon) : DEFAULT_ICON;
	cpSync(iconSource, join(mainDir, "res", "drawable", "app_icon.png"));

	// Optional splash image, shown over the webview until the first page loads.
	// The drawable always exists so the generated Kotlin compiles; HAS_SPLASH
	// decides whether it is displayed.
	cpSync(
		android.splash
			? iconAbsolutePath(config.root, android.splash, "splash")
			: iconSource,
		join(mainDir, "res", "drawable", "splash.png"),
	);

	writeFileSync(join(mainDir, "AndroidManifest.xml"), renderManifest(config));
	writeFileSync(join(mainDir, "res", "values", "strings.xml"), renderStrings(config));
	writeFileSync(join(mainDir, "res", "values", "styles.xml"), renderStyles());
	writeFileSync(
		join(mainDir, "res", "xml", "network_security_config.xml"),
		renderNetworkSecurityConfig(),
	);
	writeFileSync(join(kotlinDir, "ElectrobunActivity.kt"), renderActivity(config));
	writeFileSync(join(kotlinDir, "ElectrobunHost.kt"), renderHost(config));
	writeFileSync(join(kotlinDir, "ElectrobunBridge.kt"), renderBridge(config));
	// Always generated: the Activity names the type even in web-only projects
	// (`HAS_BUN` is false there, so it is never started). Omitting the file made
	// kotlinc fail on every project without `build.android.bun`.
	writeFileSync(join(kotlinDir, "BunRuntime.kt"), renderBunRuntime(config));
	writeFileSync(join(kotlinDir, "ElectrobunFileProvider.kt"), renderFileProvider(config));
	writeFileSync(join(kotlinDir, "ElectrobunPlugins.kt"), renderAndroidPlugins(android));
	writeFileSync(join(kotlinDir, "ElectrobunSafPlugin.kt"), renderSafPlugin(android.packageId));
	writeFileSync(join(kotlinDir, "ElectrobunUpdaterPlugin.kt"), renderUpdaterPlugin(android.packageId));
	writeFileSync(join(kotlinDir, "ElectrobunRuntimeLifecycle.kt"), renderRuntimeLifecycle(android.packageId));
	for (const [id, plugin] of Object.entries(android.plugins ?? {})) {
		for (const [index, source] of plugin.sources.entries()) {
			const folder = join(mainDir, "kotlin", "plugins", id, String(index));
			mkdirSync(folder, { recursive: true });
			cpSync(source, join(folder, basename(source)));
		}
	}

	writeFileSync(join(projectDir, "settings.gradle.kts"), renderSettingsGradle(config));
	writeFileSync(join(projectDir, "build.gradle.kts"), renderRootGradle());
	writeFileSync(join(projectDir, "gradle.properties"), renderGradleProperties());
	writeFileSync(join(appDir, "build.gradle.kts"), renderAppGradle(config));
	writeFileSync(
		join(projectDir, "gradle", "wrapper", "gradle-wrapper.properties"),
		renderGradleWrapper(),
	);
	writeFileSync(join(projectDir, ".gitignore"), "build/\n.gradle/\nlocal.properties\n");
	writeFileSync(
		join(projectDir, "electrobun-mobile.json"),
		`${JSON.stringify(
			{
				generatedBy: "electrobun mobile",
				platform: "android",
				packageId: android.packageId,
				versionCode: android.versionCode,
				versionName: android.versionName,
				startHtml: config.startHtml,
				minSdk: android.minSdk,
				targetSdk: android.targetSdk,
				abis: android.abis,
				permissions: android.permissions,
				orientation: android.orientation,
				...(bunInfo ? { bun: bunInfo } : {}),
				...(nativeCore ? { nativeCore: nativeCoreMetadata(nativeCore) } : {}),
			},
			null,
			2,
		)}\n`,
	);

	const artifactName = `${sanitizeArtifactName(config.app.name)}-${config.app.version}-${config.mode}`;
	return {
		projectDir,
		assetsDir,
		manifestPath: join(mainDir, "AndroidManifest.xml"),
		packageId: android.packageId,
		startHtml: config.startHtml,
		artifactName,
		...(nativeCore ? { nativeCore } : {}),
	};
}

function renderManifest(config: ResolvedMobileConfig): string {
	const android = config.android!;
	const permissions = new Set(android.permissions);
	permissions.add("android.permission.INTERNET");
	permissions.add("android.permission.ACCESS_NETWORK_STATE");
	permissions.add("android.permission.VIBRATE");
	permissions.add("android.permission.POST_NOTIFICATIONS");
	permissions.add("android.permission.REQUEST_INSTALL_PACKAGES");
	permissions.add("android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION");
	const permissionLines = [...permissions]
		.sort()
		.map((permission) => `    <uses-permission android:name="${permission}" />`)
		.join("\n");
	const screenOrientation =
		android.orientation === "portrait"
			? '\n            android:screenOrientation="portrait"'
			: android.orientation === "landscape"
				? '\n            android:screenOrientation="landscape"'
				: "";
	const deepLinkFilters = (android.urlSchemes ?? []).map(scheme => `
            <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="${escapeXml(scheme)}" />
            </intent-filter>`).join("");
	return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${android.packageId}">

${permissionLines}

    <uses-sdk android:minSdkVersion="${android.minSdk}" android:targetSdkVersion="${android.targetSdk}" />

    <application
        android:label="@string/app_name"
        android:icon="@drawable/app_icon"
        android:theme="@style/AppTheme"
        android:networkSecurityConfig="@xml/network_security_config"
        android:hardwareAccelerated="true"
        android:allowBackup="true"
        android:extractNativeLibs="true"
        android:usesCleartextTraffic="false">
        <activity
            android:name=".ElectrobunActivity"
            android:exported="true"
            android:launchMode="singleTask"
            android:windowSoftInputMode="adjustResize"
            android:configChanges="orientation|screenSize|screenLayout|keyboardHidden|uiMode|density|smallestScreenSize"${screenOrientation}>
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>${deepLinkFilters}
        </activity>
        <provider
            android:name=".ElectrobunFileProvider"
            android:authorities="${android.packageId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true" />
        <receiver
            android:name=".ElectrobunPackageInstallReceiver"
            android:exported="false" />
    </application>
</manifest>
`;
}

function renderStrings(config: ResolvedMobileConfig): string {
	const label = escapeXml(config.android!.displayName);
	return `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${label}</string>
</resources>
`;
}

function renderStyles(): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="AppTheme" parent="@android:style/Theme.DeviceDefault.NoActionBar">
        <item name="android:windowBackground">#101016</item>
        <item name="android:statusBarColor">@android:color/transparent</item>
        <item name="android:navigationBarColor">@android:color/transparent</item>
    </style>
</resources>
`;
}

/**
 * Android blocks cleartext traffic by default. `android dev` serves the
 * renderer from a loopback server through `adb reverse`, so exactly localhost
 * is exempted; every other host still has to use HTTPS. The dev intent extras
 * are ignored by release builds (they require a debuggable app), so this does
 * not turn a production app into a cleartext client.
 */
function renderNetworkSecurityConfig(): string {
	return `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">localhost</domain>
    </domain-config>
</network-security-config>
`;
}

function renderSettingsGradle(config: ResolvedMobileConfig): string {
	const name = sanitizeArtifactName(config.app.name);
	return `pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "${name}"
include(":app")
`;
}

function renderRootGradle(): string {
	return `plugins {
    id("com.android.application") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.0.21" apply false
}
`;
}

function renderGradleProperties(): string {
	return `org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
android.useAndroidX=false
kotlin.code.style=official
`;
}

function renderGradleWrapper(): string {
	return `distributionBase=GRADLE_USER_HOME
distributionPath=wrapper/dists
distributionUrl=https\\://services.gradle.org/distributions/gradle-8.11.1-bin.zip
networkTimeout=10000
validateDistributionUrl=true
zipStoreBase=GRADLE_USER_HOME
zipStorePath=wrapper/dists
`;
}

function renderAppGradle(config: ResolvedMobileConfig): string {
	const android = config.android!;
	const env = process.env;
	const configuredKeystore =
		android.signing?.keystore ?? env["ELECTROBUN_ANDROID_KEYSTORE"];
	const configuredAlias =
		android.signing?.keyAlias ?? env["ELECTROBUN_ANDROID_KEY_ALIAS"];
	const signingKeystore = configuredKeystore
		? isAbsolute(configuredKeystore)
			? configuredKeystore
			: resolve(config.root, configuredKeystore)
		: undefined;
	const signing =
		signingKeystore && configuredAlias
			? `
    signingConfigs {
        create("release") {
            storeFile = file("${escapeGradleString(signingKeystore.replace(/\\/g, "/"))}")
            keyAlias = "${escapeGradleString(configuredAlias)}"
            // Passwords come from the environment; the project never stores them.
            storePassword = System.getenv("ELECTROBUN_ANDROID_STORE_PASSWORD") ?: ""
            keyPassword = (System.getenv("ELECTROBUN_ANDROID_KEY_PASSWORD")
                ?: System.getenv("ELECTROBUN_ANDROID_STORE_PASSWORD")) ?: ""
        }
    }
`
			: "";
	const releaseSigning =
		signingKeystore && configuredAlias
			? 'signingConfig = signingConfigs.getByName("release")'
			: "// No release signing configured; release artifacts stay unsigned.";
	return `plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "${android.packageId}"
    compileSdk = ${Math.max(android.targetSdk, ANDROID_MIN_COMPILE_SDK)}
${signing}
    defaultConfig {
        applicationId = "${android.packageId}"
        minSdk = ${android.minSdk}
        targetSdk = ${android.targetSdk}
        versionCode = ${android.versionCode}
        versionName = "${escapeGradleString(android.versionName)}"
        ndk {
            abiFilters += listOf(${android.abis.map((abi) => `"${abi}"`).join(", ")})
        }
    }

    sourceSets["main"].kotlin.srcDir("src/main/kotlin")
    sourceSets["main"].assets.srcDir("src/main/assets")
    sourceSets["main"].jniLibs.srcDir("src/main/jniLibs")

    packaging {
        jniLibs {
            // The Bun runtime is launched from the extracted library directory.
            useLegacyPackaging = true
        }
    }

    buildTypes {
        getByName("debug") {
            isDebuggable = true
        }
        getByName("release") {
            isMinifyEnabled = false
            ${releaseSigning}
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    // The generated host uses framework APIs only; no AndroidX dependency is required.
}
`;
}

/**
 * Minimal FileProvider generated for every Android app.
 *
 * Android 7+ refuses `file://` URIs across apps, so `Utils.openPath` and image
 * clipboard entries expose app-private files as `content://` URIs instead.
 * Only the app's own `files/` and `cache/` roots are served, read-only, with a
 * canonical-path check so `..` cannot escape them.
 */
function renderFileProvider(config: ResolvedMobileConfig): string {
	const android = config.android!;
	return `package ${android.packageId}

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import java.io.File
import java.io.FileNotFoundException

class ElectrobunFileProvider : ContentProvider() {
    companion object {
        fun authority(context: Context): String = context.packageName + ".fileprovider"

        fun uriForFile(context: Context, file: File): Uri {
            val canonical = file.canonicalFile
            val cacheRoot = context.cacheDir.canonicalFile
            val filesRoot = context.filesDir.canonicalFile
            val root: File
            val prefix: String
            if (canonical.path.startsWith(cacheRoot.path + File.separator)) {
                root = cacheRoot
                prefix = "cache"
            } else if (canonical.path.startsWith(filesRoot.path + File.separator)) {
                root = filesRoot
                prefix = "files"
            } else {
                throw IllegalArgumentException("The file is outside the app-private directories")
            }
            val relative = canonical.path.substring(root.path.length + 1)
            val builder = Uri.Builder().scheme("content").authority(authority(context)).appendPath(prefix)
            for (segment in relative.split(File.separator)) {
                if (segment.isNotEmpty()) builder.appendPath(segment)
            }
            return builder.build()
        }
    }

    override fun onCreate(): Boolean = true

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw FileNotFoundException("ElectrobunFileProvider is read-only")
        val file = resolve(uri) ?: throw FileNotFoundException("No file for " + uri.toString())
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor {
        val columns = (projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE))
            .map { it }
            .toTypedArray()
        val cursor = MatrixCursor(columns)
        val file = resolve(uri)
        if (file != null && file.isFile) {
            val row = arrayOfNulls<Any>(columns.size)
            for (index in columns.indices) {
                val column = columns[index]
                row[index] = when {
                    column == OpenableColumns.DISPLAY_NAME -> file.name
                    column == OpenableColumns.SIZE -> file.length()
                    else -> null
                }
            }
            cursor.addRow(row)
        }
        return cursor
    }

    override fun getType(uri: Uri): String {
        val file = resolve(uri) ?: return "application/octet-stream"
        val extension = file.name.substringAfterLast('.', "").lowercase()
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
            ?: "application/octet-stream"
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = null

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int = 0

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

    private fun resolve(uri: Uri): File? {
        val appContext = context ?: return null
        val segments = uri.pathSegments
        if (segments.size < 2) return null
        val root = when (segments[0]) {
            "files" -> appContext.filesDir
            "cache" -> appContext.cacheDir
            else -> return null
        }
        var file = root
        for (index in 1 until segments.size) {
            val segment = segments[index]
            if (segment.isEmpty() || segment == "." || segment == "..") return null
            file = File(file, segment)
        }
        val canonical = runCatching { file.canonicalFile }.getOrNull() ?: return null
        val rootCanonical = runCatching { root.canonicalFile }.getOrNull() ?: return null
        return if (canonical.path.startsWith(rootCanonical.path + File.separator)) canonical else null
    }
}
`;
}

function renderHost(config: ResolvedMobileConfig): string {
	const android = config.android!;
	return `package ${android.packageId}

import android.app.Activity
import android.app.AlertDialog
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.WebView
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Android platform layer for the Electrobun host bridge.
 *
 * The Bun main process keeps the SDK's public API (BrowserWindow, BrowserView,
 * RPC, events, Utils). This class answers the platform operations those classes
 * would otherwise ask the desktop native wrapper to perform. Window and webview
 * work maps onto the Activity and its single system WebView.
 */
class ElectrobunHost(
    private val activity: ElectrobunActivity,
    private var webView: WebView,
    private val send: (JSONObject) -> Unit,
) {
    companion object {
        const val TAG = "ElectrobunHost"
        const val PICK_FILE_REQUEST = 4601
        private const val CHANNEL_ID = "electrobun.default"
    }

    @Volatile var windowId = 1
    @Volatile var webviewId = 1
    @Volatile private var pageZoom = 1.0
    private var navigationRules: JSONArray? = null
    private var pendingPickRequest = -1
    private var keepAwake = false
    private var exitOnLastWindowClosed = false
    private val main = Handler(Looper.getMainLooper())
    private val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    private val clipboardListener = ClipboardManager.OnPrimaryClipChangedListener { emitClipboard() }

    init {
        clipboard.addPrimaryClipChangedListener(clipboardListener)
    }

    fun attachWebView(view: WebView) {
        webView = view
    }

    fun destroy() {
        runCatching { clipboard.removePrimaryClipChangedListener(clipboardListener) }
    }

    fun idsJson(): String =
        JSONObject().put("webviewId", webviewId).put("windowId", windowId).toString()

    fun forwardRenderer(channel: String, payload: Any?) {
        val envelope = when (channel) {
            "__electrobun.rpc" -> "rpc"
            "__electrobun.event" -> "event"
            "__electrobun.internal" -> "internal"
            else -> return
        }
        send(
            JSONObject()
                .put("type", "renderer")
                .put("webviewId", webviewId)
                .put("envelope", envelope)
                .put("message", payload ?: ""),
        )
    }

    fun handle(requestId: Int, method: String, params: JSONObject) {
        try {
            when (method) {
                "createWindow" -> {
                    windowId = params.optInt("windowId", windowId)
                    val title = params.optString("title", "")
                    activity.runOnUiThread { activity.title = title }
                    respond(requestId, true)
                    emitDisplay()
                }
                "setTitle" -> {
                    val title = params.optString("title", "")
                    activity.runOnUiThread { activity.title = title }
                    respond(requestId, true)
                }
                "createWebview" -> {
                    val rules = parseNavigationRules(params.opt("navigationRules"))
                    webviewId = params.optInt("webviewId", webviewId)
                    windowId = params.optInt("windowId", windowId)
                    navigationRules = rules
                    respond(requestId, webviewId)
                    val url = params.optString("url", "")
                    val html = params.optString("html", "")
                    main.post {
                        if (html.isNotEmpty()) activity.hostLoadHtml(html)
                        else if (url.isNotEmpty()) activity.hostLoadUrl(url, initial = true)
                    }
                }
                "loadURLInWebView" -> {
                    activity.hostLoadUrl(params.optString("url", ""))
                    respond(requestId, true)
                }
                "loadHTMLInWebView", "setWebviewHTMLContent" -> {
                    activity.hostLoadHtml(params.optString("html", ""))
                    respond(requestId, true)
                }
                "evaluateJavascriptWithNoCompletion" -> {
                    activity.hostEvaluate(params.optString("js", ""))
                    respond(requestId, true)
                }
                "webviewDeliverRpc" -> {
                    activity.hostDeliverRpc(params.optString("messageJson", ""))
                    respond(requestId, true)
                }
                "resizeWebview" -> respond(requestId, false)
                "webviewCanGoBack" -> respond(requestId, activity.hostCanGoBack())
                "webviewCanGoForward" -> respond(requestId, activity.hostCanGoForward())
                "webviewGoBack" -> {
                    activity.runOnUiThread { if (webView.canGoBack()) webView.goBack() }
                    respond(requestId, true)
                }
                "webviewGoForward" -> {
                    activity.runOnUiThread { if (webView.canGoForward()) webView.goForward() }
                    respond(requestId, true)
                }
                "webviewReload" -> {
                    activity.runOnUiThread { webView.reload() }
                    respond(requestId, true)
                }
                "webviewRemove" -> {
                    activity.runOnUiThread { webView.loadUrl("about:blank") }
                    respond(requestId, true)
                }
                "webviewSetHidden" -> {
                    val hidden = params.optBoolean("hidden", false)
                    activity.runOnUiThread { webView.visibility = if (hidden) View.GONE else View.VISIBLE }
                    respond(requestId, true)
                }
                "webviewSetTransparent" -> {
                    val transparent = params.optBoolean("transparent", false)
                    activity.runOnUiThread {
                        webView.setBackgroundColor(if (transparent) 0 else 0xFF101016.toInt())
                    }
                    respond(requestId, true)
                }
                "webviewSetPassthrough" -> respond(requestId, false)
                "webviewSetSpellCheck" -> respond(requestId, false)
                "setWebviewNavigationRules" -> {
                    navigationRules = parseNavigationRules(params.opt("rulesJson") ?: params.opt("rules"))
                    respond(requestId, true)
                }
                "webviewFindInPage" -> {
                    val text = params.optString("searchText", "")
                    activity.runOnUiThread { webView.findAllAsync(text) }
                    respond(requestId, true)
                }
                "webviewStopFind" -> {
                    activity.runOnUiThread { webView.clearMatches() }
                    respond(requestId, true)
                }
                "webviewOpenDevTools", "webviewCloseDevTools", "webviewToggleDevTools" -> {
                    activity.runOnUiThread { WebView.setWebContentsDebuggingEnabled(true) }
                    respond(requestId, true)
                }
                "webviewSetPageZoom" -> {
                    val zoom = params.optDouble("zoomLevel", 1.0)
                    pageZoom = zoom
                    activity.runOnUiThread {
                        webView.settings.textZoom = (zoom * 100).toInt().coerceIn(25, 400)
                    }
                    respond(requestId, true)
                }
                "webviewGetPageZoom" -> respond(requestId, pageZoom)
                "configureWebviewRuntime", "setWebviewHostTransportEnabled",
                "setNextWebviewAllowedProtocols" -> respond(requestId, true)
                "clearWebviewHostTransport" -> respond(requestId, true)

                "showWindow" -> {
                    activity.runOnUiThread { webView.visibility = View.VISIBLE }
                    respond(requestId, true)
                }
                "hideWindow" -> {
                    activity.runOnUiThread { webView.visibility = View.GONE }
                    respond(requestId, true)
                }
                "activateWindow" -> respond(requestId, webView.requestFocus())
                "centerWindow", "minimizeWindow", "restoreWindow", "maximizeWindow",
                "unmaximizeWindow", "setWindowPosition", "setWindowSize", "setWindowFrame",
                "setWindowButtonPosition", "setWindowAlwaysOnTop",
                "setWindowVisibleOnAllWorkspaces" -> respond(requestId, false)
                "setWindowFullScreen" -> {
                    val fullScreen = params.optBoolean("fullScreen", false)
                    activity.runOnUiThread { activity.setHostFullScreen(fullScreen) }
                    respond(requestId, true)
                }
                "closeWindow", "requestWindowClose" -> {
                    emitWindowEvent("close")
                    activity.runOnUiThread { activity.finish() }
                    respond(requestId, true)
                }

                "openExternal" -> respond(requestId, activity.openExternalUrl(params.optString("url", "")))
                "openPath" -> respond(requestId, openPath(params.optString("path", "")))
                "moveToTrash", "showItemInFolder" -> respond(requestId, false)
                "openFileDialog" -> pickFile(requestId, params)
                "filesCopyToCache" -> copyUriToCache(requestId, params)
                "showMessageBox" -> showMessageBox(requestId, params)

                "clipboardReadText" -> respond(requestId, clipboardText())
                "clipboardWriteText" -> {
                    clipboard.setPrimaryClip(ClipData.newPlainText("Electrobun", params.optString("text", "")))
                    emitClipboard()
                    respond(requestId, true)
                }
                "clipboardClear" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        clipboard.clearPrimaryClip()
                    } else {
                        clipboard.setPrimaryClip(ClipData.newPlainText("", ""))
                    }
                    emitClipboard()
                    respond(requestId, true)
                }
                "clipboardAvailableFormats" -> respond(requestId, clipboardFormats())
                "clipboardReadImage" -> respond(requestId, clipboardImageBase64())
                "clipboardWriteImage" -> respond(
                    requestId,
                    clipboardWriteImage(params.optString("pngDataBase64", "")),
                )

                "showNotification", "postNotification" -> {
                    showNotification(params)
                    respond(requestId, params.optString("id", ""))
                }
                "setExitOnLastWindowClosed" -> {
                    exitOnLastWindowClosed = params.optBoolean("enabled", false)
                    respond(requestId, true)
                }
                "quitGracefully" -> {
                    activity.runOnUiThread { activity.finishAffinity() }
                    respond(requestId, true)
                }

                "getPrimaryDisplay" -> respond(requestId, displayJson())
                "getAllDisplays" -> respond(requestId, JSONArray().put(displayJson()))
                "getCursorScreenPoint" -> respond(requestId, JSONObject().put("x", 0).put("y", 0))
                "getLaunchUrls" -> respond(requestId, activity.launchUrls())

                "setApplicationMenu", "showContextMenu", "setDockMenu" -> respond(requestId, false)
                "showTray", "hideTray", "setTrayTitle", "setTrayImage", "setTrayMenu",
                "removeTray", "setDockBadge", "setDockProgress", "setDockIconVisible" ->
                    respond(requestId, false)
                "isDockIconVisible" -> respond(requestId, false)
                "getTrayBounds" -> respond(
                    requestId,
                    JSONObject().put("x", 0).put("y", 0).put("width", 0).put("height", 0),
                )

                "sessionGetCookies" -> {
                    val url = params.optString("url", webView.url ?: ("https://" + activity.packageName))
                    val cookie = CookieManager.getInstance().getCookie(url)
                    respond(requestId, cookiesJson(cookie))
                }
                "sessionSetCookie" -> respond(
                    requestId,
                    sessionSetCookie(params.optJSONObject("cookie") ?: JSONObject()),
                )
                "sessionRemoveCookie" -> respond(
                    requestId,
                    sessionRemoveCookie(
                        params.optString("url", ""),
                        params.optString("name", ""),
                        params.optJSONArray("cookies"),
                    ),
                )
                "sessionClearCookies" -> {
                    CookieManager.getInstance().removeAllCookies(null)
                    CookieManager.getInstance().flush()
                    respond(requestId, true)
                }
                "sessionClearStorageData" -> {
                    val types = params.optJSONArray("types")
                    val requested = if (types == null) setOf("all")
                        else (0 until types.length()).map { types.optString(it) }.toSet()
                    val all = requested.contains("all")
                    val manager = CookieManager.getInstance()
                    if (all || requested.contains("cookies")) {
                        manager.removeAllCookies(null)
                        manager.flush()
                    }
                    if (all || requested.any { it == "localStorage" || it == "sessionStorage" || it == "indexedDB" || it == "webSQL" }) {
                        activity.runOnUiThread {
                            android.webkit.WebStorage.getInstance().deleteAllData()
                        }
                    }
                    if (all || requested.contains("cache")) {
                        activity.runOnUiThread { webView.clearCache(true) }
                    }
                    respond(requestId, true)
                }

                else -> fail(requestId, "Android does not implement the host method: " + method)
            }
        } catch (error: Throwable) {
            Log.e(TAG, "Host method " + method + " failed", error)
            fail(requestId, error.message ?: error.toString())
        }
    }

    // --- Platform helpers ---------------------------------------------------

    private fun respond(requestId: Int, payload: Any?) {
        send(
            JSONObject()
                .put("type", "host-response")
                .put("requestId", requestId)
                .put("success", true)
                .put("payload", payload ?: JSONObject.NULL),
        )
    }

    private fun fail(requestId: Int, message: String) {
        send(
            JSONObject()
                .put("type", "host-response")
                .put("requestId", requestId)
                .put("success", false)
                .put("error", message),
        )
    }

    private fun clipboardText(): String {
        val clip = clipboard.primaryClip ?: return ""
        if (clip.itemCount == 0) return ""
        return clip.getItemAt(0).coerceToText(activity)?.toString() ?: ""
    }

    private fun clipboardFormats(): JSONArray {
        val formats = JSONArray()
        val clip = clipboard.primaryClip ?: return formats
        val description = clip.description ?: return formats
        if (description.hasMimeType("text/plain")) formats.put("text/plain")
        if (description.hasMimeType("text/html")) formats.put("text/html")
        if (description.hasMimeType("image/png") || description.hasMimeType("image/*")) {
            formats.put("image/png")
        }
        return formats
    }

    private fun clipboardImageBase64(): String? {
        val clip = clipboard.primaryClip ?: return null
        val description = clip.description ?: return null
        if (!description.hasMimeType("image/png") && !description.hasMimeType("image/*")) return null
        for (index in 0 until clip.itemCount) {
            val uri = clip.getItemAt(index).uri ?: continue
            val encoded = runCatching {
                activity.contentResolver.openInputStream(uri).use { input ->
                    if (input == null) null else Base64.encodeToString(input.readBytes(), Base64.NO_WRAP)
                }
            }.getOrNull()
            if (encoded != null) return encoded
        }
        return null
    }

    private fun clipboardWriteImage(encoded: String): Boolean {
        if (encoded.isEmpty()) return false
        return try {
            val bytes = Base64.decode(encoded, Base64.DEFAULT)
            if (bytes.isEmpty()) return false
            val directory = File(activity.cacheDir, "electrobun-clipboard").apply { mkdirs() }
            val file = File(directory, "clipboard-" + System.currentTimeMillis() + ".png")
            file.writeBytes(bytes)
            val uri = ElectrobunFileProvider.uriForFile(activity, file)
            val clip = ClipData.newUri(activity.contentResolver, "Electrobun", uri)
            clipboard.setPrimaryClip(clip)
            emitClipboard()
            true
        } catch (error: Throwable) {
            Log.w(TAG, "Could not write an image to the clipboard", error)
            false
        }
    }

    private fun emitClipboard() {
        val payload = JSONObject()
            .put("text", clipboardText())
            .put("formats", clipboardFormats())
        val image = clipboardImageBase64()
        if (image != null) payload.put("imageBase64", image)
        send(JSONObject().put("type", "event").put("name", "clipboard").put("payload", payload))
    }

    private fun displayJson(): JSONObject {
        val metrics = activity.resources.displayMetrics
        val scale = if (metrics.density > 0f) metrics.density.toDouble() else 1.0
        val width = metrics.widthPixels / scale
        val height = metrics.heightPixels / scale
        val bounds = JSONObject()
            .put("x", 0)
            .put("y", 0)
            .put("width", width)
            .put("height", height)
        return JSONObject()
            .put("id", 1)
            .put("bounds", bounds)
            .put("workArea", bounds)
            .put("scaleFactor", scale)
            .put("isPrimary", true)
    }

    private fun emitDisplay() {
        send(JSONObject().put("type", "event").put("name", "display").put("payload", displayJson()))
    }

    private fun viewportJson(): JSONObject {
        val metrics = activity.resources.displayMetrics
        val scale = if (metrics.density > 0f) metrics.density.toDouble() else 1.0
        return JSONObject()
            .put("x", 0)
            .put("y", 0)
            .put("width", (if (webView.width > 0) webView.width else metrics.widthPixels) / scale)
            .put("height", (if (webView.height > 0) webView.height else metrics.heightPixels) / scale)
    }

    private var lastViewport = ""

    /** Pushes the state the SDK reads synchronously once Bun is connected. */
    fun sendInitialState() {
        lastViewport = viewportJson().toString()
        emitDisplay()
        emitClipboard()
        emitWindowEvent("resize", viewportJson())
    }

    /** Called when the activity bounds or configuration change. */
    fun onViewportChanged() {
        val frame = viewportJson()
        val key = frame.toString()
        if (key == lastViewport) return
        lastViewport = key
        emitDisplay()
        emitWindowEvent("resize", frame)
    }

    fun emitAppEvent(name: String, payload: JSONObject) {
        send(JSONObject().put("type", "event").put("name", name).put("payload", payload))
    }

    fun emitWebviewEvent(eventName: String, detail: String) {
        val payload = JSONObject()
            .put("webviewId", webviewId)
            .put("eventName", eventName)
            .put("detail", detail)
        send(JSONObject().put("type", "event").put("name", "webview-event").put("payload", payload))
    }

    fun emitWindowEvent(eventName: String, data: JSONObject = JSONObject()) {
        val payload = JSONObject()
            .put("windowId", windowId)
            .put("eventName", eventName)
            .put("data", data)
        send(JSONObject().put("type", "event").put("name", "window-event").put("payload", payload))
    }

    fun emitNavigationState() {
        val payload = JSONObject()
            .put("webviewId", webviewId)
            .put("canGoBack", activity.hostCanGoBack())
            .put("canGoForward", activity.hostCanGoForward())
        send(JSONObject().put("type", "event").put("name", "webview-state").put("payload", payload))
    }

    private fun parseNavigationRules(value: Any?): JSONArray? {
        val rules = when (value) {
            null, JSONObject.NULL, "" -> return null
            is JSONArray -> value
            is String -> JSONArray(value)
            else -> throw IllegalArgumentException("Expected a JSON array of navigation rules")
        }
        for (index in 0 until rules.length()) {
            require(rules.get(index) is String) { "Navigation rules must be strings" }
        }
        return rules
    }

    private fun globMatches(pattern: String, text: String): Boolean {
        var patternIndex = 0
        var textIndex = 0
        var star = -1
        var retry = 0
        while (textIndex < text.length) {
            when {
                patternIndex < pattern.length && pattern[patternIndex] == '*' -> {
                    star = patternIndex++
                    retry = textIndex
                }
                patternIndex < pattern.length && pattern[patternIndex].equals(text[textIndex], ignoreCase = true) -> {
                    patternIndex++
                    textIndex++
                }
                star >= 0 -> {
                    patternIndex = star + 1
                    textIndex = ++retry
                }
                else -> return false
            }
        }
        while (patternIndex < pattern.length && pattern[patternIndex] == '*') patternIndex++
        return patternIndex == pattern.length
    }

    fun allowNavigation(url: String, logicalUrl: String): Boolean {
        var allowed = true
        navigationRules?.let { rules ->
            for (index in 0 until rules.length()) {
                val rule = rules.getString(index)
                val blocked = rule.startsWith("^")
                val pattern = if (blocked) rule.substring(1) else rule
                if (globMatches(pattern, url) || globMatches(pattern, logicalUrl)) allowed = !blocked
            }
        }
        emitWebviewEvent("will-navigate", JSONObject().put("url", logicalUrl).put("allowed", allowed).toString())
        return allowed
    }

    fun onPageStarted(url: String?) {
        emitWebviewEvent("load-started", url ?: "")
    }

    fun onPageCommitVisible(url: String?) {
        emitWebviewEvent("did-commit-navigation", JSONObject().put("url", url ?: "").toString())
        emitWebviewEvent("load-committed", url ?: "")
    }

    fun onPageFinished(url: String?) {
        emitWebviewEvent("did-navigate", JSONObject().put("url", url ?: "").toString())
        emitWebviewEvent("load-finished", url ?: "")
        emitNavigationState()
    }

    fun onRenderProcessGone() {
        emitWebviewEvent("crashed", "renderer process gone")
        main.post { activity.hostRecoverWebView() }
    }

    fun networkJson(): JSONObject {
        val manager = activity.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val active = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) manager.activeNetwork else null
        val capabilities = if (active != null) manager.getNetworkCapabilities(active) else null
        val connected = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        val type = when {
            capabilities == null -> "none"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }
        return JSONObject().put("connected", connected).put("type", type)
    }

    fun deviceJson(): JSONObject = JSONObject()
        .put("brand", Build.BRAND)
        .put("manufacturer", Build.MANUFACTURER)
        .put("model", Build.MODEL)
        .put("device", Build.DEVICE)
        .put("sdkInt", Build.VERSION.SDK_INT)
        .put("osVersion", Build.VERSION.RELEASE)
        .put("abis", JSONArray(Build.SUPPORTED_ABIS.toList()))
        .put("network", networkJson())

    private fun openPath(path: String): Boolean {
        if (path.isEmpty()) return false
        val uri = Uri.parse(path)
        if (uri.scheme == "content") return openContentUri(uri, null)
        val file = appPrivateFile(path) ?: return false
        val content = ElectrobunFileProvider.uriForFile(activity, file)
        val extension = file.name.substringAfterLast('.', "").lowercase()
        val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
        return openContentUri(content, mime)
    }

    private fun openContentUri(uri: Uri, mime: String?): Boolean {
        return try {
            val intent = Intent(Intent.ACTION_VIEW).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            if (mime == null) intent.setData(uri) else intent.setDataAndType(uri, mime)
            activity.startActivity(intent)
            true
        } catch (error: Exception) {
            Log.w(TAG, "Cannot open path", error)
            false
        }
    }

    /** Resolves a local path only when it is a readable file inside app storage. */
    private fun appPrivateFile(raw: String): File? {
        val path = if (raw.startsWith("file://")) Uri.parse(raw).path ?: return null else raw
        val file = File(path)
        if (!file.isFile || !file.canRead()) return null
        val canonical = runCatching { file.canonicalFile }.getOrNull() ?: return null
        val roots = listOf(activity.filesDir, activity.cacheDir)
            .mapNotNull { runCatching { it.canonicalFile }.getOrNull() }
        val inside = roots.any { root ->
            canonical.path == root.path || canonical.path.startsWith(root.path + File.separator)
        }
        return if (inside) canonical else null
    }

    private fun pickFile(requestId: Int, params: JSONObject) {
        if (pendingPickRequest >= 0) {
            fail(requestId, "A document picker is already open")
            return
        }
        val multiple = params.optBoolean("allowsMultipleSelection", false)
        val directory = params.optBoolean("canChooseDirectory", false)
        if (!directory && !params.optBoolean("canChooseFiles", true)) {
            respond(requestId, "[]")
            return
        }
        val intent = if (directory) {
            Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        } else {
            Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                val extensions = params.optString("allowedFileTypes", "*").split(',')
                    .map { it.trim().removePrefix("*.").removePrefix(".").lowercase(java.util.Locale.ROOT) }
                    .filter { it.isNotEmpty() }
                val mimeTypes = extensions.map {
                    if (it.contains('/')) it else MimeTypeMap.getSingleton().getMimeTypeFromExtension(it)
                }
                val mapped = mimeTypes.filterNotNull().distinct()
                type = if (mapped.size == 1 && mimeTypes.none { it == null }) mapped[0] else "*/*"
                if (mapped.size > 1 && mimeTypes.none { it == null }) {
                    putExtra(Intent.EXTRA_MIME_TYPES, mapped.toTypedArray())
                }
                if (multiple) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
        }
        val initialUri = Uri.parse(params.optString("startingFolder", ""))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && initialUri.scheme == "content") {
            intent.putExtra(android.provider.DocumentsContract.EXTRA_INITIAL_URI, initialUri)
        }
        pendingPickRequest = requestId
        try {
            activity.startActivityForResult(intent, PICK_FILE_REQUEST)
        } catch (error: Throwable) {
            pendingPickRequest = -1
            throw error
        }
    }

    fun handleActivityResult(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != PICK_FILE_REQUEST) return false
        val requestId = pendingPickRequest
        pendingPickRequest = -1
        if (requestId < 0) return true
        if (resultCode != Activity.RESULT_OK) {
            respond(requestId, "[]")
            return true
        }
        val uris = JSONArray()
        val clip = data?.clipData
        if (clip != null) {
            for (index in 0 until clip.itemCount) uris.put(clip.getItemAt(index).uri.toString())
        } else {
            data?.data?.let { uris.put(it.toString()) }
        }
        // The SDK decodes the dialog result as a JSON string, exactly like the
        // desktop native dialog; an array payload would not decode.
        respond(requestId, uris.toString())
        return true
    }

    /**
     * Android hands Bun a content:// URI, which Bun's filesystem cannot open.
     * Copy it into the app cache and return the real path so Bun can read and
     * hash the user's file; the original is never modified.
     */
    private fun copyUriToCache(requestId: Int, params: JSONObject) {
        val uri = Uri.parse(params.optString("uri", ""))
        val resolver = activity.contentResolver
        Thread(
            {
                try {
                    var name = params.optString("name", "")
                    if (name.isEmpty()) {
                        runCatching {
                            resolver.query(uri, null, null, null, null)?.use { cursor ->
                                val index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                                if (index >= 0 && cursor.moveToFirst()) {
                                    name = cursor.getString(index) ?: ""
                                }
                            }
                        }
                    }
                    if (name.isEmpty()) name = uri.lastPathSegment ?: "picked.bin"
                    val safe = name.replace(Regex("[^A-Za-z0-9._-]"), "_")
                    val directory = File(activity.cacheDir, "electrobun-picked").apply { mkdirs() }
                    val target = File.createTempFile("pick-", "-" + safe.takeLast(200), directory)
                    try {
                        resolver.openInputStream(uri).use { input ->
                            if (input == null) throw IllegalStateException("content resolver returned no stream")
                            target.outputStream().use { output -> input.copyTo(output) }
                        }
                    } catch (error: Throwable) {
                        target.delete()
                        throw error
                    }
                    respond(
                        requestId,
                        JSONObject()
                            .put("path", target.absolutePath)
                            .put("name", name)
                            .put("size", target.length())
                            .put("uri", uri.toString()),
                    )
                } catch (error: Throwable) {
                    fail(
                        requestId,
                        "Cannot read the selected file: " + (error.message ?: error.toString()),
                    )
                }
            },
            "electrobun-file-copy",
        ).start()
    }

    private fun showMessageBox(requestId: Int, params: JSONObject) {
        val buttons = params.optJSONArray("buttons") ?: JSONArray().put("OK")
        val labels = Array(buttons.length()) { buttons.optString(it, "OK") }
        val message = listOf(
            params.optString("message", ""),
            params.optString("detail", ""),
        ).filter { it.isNotEmpty() }.joinToString("\\n\\n")
        main.post {
            try {
                AlertDialog.Builder(activity)
                    .setTitle(params.optString("title", ""))
                    .setMessage(message)
                    .setCancelable(true)
                    .setOnCancelListener { respond(requestId, params.optInt("cancelId", -1)) }
                    .setItems(labels) { _, which -> respond(requestId, which) }
                    .show()
            } catch (error: Throwable) {
                fail(requestId, error.message ?: "Could not show message box")
            }
        }
    }

    private fun showNotification(params: JSONObject) {
        val manager = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !manager.areNotificationsEnabled()) {
            throw IllegalStateException("Notifications are disabled for this app")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                manager.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, "Electrobun", NotificationManager.IMPORTANCE_DEFAULT),
                )
            }
            if (manager.getNotificationChannel(CHANNEL_ID)?.importance == NotificationManager.IMPORTANCE_NONE) {
                throw IllegalStateException("The Electrobun notification channel is disabled")
            }
        }
        val notificationId = params.optString("id", "electrobun")
        val launch = Intent(activity, ElectrobunActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            action = activity.packageName + ".notification." + notificationId
            putExtra("electrobun.notification.id", notificationId)
            val data = params.opt("data")
            if (data != null) {
                putExtra("electrobun.notification.data", if (data is String) JSONObject.quote(data) else data.toString())
            }
        }
        val pending = PendingIntent.getActivity(
            activity,
            notificationId.hashCode(),
            launch,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(activity, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(activity)
        }
        builder
            .setContentTitle(params.optString("title", ""))
            .setContentText(params.optString("body", ""))
            .setSmallIcon(activity.applicationInfo.icon)
            .setAutoCancel(true)
            .setContentIntent(pending)
        manager.notify(notificationId, 0, builder.build())
    }

    private fun sessionSetCookie(cookie: JSONObject): Boolean {
        val name = cookie.optString("name", "")
        if (name.isEmpty()) return false
        val secure = cookie.optBoolean("secure", false)
        val domain = cookie.optString("domain", "").trimStart('.')
            .ifEmpty { webView.url?.let { Uri.parse(it).host } ?: activity.packageName }
        val path = cookie.optString("path", "/").ifEmpty { "/" }
        val builder = StringBuilder()
            .append(name)
            .append('=')
            .append(cookie.optString("value", ""))
            .append("; Domain=")
            .append(domain)
            .append("; Path=")
            .append(path)
        if (secure) builder.append("; Secure")
        if (cookie.optBoolean("httpOnly", false)) builder.append("; HttpOnly")
        val sameSite = when (cookie.optString("sameSite", "").lowercase()) {
            "no_restriction" -> "None"
            "strict" -> "Strict"
            "lax" -> "Lax"
            else -> ""
        }
        if (sameSite.isNotEmpty()) {
            if (sameSite == "None" && !secure) builder.append("; Secure")
            builder.append("; SameSite=").append(sameSite)
        }
        val expiration = cookie.optDouble("expirationDate", 0.0)
        if (expiration > 0.0) {
            val remaining = (expiration - System.currentTimeMillis() / 1000.0).toLong().coerceAtLeast(0)
            builder.append("; Max-Age=").append(remaining)
        }
        val manager = CookieManager.getInstance()
        manager.setCookie((if (secure) "https" else "http") + "://" + domain + path, builder.toString())
        manager.flush()
        return true
    }

    private fun sessionRemoveCookie(url: String, name: String, cookies: JSONArray?): Boolean {
        if (name.isEmpty()) return false
        val manager = CookieManager.getInstance()
        if (cookies != null && cookies.length() > 0) {
            val urlHost = Uri.parse(url.ifEmpty { webView.url ?: "" }).host ?: activity.packageName
            for (index in 0 until cookies.length()) {
                val cookie = cookies.optJSONObject(index) ?: continue
                val domain = cookie.optString("domain", "").trimStart('.').ifEmpty { urlHost }
                val path = cookie.optString("path", "/").ifEmpty { "/" }
                val secure = cookie.optBoolean("secure", false) ||
                    cookie.optString("sameSite", "") == "no_restriction"
                val target = (if (secure) "https" else "http") + "://" + domain + path
                val flags = if (secure) "; Secure" else ""
                manager.setCookie(target, name + "=; Max-Age=0; Domain=" + domain + "; Path=" + path + flags)
            }
            manager.flush()
            return true
        }
        val targets = LinkedHashSet<String>()
        val raw = url.ifEmpty { webView.url ?: "" }
        if (raw.isNotEmpty()) {
            val uri = Uri.parse(raw)
            val scheme = uri.scheme ?: "https"
            val host = uri.host ?: activity.packageName
            targets.add(scheme + "://" + host + (uri.path ?: "/"))
            targets.add(scheme + "://" + host + "/")
            val parts = host.split(".")
            for (index in 1 until parts.size) {
                targets.add(scheme + "://" + parts.drop(index).joinToString(".") + "/")
            }
        }
        if (targets.isEmpty()) return false
        for (target in targets) {
            manager.setCookie(target, name + "=; Max-Age=0; Path=/")
        }
        manager.flush()
        return true
    }

    private fun cookiesJson(raw: String?): JSONArray {
        val cookies = JSONArray()
        if (raw.isNullOrBlank()) return cookies
        for (part in raw.split(";")) {
            val index = part.indexOf('=')
            if (index <= 0) continue
            cookies.put(
                JSONObject()
                    .put("name", part.substring(0, index).trim())
                    .put("value", part.substring(index + 1).trim()),
            )
        }
        return cookies
    }

    /**
     * Android cannot expose arbitrary app-private files as downloads; a
     * notification payload can still carry text and an id for click routing.
     */
    fun notifyPayload(params: JSONObject): JSONObject {
        val payload = JSONObject()
            .put("id", params.optString("id", ""))
            .put("title", params.optString("title", ""))
        val data = params.opt("data")
        if (data != null && data != JSONObject.NULL) payload.put("data", data)
        return payload
    }
}
`;
}

function renderActivity(config: ResolvedMobileConfig): string {
	const android = config.android!;
	const startPath = config.startHtml.replace(/\\/g, "/");
	return `package ${android.packageId}

import android.app.Activity
import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebResourceError
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import org.json.JSONObject
import org.json.JSONTokener
import java.io.ByteArrayInputStream

/**
 * Minimal native host generated by \`electrobun mobile\`.
 *
 * It loads the bundled Electrobun view inside the system WebView and exposes
 * the documented JavaScript bridge. When \`build.android.bun\` is configured it
 * also starts the app's main process on the bundled Bun runtime.
 *
 * Debug builds additionally accept development intent extras:
 * - \`electrobun.devUrl\` loads the renderer from that origin.
 * - \`electrobun.devCommand=reload|restart-bun\` reloads the WebView or restarts
 *   the Bun main process without reinstalling the APK.
 */
class ElectrobunActivity : Activity() {

    companion object {
        const val APP_HOST = "appassets.local"
        const val APP_ORIGIN = "https://appassets.local/"
        const val START_PATH = "${startPath}"
        const val HAS_BUN = ${android.bun ? "true" : "false"}
        const val HAS_SPLASH = ${android.splash ? "true" : "false"}
        const val DEV_EXTRA_URL = "electrobun.devUrl"
        const val DEV_EXTRA_COMMAND = "electrobun.devCommand"
        private val LINK_SCHEMES = setOf<String>(${(android.urlSchemes ?? []).map(scheme => `"${escapeKotlin(scheme)}"`).join(", ")})
    }

    private lateinit var webView: WebView
    private lateinit var container: FrameLayout
    private lateinit var bridge: ElectrobunBridge
    private var host: ElectrobunHost? = null
    private lateinit var plugins: ElectrobunPlugins
    private lateinit var runtimeLifecycle: ElectrobunRuntimeLifecycle
    private val bunRuntime get() = runtimeLifecycle.runtime
    private val bunReady get() = runtimeLifecycle.ready
    private var loadsFromBun = false
    private var initialWindowUrl: String? = null
    private var pendingViewRestore: Bundle? = null
    private var keepAwake = false
    private var nextRequestCode = 4200
    private var splashView: ImageView? = null
    private var devOrigin: String? = null
    private val pendingNotificationPayloads = java.util.ArrayDeque<JSONObject>()
    private val pendingOpenUrls = java.util.ArrayDeque<JSONObject>()
    private var initialLink: String? = null
    private val permissionRequests = HashMap<Int, Pair<String, String>>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        runtimeLifecycle = ElectrobunRuntimeLifecycle(this, ::handleBunFrame)
        pendingViewRestore = savedInstanceState?.getBundle("electrobun.view")
        applyEdgeToEdge()

        webView = WebView(this)
        configureWebView()
        bridge = ElectrobunBridge(this, webView)
        webView.addJavascriptInterface(bridge, "__electrobunAndroid")
        host = ElectrobunHost(this, webView) { frame -> bunRuntime?.send(frame) }
        bridge.host = host
        plugins = ElectrobunPlugins(this)
        plugins.create(savedInstanceState, webView)

        container = FrameLayout(this)
        container.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        setContentView(container)
        container.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if (left != oldLeft || top != oldTop || right != oldRight || bottom != oldBottom) {
                host?.onViewportChanged()
            }
        }
        webView.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> host?.onViewportChanged() }

        if (HAS_SPLASH) showSplash()
        readDevExtras(intent)
        handleNotificationIntent(intent)
        initialLink = savedInstanceState?.getString("electrobun.initialLink")
        if (savedInstanceState == null) handleOpenUrl(intent, initial = true)

        if (HAS_BUN) {
            startBunRuntime()
        } else if (pendingViewRestore?.getBundle("state")?.let { webView.restoreState(it) } == null) {
            loadStartDocument()
        }
    }

    /**
     * Starts the app's Bun main process. The process tells the host which view
     * to load; a timeout keeps the app usable if it never does.
     */
    private fun startBunRuntime() {
        val devScript = devOrigin?.let { it.trimEnd('/') + "/__electrobun/bun/main.js" }
        runtimeLifecycle.start(devScript) {
            if (!loadsFromBun) {
                pendingViewRestore = null
                Log.w("ElectrobunBun", "No window from Bun; loading the start view")
                loadStartDocument()
            }
        }
    }

    /**
     * Restarts only the Bun main process. Installed debug builds download the
     * new \`main.js\` from the development server, so a main-process edit does
     * not need a new APK. The Activity and WebView stay alive.
     */
    private fun restartBunRuntime() {
        plugins.detachBun()
        loadsFromBun = false
        if (!HAS_BUN) {
            webView.reload()
            return
        }
        startBunRuntime()
    }

    private fun isDebuggable(): Boolean =
        (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    /**
     * Routes a notification tap into the app. On a cold start Bun may not be
     * connected yet, so the payload is queued and flushed when it says ready.
     */
    private fun handleNotificationIntent(intent: Intent?) {
        val id = intent?.getStringExtra("electrobun.notification.id") ?: return
        if (id.isEmpty()) return
        val payload = JSONObject()
            .put("id", id)
            .put("actionIdentifier", "default")
        val rawData = intent.getStringExtra("electrobun.notification.data")
        if (!rawData.isNullOrEmpty()) {
            runCatching { payload.put("data", JSONTokener(rawData).nextValue()) }
                .onFailure { Log.w("ElectrobunNotify", "Ignoring invalid notification data", it) }
        }
        intent.removeExtra("electrobun.notification.id")
        intent.removeExtra("electrobun.notification.data")
        if (!HAS_BUN) {
            bridge.emit("notification-clicked", payload)
            return
        }
        if (bunReady && bunRuntime?.available == true) {
            host?.emitAppEvent("notification-clicked", payload)
        } else {
            pendingNotificationPayloads.addLast(payload)
        }
    }

    fun launchUrls(): org.json.JSONArray = org.json.JSONArray().apply {
        initialLink?.let { put(it) }
    }

    private fun handleOpenUrl(intent: Intent?, initial: Boolean = false) {
        if (intent?.action != Intent.ACTION_VIEW) return
        val uri = intent.data ?: return
        if (uri.scheme !in LINK_SCHEMES) return
        val url = uri.toString()
        if (initial) initialLink = url
        val payload = JSONObject().put("url", url)
        bridge.emit("open-url", payload)
        if (!HAS_BUN) return
        if (bunReady && bunRuntime?.available == true) {
            host?.emitAppEvent("open-url", payload)
        } else {
            pendingOpenUrls.addLast(payload)
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        host?.emitWindowEvent(if (hasFocus) "focus" else "blur")
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        host?.onViewportChanged()
    }

    /**
     * Development extras are honoured only by debuggable builds, so a release
     * APK cannot be pointed at a loopback server through an intent.
     */
    private fun readDevExtras(intent: Intent?) {
        if (!isDebuggable()) return
        val raw = intent?.getStringExtra(DEV_EXTRA_URL)?.trim().orEmpty()
        if (raw.isEmpty()) return
        val origin = raw.trimEnd('/')
        if (!origin.startsWith("http://127.0.0.1:") && !origin.startsWith("http://localhost:")) {
            Log.w("ElectrobunDev", "Ignoring development origin outside loopback: " + origin)
            return
        }
        devOrigin = origin
        Log.i("ElectrobunDev", "Development origin " + origin)
    }

    private fun showSplash() {
        // The bundled toolchain has no generated R class (aapt2 link does not
        // emit R.java here), so resolve the drawable by name.
        val image = ImageView(this)
        val resourceId = resources.getIdentifier("splash", "drawable", packageName)
        if (resourceId == 0) {
            Log.w("ElectrobunHost", "Splash drawable is missing; skipping")
            return
        }
        image.setImageResource(resourceId)
        image.scaleType = ImageView.ScaleType.CENTER_CROP
        image.setBackgroundColor(0xFF101016.toInt())
        container.addView(
            image,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        splashView = image
    }

    private fun hideSplash() {
        val splash = splashView ?: return
        splashView = null
        splash.animate()
            .alpha(0f)
            .setDuration(120)
            .withEndAction { container.removeView(splash) }
            .start()
    }

    private fun loadStartDocument() {
        val origin = devOrigin?.let { it.trimEnd('/') + "/" } ?: APP_ORIGIN
        webView.loadUrl(origin + START_PATH)
    }

    private fun handleBunFrame(frame: JSONObject) {
        when (frame.optString("type")) {
            "ready" -> {
                val runtime = frame.optJSONObject("runtime")
                val core = runtime?.optJSONObject("nativeCore")
                if (core != null) {
                    Log.i("ElectrobunCore", "Bun ready: " + core.toString())
                } else {
                    Log.w("ElectrobunCore", "Bun is ready without a native core status")
                }
                Log.i("ElectrobunBun", "ready " + (runtime?.toString() ?: "{}"))
                host?.sendInitialState()
                plugins.attachBun { message -> bunRuntime?.send(message) }
                while (pendingNotificationPayloads.isNotEmpty()) {
                    host?.emitAppEvent("notification-clicked", pendingNotificationPayloads.removeFirst())
                }
                while (pendingOpenUrls.isNotEmpty()) {
                    host?.emitAppEvent("open-url", pendingOpenUrls.removeFirst())
                }
            }
            "runtime-disconnected" -> {
                plugins.detachBun()
                bridge.emit("runtime-disconnected", null)
            }
            "window" -> {
                hostLoadUrl(frame.optString("url", ""))
            }
            "event" -> bridge.emit(frame.optString("name", "bun.event"), frame.opt("payload"))
            "host-request" -> {
                val requestId = frame.optInt("requestId", -1)
                val method = frame.optString("method", "")
                if (requestId < 0 || method.isEmpty()) return
                val params = frame.optJSONObject("params") ?: JSONObject()
                if (method == "pluginInvoke") {
                    val runtime = bunRuntime
                    plugins.invoke(requestId, params) { ok, result ->
                        val reply = JSONObject().put("type", "host-response")
                            .put("requestId", requestId).put("success", ok)
                            .put(if (ok) "payload" else "error", result ?: JSONObject.NULL)
                        runtime?.send(reply)
                    }
                } else {
                    host?.handle(requestId, method, params)
                }
            }
            "host-cancel" -> plugins.cancel(frame.optInt("requestId", -1))
            "host-message" -> Log.i("ElectrobunHost", "Host action: " + frame.opt("message"))
            else -> Log.i("ElectrobunBun", frame.toString())
        }
    }

    private fun sameOrigin(url: Uri, origin: String): Boolean {
        val target = Uri.parse(origin)
        fun effectivePort(uri: Uri): Int = if (uri.port >= 0) uri.port
            else if (uri.scheme == "https") 443 else 80
        return url.scheme == target.scheme && url.host == target.host &&
            effectivePort(url) == effectivePort(target) && url.userInfo == null
    }

    private fun resolveBunUrl(raw: String): String? {
        if (raw.isEmpty()) return null
        val uri = Uri.parse(raw)
        val origin = devOrigin?.trimEnd('/') ?: APP_ORIGIN.trimEnd('/')
        return when {
            uri.scheme == "views" && uri.host != null -> Uri.parse(origin).buildUpon()
                .encodedPath("/views/" + uri.host + (uri.encodedPath ?: ""))
                .encodedQuery(uri.encodedQuery).encodedFragment(uri.encodedFragment).build().toString()
            sameOrigin(uri, APP_ORIGIN) -> raw
            devOrigin?.let { sameOrigin(uri, it) } == true -> raw
            else -> null
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        plugins.newIntent(intent)
        readDevExtras(intent)
        handleNotificationIntent(intent)
        handleOpenUrl(intent)
        if (!isDebuggable()) return
        when (intent.getStringExtra(DEV_EXTRA_COMMAND)) {
            "reload" -> {
                Log.i("ElectrobunDev", "Reloading the WebView")
                runOnUiThread { webView.reload() }
            }
            "restart-bun" -> {
                Log.i("ElectrobunDev", "Restarting the Bun runtime")
                runOnUiThread { restartBunRuntime() }
            }
        }
    }

    /**
     * Loads a URL requested through the SDK host bridge. \`views://\` maps to the
     * packaged assets; other URLs go to the system handler.
     */
    fun hostLoadUrl(raw: String, initial: Boolean = false) {
        if (raw.isEmpty()) return
        val resolved = resolveBunUrl(raw)
        loadsFromBun = true
        if (host?.allowNavigation(resolved ?: raw, raw) == false) return
        if (resolved == null) {
            openExternalUrl(raw)
            return
        }
        if (initial) {
            initialWindowUrl = raw
            val saved = pendingViewRestore
            pendingViewRestore = null
            val restoredUrl = saved?.getString("url")
            if (saved?.getString("initial") == raw && restoredUrl != null &&
                resolveBunUrl(restoredUrl) == restoredUrl &&
                host?.allowNavigation(restoredUrl, restoredUrl) != false) {
                if (saved.getBundle("state")?.let { webView.restoreState(it) } != null) return
            }
        }
        runOnUiThread { webView.loadUrl(resolved) }
    }

    fun hostLoadHtml(html: String) {
        loadsFromBun = true
        val base = devOrigin?.let { it.trimEnd('/') + "/" } ?: APP_ORIGIN
        runOnUiThread {
            webView.loadDataWithBaseURL(base, html, "text/html", "utf-8", null)
        }
    }

    fun hostEvaluate(js: String) {
        webView.post { webView.evaluateJavascript(js, null) }
    }

    fun hostDeliverRpc(messageJson: String) {
        if (messageJson.isEmpty()) return
        webView.post {
            webView.evaluateJavascript(
                "window.__electrobun && window.__electrobun.receiveMessageFromHost(" + messageJson + ");",
                null,
            )
        }
    }

    fun hostCanGoBack(): Boolean = webView.canGoBack()

    fun hostCanGoForward(): Boolean = webView.canGoForward()

    fun setHostFullScreen(enabled: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        val controller = window.insetsController ?: return
        if (enabled) {
            controller.hide(WindowInsets.Type.systemBars())
            controller.systemBarsBehavior =
                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        } else {
            controller.show(WindowInsets.Type.systemBars())
        }
    }

    /**
     * A killed renderer cannot be reused. Replace the WebView, rebind the
     * bridge and reload the current document so the app keeps running.
     */
    fun hostRecoverWebView() {
        val url = webView.url ?: (APP_ORIGIN + START_PATH)
        webView.removeJavascriptInterface("__electrobunAndroid")
        container.removeView(webView)
        webView.destroy()
        webView = WebView(this)
        configureWebView()
        bridge.attachWebView(webView)
        host?.attachWebView(webView)
        plugins.webViewChanged(webView)
        webView.addJavascriptInterface(bridge, "__electrobunAndroid")
        container.addView(
            webView,
            FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            ),
        )
        webView.loadUrl(url)
        bridge.emit("webview-recovered", JSONObject().put("url", url))
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (plugins.saf.onActivityResult(requestCode, resultCode, data)) return
        if (host?.handleActivityResult(requestCode, resultCode, data) == true) return
        super.onActivityResult(requestCode, resultCode, data)
    }

    /**
     * Forwards a channel the native host does not own to the Bun main process.
     * Returns false when the runtime is not connected so the bridge can answer
     * with a clear error instead of hanging.
     */
    fun forwardToBun(id: String, channel: String, payload: Any?, timeoutMs: Long): Boolean {
        val runtime = bunRuntime ?: return false
        return runtime.request(channel, payload, timeoutMs) { response ->
            if (response.optBoolean("ok", false)) {
                bridge.resolve(id, true, bridge.jsonString(response.opt("result")))
            } else {
                bridge.resolveError(id, response.optString("error", "Bun channel failed"))
            }
        }
    }

    private fun configureWebView() {
        val settings = webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.mediaPlaybackRequiresUserGesture = false
        settings.setSupportMultipleWindows(false)
        settings.javaScriptCanOpenWindowsAutomatically = false
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            settings.safeBrowsingEnabled = true
        }
        val debuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        WebView.setWebContentsDebuggingEnabled(debuggable)
        webView.setBackgroundColor(0xFF101016.toInt())
        webView.webViewClient = assetClient
    }

    /**
     * The WebView fills the whole window edge to edge, including behind the
     * status bar, navigation bar and display cutout. The host does not add
     * padding for system UI; pages control their own safe-area spacing. This
     * avoids side gutters in landscape when the cutout or navigation bar is
     * on a short edge.
     */
    @Suppress("DEPRECATION")
    private fun applyEdgeToEdge() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
        } else {
            window.decorView.systemUiVisibility = (
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            )
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val params = window.attributes
            params.layoutInDisplayCutoutMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            } else {
                WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
            window.attributes = params
        }
        window.statusBarColor = android.graphics.Color.TRANSPARENT
        window.navigationBarColor = android.graphics.Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
    }

    private val assetClient = object : WebViewClient() {
        override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
            bridge.reset()
            host?.onPageStarted(url)
        }

        override fun onPageCommitVisible(view: WebView?, url: String?) {
            super.onPageCommitVisible(view, url)
            host?.onPageCommitVisible(url)
        }

        override fun onPageFinished(view: WebView?, url: String?) {
            super.onPageFinished(view, url)
            hideSplash()
            host?.onPageFinished(url)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            super.onReceivedError(view, request, error)
            if (request.isForMainFrame) {
                host?.emitWebviewEvent("load-failed", JSONObject()
                    .put("url", request.url.toString())
                    .put("code", error.errorCode)
                    .put("description", error.description.toString()).toString())
            }
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            super.onReceivedHttpError(view, request, response)
            if (request.isForMainFrame) {
                host?.emitWebviewEvent("load-failed", JSONObject()
                    .put("url", request.url.toString())
                    .put("status", response.statusCode)
                    .put("description", response.reasonPhrase).toString())
            }
        }

        override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
            super.doUpdateVisitedHistory(view, url, isReload)
            host?.emitNavigationState()
        }

        override fun onRenderProcessGone(
            view: WebView?,
            detail: android.webkit.RenderProcessGoneDetail?,
        ): Boolean {
            Log.e("ElectrobunWebView", "Render process gone; recovering")
            host?.onRenderProcessGone()
            return true
        }

        override fun shouldInterceptRequest(
            view: WebView?,
            request: WebResourceRequest?,
        ): WebResourceResponse? {
            val url = request?.url ?: return null
            val assetPath = assetPathFor(url) ?: return null
            return responseFor(assetPath)
        }

        override fun shouldOverrideUrlLoading(
            view: WebView?,
            request: WebResourceRequest?,
        ): Boolean {
            val url = request?.url ?: return true
            val raw = url.toString()
            val resolved = resolveBunUrl(raw)
            if (request.isForMainFrame && host?.allowNavigation(resolved ?: raw, raw) == false) return true
            if (resolved == raw) return false
            if (!request.isForMainFrame) return true
            if (resolved != null) view?.loadUrl(resolved)
            else openExternalUrl(raw)
            return true
        }
    }

    private fun assetPathFor(url: Uri): String? {
        if (sameOrigin(url, APP_ORIGIN)) {
            val path = url.path?.trimStart('/') ?: return null
            return "www/" + path
        }
        if (url.scheme == "views") {
            val host = url.host ?: return null
            val path = url.path ?: ""
            return "www/views/" + host + path
        }
        return null
    }

    private fun responseFor(assetPath: String): WebResourceResponse {
        return try {
            val stream = assets.open(assetPath)
            val mime = mimeTypeFor(assetPath)
            WebResourceResponse(mime, if (mime.startsWith("text/") || mime == "application/json" || mime == "application/javascript") "utf-8" else null, stream)
        } catch (error: Exception) {
            WebResourceResponse(
                "text/plain",
                "utf-8",
                404,
                "Not Found",
                emptyMap<String, String>(),
                ByteArrayInputStream(ByteArray(0)),
            )
        }
    }

    private fun mimeTypeFor(path: String): String {
        val extension = path.substringAfterLast('.', "").lowercase()
        return when (extension) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "application/javascript"
            "css" -> "text/css"
            "json", "map" -> "application/json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "gif" -> "image/gif"
            "webp" -> "image/webp"
            "ico" -> "image/x-icon"
            "woff" -> "font/woff"
            "woff2" -> "font/woff2"
            "ttf" -> "font/ttf"
            "otf" -> "font/otf"
            "wasm" -> "application/wasm"
            "mp4" -> "video/mp4"
            "webm" -> "video/webm"
            "mp3" -> "audio/mpeg"
            "wav" -> "audio/wav"
            "xml" -> "text/xml"
            "txt" -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    fun openExternalUrl(url: String): Boolean {
        val uri = Uri.parse(url)
        val scheme = uri.scheme?.lowercase() ?: return true
        if (scheme !in setOf("http", "https", "mailto", "tel", "sms")) {
            bridge.emit("error", JSONObject().put("message", "Blocked URL scheme: " + scheme))
            return true
        }
        return try {
            startActivity(Intent(Intent.ACTION_VIEW, uri))
            true
        } catch (error: Exception) {
            bridge.emit("error", JSONObject().put("message", error.message ?: "Could not open URL"))
            false
        }
    }

    fun setKeepAwake(enabled: Boolean) {
        keepAwake = enabled
        if (enabled) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    fun requestPermission(requestId: String, permission: String) {
        val short = permission.lowercase()
        val mapped = when {
            permission.startsWith("android.permission.") -> permission
            short == "notifications" -> Manifest.permission.POST_NOTIFICATIONS
            short == "camera" -> Manifest.permission.CAMERA
            short == "microphone" -> Manifest.permission.RECORD_AUDIO
            short == "location" -> Manifest.permission.ACCESS_FINE_LOCATION
            short == "coarse-location" -> Manifest.permission.ACCESS_COARSE_LOCATION
            short == "storage" && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ->
                Manifest.permission.READ_MEDIA_IMAGES
            short == "storage" -> Manifest.permission.READ_EXTERNAL_STORAGE
            else -> "android.permission." + permission
                .replace(Regex("([a-z0-9])([A-Z])"), "$1_$2")
                .uppercase()
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M ||
            (mapped == Manifest.permission.POST_NOTIFICATIONS && Build.VERSION.SDK_INT < 33) ||
            checkSelfPermission(mapped) == PackageManager.PERMISSION_GRANTED
        ) {
            bridge.resolve(requestId, true, JSONObject().put("granted", true).toString())
            return
        }
        val requestCode = nextRequestCode++
        permissionRequests[requestCode] = Pair(requestId, mapped)
        requestPermissions(arrayOf(mapped), requestCode)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val request = permissionRequests.remove(requestCode) ?: return
        val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
        bridge.resolve(request.first, true, JSONObject().put("granted", granted).toString())
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        plugins.resume()
        bridge.emitLifecycle("resume", null)
    }

    override fun onPause() {
        plugins.pause()
        bridge.emitLifecycle("pause", null)
        webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        plugins.destroy()
        bridge.emitLifecycle("destroy", null)
        runtimeLifecycle.stop()
        host?.destroy()
        webView.removeJavascriptInterface("__electrobunAndroid")
        webView.destroy()
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("electrobun.initialLink", initialLink)
        plugins.save(outState)
        val viewState = Bundle()
        webView.saveState(viewState)
        outState.putBundle("electrobun.view", Bundle().apply {
            putBundle("state", viewState)
            putString("initial", initialWindowUrl)
            putString("url", webView.url)
        })
    }

    @Suppress("DEPRECATION")
    override fun onBackPressed() {
        bridge.emitLifecycle("back", null)
        if (webView.canGoBack()) {
            webView.goBack()
        } else {
            host?.emitWindowEvent("close")
            super.onBackPressed()
        }
    }
}
`;
}

function renderBridge(config: ResolvedMobileConfig): string {
	const android = config.android!;
	return `package ${android.packageId}

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject

/**
 * JavaScript bridge for the generated Android host.
 *
 * Wire format (see __electrobun/bridge.js):
 *   JS -> native: { "id": "...", "channel": "...", "payload": ... }
 *   native -> JS: window.__electrobunMobileResolve(id, ok, jsonString)
 *                 window.__electrobunMobileEmit(name, jsonString)
 */
class ElectrobunBridge(
    private val activity: ElectrobunActivity,
    private var webView: WebView,
) {
    companion object {
        /** Channels answered by the native host; everything else goes to Bun. */
        private val HOST_CHANNELS = setOf(
            "app.getInfo",
            "app.network",
            "app.openExternal",
            "app.showToast",
            "app.vibrate",
            "app.setKeepAwake",
            "app.exit",
            "clipboard.readText",
            "clipboard.writeText",
            "system.share",
        )
    }

    var host: ElectrobunHost? = null
    @Volatile private var documentGeneration = 0L

    fun attachWebView(view: WebView) {
        webView = view
        reset()
    }

    @JavascriptInterface
    fun getIds(): String =
        host?.idsJson()
            ?: JSONObject().put("webviewId", 1).put("windowId", 1).toString()

    private val main = Handler(Looper.getMainLooper())
    private val pendingEmits = ArrayList<Pair<String, String>>()
    private var ready = false

    @JavascriptInterface
    fun postMessage(message: String) {
        val generation = documentGeneration
        main.post { if (generation == documentGeneration) handle(message) }
    }

    private fun handle(message: String) {
        val envelope = try {
            JSONObject(message)
        } catch (error: Exception) {
            return
        }
        val id = envelope.optString("id", "")
        val channel = envelope.optString("channel", "")
        val payload = envelope.opt("payload")

        if (id.isEmpty() && channel == "__electrobun.ready") {
            ready = true
            emit("bridge.ready", JSONObject().put("platform", "android"))
            flushEmits()
            return
        }

        if (channel.startsWith("__electrobun.")) {
            host?.forwardRenderer(channel, payload)
            return
        }

        if (id.isEmpty()) {
            return
        }

        if (channel == "permissions.request") {
            val permission = optString(payload, "permission")
            if (permission == null) {
                resolveError(id, "permissions.request requires a permission name")
                return
            }
            activity.requestPermission(id, permission)
            return
        }

        if (channel !in HOST_CHANNELS) {
            val timeoutMs = envelope.optLong("timeoutMs", 30_000L).coerceIn(1L, 3_600_000L)
            if (activity.forwardToBun(id, channel, payload, timeoutMs)) return
            resolveError(id, "Bun runtime is not connected; cannot handle channel: " + channel)
            return
        }

        try {
            resolve(id, true, toJson(dispatch(channel, payload)))
        } catch (error: Exception) {
            resolveError(id, error.message ?: ("Channel failed: " + channel))
        }
    }

    private fun dispatch(channel: String, payload: Any?): Any? {
        return when (channel) {
            "app.getInfo" -> appInfo()
            "app.network" -> host?.networkJson() ?: JSONObject().put("connected", false)
            "app.openExternal" -> {
                val url = requireString(payload, "url")
                activity.openExternalUrl(url)
            }
            "app.showToast" -> {
                val text = requireString(payload, "message")
                val long = optBoolean(payload, "long") ?: false
                Toast.makeText(
                    activity,
                    text,
                    if (long) Toast.LENGTH_LONG else Toast.LENGTH_SHORT,
                ).show()
                true
            }
            "app.vibrate" -> {
                vibrate(payload)
            }
            "app.setKeepAwake" -> {
                val enabled = optBoolean(payload, "enabled") ?: (payload as? Boolean) ?: false
                activity.setKeepAwake(enabled)
                true
            }
            "app.exit" -> {
                activity.finishAffinity()
                true
            }
            "clipboard.readText" -> readClipboard()
            "clipboard.writeText" -> {
                writeClipboard(requireString(payload, "text"))
                true
            }
            "system.share" -> {
                share(requireString(payload, "text"), optString(payload, "title"))
                true
            }
            else -> throw IllegalArgumentException("Unknown mobile channel: " + channel)
        }
    }

    private fun appInfo(): JSONObject {
        val info = JSONObject()
            .put("name", "${escapeKotlin(config.app.name)}")
            .put("identifier", "${android.packageId}")
            .put("version", "${escapeKotlin(config.app.version)}")
            .put("buildNumber", "${android.versionCode}")
            .put("platform", "android")
            .put("osVersion", Build.VERSION.RELEASE)
            .put("manufacturer", Build.MANUFACTURER)
            .put("model", Build.MODEL)
            .put("network", host?.networkJson() ?: JSONObject().put("connected", false))
        host?.deviceJson()?.let { info.put("device", it) }
        return info
    }

    private fun vibrate(payload: Any?): Boolean {
        val vibrator = activity.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        if (vibrator == null || !vibrator.hasVibrator()) return false
        val duration = (optNumber(payload, "duration") ?: 50L).coerceIn(1L, 2000L)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            vibrator.vibrate(VibrationEffect.createOneShot(duration, VibrationEffect.DEFAULT_AMPLITUDE))
        } else {
            @Suppress("DEPRECATION")
            vibrator.vibrate(duration)
        }
        return true
    }

    private fun readClipboard(): String {
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        val clip = clipboard?.primaryClip ?: return ""
        if (clip.itemCount == 0) return ""
        return clip.getItemAt(0).coerceToText(activity)?.toString() ?: ""
    }

    private fun writeClipboard(text: String) {
        val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        clipboard.setPrimaryClip(ClipData.newPlainText("Electrobun", text))
    }

    private fun share(text: String, title: String?) {
        val intent = Intent(Intent.ACTION_SEND).apply {
            type = "text/plain"
            putExtra(Intent.EXTRA_TEXT, text)
            if (title != null) putExtra(Intent.EXTRA_SUBJECT, title)
        }
        activity.startActivity(Intent.createChooser(intent, title ?: "Share"))
    }

    private fun requireString(payload: Any?, key: String): String {
        val value = optString(payload, key)
        if (value == null || value.isEmpty()) {
            throw IllegalArgumentException(key + " must be a non-empty string")
        }
        return value
    }

    private fun optString(payload: Any?, key: String): String? {
        if (payload is String) return payload
        val json = payload as? JSONObject ?: return null
        if (!json.has(key) || json.isNull(key)) return null
        return json.optString(key)
    }

    private fun optBoolean(payload: Any?, key: String): Boolean? {
        if (payload is Boolean) return payload
        val json = payload as? JSONObject ?: return null
        if (!json.has(key) || json.isNull(key)) return null
        return json.optBoolean(key)
    }

    private fun optNumber(payload: Any?, key: String): Long? {
        val json = payload as? JSONObject ?: return null
        if (!json.has(key) || json.isNull(key)) return null
        return json.optLong(key)
    }

    private fun toJson(value: Any?): String {
        return when (value) {
            null -> "null"
            is String -> JSONObject.quote(value)
            is Boolean, is Number -> value.toString()
            is JSONObject, is JSONArray -> value.toString()
            else -> JSONObject.wrap(value)?.toString() ?: "null"
        }
    }

    fun jsonString(value: Any?): String = toJson(value)

    fun resolve(id: String, ok: Boolean, body: String) {
        evaluate(
            "window.__electrobunMobileResolve(" + JSONObject.quote(id) + "," + ok + "," +
                JSONObject.quote(body) + ")",
        )
    }

    fun resolveError(id: String, message: String) {
        resolve(id, false, JSONObject.quote(message))
    }

    fun emit(name: String, payload: Any?) {
        val body = toJson(payload)
        if (!ready) {
            // Lifecycle events (for example onResume) can fire before the webview
            // has run __electrobun/bridge.js. Queue them until the bridge announces
            // itself instead of evaluating against missing globals.
            pendingEmits.add(Pair(name, body))
            return
        }
        deliver(name, body)
    }

    /** Called when a new document starts loading: the bridge is gone until it runs again. */
    fun reset() {
        documentGeneration++
        ready = false
        // Early Activity events belong to the host, including resume before first load.
    }

    private fun flushEmits() {
        val queued = ArrayList(pendingEmits)
        pendingEmits.clear()
        for (item in queued) {
            deliver(item.first, item.second)
        }
    }

    private fun deliver(name: String, body: String) {
        evaluate(
            "if(typeof window.__electrobunMobileEmit==='function'){window.__electrobunMobileEmit(" +
                JSONObject.quote(name) + "," + JSONObject.quote(body) + ")}",
        )
    }

    fun emitLifecycle(name: String, payload: Any?) {
        emit("lifecycle." + name, payload)
    }

    private fun evaluate(script: String) {
        val generation = documentGeneration
        val target = webView
        target.post {
            if (generation == documentGeneration && target === webView) target.evaluateJavascript(script, null)
        }
    }
}
`;
}

function renderBunRuntime(config: ResolvedMobileConfig): string {
	const android = config.android!;
	const insightsAppIdLine = config.insights?.appId
		? `        env["ELECTROBUN_ANDROID_INSIGHTS_APP_ID"] = "${escapeKotlin(config.insights.appId)}"\n`
		: "";
	return `package ${android.packageId}

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Hosts the app's main process on the real Bun runtime.
 *
 * Android executes app binaries only from the extracted native library folder,
 * so the packaged runtime is \`lib/<abi>/libbun.so\` and starts from
 * \`applicationInfo.nativeLibraryDir\`. The host and Bun exchange
 * newline-delimited JSON frames over a TCP socket bound to 127.0.0.1.
 *
 * Frames (Bun -> host): ready, window, response, event, shutdown.ack
 * Frames (host -> Bun): request, shutdown
 *
 * Shutdown is a handshake: the host asks, Bun flushes the native core and exits,
 * Bun acknowledges (or the child exits), then the host closes the socket and the
 * process. A runtime that does not answer is killed after a bounded wait.
 */
class BunRuntime(
    private val context: Context,
    private val devScriptUrl: String? = null,
    private val onFrame: (JSONObject) -> Unit,
) {
    companion object {
        const val TAG = "ElectrobunBun"
        private const val RUNTIME_LIB = "libbun.so"
        private const val CORE_LIB = "libElectrobunCore.so"
        private const val SCRIPT_ASSET = "bun/main.js"
        private const val CONNECT_TIMEOUT_MS = 15000
    }

    @Volatile private var process: Process? = null
    @Volatile private var socket: Socket? = null
    @Volatile private var output: OutputStream? = null
    @Volatile private var shutdownAck: CountDownLatch? = null
    @Volatile private var stopping = false
    private data class PendingCall(val reply: (JSONObject) -> Unit, val timeout: Runnable)
    private val pending = ConcurrentHashMap<Int, PendingCall>()
    private val deadlines = android.os.Handler(android.os.Looper.getMainLooper())
    private val nextRequestId = AtomicInteger(1)
    private val writeLock = Any()

    /**
     * Socket writes are dispatched here: the webview bridge answers on the main
     * thread, and Android's StrictMode forbids network I/O there.
     */
    private val writer: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "electrobun-bun-writer").apply { isDaemon = true }
    }

    @Volatile var available = false
        private set

    fun start() {
        Thread(
            {
                try {
                    boot()
                } catch (error: Throwable) {
                    Log.e(TAG, "Bun runtime failed: " + (error.message ?: error.toString()), error)
                }
            },
            "electrobun-bun-boot",
        ).apply { isDaemon = true }.start()
    }

    private fun boot() {
        val binary = File(context.applicationInfo.nativeLibraryDir, RUNTIME_LIB)
        if (!binary.isFile) {
            Log.e(TAG, "Missing runtime at " + binary.absolutePath)
            return
        }
        if (!binary.canExecute() && !binary.setExecutable(true)) {
            Log.w(TAG, "Cannot mark runtime executable: " + binary.absolutePath)
        }

        val script = File(File(context.filesDir, "electrobun"), "main.js")
        script.parentFile?.mkdirs()
        if (devScriptUrl != null && downloadScript(devScriptUrl, script)) {
            Log.i(TAG, "Using development script " + script.absolutePath)
        } else {
            context.assets.open(SCRIPT_ASSET).use { input ->
                script.outputStream().use { target -> input.copyTo(target) }
            }
        }

        val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
        server.soTimeout = CONNECT_TIMEOUT_MS
        val port = server.localPort

        val nativeLibraryDir = File(context.applicationInfo.nativeLibraryDir)
        val core = File(nativeLibraryDir, CORE_LIB)
        if (core.isFile) {
            Log.i("ElectrobunCore", "native core library staged: " + core.absolutePath + " (" + core.length() + " bytes)")
        } else {
            Log.e("ElectrobunCore", "native core library is missing: " + core.absolutePath)
        }

        val builder = ProcessBuilder(binary.absolutePath, script.absolutePath)
        val env = builder.environment()
        env["ELECTROBUN_ANDROID_PORT"] = port.toString()
        env["ELECTROBUN_ANDROID_PACKAGE"] = context.packageName
        env["ELECTROBUN_ANDROID_ABI"] = "${android.bun?.abi ?? "arm64-v8a"}"
        env["ELECTROBUN_ANDROID_CORE_LIB"] = core.absolutePath
        env["ELECTROBUN_ANDROID_STORAGE"] = context.filesDir.absolutePath
        env["ELECTROBUN_ANDROID_APP_ID"] = "${escapeKotlin(android.packageId)}"
        env["ELECTROBUN_ANDROID_VERSION"] = "${escapeKotlin(android.versionName)}"
        env["ELECTROBUN_ANDROID_BUILD_HASH"] = "${androidBuildHash(config)}"
        env["ELECTROBUN_ANDROID_CHANNEL"] = "${androidChannel(config)}"
        env["ELECTROBUN_ANDROID_APP_NAME"] = "${escapeKotlin(config.app.name)}"
        env["ELECTROBUN_ANDROID_DISPLAY_NAME"] = "${escapeKotlin(android.displayName)}"
        env["ELECTROBUN_ANDROID_CACHE_DIR"] = context.cacheDir.absolutePath
        env["ELECTROBUN_ANDROID_FILES_DIR"] = context.filesDir.absolutePath
        env["ELECTROBUN_ANDROID_NATIVE_LIB_DIR"] = context.applicationInfo.nativeLibraryDir
        val displayMetrics = context.resources.displayMetrics
        val displayScale = if (displayMetrics.density > 0f) displayMetrics.density else 1f
        env["ELECTROBUN_ANDROID_DISPLAY_WIDTH"] = (displayMetrics.widthPixels / displayScale).toString()
        env["ELECTROBUN_ANDROID_DISPLAY_HEIGHT"] = (displayMetrics.heightPixels / displayScale).toString()
        env["ELECTROBUN_ANDROID_DISPLAY_SCALE"] = displayScale.toString()
        env["ELECTROBUN_ANDROID_INSIGHTS_ENABLED"] = "${config.insights?.enabled === true ? "true" : "false"}"
${insightsAppIdLine}        env["ELECTROBUN_HOST_BRIDGE"] = "1"
        env["HOME"] = context.filesDir.absolutePath
        env["TMPDIR"] = context.cacheDir.absolutePath
        builder.directory(context.filesDir)
        builder.redirectErrorStream(true)

        val child = builder.start()
        process = child
        Log.i(TAG, "Started Bun runtime script=" + script.absolutePath)
        Thread({ drainOutput(child) }, "electrobun-bun-output").apply { isDaemon = true }.start()

        val client = try {
            server.accept()
        } finally {
            runCatching { server.close() }
        }
        socket = client
        output = client.getOutputStream()
        available = true
        Log.i(TAG, "Bun runtime connected on 127.0.0.1:" + port)
        readFrames(client)
    }

    /**
     * Development mode downloads the freshly bundled main process from the
     * loopback dev server (reachable through \`adb reverse\`), so restarting Bun
     * does not need a new APK. A failed download falls back to the packaged
     * script, keeping the app usable.
     */
    private fun downloadScript(url: String, target: File): Boolean {
        return try {
            val connection = java.net.URL(url).openConnection()
            connection.connectTimeout = 5000
            connection.readTimeout = 15000
            connection.setRequestProperty("Cache-Control", "no-store")
            val temp = File(target.parentFile, target.name + ".tmp")
            connection.getInputStream().use { input ->
                temp.outputStream().use { output -> input.copyTo(output) }
            }
            if (temp.length() == 0L) {
                temp.delete()
                return false
            }
            if (target.exists() && !target.delete()) {
                temp.copyTo(target, overwrite = true)
                temp.delete()
            } else if (!temp.renameTo(target)) {
                temp.copyTo(target, overwrite = true)
                temp.delete()
            }
            true
        } catch (error: Exception) {
            Log.w(TAG, "Could not download the development script: " + (error.message ?: "unknown"))
            false
        }
    }

    private fun drainOutput(child: Process) {
        try {
            child.inputStream.bufferedReader().use { reader ->
                reader.forEachLine { line -> Log.i(TAG, line) }
            }
        } catch (_: Exception) {
            // The socket closes with the process; nothing left to drain.
        }
        val code = runCatching { child.waitFor() }.getOrDefault(-1)
        available = false
        shutdownAck?.countDown()
        Log.w(TAG, "Bun runtime exited with code " + code)
    }

    private fun readFrames(client: Socket) {
        try {
            client.getInputStream().bufferedReader().use { reader ->
                reader.forEachLine { line ->
                    if (line.isBlank()) return@forEachLine
                    val frame = runCatching { JSONObject(line) }.getOrNull() ?: return@forEachLine
                    when (frame.optString("type")) {
                        "response" -> {
                            val id = frame.optInt("id", -1)
                            completeRequest(id, frame)
                        }
                        "shutdown.ack" -> {
                            shutdownAck?.countDown()
                        }
                        else -> onFrame(frame)
                    }
                }
            }
        } catch (_: Exception) {
            // Reader ends when the process stops.
        } finally {
            available = false
            rejectPending("Bun transport disconnected")
            onFrame(JSONObject().put("type", "runtime-disconnected"))
        }
    }

    /** Sends a channel request to the app's Bun main process. */
    fun request(channel: String, payload: Any?, timeoutMs: Long, callback: (JSONObject) -> Unit): Boolean {
        val stream = output ?: return false
        if (!available || stopping) return false
        val id = nextRequestId.getAndIncrement()
        val timeout = Runnable {
            completeRequest(id, JSONObject().put("ok", false).put("error", "Bun channel timed out: " + channel))
        }
        pending[id] = PendingCall(callback, timeout)
        deadlines.postDelayed(timeout, timeoutMs)
        val frame = JSONObject()
            .put("type", "request")
            .put("id", id)
            .put("channel", channel)
            .put("payload", payload ?: JSONObject.NULL)
        if (!available || stopping || !write(stream, frame)) {
            pending.remove(id)?.let { deadlines.removeCallbacks(it.timeout) }
            return false
        }
        return true
    }

    private fun completeRequest(id: Int, result: JSONObject) {
        val call = pending.remove(id) ?: return
        deadlines.removeCallbacks(call.timeout)
        call.reply(result)
    }

    private fun rejectPending(message: String) {
        for (id in pending.keys) {
            completeRequest(id, JSONObject().put("ok", false).put("error", message))
        }
    }

    fun send(frame: JSONObject): Boolean {
        val stream = output ?: return false
        return write(stream, frame)
    }

    private fun write(stream: OutputStream, frame: JSONObject): Boolean {
        return try {
            val bytes = (frame.toString() + "\\n").toByteArray(Charsets.UTF_8)
            writer.execute {
                try {
                    synchronized(writeLock) {
                        stream.write(bytes)
                        stream.flush()
                    }
                } catch (error: Exception) {
                    Log.w(TAG, "Write to Bun failed: " + error.javaClass.name + ": " + (error.message ?: ""), error)
                    available = false
                    rejectPending("Bun transport disconnected")
                    runCatching { socket?.close() }
                }
            }
            true
        } catch (error: Exception) {
            Log.w(TAG, "Could not queue frame for Bun: " + error.javaClass.name)
            false
        }
    }

    fun stop() {
        if (stopping) return
        stopping = true
        available = false
        rejectPending("Bun runtime stopped")
        val stream = output
        val client = socket
        val child = process
        socket = null
        output = null
        process = null
        if (stream == null || child == null) {
            runCatching { child?.destroy() }
            writer.shutdown()
            return
        }
        // 1. Ask Bun to flush its own state and the native core, then exit.
        val shutdown = (JSONObject().put("type", "shutdown").toString() + "\\n").toByteArray(Charsets.UTF_8)
        val ack = CountDownLatch(1)
        shutdownAck = ack
        // Socket I/O is forbidden on the main thread; hand the frame to the
        // writer thread before waiting for the acknowledgement.
        writer.execute {
            try {
                synchronized(writeLock) {
                    stream.write(shutdown)
                    stream.flush()
                }
            } catch (error: Exception) {
                Log.w(TAG, "Could not send shutdown frame: " + error.javaClass.name + ": " + (error.message ?: ""))
            }
        }
        // 2. Wait for the acknowledgement off the main thread, then release the
        //    socket and the process. A runtime that never answers is killed
        //    after a bounded wait instead of being left behind.
        Thread(
            {
                val acknowledged = runCatching { ack.await(2000, TimeUnit.MILLISECONDS) }.getOrDefault(false)
                runCatching { client?.close() }
                runCatching { stream.close() }
                runCatching { child.destroy() }
                var exited = false
                for (attempt in 0 until 20) {
                    if (!child.isAlive) {
                        exited = true
                        break
                    }
                    runCatching { Thread.sleep(50) }
                }
                if (!exited) {
                    runCatching { child.destroyForcibly() }
                }
                shutdownAck = null
                writer.shutdown()
                Log.i(TAG, "Bun runtime shutdown " + (if (acknowledged) "acknowledged" else "timed out"))
            },
            "electrobun-bun-shutdown",
        ).apply { isDaemon = true }.start()
    }
}
`;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function escapeGradleString(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapeKotlin(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$");
}
