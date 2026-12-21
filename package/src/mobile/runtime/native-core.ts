/**
 * Bun FFI binding for the Android Electrobun native core.
 *
 * The Android host stages `libElectrobunCore.so` next to `libbun.so` and passes
 * its absolute path in `ELECTROBUN_ANDROID_CORE_LIB`. This module loads that
 * exact shared object with `bun:ffi` and exposes the subset of the desktop core
 * that is meaningful on Android today: installation identity and Insights.
 *
 * Nothing here reimplements native behaviour. Every operation is a real call
 * into the same Zig library desktop uses; when the library is unavailable the
 * calls fail with the core's own error text instead of pretending to work.
 */

import { CString, dlopen, FFIType } from "bun:ffi";

/** Default library name; the host passes an absolute path. */
export const ANDROID_CORE_LIBRARY = "libElectrobunCore.so";

export interface NativeCoreConfig {
	/** Absolute path of `libElectrobunCore.so`, from `ELECTROBUN_ANDROID_CORE_LIB`. */
	library?: string;
	/** Writable app-private directory, from `ELECTROBUN_ANDROID_STORAGE`. */
	storagePath?: string;
	/** Package id reported to Insights (sanitized). */
	appId: string;
	version: string;
	buildHash: string;
	channel: string;
	/** Device ABI passed by the Android host; defaults to arm64 for older hosts. */
	arch?: "arm64" | "x64";
	/** Explicit opt-in; omitted/undefined means collection stays off. */
	enabled?: boolean;
}

export interface NativeCoreCallResult {
	ok: boolean;
	error: string | null;
}

export interface NativeCoreStatus {
	/** Absolute library path, when configured. */
	library: string | null;
	/** True once `dlopen` succeeded. */
	available: boolean;
	/** True once `installationConfigure` accepted the storage path. */
	configured: boolean;
	/** True once `insightsConfigure` accepted the configuration. */
	insights: boolean;
	/**
	 * Effective collection state reported by the core. Channel and vendor policy
	 * can keep it off no matter which preference the host sent.
	 */
	enabled: boolean;
	/** Persisted explicit collection choice; false until the user opts in. */
	requested: boolean;
	/** False when build-channel policy forbids collection for this configuration. */
	collectionAllowed: boolean;
	installationId: string | null;
	/** Last native error, cleared by a successful native call. */
	error: string | null;
	appId: string;
	channel: string;
}

/** JSON returned by `insightsGetState`. */
interface NativeCoreStateJson {
	configured?: boolean;
	enabled?: boolean;
	collectionAllowed?: boolean;
	customEventsEnabled?: boolean;
	stopped?: boolean;
	consent?: boolean | null;
}

export interface InsightsOptionsJson {
	appId: string;
	storagePath: string;
	version: string;
	buildHash: string;
	channel: string;
	platform: "android";
	arch: "arm64" | "x64";
	enabled?: boolean;
}

export interface InstallationOptionsJson {
	storagePath: string;
}

/** Mental model of the native symbols; the loader adapts Bun's FFI types. */
export interface NativeCoreBindings {
	installationConfigure(json: string): boolean;
	getInstallationId(): number | bigint | null;
	freeCoreString(value: number | bigint): void;
	insightsConfigure(json: string): boolean;
	insightsTrack(name: string, propertiesJson: string): boolean;
	insightsIdentify(userId: string | null): void;
	insightsReset(): void;
	insightsSetEnabled(enabled: boolean): void;
	insightsGetState(): number | bigint | null;
	insightsFlush(): void;
	insightsShutdown(): void;
	electrobun_core_last_error(): string | null;
}

export type NativeCoreLoader = (library: string) => NativeCoreBindings;

interface RawFfiSymbols {
	installationConfigure(json: string): boolean;
	getInstallationId(): number | bigint | null;
	freeCoreString(value: number | bigint): void;
	insightsConfigure(json: string): boolean;
	insightsTrack(name: string, propertiesJson: string): boolean;
	insightsIdentify(userId: string | null): void;
	insightsReset(): void;
	insightsSetEnabled(enabled: boolean): void;
	insightsGetState(): number | bigint | null;
	insightsFlush(): void;
	insightsShutdown(): void;
	electrobun_core_last_error(): string | null;
}

/**
 * Replaces characters the native Insights validator rejects (`A-Za-z0-9-_`),
 * so an Android package id such as `dev.electrobun.hello` is accepted.
 */
export function sanitizeInsightsAppId(value: string): string {
	const sanitized = value
		.trim()
		.replace(/[^A-Za-z0-9_-]/g, "-")
		.replace(/-+/g, "-")
		.slice(0, 128);
	return sanitized.length > 0 ? sanitized : "electrobun-android";
}

function readBoolean(value: string | undefined): boolean | undefined {
	if (value === undefined || value.trim().length === 0) return undefined;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(normalized)) return true;
	if (["0", "false", "no", "off"].includes(normalized)) return false;
	return undefined;
}

/** Reads the host-provided Android runtime environment. */
export function nativeCoreConfigFromEnv(
	env: Record<string, string | undefined> = process.env,
): NativeCoreConfig {
	const library = env["ELECTROBUN_ANDROID_CORE_LIB"]?.trim();
	const storagePath = env["ELECTROBUN_ANDROID_STORAGE"]?.trim();
	const appId =
		env["ELECTROBUN_ANDROID_INSIGHTS_APP_ID"]?.trim() ||
		env["ELECTROBUN_ANDROID_APP_ID"]?.trim();
	const version = env["ELECTROBUN_ANDROID_VERSION"]?.trim();
	const buildHash = env["ELECTROBUN_ANDROID_BUILD_HASH"]?.trim();
	const channel = env["ELECTROBUN_ANDROID_CHANNEL"]?.trim();
	const enabled = readBoolean(env["ELECTROBUN_ANDROID_INSIGHTS_ENABLED"]);
	const abi = env["ELECTROBUN_ANDROID_ABI"]?.trim();
	const arch: NativeCoreConfig["arch"] =
		abi === "x86_64" || abi === "x64"
			? "x64"
			: abi === "arm64-v8a" || abi === "arm64"
				? "arm64"
				: undefined;

	const config: NativeCoreConfig = {
		appId: sanitizeInsightsAppId(appId && appId.length > 0 ? appId : "electrobun-android"),
		version: version && version.length > 0 ? version : "0.0.0",
		buildHash: buildHash && buildHash.length > 0 ? buildHash : "unknown",
		channel:
			channel === "stable" || channel === "canary" || channel === "dev" ? channel : "stable",
	};
	if (library) config.library = library;
	if (storagePath) config.storagePath = storagePath;
	if (enabled !== undefined) config.enabled = enabled;
	if (arch) config.arch = arch;
	return config;
}

/** JSON accepted by `installationConfigure`. */
export function installationOptions(config: NativeCoreConfig): InstallationOptionsJson {
	if (!config.storagePath) {
		throw new Error("ELECTROBUN_ANDROID_STORAGE is not set");
	}
	return { storagePath: config.storagePath };
}

/** JSON accepted by `insightsConfigure`. */
export function insightsOptions(config: NativeCoreConfig): InsightsOptionsJson {
	const options: InsightsOptionsJson = {
		appId: config.appId,
		storagePath: installationOptions(config).storagePath,
		version: config.version,
		buildHash: config.buildHash,
		channel: config.channel,
		// Zig sees Android as `.linux`; the explicit value keeps telemetry honest.
		platform: "android",
		arch: config.arch ?? "arm64",
	};
	if (config.enabled !== undefined) options.enabled = config.enabled;
	return options;
}

function loadWithBunFfi(library: string): NativeCoreBindings {
	const loaded = dlopen(library, {
		installationConfigure: { args: [FFIType.cstring], returns: FFIType.bool },
		getInstallationId: { args: [], returns: FFIType.ptr },
		freeCoreString: { args: [FFIType.ptr], returns: FFIType.void },
		insightsConfigure: { args: [FFIType.cstring], returns: FFIType.bool },
		insightsTrack: { args: [FFIType.cstring, FFIType.cstring], returns: FFIType.bool },
		insightsIdentify: { args: [FFIType.cstring], returns: FFIType.void },
		insightsReset: { args: [], returns: FFIType.void },
		insightsSetEnabled: { args: [FFIType.bool], returns: FFIType.void },
		insightsGetState: { args: [], returns: FFIType.ptr },
		insightsFlush: { args: [], returns: FFIType.void },
		insightsShutdown: { args: [], returns: FFIType.void },
		electrobun_core_last_error: { args: [], returns: FFIType.cstring },
	});
	const raw = loaded.symbols as unknown as RawFfiSymbols;
	return {
		installationConfigure: (json) => Boolean(raw.installationConfigure(json)),
		getInstallationId: () => raw.getInstallationId(),
		freeCoreString: (value) => raw.freeCoreString(value),
		insightsConfigure: (json) => Boolean(raw.insightsConfigure(json)),
		insightsTrack: (name, propertiesJson) => Boolean(raw.insightsTrack(name, propertiesJson)),
		insightsIdentify: (userId) => {
			if (typeof raw.insightsIdentify !== "function") return;
			raw.insightsIdentify(userId);
		},
		insightsReset: () => {
			if (typeof raw.insightsReset === "function") raw.insightsReset();
		},
		insightsSetEnabled: (enabled) => raw.insightsSetEnabled(enabled),
		insightsGetState: () => raw.insightsGetState(),
		insightsFlush: () => raw.insightsFlush(),
		insightsShutdown: () => raw.insightsShutdown(),
		electrobun_core_last_error: () => {
			const value = raw.electrobun_core_last_error();
			return typeof value === "string" && value.length > 0 ? value : null;
		},
	};
}

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Owns one loaded core and its configuration state. */
export class AndroidNativeCore {
	readonly config: NativeCoreConfig;
	private readonly load: NativeCoreLoader;
	private bindings: NativeCoreBindings | undefined;
	private configured = false;
	private insightsConfigured = false;
	private installationIdValue: string | null = null;
	private errorMessage: string | null = null;
	private lastNativeError: string | null = null;
	private preferenceValue = false;
	private collectionEnabled = false;
	private collectionAllowed = false;
	private stopped = false;

	constructor(options: { config: NativeCoreConfig; load?: NativeCoreLoader }) {
		this.config = options.config;
		this.load = options.load ?? loadWithBunFfi;
		this.initialize();
	}

	private initialize(): void {
		this.preferenceValue = this.config.enabled === true;
		if (!this.config.library) {
			this.errorMessage = "ELECTROBUN_ANDROID_CORE_LIB is not set";
			return;
		}
		if (!this.config.storagePath) {
			this.errorMessage = "ELECTROBUN_ANDROID_STORAGE is not set";
			return;
		}
		try {
			this.bindings = this.load(this.config.library);
		} catch (error) {
			this.errorMessage = `Could not load ${this.config.library}: ${describeError(error)}`;
			return;
		}

		try {
			this.configured = this.bindings.installationConfigure(
				JSON.stringify(installationOptions(this.config)),
			);
		} catch (error) {
			this.errorMessage = `installationConfigure failed: ${describeError(error)}`;
			return;
		}
		if (!this.configured) {
			this.errorMessage =
				this.readLastError() ?? "installationConfigure returned false";
			return;
		}

		try {
			this.insightsConfigured = this.bindings.insightsConfigure(
				JSON.stringify(insightsOptions(this.config)),
			);
		} catch (error) {
			this.errorMessage = `insightsConfigure failed: ${describeError(error)}`;
			return;
		}
		if (!this.insightsConfigured) {
			this.errorMessage = this.readLastError() ?? "insightsConfigure returned false";
		}
		this.installationIdValue = this.readInstallationId();
		this.refreshCollectionState();
	}

	/**
	 * Asks the core what collection actually does. The preference sent here is
	 * only one input: build-channel and vendor policy also decide, so the host
	 * must not report its own request as the effective state.
	 */
	private refreshCollectionState(): void {
		if (!this.bindings) return;
		try {
			const pointer = this.bindings.insightsGetState();
			if (!pointer) return;
			let json: string;
			try {
				json = new CString(pointer).toString();
			} finally {
				this.bindings.freeCoreString(pointer);
			}
			const state = JSON.parse(json) as NativeCoreStateJson;
			this.collectionEnabled = state.enabled === true;
			this.collectionAllowed = state.collectionAllowed === true;
			// The core persists the user's choice, so a restart reports the same
			// preference the user set in an earlier session.
			this.preferenceValue = state.consent === true;
		} catch (error) {
			this.lastNativeError = `insightsGetState failed: ${describeError(error)}`;
		}
	}

	private readLastError(): string | null {
		if (!this.bindings) return this.errorMessage;
		try {
			return this.bindings.electrobun_core_last_error();
		} catch {
			return null;
		}
	}

	private readInstallationId(): string | null {
		if (!this.bindings) return null;
		try {
			const pointer = this.bindings.getInstallationId();
			if (!pointer) return null;
			try {
				return new CString(pointer).toString();
			} finally {
				this.bindings.freeCoreString(pointer);
			}
		} catch (error) {
			this.errorMessage = `getInstallationId failed: ${describeError(error)}`;
			return null;
		}
	}

	/** True once the library is loaded and identity configuration succeeded. */
	get available(): boolean {
		return this.bindings !== undefined && this.configured && !this.stopped;
	}

	get installationId(): string | null {
		if (this.installationIdValue === null && this.available) {
			this.installationIdValue = this.readInstallationId();
		}
		return this.installationIdValue;
	}

	status(): NativeCoreStatus {
		return {
			library: this.config.library ?? null,
			available: this.available,
			configured: this.configured,
			insights: this.insightsConfigured,
			enabled: this.collectionEnabled,
			requested: this.preferenceValue,
			collectionAllowed: this.collectionAllowed,
			installationId: this.installationId,
			error: this.errorMessage ?? this.lastNativeError,
			appId: this.config.appId,
			channel: this.config.channel,
		};
	}

	/** Records one custom event. Collection is off unless explicitly enabled. */
	track(name: string, properties?: unknown): NativeCoreCallResult {
		if (!this.available || !this.bindings) {
			return { ok: false, error: this.errorMessage ?? "Native core is unavailable" };
		}
		if (typeof name !== "string" || name.trim().length === 0) {
			return { ok: false, error: "track requires a non-empty event name" };
		}
		let propertiesJson: string;
		try {
			propertiesJson = JSON.stringify(properties ?? {});
		} catch (error) {
			return { ok: false, error: `properties are not serializable: ${describeError(error)}` };
		}
		try {
			const ok = this.bindings.insightsTrack(name, propertiesJson);
			if (!ok) {
				const error = this.readLastError() ?? "insightsTrack was rejected";
				this.lastNativeError = error;
				return { ok: false, error };
			}
			this.lastNativeError = null;
			return { ok: true, error: null };
		} catch (error) {
			const message = `insightsTrack failed: ${describeError(error)}`;
			this.lastNativeError = message;
			return { ok: false, error: message };
		}
	}

	/** Associate future custom events with an opaque app user ID. */
	identify(userId: string | null): void {
		if (!this.available || !this.bindings) return;
		try {
			this.bindings.insightsIdentify(userId);
		} catch (error) {
			this.lastNativeError = `insightsIdentify failed: ${describeError(error)}`;
		}
	}

	/** Clear user association for future custom events. */
	reset(): void {
		if (!this.available || !this.bindings) return;
		try {
			this.bindings.insightsReset();
		} catch (error) {
			this.lastNativeError = `insightsReset failed: ${describeError(error)}`;
		}
	}

	/** Changes the collection preference; the core still enforces channel policy. */
	setEnabled(enabled: boolean): NativeCoreCallResult {
		if (!this.available || !this.bindings) {
			return { ok: false, error: this.errorMessage ?? "Native core is unavailable" };
		}
		try {
			this.bindings.insightsSetEnabled(enabled);
			this.lastNativeError = null;
			this.refreshCollectionState();
			return { ok: true, error: null };
		} catch (error) {
			const message = `insightsSetEnabled failed: ${describeError(error)}`;
			this.lastNativeError = message;
			return { ok: false, error: message };
		}
	}

	flush(): NativeCoreCallResult {
		if (!this.available || !this.bindings) {
			return { ok: false, error: this.errorMessage ?? "Native core is unavailable" };
		}
		try {
			this.bindings.insightsFlush();
			this.lastNativeError = null;
			return { ok: true, error: null };
		} catch (error) {
			const message = `insightsFlush failed: ${describeError(error)}`;
			this.lastNativeError = message;
			return { ok: false, error: message };
		}
	}

	/**
	 * Stops the reporter and joins its worker before the process exits. Safe to
	 * call more than once; the library stays loaded but the reporter is gone.
	 */
	shutdown(): void {
		if (this.stopped) return;
		this.stopped = true;
		if (!this.bindings) return;
		try {
			this.bindings.insightsFlush();
		} catch {
			// Best effort; shutdown must not throw while the process is exiting.
		}
		try {
			this.bindings.insightsShutdown();
		} catch {
			// The library may already be tearing down.
		}
		this.insightsConfigured = false;
		this.collectionEnabled = false;
		this.collectionAllowed = false;
	}
}

let singleton: AndroidNativeCore | undefined;

/** Lazily creates the process-wide core from the host environment. */
export function getNativeCore(): AndroidNativeCore {
	singleton ??= new AndroidNativeCore({ config: nativeCoreConfigFromEnv() });
	return singleton;
}

export interface NativeCoreRestartResult {
	/** Status captured before shutdown, when a core existed. */
	previous: NativeCoreStatus | null;
	/** Status of the freshly initialized core. */
	current: NativeCoreStatus;
	/** True when both instances resolved the same installation id. */
	stableInstallationId: boolean;
}

/**
 * Shuts the process-wide core down and initializes a new one from the same
 * environment. Used to prove that repeated init/shutdown keeps the installation
 * identity stable and leaves a working reporter behind.
 */
export function restartNativeCore(): NativeCoreRestartResult {
	return restartCore(singleton, () => {
		singleton = undefined;
		return getNativeCore();
	});
}

/**
 * Sequenced restart used by `restartNativeCore`; separated so the lifecycle can
 * be tested without `dlopen`.
 */
export function restartCore(
	previousCore: AndroidNativeCore | undefined,
	create: () => AndroidNativeCore,
): NativeCoreRestartResult {
	const previous = previousCore?.status() ?? null;
	previousCore?.shutdown();
	const current = create();
	return {
		previous,
		current: current.status(),
		stableInstallationId:
			previous?.installationId != null &&
			previous.installationId === current.installationId,
	};
}
