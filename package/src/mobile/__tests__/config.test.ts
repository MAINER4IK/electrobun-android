import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ElectrobunConfig } from "../../config/ElectrobunConfig.js";
import { assertValidMobileConfig } from "../../config/validate.js";
import {
	deriveVersionCode,
	resolveMobileConfig,
	sanitizeAndroidPackageId,
} from "../config.js";
import { MobileBuildError, type MobileBuildErrorCode } from "../types.js";
import { writeFakeAndroidBun } from "./helpers.js";

const root = mkdtempSync(join(tmpdir(), "electrobun-mobile-config-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function baseConfig(overrides: Partial<ElectrobunConfig["build"]> = {}): ElectrobunConfig {
	return {
		app: {
			name: "Demo App",
			identifier: "com.example.demo",
			version: "1.2.3",
		},
		build: {
			views: {
				mainview: { entrypoint: "src/mainview/index.ts" },
			},
			copy: {
				"src/mainview/index.html": "views/mainview/index.html",
				"src/mainview/index.css": "views/mainview/index.css",
			},
			...overrides,
		},
	};
}

function expectBuildError(
	fn: () => unknown,
	code: MobileBuildErrorCode,
	messagePart: string,
): void {
	try {
		fn();
		throw new Error("expected the call to throw");
	} catch (error) {
		expect(error).toBeInstanceOf(MobileBuildError);
		const buildError = error as MobileBuildError;
		expect(buildError.code).toBe(code);
		expect(buildError.message).toContain(messagePart);
	}
}

describe("resolveMobileConfig", () => {
	test("uses one configured Bun entrypoint and inherits its bundler options on Android", () => {
		const projectRoot = mkdtempSync(join(root, "shared-main-"));
		writeFileSync(join(projectRoot, "shared.ts"), "export const entrypoint = true;");
		const binary = join(projectRoot, "bun");
		writeFakeAndroidBun(binary);
		const config = baseConfig({
			bun: { entrypoint: "shared.ts", define: { FEATURE: "true" }, minify: true },
			android: { bun: { binary } },
		});
		const resolve = () => resolveMobileConfig({ config, root: projectRoot, platform: "android" }).android;
		expect(resolve()?.bun).toMatchObject({
			entrypoint: join(projectRoot, "shared.ts"),
			bundler: { define: { FEATURE: "true" }, minify: true },
		});
		config.build!.android!.bun = false;
		expect(resolve()?.bun).toBeUndefined();
	});
	test("normalizes Android custom deep-link schemes and rejects reserved schemes", () => {
		const config = baseConfig();
		config.app.urlSchemes = ["Probe-App", "probe-app", "probe+v2"];
		expect(resolveMobileConfig({ config, root, platform: "android" }).android?.urlSchemes)
			.toEqual(["probe-app", "probe+v2"]);
		config.app.urlSchemes = ["https"];
		expectBuildError(() => resolveMobileConfig({ config, root, platform: "android" }),
			"invalid-config", "Unsupported Android URL scheme");
	});
	test("applies backward-compatible Android defaults", () => {
		const resolved = resolveMobileConfig({
			root,
			platform: "android",
			config: baseConfig(),
		});

		expect(resolved.startView).toBe("mainview");
		expect(resolved.startHtml).toBe("views/mainview/index.html");
		expect(resolved.buildFolder).toBe("build");
		expect(resolved.artifactFolder).toBe("artifacts");
		expect(resolved.android).toMatchObject({
			packageId: "com.example.demo",
			displayName: "Demo App",
			minSdk: 24,
			targetSdk: 36,
			versionCode: 10203,
			versionName: "1.2.3",
			abis: ["arm64-v8a"],
			orientation: "any",
			backend: "auto",
			format: "apk",
			permissions: ["android.permission.INTERNET"],
		});
		expect(resolved.app.displayName).toBe("Demo App");
	});

	test("keeps desktop-only projects working (no mobile config)", () => {
		const config = baseConfig();
		expect(config.build?.android).toBeUndefined();
		const android = resolveMobileConfig({ root, platform: "android", config });
		expect(android.android?.packageId).toBe("com.example.demo");
	});

	test("carries Electrobun Insights into the resolved config", () => {
		const resolved = resolveMobileConfig({
			root,
			platform: "android",
			config: {
				...baseConfig(),
				insights: { appId: "demo-insights", enabled: true },
			},
		});
		expect(resolved.insights).toEqual({ appId: "demo-insights", enabled: true });

		const disabled = resolveMobileConfig({
			root,
			platform: "android",
			config: { ...baseConfig(), insights: { appId: "demo-insights" } },
		});
		expect(disabled.insights).toEqual({ appId: "demo-insights", enabled: false });

		expect(resolveMobileConfig({ root, platform: "android", config: baseConfig() }).insights)
			.toBeUndefined();
	});

	test("honors explicit Android configuration", () => {
		const resolved = resolveMobileConfig({
			root,
			platform: "android",
			mode: "release",
			config: baseConfig({
				buildFolder: "out/build",
				artifactFolder: "out/artifacts",
				android: {
					packageId: "com.example.custom",
					displayName: "Custom",
					minSdk: 26,
					targetSdk: 34,
					versionCode: 42,
					abis: ["arm64-v8a", "x86_64"],
					permissions: ["camera", "android.permission.READ_CONTACTS"],
					orientation: "portrait",
					backend: "gradle",
					format: "aab",
				},
			}),
		});

		expect(resolved.mode).toBe("release");
		expect(resolved.buildFolder).toBe("out/build");
		expect(resolved.artifactFolder).toBe("out/artifacts");
		expect(resolved.android).toMatchObject({
			packageId: "com.example.custom",
			displayName: "Custom",
			minSdk: 26,
			targetSdk: 34,
			versionCode: 42,
			abis: ["arm64-v8a", "x86_64"],
			orientation: "portrait",
			backend: "gradle",
			format: "aab",
		});
		expect(resolved.android?.permissions).toEqual([
			"android.permission.INTERNET",
			"android.permission.CAMERA",
			"android.permission.READ_CONTACTS",
		]);
	});

	test("a CLI start view overrides the platform setting", () => {
		const config = baseConfig({
			views: {
				mainview: { entrypoint: "src/mainview/index.ts" },
				settings: { entrypoint: "src/settings/index.ts" },
			},
			copy: {
				"src/mainview/index.html": "views/mainview/index.html",
				"src/settings/index.html": "views/settings/index.html",
			},
		});
		const resolved = resolveMobileConfig({
			root,
			platform: "android",
			config,
			startView: "settings",
		});
		expect(resolved.startView).toBe("settings");
		expect(resolved.startHtml).toBe("views/settings/index.html");
	});

	test("rejects invalid Android SDK levels", () => {
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ android: { minSdk: 10 } }),
				}),
			"invalid-config",
			"minSdk",
		);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ android: { minSdk: 30, targetSdk: 29 } }),
				}),
			"invalid-config",
			"targetSdk",
		);
	});

	test("rejects unsupported ABI, backend, format and orientation", () => {
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ android: { abis: ["mips" as never] } }),
				}),
			"invalid-config",
			"ABI",
		);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ android: { backend: "ant" as never } }),
				}),
			"invalid-config",
			"backend",
		);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ android: { format: "zip" as never } }),
				}),
			"invalid-config",
			"format",
		);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ android: { orientation: "diagonal" as never } }),
				}),
			"invalid-config",
			"orientation",
		);
	});

	test("resolves the x86_64 Bun runtime for an x86_64 app", () => {
		const projectRoot = join(root, "bun-x64");
		mkdirSync(join(projectRoot, "src", "bun"), { recursive: true });
		writeFileSync(join(projectRoot, "src", "bun", "index.ts"), "console.log('bun');\n");
		const binary = join(projectRoot, "build", "mobile", "runtime", "x86_64", "bun");
		writeFakeAndroidBun(binary, 62);

		const resolved = resolveMobileConfig({
			root: projectRoot,
			platform: "android",
			config: baseConfig({
				android: {
					abis: ["x86_64"],
					bun: { entrypoint: "src/bun/index.ts" },
				},
			}),
		});

		expect(resolved.android?.bun?.abi).toBe("x86_64");
		expect(resolved.android?.bun?.binary).toBe(binary);
	});

	test("requires the matching ABI when the Bun runtime is enabled", () => {
		const projectRoot = join(root, "bun-abi");
		mkdirSync(join(projectRoot, "src", "bun"), { recursive: true });
		writeFileSync(join(projectRoot, "src", "bun", "index.ts"), "console.log('bun');\n");
		const binary = join(projectRoot, "bun");
		writeFakeAndroidBun(binary);

		expectBuildError(
			() =>
				resolveMobileConfig({
					root: projectRoot,
					platform: "android",
					config: baseConfig({
						android: {
							abis: ["x86_64"],
							bun: { entrypoint: "src/bun/index.ts", binary },
						},
					}),
				}),
			"invalid-config",
			'requires the "arm64-v8a" ABI',
		);

		const x64Binary = join(projectRoot, "bun-x64");
		writeFakeAndroidBun(x64Binary, 62);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root: projectRoot,
					platform: "android",
					config: baseConfig({
						android: {
							abis: ["arm64-v8a"],
							bun: { entrypoint: "src/bun/index.ts", binary: x64Binary },
						},
					}),
				}),
			"invalid-config",
			'requires the "x86_64" ABI',
		);
	});

	test("rejects an unknown start view and missing HTML", () => {
		expectBuildError(
			() => resolveMobileConfig({ root, platform: "android", config: baseConfig(), startView: "nope" }),
			"invalid-config",
			"Unknown start view",
		);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ copy: { "src/mainview/index.ts": "views/mainview/index.js" } }),
				}),
			"invalid-config",
			"HTML",
		);
	});

	test("rejects ambiguous HTML documents", () => {
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({
						copy: {
							"src/a.html": "a.html",
							"src/b.html": "b.html",
						},
					}),
				}),
			"invalid-config",
			"Could not determine",
		);
	});

	test("rejects absolute build and artifact folders", () => {
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ buildFolder: "/tmp/out" }),
				}),
			"invalid-config",
			"buildFolder",
		);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ artifactFolder: "../escape" }),
				}),
			"invalid-config",
			"artifactFolder",
		);
	});

	test("rejects malformed Android versions and build numbers", () => {
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({ android: { versionCode: 0 } }),
				}),
			"invalid-config",
			"versionCode",
		);
	});

	test("reserves built-in updater plugin and validates capability commands", () => {
		const config = baseConfig({
			android: {
				capabilities: {
					install: {
						allow: [
							"updater:status",
							"updater:install",
							"updater:openInstallSettings",
						],
						authorities: ["com.example.provider"],
					},
				},
			},
		});
		const resolved = resolveMobileConfig({ config, root, platform: "android" });
		expect(resolved.android?.capabilities?.["install"]?.allow).toContain("updater:install");

		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({
						android: {
							plugins: {
								updater: {
									className: "com.example.MyUpdater",
									sources: ["src/MyUpdater.kt"],
								},
							},
						},
					}),
				}),
			"invalid-config",
			"Invalid Kotlin plugin registration: updater",
		);
		expectBuildError(
			() =>
				resolveMobileConfig({
					root,
					platform: "android",
					config: baseConfig({
						android: {
							capabilities: {
								install: { allow: ["updater:install", "missing:status"] },
							},
						},
					}),
				}),
			"invalid-config",
			"unregistered plugin: missing",
		);
	});
});

describe("identifier sanitizers", () => {
	test("sanitizes Android package ids", () => {
		expect(sanitizeAndroidPackageId("com.Example.My-App")).toBe("com.example.my.app");
		expect(sanitizeAndroidPackageId("1password")).toBe("a1password.app");
		expect(sanitizeAndroidPackageId("")).toBe("dev.electrobun.app");
	});

	test("derives Android version codes from SemVer", () => {
		expect(deriveVersionCode("1.2.3")).toBe(10203);
		expect(deriveVersionCode("2.0.0")).toBe(20000);
		expect(deriveVersionCode("1")).toBe(10000);
		expect(deriveVersionCode("not-a-version")).toBe(1);
		expect(deriveVersionCode("99999.99.99")).toBe(999_999_999);
	});
});

describe("assertValidMobileConfig", () => {
	test("ignores projects without mobile configuration", () => {
		expect(() => assertValidMobileConfig(baseConfig())).not.toThrow();
	});

	test("surfaces mobile configuration errors", () => {
		expect(() =>
			assertValidMobileConfig(
				baseConfig({ android: { minSdk: 5 } }) as unknown as ElectrobunConfig,
			),
		).toThrow(/minSdk/);
	});
});
