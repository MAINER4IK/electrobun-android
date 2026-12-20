/**
 * Electrobun mobile build API.
 *
 * Mobile targets reuse an existing Electrobun project: the same
 * `electrobun.config.ts`, `build.views` and `build.copy` inputs are bundled
 * into a generated Android host.
 */

export {
	ANDROID_ABIS,
	ANDROID_ARTIFACT_FORMATS,
	MobileBuildError,
} from "./types.js";
export type {
	AndroidAbi,
	AndroidArtifactFormat,
	AndroidBackend,
	AndroidBuildConfig,
	AndroidNativeAbi,
	AndroidSigningConfig,
	MobileBuildMode,
	MobileBuildResult,
	MobileOrientation,
	MobilePlatform,
	ResolvedAndroidConfig,
	ResolvedMobileConfig,
	ResolvedView,
} from "./types.js";

export {
	deriveVersionCode,
	iconAbsolutePath,
	resolveMobileConfig,
	resolveProjectPath,
	resolveStartHtml,
	sanitizeAndroidPackageId,
} from "./config.js";
export type { ResolveMobileConfigOptions } from "./config.js";

export { bridgeRelativePath, BRIDGE_DIRECTORY, BRIDGE_FILE, renderBridgeScript } from "./bridge.js";
export { buildMobileAssets } from "./views.js";
export type { BuildMobileAssetsOptions, MobileAssetsResult } from "./views.js";

export { buildAndroidApp, validateAabArtifact, validateApkArtifact } from "./android/build.js";
export type {
	ArtifactValidation,
	BuildAndroidOptions,
	ValidateAabInput,
	ValidateApkInput,
} from "./android/build.js";
export { androidBuildRoot, androidBuildHash, androidChannel, generateAndroidProject } from "./android/project.js";
export type { AndroidProject } from "./android/project.js";

export {
	cleanAndroid,
	hashFile,
	hashTree,
	isApkInput,
	newestApk,
	rebuildBunBundle,
	rebuildWebAssets,
	startAndroidDev,
	startDeviceMonitor,
} from "./android/dev.js";
export type {
	AndroidDevSession,
	DevAndroidOptions,
	DevIo,
	DeviceMonitor,
} from "./android/dev.js";
export {
	DEV_BUN_PATH,
	DEV_CLIENT_PATH,
	DEV_CLIENT_SOURCE,
	DEV_EVENTS_PATH,
	injectDevClient,
	safeAssetPath,
	startAndroidDevServer,
} from "./android/dev-server.js";
export type {
	AndroidDevServer,
	AndroidDevServerOptions,
	DevServerEvent,
} from "./android/dev-server.js";
export { diffProjectSnapshots, snapshotProject, startProjectWatcher } from "./android/watch.js";
export type {
	ProjectSnapshot,
	ProjectSnapshotOptions,
	ProjectWatcher,
	StartProjectWatcherOptions,
} from "./android/watch.js";
export {
	apksignerEnvironment,
	gradleSigningEnvironment,
	resolveAndroidSigning,
	SIGNING_ENV,
} from "./android/signing.js";
export type {
	ResolveAndroidSigningInput,
	ResolvedAndroidSigning,
} from "./android/signing.js";
export {
	collectAndroidDiagnostics,
	formatDiagnostics,
	inspectApk,
	newestArtifact,
	parseBunReadyLog,
	parseDumpsysPackage,
} from "./android/diagnostics.js";
export type {
	AndroidDiagnostics,
	ApkDiagnostics,
	InstalledPackageInfo,
	RuntimeInfo,
} from "./android/diagnostics.js";
export {
	assertDeviceCompatible,
	buildLogcatArgs,
	clearLogcat,
	dumpLogcat,
	listAdbDevices,
	parseAdbDevices,
	parseGetprop,
	readAppPid,
	readDeviceInfo,
	resolveAdbPath,
	selectDevice,
	streamLogcat,
} from "./android/devices.js";
export type {
	AndroidDevice,
	AndroidDeviceInfo,
	LogcatFilterOptions,
	LogcatLevel,
} from "./android/devices.js";
export {
	ANDROID_NATIVE_CORE_ABI,
	ANDROID_NATIVE_CORE_EXPORTS,
	ANDROID_NATIVE_CORE_LIBRARY,
	ANDROID_NATIVE_CORE_TRIPLES,
	buildAndroidNativeCore,
	isAndroidNativeAbi,
	nativeCoreMetadata,
	resolveNativeCoreNdk,
	resolveZigExecutable,
	stageNativeCoreLibrary,
} from "./android/native-core.js";
export type {
	AndroidNativeCoreArtifact,
	AndroidNativeCoreMetadata,
	BuildAndroidNativeCoreOptions,
} from "./android/native-core.js";

export {
	androidNdkCandidates,
	androidSdkCandidates,
	describeAndroidToolchain,
	detectAndroidNdk,
	detectAndroidSdk,
	detectGradle,
	detectJava,
	detectKotlinCompiler,
	findOnPath,
	resolveAndroidToolchain,
} from "./sdk/android.js";
export type {
	AndroidBuildTools,
	AndroidNdkInfo,
	AndroidPlatform,
	AndroidSdkInfo,
	AndroidToolchain,
	KotlinCompilerInfo,
} from "./sdk/android.js";

export { sanitizeArtifactName } from "./naming.js";
export { formatBytes, hasZipEntry, readZipEntries } from "./zip.js";
