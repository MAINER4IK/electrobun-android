/**
 * Mobile build target types (Android).
 *
 * Mobile builds reuse an Electrobun project's existing `build.views` and
 * `build.copy` inputs. A generated native host loads the bundled frontend in
 * the system WebView and exposes a documented JS bridge. Android can also run
 * the application's main process on the bundled Bun runtime.
 */

export type MobilePlatform = "android";

/** Build mode maps to debug (debuggable + debug signing) and release. */
export type MobileBuildMode = "debug" | "release";

/** Android CPU architectures that can be packaged into the APK. */
export type AndroidAbi =
	| "arm64-v8a"
	| "armeabi-v7a"
	| "x86_64"
	| "x86";

export const ANDROID_ABIS: readonly AndroidAbi[] = [
	"arm64-v8a",
	"armeabi-v7a",
	"x86_64",
	"x86",
];

/** Android ABIs that can carry the Bun runtime and Electrobun native core. */
export type AndroidNativeAbi = "arm64-v8a" | "x86_64";

/** How the Android artifact is produced. */
export type AndroidBackend = "auto" | "toolchain" | "gradle";

/** Installable APK or Play Store app bundle. */
export type AndroidArtifactFormat = "apk" | "aab";

export const ANDROID_ARTIFACT_FORMATS: readonly AndroidArtifactFormat[] = ["apk", "aab"];

/**
 * Minimum compile SDK for generated projects. The updater uses
 * `PackageInstaller.SessionParams.setRequireUserAction`, which was added in
 * API 31; the manifest's `targetSdk` remains the configured value.
 */
export const ANDROID_MIN_COMPILE_SDK = 31;

export type MobileOrientation = "any" | "portrait" | "landscape";

export interface AndroidSigningConfig {
	/** Project-relative or absolute path to a JKS/PKCS12 keystore. */
	keystore: string;
	/**
	 * Keystore password. Prefer `ELECTROBUN_ANDROID_STORE_PASSWORD` so the
	 * secret never lives in the project; an empty value falls back to the
	 * environment.
	 */
	storePassword?: string;
	keyAlias: string;
	/** Key password. Defaults to the keystore password. */
	keyPassword?: string;
}

/**
 * Runs the application's main process on the real Bun runtime inside the
 * Android app (Electrobun runtime on Android). Declared under
 * `build.android.bun`.
 */
export interface AndroidBunConfig {
	/** Optional Android override. Defaults to the shared build.bun.entrypoint. */
	entrypoint?: string;
	/**
	 * Path to a Bun Android binary matching a configured ABI (`arm64-v8a` or
	 * `x86_64`).
	 * @default $ELECTROBUN_BUN_ANDROID, else <buildFolder>/mobile/runtime/<abi>/bun
	 */
	binary?: string;
	/** Import aliases applied while bundling the main process. */
	alias?: Record<string, string>;
}

export interface AndroidBuildConfig {
	/** Android package id. @default app.identifier, sanitized for Android. */
	packageId?: string;
	/** @default 24 */
	minSdk?: number;
	/** @default 35 */
	targetSdk?: number;
	/** @default derived from app.version */
	versionCode?: number;
	/** Native ABIs to package. With no native libraries the value is recorded in the APK metadata. @default ["arm64-v8a"] */
	abis?: AndroidAbi[];
	/** Project-relative path to a PNG app icon. */
	icon?: string;
	/** Project-relative path to a PNG splash image shown until the view loads. */
	splash?: string;
	/** Additional Android permissions, short ("camera") or fully qualified ("android.permission.CAMERA"). */
	permissions?: string[];
	/** Kotlin classes with a public constructor that takes an ElectrobunPluginContext. */
	plugins?: Record<string, { className: string; sources: string[] }>;
	/** Application-level grants for calls from Bun to Kotlin. */
	capabilities?: Record<string, AndroidCapability>;
	/** View to load on launch. @default the first build.views entry */
	startView?: string;
	/** @default "any" */
	orientation?: MobileOrientation;
	/** Artifact builder. "auto" prefers a local Gradle, then the bundled-toolchain builder. @default "auto" */
	backend?: AndroidBackend;
	/** Artifact format. App bundles require the Gradle backend. @default "apk" */
	format?: AndroidArtifactFormat;
	/** Release signing. Without it, release APKs are produced unsigned. */
	signing?: AndroidSigningConfig;
	/** Override the display name written to strings.xml. @default app.name */
	displayName?: string;
	/** Run the app's main process on the bundled Bun runtime. */
	bun?: AndroidBunConfig | false;
}

export interface AndroidCapability {
	/** Exact plugin:command names. A deny takes precedence over an allow. */
	allow: string[];
	deny?: string[];
	/** Allowed content URI authorities for commands that use requireContentUri. */
	authorities?: string[];
}

/** Fully resolved, absolute-path configuration used by the builders. */
export interface ResolvedMobileConfig {
	root: string;
	platform: MobilePlatform;
	mode: MobileBuildMode;
	/** Project-relative build output folder (`build.buildFolder`). */
	buildFolder: string;
	/** Project-relative artifact output folder (`build.artifactFolder`). */
	artifactFolder: string;
	app: {
		name: string;
		displayName: string;
		identifier: string;
		version: string;
	};
	startView: string;
	startHtml: string;
	views: ResolvedView[];
	copy: Record<string, string>;
	android?: ResolvedAndroidConfig;
	/** Present when the app opts into Electrobun Insights in electrobun.config.ts. */
	insights?: {
		appId: string;
		enabled: boolean;
	};
}

export interface ResolvedView {
	name: string;
	entrypoint: string;
	/** Bundler options carried over from `build.views.<name>` so mobile and desktop bundles match. */
	bundler: {
		format?: "esm" | "cjs" | "iife";
		external?: string[];
		define?: Record<string, string>;
		alias?: Record<string, string>;
		minify?: boolean;
		sourcemap?: boolean | "inline" | "external" | "linked";
		target?: string | string[];
	};
}

export interface ResolvedAndroidConfig {
	packageId: string;
	displayName: string;
	minSdk: number;
	targetSdk: number;
	versionCode: number;
	versionName: string;
	abis: AndroidAbi[];
	icon?: string;
	splash?: string;
	permissions: string[];
	urlSchemes?: string[];
	plugins?: NonNullable<AndroidBuildConfig["plugins"]>;
	capabilities?: NonNullable<AndroidBuildConfig["capabilities"]>;
	orientation: MobileOrientation;
	backend: AndroidBackend;
	format: AndroidArtifactFormat;
	signing?: AndroidSigningConfig;
	/** Present when the app ships its Bun main process to the device. */
	bun?: ResolvedAndroidBunConfig;
}

export interface ResolvedAndroidBunConfig {
	/** Absolute path of the bundled entrypoint source. */
	entrypoint: string;
	/** Absolute path of the Bun Android binary. */
	binary: string;
	/** ABI encoded in the Bun binary; the native core is compiled for the same ABI. */
	abi: AndroidNativeAbi;
	aliases: Record<string, string>;
	bundler?: Pick<ResolvedView["bundler"], "external" | "define" | "minify" | "sourcemap">;
	/** Runtime version reported by the binary name/path, for build metadata. */
	label: string;
}

export interface MobileBuildResult {
	platform: MobilePlatform;
	mode: MobileBuildMode;
	/** Absolute path of the produced artifact (APK). */
	artifact?: string;
	/** Absolute path of the generated native project. */
	projectDir: string;
	/** Absolute path of the bundled frontend assets. */
	assetsDir: string;
	/** True only when the artifact exists on disk and passed structural validation. */
	validated: boolean;
	/** How the artifact was signed, when that applies. */
	signing?: "debug" | "release" | "unsigned";
	/** Non-fatal problems the caller should surface (for example an unsigned release APK). */
	warnings: string[];
	/** Human-readable validation details. */
	details: string[];
}

/** Error with a stable code so the CLI can map failures to exit codes. */
export class MobileBuildError extends Error {
	readonly code: MobileBuildErrorCode;
	readonly hints: string[];

	constructor(
		code: MobileBuildErrorCode,
		message: string,
		hints: string[] = [],
	) {
		super(message);
		this.name = "MobileBuildError";
		this.code = code;
		this.hints = hints;
	}
}

export type MobileBuildErrorCode =
	| "invalid-config"
	| "unsupported-platform"
	| "missing-sdk"
	| "missing-toolchain"
	| "build-failed"
	| "artifact-missing"
	| "validation-failed";
