import {
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
	copyFileSync,
	cpSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { formatBytes, hasZipEntry, normalizeZipSeparators, readZipEntries } from "../zip.js";
import {
	outputOf,
	systemRunner,
	type CommandResult,
	type CommandRunner,
} from "../exec.js";
import {
	resolveAndroidToolchain,
	type AndroidToolchain,
} from "../sdk/android.js";
import {
	MobileBuildError,
	type AndroidArtifactFormat,
	type AndroidBackend,
	type MobileBuildResult,
	type ResolvedMobileConfig,
} from "../types.js";
import { androidBuildRoot, generateAndroidProject, type AndroidProject } from "./project.js";
import {
	apksignerEnvironment,
	gradleSigningEnvironment,
	resolveAndroidSigning,
	SIGNING_ENV,
	type ResolvedAndroidSigning,
} from "./signing.js";
import {
	ANDROID_NATIVE_CORE_ABI,
	ANDROID_NATIVE_CORE_LIBRARY,
} from "./native-core.js";

export interface BuildAndroidOptions {
	config: ResolvedMobileConfig;
	runner?: CommandRunner;
	/** `build.buildFolder` override. */
	buildFolder?: string;
	/** Exact artifact output directory; defaults to `<artifactFolder>/android`. */
	outDir?: string;
	/** `build.android.backend` override (CLI `--backend`). */
	backend?: AndroidBackend;
	/** `build.android.format` override (CLI `--format`). */
	format?: AndroidArtifactFormat;
	/** Explicit SDK root (CLI `--sdk`). */
	sdkRoot?: string;
	/** Explicit Zig executable for the native core. */
	zig?: string;
	/** Explicit Android NDK root for the native core. */
	ndk?: string;
}

/**
 * Builds the Android app.
 *
 * Two backends are supported:
 * - `toolchain`: aapt2 + kotlinc + d8 + zipalign + apksigner, no Gradle install
 *   required. Produces APKs.
 * - `gradle`: runs the generated Gradle project; required for AAB output.
 */
export async function buildAndroidApp(
	options: BuildAndroidOptions,
): Promise<MobileBuildResult> {
	const { config } = options;
	if (!config.android) {
		throw new MobileBuildError("invalid-config", "Android configuration was not resolved.");
	}
	const android = config.android;
	const runner = options.runner ?? systemRunner;
	const format = options.format ?? android.format;

	const project = await generateAndroidProject(config, {
		buildFolder: options.buildFolder ?? config.buildFolder,
		runner,
		...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
		...(options.zig ? { zig: options.zig } : {}),
		...(options.ndk ? { ndk: options.ndk } : {}),
	});
	const artifactDir =
		options.outDir !== undefined
			? resolve(options.outDir)
			: resolve(config.root, config.artifactFolder, "android");
	mkdirSync(artifactDir, { recursive: true });

	const toolchain = resolveAndroidToolchain({
		targetSdk: android.targetSdk,
		...(options.sdkRoot ? { sdkRoot: options.sdkRoot } : {}),
	});

	const requestedBackend = options.backend ?? android.backend;
	const backend: Exclude<AndroidBackend, "auto"> =
		requestedBackend === "auto" ? (toolchain.gradle ? "gradle" : "toolchain") : requestedBackend;

	if (format === "aab" && backend === "toolchain") {
		throw new MobileBuildError(
			"invalid-config",
			"App bundles (AAB) require the Gradle backend.",
			[
				'Install Gradle and set build.android.backend to "gradle" (or leave "auto").',
				'Use build.android.format: "apk" with the bundled toolchain.',
			],
		);
	}

	if (backend === "gradle" && !toolchain.gradle) {
		throw new MobileBuildError(
			"missing-toolchain",
			"The Gradle backend was requested but Gradle was not found.",
			[
				"Install Gradle and set GRADLE_HOME (or put gradle on PATH).",
				'Use build.android.backend: "toolchain" to build APKs without Gradle.',
			],
		);
	}

	let artifact: string;
	let signing: MobileBuildResult["signing"];
	let warnings: string[] = [];
	let details: string[];

	if (backend === "gradle") {
		const gradleResult = buildWithGradle({
			config,
			project,
			toolchain,
			runner,
			format,
			artifactDir,
		});
		artifact = gradleResult.artifact;
		signing = gradleResult.signing;
		warnings = gradleResult.warnings;
		details = gradleResult.details;
	} else {
		const toolchainResult = buildWithToolchain({
			config,
			project,
			toolchain,
			runner,
			format,
			artifactDir,
		});
		artifact = toolchainResult.artifact;
		signing = toolchainResult.signing;
		warnings = toolchainResult.warnings;
		details = toolchainResult.details;
	}

	if (!existsSync(artifact)) {
		throw new MobileBuildError(
			"artifact-missing",
			`The Android build finished but no artifact exists at ${artifact}.`,
			["Re-run the build with --verbose to inspect the toolchain output."],
		);
	}

	const validation =
		format === "aab"
			? validateAabArtifact({
					file: artifact,
					config,
					runner,
					jarsigner: hostTool(toolchain.java, "jarsigner"),
				})
			: validateApkArtifact({
					file: artifact,
					config,
					runner,
					aapt2: toolchain.aapt2,
					apksigner: toolchain.apksigner,
					requireSignature: signing === "debug" || signing === "release",
				});

	if (!validation.valid) {
		throw new MobileBuildError(
			"validation-failed",
			`The Android ${format.toUpperCase()} did not pass validation.`,
			validation.details,
		);
	}

	// Validation throws on structural problems, so a returned build is
	// structurally valid. An unsigned release still is not installable (APK) or
	// uploadable as is (AAB), so it keeps a warning naming the next step.
	if (signing === "unsigned") {
		warnings = [
			...warnings,
			format === "aab"
				? "Release bundle is unsigned; sign it before uploading, or let Play App Signing sign it."
				: "Release APK is unsigned and cannot be installed until you sign it with apksigner.",
		];
	}
	const validated = true;

	return {
		platform: "android",
		mode: config.mode,
		artifact,
		projectDir: project.projectDir,
		assetsDir: project.assetsDir,
		validated,
		details: [...details, ...validation.details],
		warnings,
		...(signing ? { signing } : {}),
	};
}

interface BackendBuildInput {
	config: ResolvedMobileConfig;
	project: AndroidProject;
	toolchain: AndroidToolchain;
	runner: CommandRunner;
	format: AndroidArtifactFormat;
	artifactDir: string;
}

interface BackendBuildResult {
	artifact: string;
	signing: MobileBuildResult["signing"];
	warnings: string[];
	details: string[];
}

/** The Gradle backend consumes the same generated project, so both stay in sync. */
function buildWithGradle(input: BackendBuildInput): BackendBuildResult {
	const { config, project, toolchain, runner, format, artifactDir } = input;
	const android = config.android!;
	const gradle = toolchain.gradle;
	if (!gradle) {
		throw new MobileBuildError("missing-toolchain", "Gradle was not found.");
	}
	const release = config.mode === "release";
	const signing = resolveAndroidSigning({
		...(android.signing ? { signing: android.signing } : {}),
		root: config.root,
		// Debug builds use AGP's debug key, so a configured but absent release
		// keystore must not fail them.
		requireKeystore: release,
	});

	writeFileSync(
		join(project.projectDir, "local.properties"),
		`sdk.dir=${toolchain.sdk.root.replace(/\\/g, "/")}\n`,
	);

	const task =
		format === "aab"
			? release
				? "bundleRelease"
				: "bundleDebug"
			: release
				? "assembleRelease"
				: "assembleDebug";

	runTool(runner, {
		file: gradle,
		args: ["--no-daemon", "--console=plain", "-p", project.projectDir, task],
		label: `Gradle ${task}`,
		env: gradleEnvironment(toolchain, signing),
	});

	const outputsDir = join(project.projectDir, "app", "build", "outputs");
	const extension = format === "aab" ? ".aab" : ".apk";
	const variant = release ? "release" : "debug";
	const variantDir =
		format === "aab"
			? join(outputsDir, "bundle", variant)
			: join(outputsDir, "apk", variant);
	const produced =
		findNewest(variantDir, extension) ??
		findNewest(outputsDir, extension);
	if (!produced) {
		throw new MobileBuildError(
			"artifact-missing",
			`Gradle completed but produced no ${extension} under ${outputsDir}.`,
			[`Run "gradle -p ${project.projectDir} ${task}" manually to inspect the output.`],
		);
	}

	const artifact = join(
		artifactDir,
		`${project.artifactName}.${format === "aab" ? "aab" : "apk"}`,
	);
	const unsigned = /-unsigned\./i.test(produced);
	const warnings: string[] = [];

	if (format === "apk" && release && unsigned) {
		if (signing) {
			// AGP leaves release APKs unsigned without a signingConfig; sign the
			// produced file here so Gradle and the bundled toolchain agree.
			signBuiltApk({
				toolchain,
				runner,
				source: produced,
				artifact,
				signing,
			});
			warnings.push(
				"Gradle produced an unsigned release APK; it was signed with build.android.signing.",
			);
		} else {
			copyFileSync(produced, artifact);
			warnings.push(
				"Gradle produced an unsigned release APK. Configure signing or sign it with apksigner before installing.",
			);
		}
	} else {
		copyFileSync(produced, artifact);
	}

	const signingResult: MobileBuildResult["signing"] = unsigned && !signing
		? "unsigned"
		: format === "aab"
			? release
				? signing
					? "release"
					: "unsigned"
				: "debug"
			: release
				? "release"
				: "debug";

	return {
		artifact,
		signing: signingResult,
		warnings,
		details: [
			`backend: gradle`,
			`task: ${task}`,
			`artifact: ${basename(artifact)} (${formatBytes(statSync(artifact).size)})`,
		],
	};
}

/** Signs an already-aligned APK with apksigner, passwords passed via the environment. */
function signBuiltApk(input: {
	toolchain: AndroidToolchain;
	runner: CommandRunner;
	source: string;
	artifact: string;
	signing: ResolvedAndroidSigning;
}): void {
	const { toolchain, runner, source, artifact, signing } = input;
	runTool(runner, {
		file: toolchain.apksigner,
		args: [
			"sign",
			"--ks",
			signing.keystore,
			"--ks-pass",
			`env:${SIGNING_ENV.storePassword}`,
			"--key-pass",
			`env:${SIGNING_ENV.keyPassword}`,
			"--ks-key-alias",
			signing.keyAlias,
			"--out",
			artifact,
			source,
		],
		label: "apksigner sign (release)",
		env: apksignerEnvironment(signing, jvmEnvironment(toolchain)),
	});
}

/** The bundled-toolchain backend (aapt2 + kotlinc + d8 + zipalign + apksigner). */
function buildWithToolchain(input: BackendBuildInput): BackendBuildResult {
	const { config, project, toolchain, runner, format, artifactDir } = input;
	const android = config.android!;
	const kotlin = toolchain.kotlin;
	if (!kotlin) {
		throw new MobileBuildError(
			"missing-toolchain",
			"The bundled Android toolchain needs a Kotlin compiler but none was found.",
			[
				"Install Kotlin (kotlinc) or open Android Studio once so its bundled compiler is available.",
				'Alternatively install Gradle and use build.android.backend: "gradle".',
			],
		);
	}
	if (format === "aab") {
		throw new MobileBuildError(
			"invalid-config",
			"The bundled toolchain builds APKs only; use the Gradle backend for AAB output.",
		);
	}

	const mainDir = join(project.projectDir, "app", "src", "main");
	const intermediates = join(project.projectDir, "build-toolchain");
	rmSync(intermediates, { recursive: true, force: true });
	mkdirSync(intermediates, { recursive: true });

	const env = jvmEnvironment(toolchain);
	const javaHome = dirname(dirname(toolchain.java));
	const jar = hostTool(toolchain.java, "jar");
	const keytool = hostTool(toolchain.java, "keytool");
	const delimiter = process.platform === "win32" ? ";" : ":";

	const compiledResources = join(intermediates, "resources.zip");
	runTool(runner, {
		file: toolchain.aapt2,
		args: ["compile", "--dir", join(mainDir, "res"), "-o", compiledResources],
		label: "aapt2 compile",
	});

	const unaligned = join(intermediates, "base-unaligned.apk");
	runTool(runner, {
		file: toolchain.aapt2,
		args: [
			"link",
			"-o",
			unaligned,
			"-I",
			toolchain.platform.androidJar,
			"--manifest",
			project.manifestPath,
			"-A",
			join(mainDir, "assets"),
			"--min-sdk-version",
			String(android.minSdk),
			"--target-sdk-version",
			String(android.targetSdk),
			"--version-code",
			String(android.versionCode),
			"--version-name",
			android.versionName,
			"--auto-add-overlay",
			...(config.mode === "debug" ? ["--debug-mode"] : []),
			compiledResources,
		],
		label: "aapt2 link",
	});

	const classesDir = join(intermediates, "classes");
	mkdirSync(classesDir, { recursive: true });
	const classesJar = join(intermediates, "classes.jar");
	const kotlinSources = listFiles(join(mainDir, "kotlin")).filter((file) => file.endsWith(".kt"));
	runTool(runner, {
		file: toolchain.java,
		args: [
			"-cp",
			kotlin.compilerJar,
			"org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
			"-no-stdlib",
			"-no-reflect",
			"-jvm-target",
			"17",
			"-classpath",
			[toolchain.platform.androidJar, kotlin.stdlibJar].join(delimiter),
			"-d",
			classesDir,
			...kotlinSources,
		],
		label: "kotlinc",
		env,
	});

	runTool(runner, {
		file: jar,
		args: ["--create", "--file", classesJar, "-C", classesDir, "."],
		label: "jar (classes)",
		env: { JAVA_HOME: javaHome },
	});

	const dexDir = join(intermediates, "dex");
	mkdirSync(dexDir, { recursive: true });
	runTool(runner, {
		file: toolchain.d8,
		args: [
			"--lib",
			toolchain.platform.androidJar,
			"--min-api",
			String(android.minSdk),
			"--output",
			dexDir,
			classesJar,
			kotlin.stdlibJar,
		],
		label: "d8",
		env: { JAVA_HOME: javaHome },
	});

	const dexFiles = readdirSync(dexDir).filter((file) => file.endsWith(".dex")).sort();
	if (dexFiles.length === 0) {
		throw new MobileBuildError(
			"build-failed",
			"d8 produced no dex files.",
			[`Inspect ${dexDir} and the d8 output above.`],
		);
	}
	runTool(runner, {
		file: jar,
		args: ["--update", "--file", unaligned, "-C", dexDir, ...dexFiles],
		label: "jar (dex)",
		env: { JAVA_HOME: javaHome },
	});

	/**
	 * Native libraries live at `lib/<abi>/...`, which aapt2 does not read from
	 * `-A assets`. Stage the generated jniLibs tree under the legacy `lib/`
	 * prefix and add it to the APK; `extractNativeLibs=true` makes the installer
	 * unpack them into `applicationInfo.nativeLibraryDir`.
	 */
	const jniLibsDir = join(mainDir, "jniLibs");
	if (existsSync(jniLibsDir)) {
		const staged = join(intermediates, "jniLibs");
		cpSync(jniLibsDir, join(staged, "lib"), { recursive: true });
		runTool(runner, {
			file: jar,
			args: ["--update", "--file", unaligned, "-C", staged, "lib"],
			label: "jar (jniLibs)",
			env: { JAVA_HOME: javaHome },
		});
	}

	// aapt2 on Windows writes `assets\...` (and mixed `assets/www\...`);
	// Android resolves assets with `/`, so normalize every entry name.
	normalizeZipSeparators(unaligned);

	const aligned = join(intermediates, "base-aligned.apk");
	runTool(runner, {
		file: toolchain.zipalign,
		args: ["-f", "-p", "4", unaligned, aligned],
		label: "zipalign",
	});

	const artifact = join(artifactDir, `${project.artifactName}.apk`);
	const signing = signApk({
		config,
		toolchain,
		runner,
		aligned,
		artifact,
		keytool,
		javaHome,
	});

	return {
		artifact,
		signing,
		warnings: [],
		details: [
			"backend: toolchain",
			`artifact: ${basename(artifact)} (${formatBytes(statSync(artifact).size)})`,
			...(signing === "unsigned" ? ["signing: none (release APK left unsigned)"] : [`signing: ${signing}`]),
		],
	};
}

interface SignApkInput {
	config: ResolvedMobileConfig;
	toolchain: AndroidToolchain;
	runner: CommandRunner;
	aligned: string;
	artifact: string;
	keytool: string;
	javaHome: string;
}

function signApk(input: SignApkInput): NonNullable<MobileBuildResult["signing"]> {
	const { config, toolchain, runner, aligned, artifact, keytool, javaHome } = input;
	const android = config.android!;

	if (config.mode === "debug") {
		// Android's debug key must stay stable across builds, otherwise every
		// rebuild is a different signer and `adb install -r` refuses the update.
		// Keep it outside the wiped intermediates directory.
		const keystore = debugKeystorePath(config);
		mkdirSync(dirname(keystore), { recursive: true });
		if (!existsSync(keystore)) {
			runTool(runner, {
				file: keytool,
				args: [
					"-genkeypair",
					"-keystore",
					keystore,
					"-storepass",
					"android",
					"-keypass",
					"android",
					"-alias",
					"androiddebugkey",
					"-keyalg",
					"RSA",
					"-keysize",
					"2048",
					"-validity",
					"10000",
					"-dname",
					"CN=Android Debug,O=Android,C=US",
				],
				label: "keytool (debug keystore)",
				env: { JAVA_HOME: javaHome },
			});
		}
		runTool(runner, {
			file: toolchain.apksigner,
			args: [
				"sign",
				"--ks",
				keystore,
				"--ks-pass",
				"pass:android",
				"--key-pass",
				"pass:android",
				"--ks-key-alias",
				"androiddebugkey",
				"--out",
				artifact,
				aligned,
			],
			label: "apksigner sign (debug)",
			env: { JAVA_HOME: javaHome },
		});
		return "debug";
	}

	const signing = resolveAndroidSigning({
		...(android.signing ? { signing: android.signing } : {}),
		root: config.root,
	});
	if (!signing) {
		copyFileSync(aligned, artifact);
		return "unsigned";
	}

	runTool(runner, {
		file: toolchain.apksigner,
		args: [
			"sign",
			"--ks",
			signing.keystore,
			"--ks-pass",
			`env:${SIGNING_ENV.storePassword}`,
			"--key-pass",
			`env:${SIGNING_ENV.keyPassword}`,
			"--ks-key-alias",
			signing.keyAlias,
			"--out",
			artifact,
			aligned,
		],
		label: "apksigner sign (release)",
		env: apksignerEnvironment(signing, { JAVA_HOME: javaHome }),
	});
	return "release";
}

export interface ValidateApkInput {
	file: string;
	config: ResolvedMobileConfig;
	runner: CommandRunner;
	aapt2: string;
	apksigner: string;
	/** Debug/release-signed builds must verify; unsigned releases may skip it. */
	requireSignature: boolean;
}

export interface ArtifactValidation {
	valid: boolean;
	signed: boolean;
	details: string[];
}

/** Structural + signature validation of a built APK. */
export function validateApkArtifact(input: ValidateApkInput): ArtifactValidation {
	const { file, config, runner, aapt2, apksigner, requireSignature } = input;
	const android = config.android!;
	const details: string[] = [];
	let valid = true;

	const { entries, size } = readZipEntries(file);
	details.push(`apk size: ${formatBytes(size)}`);

	if (!hasZipEntry(entries, "AndroidManifest.xml")) {
		valid = false;
		details.push("missing: AndroidManifest.xml");
	}
	if (!entries.some((entry) => /^classes\d*\.dex$/.test(entry))) {
		valid = false;
		details.push("missing: classes.dex");
	}
	if (!entries.some((entry) => entry.startsWith("resources.arsc") || entry.startsWith("res/"))) {
		valid = false;
		details.push("missing: compiled resources");
	}
	const payload = `assets/www/${config.startHtml.replace(/\\/g, "/")}`;
	if (!hasZipEntry(entries, payload)) {
		valid = false;
		details.push(`missing payload: ${payload}`);
	} else {
		details.push(`payload: ${payload}`);
	}

	if (android.bun) {
		const abi = ANDROID_NATIVE_CORE_ABI;
		const runtimeEntry = `lib/${abi}/libbun.so`;
		if (!hasZipEntry(entries, runtimeEntry)) {
			valid = false;
			details.push(`missing Bun runtime: ${runtimeEntry}`);
		} else {
			details.push(`bun runtime: ${runtimeEntry}`);
		}
		if (!hasZipEntry(entries, "assets/bun/main.js")) {
			valid = false;
			details.push("missing Bun main process: assets/bun/main.js");
		} else {
			details.push("bun main: assets/bun/main.js");
		}
		const coreEntry = `lib/${abi}/${ANDROID_NATIVE_CORE_LIBRARY}`;
		if (!hasZipEntry(entries, coreEntry)) {
			valid = false;
			details.push(`missing native core: ${coreEntry}`);
		} else {
			details.push(`native core: ${coreEntry}`);
		}
	}

	const badging = runner.run(aapt2, ["dump", "badging", file]);
	if (badging.code !== 0) {
		valid = false;
		details.push(`aapt2 dump badging failed: ${lastLine(badging)}`);
	} else {
		const parsed = parseBadging(badging.stdout);
		if (parsed.packageName !== android.packageId) {
			valid = false;
			details.push(
				`package mismatch: expected ${android.packageId}, found ${parsed.packageName ?? "none"}`,
			);
		} else {
			details.push(`package: ${parsed.packageName}`);
		}
		if (String(android.versionCode) !== parsed.versionCode) {
			valid = false;
			details.push(
				`versionCode mismatch: expected ${android.versionCode}, found ${parsed.versionCode ?? "none"}`,
			);
		}
		if (parsed.versionName && parsed.versionName !== android.versionName) {
			details.push(
				`versionName: ${parsed.versionName} (configured ${android.versionName})`,
			);
		}
		if (parsed.minSdk && Number(parsed.minSdk) !== android.minSdk) {
			valid = false;
			details.push(
				`minSdk mismatch: expected ${android.minSdk}, found ${parsed.minSdk}`,
			);
		}
		if (parsed.targetSdk && Number(parsed.targetSdk) !== android.targetSdk) {
			valid = false;
			details.push(
				`targetSdk mismatch: expected ${android.targetSdk}, found ${parsed.targetSdk}`,
			);
		}
		if (!parsed.launchableActivity) {
			valid = false;
			details.push("missing launchable activity");
		} else {
			details.push(`launchable activity: ${parsed.launchableActivity}`);
		}
		details.push(
			`minSdk ${parsed.minSdk ?? "?"} / targetSdk ${parsed.targetSdk ?? "?"}`,
		);
	}

	const verify = runner.run(apksigner, ["verify", "--verbose", file]);
	const schemes = parseSignatureSchemes(verify.stdout);
	const signed = verify.code === 0 && schemes.length > 0;
	if (signed) {
		details.push(`signature: verified (${schemes.join(", ")})`);
	} else if (requireSignature) {
		valid = false;
		details.push(`signature: not verified (${lastLine(verify) || "apksigner failed"})`);
	} else {
		details.push("signature: none (unsigned APK)");
	}

	return { valid, signed, details };
}

export interface ValidateAabInput {
	file: string;
	config: ResolvedMobileConfig;
	runner: CommandRunner;
	/** jarsigner from the same JDK used by the Gradle toolchain. */
	jarsigner?: string;
}

/** App bundles are a ZIP of module files; validate the module payload. */
export function validateAabArtifact(input: ValidateAabInput): ArtifactValidation {
	const { file, config, runner, jarsigner } = input;
	const details: string[] = [];
	let valid = true;

	const { entries, size } = readZipEntries(file);
	details.push(`aab size: ${formatBytes(size)}`);
	if (!hasZipEntry(entries, "BundleConfig.pb")) {
		valid = false;
		details.push("missing: BundleConfig.pb");
	}
	if (!hasZipEntry(entries, "base/manifest/AndroidManifest.xml")) {
		valid = false;
		details.push("missing: base/manifest/AndroidManifest.xml");
	}
	if (!entries.some((entry) => /^base\/dex\/classes\d*\.dex$/.test(entry))) {
		valid = false;
		details.push("missing: base/dex/classes.dex");
	}
	const payload = `base/assets/www/${config.startHtml.replace(/\\/g, "/")}`;
	if (!hasZipEntry(entries, payload)) {
		valid = false;
		details.push(`missing payload: ${payload}`);
	} else {
		details.push(`payload: ${payload}`);
	}

	if (config.android?.bun) {
		const abi = ANDROID_NATIVE_CORE_ABI;
		for (const [label, entry] of [
			["Bun runtime", `base/lib/${abi}/libbun.so`],
			["Bun main process", "base/assets/bun/main.js"],
			["native core", `base/lib/${abi}/${ANDROID_NATIVE_CORE_LIBRARY}`],
		] as const) {
			if (!hasZipEntry(entries, entry)) {
				valid = false;
				details.push(`missing ${label}: ${entry}`);
			} else {
				details.push(`${label}: ${entry}`);
			}
		}
	}

	// Bundles are signed with jarsigner, not apksigner; Gradle only signs them
	// when a signingConfig exists. Report what we can prove without claiming more.
	if (jarsigner) {
		let verified = false;
		try {
			const verify = runner.run(jarsigner, ["-verify", file]);
			verified = verify.code === 0 && /jar verified/i.test(verify.stdout);
		} catch {
			verified = false;
		}
		details.push(
			verified
				? "signature: JAR verified"
				: "signature: not verified (unsigned bundle)",
		);
		return { valid, signed: verified, details };
	}

	details.push("signature: not checked (no jarsigner available)");
	return { valid, signed: false, details };
}

interface ParsedBadging {
	packageName?: string;
	versionCode?: string;
	versionName?: string;
	minSdk?: string;
	targetSdk?: string;
	launchableActivity?: string;
}

export function parseBadging(output: string): ParsedBadging {
	const packageLine = /^package:\s+name='([^']+)'(?:[^\n]*?)versionCode='([^']+)'(?:[^\n]*?)versionName='([^']*)'/m.exec(
		output,
	);
	const minSdk = readBadgingValue(output, "minSdkVersion") ?? readBadgingValue(output, "sdkVersion");
	const targetSdk = readBadgingValue(output, "targetSdkVersion");
	const launchable = /^launchable-activity:\s+name='([^']+)'/m.exec(output)?.[1];
	return {
		...(packageLine?.[1] ? { packageName: packageLine[1] } : {}),
		...(packageLine?.[2] ? { versionCode: packageLine[2] } : {}),
		...(packageLine?.[3] !== undefined ? { versionName: packageLine[3] } : {}),
		...(minSdk ? { minSdk } : {}),
		...(targetSdk ? { targetSdk } : {}),
		...(launchable ? { launchableActivity: launchable } : {}),
	};
}

function readBadgingValue(output: string, key: string): string | undefined {
	const match = new RegExp(`^${key}:'([^']*)'`, "m").exec(output);
	return match?.[1];
}

function parseSignatureSchemes(output: string): string[] {
	const schemes: string[] = [];
	for (const line of output.split(/\r?\n/)) {
		const match = /^Verified using v(\d) scheme \(([^)]+)\): true$/.exec(line.trim());
		if (match?.[2]) schemes.push(`v${match[1]}: ${match[2]}`);
	}
	return schemes;
}

function lastLine(result: CommandResult): string {
	const trimmed = outputOf(result).split(/\r?\n/).filter(Boolean);
	return trimmed[trimmed.length - 1] ?? "";
}

interface RunToolInput {
	file: string;
	args: string[];
	label: string;
	env?: Record<string, string>;
}

/** Runs a toolchain command and turns a non-zero exit into an actionable error. */
export function runTool(runner: CommandRunner, input: RunToolInput): CommandResult {
	const result = runner.run(input.file, input.args, input.env ? { env: input.env } : {});
	if (result.code !== 0) {
		const output = outputOf(result).split(/\r?\n/).filter(Boolean);
		throw new MobileBuildError(
			"build-failed",
			`${input.label} failed with exit code ${result.code}.`,
			[
				`Command: ${result.command}`,
				...output.slice(-15),
			],
		);
	}
	return result;
}

function jvmEnvironment(toolchain: AndroidToolchain): Record<string, string> {
	return { JAVA_HOME: dirname(dirname(toolchain.java)) };
}

function gradleEnvironment(
	toolchain: AndroidToolchain,
	signing: ResolvedAndroidSigning | undefined,
): Record<string, string> {
	const env: Record<string, string> = {
		JAVA_HOME: dirname(dirname(toolchain.java)),
		ANDROID_HOME: toolchain.sdk.root,
		ANDROID_SDK_ROOT: toolchain.sdk.root,
	};
	if (!signing) return env;
	return gradleSigningEnvironment(signing, env);
}

/** JDK tool next to `java` (jar/keytool), falling back to PATH. */
function hostTool(java: string, name: string): string {
	const extension = process.platform === "win32" ? ".exe" : "";
	const candidate = join(dirname(java), `${name}${extension}`);
	return existsSync(candidate) ? candidate : name;
}

function listFiles(directory: string, prefix = ""): string[] {
	if (!existsSync(directory)) return [];
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		const absolute = join(directory, entry.name);
		if (entry.isDirectory()) {
			files.push(...listFiles(absolute, relative));
		} else if (entry.isFile()) {
			files.push(absolute);
		}
	}
	return files;
}

/** Newest file with the requested extension under a directory tree. */
function findNewest(directory: string, extension: string): string | undefined {
	let newest: { file: string; mtime: number } | undefined;
	for (const file of walk(directory)) {
		if (!file.endsWith(extension)) continue;
		const mtime = statSync(file).mtimeMs;
		if (!newest || mtime > newest.mtime) newest = { file, mtime };
	}
	return newest?.file;
}

function walk(directory: string): string[] {
	if (!existsSync(directory)) return [];
	const files: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const absolute = join(directory, entry.name);
		if (entry.isDirectory()) files.push(...walk(absolute));
		else if (entry.isFile()) files.push(absolute);
	}
	return files;
}

/** Default artifact folder used when `--out` is not supplied. */
export function androidArtifactDir(config: ResolvedMobileConfig): string {
	return resolve(config.root, config.artifactFolder, "android");
}

/**
 * Stable debug signing key.
 *
 * It lives in `<buildFolder>/mobile/`, not in the per-build intermediates
 * directory that the toolchain wipes, so repeated builds keep one signer and
 * `adb install -r` can update an already installed debug app.
 */
export function debugKeystorePath(config: ResolvedMobileConfig): string {
	return resolve(config.root, config.buildFolder, "mobile", "debug.keystore");
}

/** Re-exported for the doctor command. */
export { androidBuildRoot };
