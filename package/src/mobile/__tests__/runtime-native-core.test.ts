import { describe, expect, test } from "bun:test";
import { ptr } from "bun:ffi";
import {
	AndroidNativeCore,
	installationOptions,
	insightsOptions,
	nativeCoreConfigFromEnv,
	restartCore,
	sanitizeInsightsAppId,
	type NativeCoreBindings,
	type NativeCoreConfig,
} from "../runtime/native-core.js";

function baseConfig(overrides: Partial<NativeCoreConfig> = {}): NativeCoreConfig {
	return {
		library: "C:\\app\\lib\\libElectrobunCore.so",
		storagePath: "C:\\app\\files",
		appId: "dev-electrobun-demo",
		version: "1.0.0",
		buildHash: "abc123",
		channel: "stable",
		...overrides,
	};
}

function fakeCore(
	options: {
		installationOk?: boolean;
		insightsOk?: boolean;
		trackOk?: boolean;
		lastError?: string | null;
		id?: string;
		/** Mirrors core policy: collection can stay off although it was requested. */
		collectionAllowed?: boolean;
	} = {},
) {
	const calls: string[] = [];
	const idBuffer = new Uint8Array(Buffer.from(`${options.id ?? "install-123"}\0`, "utf8"));
	const collectionAllowed = options.collectionAllowed ?? true;
	let collectionEnabled = false;
	let consent: boolean | null = null;
	const bindings: NativeCoreBindings = {
		installationConfigure(json) {
			calls.push(`installationConfigure:${json}`);
			return options.installationOk ?? true;
		},
		getInstallationId() {
			calls.push("getInstallationId");
			return ptr(idBuffer);
		},
		freeCoreString() {
			calls.push("freeCoreString");
		},
		insightsConfigure(json) {
			calls.push(`insightsConfigure:${json}`);
			return options.insightsOk ?? true;
		},
		insightsTrack(name, propertiesJson) {
			calls.push(`insightsTrack:${name}:${propertiesJson}`);
			return options.trackOk ?? true;
		},
		insightsIdentify(userId) {
			calls.push(`insightsIdentify:${userId}`);
		},
		insightsReset() {
			calls.push("insightsReset");
		},
		insightsSetEnabled(enabled) {
			calls.push(`insightsSetEnabled:${enabled}`);
			consent = enabled;
			collectionEnabled = collectionAllowed && enabled;
		},
		insightsGetState() {
			calls.push("insightsGetState");
			const json = JSON.stringify({
				configured: options.insightsOk ?? true,
				enabled: collectionEnabled,
				collectionAllowed,
				customEventsEnabled: true,
				stopped: false,
				consent,
			});
			return ptr(new Uint8Array(Buffer.from(`${json}\0`, "utf8")));
		},
		insightsFlush() {
			calls.push("insightsFlush");
		},
		insightsShutdown() {
			calls.push("insightsShutdown");
		},
		electrobun_core_last_error() {
			calls.push("lastError");
			return options.lastError ?? null;
		},
	};
	return { bindings, calls };
}

describe("sanitizeInsightsAppId", () => {
	test("replaces characters the native validator rejects", () => {
		expect(sanitizeInsightsAppId("dev.electrobun.hello-mobile")).toBe(
			"dev-electrobun-hello-mobile",
		);
		expect(sanitizeInsightsAppId("com.example/bad value")).toBe("com-example-bad-value");
	});

	test("keeps valid ids and falls back for empty input", () => {
		expect(sanitizeInsightsAppId("already_ok-123")).toBe("already_ok-123");
		expect(sanitizeInsightsAppId("...")).toBe("-");
		expect(sanitizeInsightsAppId("   ")).toBe("electrobun-android");
		expect(sanitizeInsightsAppId("a".repeat(200)).length).toBe(128);
	});
});

describe("nativeCoreConfigFromEnv", () => {
	test("reads the host-provided values", () => {
		const config = nativeCoreConfigFromEnv({
			ELECTROBUN_ANDROID_CORE_LIB: "/data/app/lib/libElectrobunCore.so",
			ELECTROBUN_ANDROID_STORAGE: "/data/user/0/dev.electrobun.hello/files",
			ELECTROBUN_ANDROID_APP_ID: "dev.electrobun.hello",
			ELECTROBUN_ANDROID_VERSION: "2.1.0",
			ELECTROBUN_ANDROID_BUILD_HASH: "deadbeef",
			ELECTROBUN_ANDROID_CHANNEL: "canary",
			ELECTROBUN_ANDROID_INSIGHTS_ENABLED: "true",
		});

		expect(config).toEqual({
			library: "/data/app/lib/libElectrobunCore.so",
			storagePath: "/data/user/0/dev.electrobun.hello/files",
			appId: "dev-electrobun-hello",
			version: "2.1.0",
			buildHash: "deadbeef",
			channel: "canary",
			enabled: true,
		});
	});

	test("falls back safely and leaves telemetry off", () => {
		const config = nativeCoreConfigFromEnv({});

		expect(config.appId).toBe("electrobun-android");
		expect(config.version).toBe("0.0.0");
		expect(config.buildHash).toBe("unknown");
		expect(config.channel).toBe("stable");
		expect(config.enabled).toBeUndefined();
		expect(config.library).toBeUndefined();
		expect(config.storagePath).toBeUndefined();
	});

	test("maps ELECTROBUN_ANDROID_ABI to the telemetry architecture", () => {
		expect(
			nativeCoreConfigFromEnv({ ELECTROBUN_ANDROID_ABI: "arm64-v8a" }).arch,
		).toBe("arm64");
		expect(nativeCoreConfigFromEnv({ ELECTROBUN_ANDROID_ABI: "x86_64" }).arch).toBe(
			"x64",
		);
	});

	test("ignores an unknown channel and non-boolean opt-in", () => {
		const config = nativeCoreConfigFromEnv({
			ELECTROBUN_ANDROID_CHANNEL: "nightly",
			ELECTROBUN_ANDROID_INSIGHTS_ENABLED: "maybe",
		});
		expect(config.channel).toBe("stable");
		expect(config.enabled).toBeUndefined();
	});
});

describe("native core JSON payloads", () => {
	test("insights options describe Android explicitly", () => {
		expect(insightsOptions(baseConfig({ enabled: true }))).toEqual({
			appId: "dev-electrobun-demo",
			storagePath: "C:\\app\\files",
			version: "1.0.0",
			buildHash: "abc123",
			channel: "stable",
			platform: "android",
			arch: "arm64",
			enabled: true,
		});
	});

	test("omits the collection flag unless it was set", () => {
		expect("enabled" in insightsOptions(baseConfig())).toBe(false);
	});

	test("installation options require a storage path", () => {
		expect(installationOptions(baseConfig())).toEqual({ storagePath: "C:\\app\\files" });
		expect(() =>
			installationOptions(nativeCoreConfigFromEnv({ ELECTROBUN_ANDROID_CORE_LIB: "x" })),
		).toThrow(/ELECTROBUN_ANDROID_STORAGE/);
	});
});

describe("restartCore", () => {
	test("shuts the previous core down and keeps the installation id stable", () => {
		const firstFake = fakeCore({ id: "install-stable" });
		const secondFake = fakeCore({ id: "install-stable" });
		const first = new AndroidNativeCore({
			config: baseConfig(),
			load: () => firstFake.bindings,
		});
		const second = new AndroidNativeCore({
			config: baseConfig(),
			load: () => secondFake.bindings,
		});

		const result = restartCore(first, () => second);

		expect(firstFake.calls.filter((call) => call === "insightsShutdown")).toHaveLength(1);
		expect(first.available).toBe(false);
		expect(second.available).toBe(true);
		expect(result.previous).toMatchObject({ available: true, installationId: "install-stable" });
		expect(result.current).toMatchObject({ available: true, installationId: "install-stable" });
		expect(result.stableInstallationId).toBe(true);
	});

	test("reports a changed installation id instead of assuming stability", () => {
		const first = new AndroidNativeCore({
			config: baseConfig(),
			load: () => fakeCore({ id: "install-one" }).bindings,
		});
		const second = new AndroidNativeCore({
			config: baseConfig(),
			load: () => fakeCore({ id: "install-two" }).bindings,
		});

		const result = restartCore(first, () => second);

		expect(result.stableInstallationId).toBe(false);
		expect(result.current.installationId).toBe("install-two");
	});

	test("handles a first initialization without a previous core", () => {
		const core = new AndroidNativeCore({
			config: baseConfig(),
			load: () => fakeCore().bindings,
		});

		const result = restartCore(undefined, () => core);

		expect(result.previous).toBeNull();
		expect(result.current.available).toBe(true);
		expect(result.stableInstallationId).toBe(false);
	});
});

describe("AndroidNativeCore", () => {
	test("initializes the real exported calls and reads the installation id", () => {
		const fake = fakeCore({ id: "install-abc" });
		const libraries: string[] = [];
		const core = new AndroidNativeCore({
			config: baseConfig(),
			load: (library) => {
				libraries.push(library);
				return fake.bindings;
			},
		});

		expect(libraries).toEqual(["C:\\app\\lib\\libElectrobunCore.so"]);
		expect(core.available).toBe(true);
		expect(core.installationId).toBe("install-abc");
		expect(core.status()).toMatchObject({
			available: true,
			configured: true,
			insights: true,
			enabled: false,
			installationId: "install-abc",
			appId: "dev-electrobun-demo",
			channel: "stable",
			error: null,
		});
		expect(fake.calls[0]).toBe(
			'installationConfigure:{"storagePath":"C:\\\\app\\\\files"}',
		);
		expect(fake.calls[1]).toContain('"platform":"android"');
		expect(fake.calls[1]).toContain('"arch":"arm64"');
		expect(fake.calls[1]).toContain('"appId":"dev-electrobun-demo"');
		expect(fake.calls.slice(2)).toEqual([
			"getInstallationId",
			"freeCoreString",
			"insightsGetState",
			"freeCoreString",
		]);
	});

	test("tracks, flushes and shuts down through the native library", () => {
		const fake = fakeCore();
		const core = new AndroidNativeCore({ config: baseConfig(), load: () => fake.bindings });

		expect(core.track("app.started", { source: "test" })).toEqual({ ok: true, error: null });
		expect(core.track("", {})).toMatchObject({ ok: false });
		expect(fake.calls).toContain('insightsTrack:app.started:{"source":"test"}');
		expect(core.setEnabled(true)).toEqual({ ok: true, error: null });
		expect(core.status().enabled).toBe(true);
		expect(core.flush()).toEqual({ ok: true, error: null });

		core.shutdown();
		core.shutdown();
		expect(fake.calls.filter((call) => call === "insightsFlush")).toHaveLength(2);
		expect(fake.calls.filter((call) => call === "insightsShutdown")).toHaveLength(1);
		expect(core.available).toBe(false);
		expect(core.track("after.shutdown")).toMatchObject({ ok: false });
	});

	test("surfaces the core's own last error", () => {
		const fake = fakeCore({ trackOk: false, lastError: "InsightsDisabled" });
		const core = new AndroidNativeCore({ config: baseConfig(), load: () => fake.bindings });

		expect(core.track("app.started")).toEqual({
			ok: false,
			error: "InsightsDisabled",
		});
		expect(core.status().error).toBe("InsightsDisabled");
	});

	test("reports effective collection, not the requested preference", () => {
		const fake = fakeCore({
			collectionAllowed: false,
			trackOk: false,
			lastError:
				"Insights collection is disabled for this build channel; dev builds only collect against an explicitly enabled http endpoint",
		});
		const core = new AndroidNativeCore({ config: baseConfig(), load: () => fake.bindings });

		expect(core.status()).toMatchObject({
			enabled: false,
			requested: false,
			collectionAllowed: false,
		});
		expect(core.setEnabled(true)).toEqual({ ok: true, error: null });
		// The core refuses collection for this build channel, so the host must
		// show the preference as recorded but collection as still off.
		expect(core.status()).toMatchObject({
			enabled: false,
			requested: true,
			collectionAllowed: false,
		});
		const rejected = core.track("app.started");
		expect(rejected.ok).toBe(false);
		expect(core.status().error).toBe(rejected.error);
	});

	test("reports configuration failures instead of pretending to work", () => {
		const fake = fakeCore({ installationOk: false, lastError: "InvalidStoragePath" });
		const core = new AndroidNativeCore({ config: baseConfig(), load: () => fake.bindings });

		expect(core.available).toBe(false);
		expect(core.status().error).toBe("InvalidStoragePath");
		expect(core.track("x")).toMatchObject({ ok: false, error: "InvalidStoragePath" });
	});

	test("does not load anything when the host did not configure the core", () => {
		let loaded = false;
		const core = new AndroidNativeCore({
			config: nativeCoreConfigFromEnv({}),
			load: () => {
				loaded = true;
				return fakeCore().bindings;
			},
		});

		expect(loaded).toBe(false);
		expect(core.status().available).toBe(false);
		expect(core.status().error).toContain("ELECTROBUN_ANDROID_CORE_LIB");
	});

	test("reports a dlopen failure with the library path", () => {
		const core = new AndroidNativeCore({
			config: baseConfig(),
			load: () => {
				throw new Error("dlopen failed: cannot locate symbol");
			},
		});

		expect(core.status().available).toBe(false);
		expect(core.status().error).toContain("Could not load");
		expect(core.status().error).toContain("cannot locate symbol");
	});
});
