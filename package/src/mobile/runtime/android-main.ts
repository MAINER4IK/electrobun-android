/**
 * Android backend for `electrobun/main`.
 *
 * On desktop `electrobun/main` binds to the native host through `bun:ffi`
 * (`libNativeWrapper`), which has no Android counterpart. On Android the native
 * host is the app process itself (Kotlin), and the main process runs on the
 * bundled Bun runtime as a child of that host.
 *
 * This module re-exports the real SDK and installs a host bridge, so the
 * application keeps the same imports and classes:
 *
 *   import { BrowserWindow, Utils } from "electrobun/main";
 *
 * `ELECTROBUN_HOST_BRIDGE=1` makes the SDK treat the Kotlin host as its
 * platform layer instead of the desktop FFI. Window, webview, RPC and event
 * semantics are the SDK's own; Kotlin only implements the platform operations.
 */

import { createConnection, type Socket } from "node:net";
import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
	type HostBridgeTransport,
	emitWebviewEvent,
	installHostBridge,
	setHostBridgeSyncMethods,
} from "../../sdks/main/proc/native.js";
import { BrowserView } from "../../sdks/main/core/BrowserView.js";
import { exitProcess } from "../../sdks/main/core/Utils.js";
import { electrobunEventEmitter } from "../../sdks/main/events/eventEmitter.js";
import { getNativeCore, restartNativeCore } from "./native-core.js";

export * from "../../sdks/main/index.js";
export { default } from "../../sdks/main/index.js";

/**
 * The mobile bridge's `invoke(channel, payload)` predates the RPC transport.
 * Keep those channels working by registering the app's `defineRPC` request
 * handlers here as well: desktop-style code then works through both
 * `webview.rpc.request.*` and `window.electrobun.mobile.invoke(...)`.
 */
type RpcHandlerConfig = {
	handlers?: { requests?: Record<string, unknown> };
};

function registerLegacyHandlers(config: RpcHandlerConfig): void {
	const requests = config.handlers?.requests ?? {};
	for (const [name, handler] of Object.entries(requests)) {
		if (typeof handler !== "function") continue;
		if (name === "_") fallbackHandler = handler as (method: string, params: unknown) => unknown;
		else handlers[name] = handler as (params: unknown) => unknown;
	}
}

const originalDefineRPC = BrowserView.defineRPC.bind(BrowserView);
BrowserView.defineRPC = ((config: RpcHandlerConfig) => {
	registerLegacyHandlers(config);
	return originalDefineRPC(config as never);
}) as unknown as typeof BrowserView.defineRPC;

type ChannelHandler = (params: unknown) => unknown;

const handlers: Record<string, ChannelHandler> = {};

/**
 * The Android main process is a long-lived server for the host. Hold a timer so
 * the Bun event loop stays referenced between requests instead of relying on
 * the loopback socket alone.
 */
const keepAlive = setInterval(() => {}, 1_000);
let fallbackHandler: ((method: string, params: unknown) => unknown) | undefined;
let socket: Socket | undefined;
let buffer = "";
let connected = false;
let shuttingDown = false;

function coreParams(payload: unknown): Record<string, unknown> {
	return typeof payload === "object" && payload !== null
		? (payload as Record<string, unknown>)
		: {};
}

handlers["core.status"] = () => getNativeCore().status();
handlers["core.installationId"] = () => getNativeCore().installationId;
handlers["core.track"] = (payload) => {
	const params = coreParams(payload);
	const name = typeof params["name"] === "string" ? params["name"] : "";
	return getNativeCore().track(name, params["properties"]);
};
handlers["core.setEnabled"] = (payload) => {
	const params = coreParams(payload);
	return getNativeCore().setEnabled(params["enabled"] === true);
};
handlers["core.flush"] = () => getNativeCore().flush();
handlers["core.restart"] = () => {
	const result = restartNativeCore();
	console.log(
		`[electrobun/android] core restarted ${JSON.stringify({
			stableInstallationId: result.stableInstallationId,
			previous: result.previous?.available ?? false,
			current: result.current.available,
			error: result.current.error,
		})}`,
	);
	return result;
};

console.log(`[electrobun/android] native core ${JSON.stringify(getNativeCore().status())}`);

function runtimeInfo(): Record<string, unknown> {
	return {
		runtime: "bun",
		version: Bun.version,
		revision: Bun.revision,
		platform: process.platform,
		arch: process.arch,
		execPath: process.execPath,
		pid: process.pid,
		jsc: true,
		nativeCore: getNativeCore().status(),
	};
}

function write(frame: Record<string, unknown>): void {
	if (!connected || !socket) return;
	try {
		socket.write(`${JSON.stringify(frame)}\n`);
	} catch (error) {
		console.error("[electrobun/android] failed to write frame:", error);
	}
}

function respond(id: unknown, ok: boolean, result: unknown, error?: unknown): void {
	const frame: Record<string, unknown> = { type: "response", id, ok };
	if (ok) frame["result"] = result ?? null;
	else frame["error"] = error instanceof Error ? error.message : String(error);
	write(frame);
}

function dispatch(id: unknown, channel: string, payload: unknown): void {
	const handler = handlers[channel];
	if (handler) {
		Promise.resolve()
			.then(() => handler(payload))
			.then(
				(result) => respond(id, true, result),
				(error) => respond(id, false, null, error),
			);
		return;
	}
	if (fallbackHandler) {
		Promise.resolve()
			.then(() => fallbackHandler!(channel, payload))
			.then(
				(result) => respond(id, true, result),
				(error) => respond(id, false, null, error),
			);
		return;
	}
	respond(id, false, null, new Error(`No handler for channel: ${channel}`));
}

// ---------------------------------------------------------------------------
// Host bridge: the SDK's `ffi.request.*` surface, answered by Kotlin.
// ---------------------------------------------------------------------------

const bridgeListeners = new Set<(message: unknown) => void>();

/** Request ids from the SDK bridge start low; sync calls use a separate range. */
let nextHostRequestId = 1_000_000;

/**
 * Calls a Kotlin host method from application code. Used for Android-only
 * capabilities that have no desktop SDK name, such as reading a content:// URI.
 */
export function requestHost<T = unknown>(method: string, params?: unknown): Promise<T> {
	return androidHostBridge.requestHost<T>(method, params);
}

/** Copies a picked content:// URI into the app cache so Bun can read it. */
export function copyAndroidUriToCache(
	uri: string,
): Promise<{ path: string; name: string; size: number; uri: string }> {
	return requestHost("filesCopyToCache", { uri });
}

function hostRequest(method: string, params: unknown): void {
	send({ type: "host-request", requestId: nextHostRequestId++, method, params });
}

const hostTransport: HostBridgeTransport = {
	cancelRequest(requestId) {
		send({ type: "host-cancel", requestId });
	},
	requestTimeoutMs(method) {
		return ["openFileDialog", "filesCopyToCache", "showMessageBox"].includes(method) ? 300_000 : 30_000;
	},
	postMessage(message) {
		const frame = message as Record<string, unknown>;
		if (frame && frame["type"] === "host-request") {
			// The bridge owns its own id space; forward it verbatim.
			if (!send(frame)) throw new Error("Host disconnected");
			return;
		}
		write({ type: "host-message", message });
	},
	onMessage(handler) {
		bridgeListeners.add(handler);
		return () => bridgeListeners.delete(handler);
	},
};

const androidHostBridge = installHostBridge(hostTransport);

// --- Synchronous contract shims -------------------------------------------
// The desktop API allocates ids and reads cached platform state synchronously.
// A child process cannot wait for the host inside a constructor, so Bun
// allocates ids here and sends them in the request; host state that must be
// synchronous is cached from host events.

const windowFrames = new Map<number, { x: number; y: number; width: number; height: number }>();
const windowState = new Map<number, { visible: boolean; fullScreen: boolean }>();
const webviewState = new Map<number, { zoom: number; canGoBack: boolean; canGoForward: boolean }>();
let nextWindowId = 1;
let nextWebviewId = 1;
let nextNotificationId = 1;
let nextTrayId = 1;
function envNumber(name: string, fallback: number): number {
	const value = Number(process.env[name]);
	return Number.isFinite(value) ? value : fallback;
}

const initialDisplayWidth = Math.max(0, envNumber("ELECTROBUN_ANDROID_DISPLAY_WIDTH", 0));
const initialDisplayHeight = Math.max(0, envNumber("ELECTROBUN_ANDROID_DISPLAY_HEIGHT", 0));
const initialDisplayScale = envNumber("ELECTROBUN_ANDROID_DISPLAY_SCALE", 1);
let display = {
	id: 1,
	bounds: {
		x: 0,
		y: 0,
		width: initialDisplayWidth,
		height: initialDisplayHeight,
	},
	workArea: {
		x: 0,
		y: 0,
		width: initialDisplayWidth,
		height: initialDisplayHeight,
	},
	scaleFactor: initialDisplayScale > 0 ? initialDisplayScale : 1,
	isPrimary: true,
};
let clipboardText = "";
let clipboardImage: Uint8Array | null = null;
let clipboardFormats: string[] = [];

type MirrorCookie = {
	name: string;
	value: string;
	domain?: string;
	path?: string;
	secure?: boolean;
	httpOnly?: boolean;
	sameSite?: "no_restriction" | "lax" | "strict";
	expirationDate?: number;
};

const cookieMirrors = new Map<string, Map<string, MirrorCookie>>();

function cookieMirror(partition: string): Map<string, MirrorCookie> {
	let mirror = cookieMirrors.get(partition);
	if (!mirror) {
		mirror = new Map();
		cookieMirrors.set(partition, mirror);
	}
	return mirror;
}

function cookieKey(cookie: MirrorCookie): string {
	return `${cookie.domain ?? ""}|${cookie.path ?? "/"}|${cookie.name}`;
}

function cookieDomainMatches(host: string, domain: string | undefined): boolean {
	if (!domain) return true;
	const clean = domain.replace(/^\./, "").toLowerCase();
	const target = host.toLowerCase();
	return target === clean || target.endsWith(`.${clean}`);
}

function cookieMatchesFilter(cookie: MirrorCookie, filter: Record<string, unknown>): boolean {
	if (typeof filter["name"] === "string" && filter["name"] !== cookie.name) return false;
	if (typeof filter["domain"] === "string" && filter["domain"] !== cookie.domain) return false;
	if (typeof filter["path"] === "string" && filter["path"] !== (cookie.path ?? "/")) return false;
	if (typeof filter["secure"] === "boolean" && filter["secure"] !== (cookie.secure === true)) {
		return false;
	}
	if (typeof filter["session"] === "boolean") {
		const isSession = cookie.expirationDate === undefined;
		if (filter["session"] !== isSession) return false;
	}
	if (typeof filter["url"] === "string") {
		try {
			const url = new URL(filter["url"]);
			if (!cookieDomainMatches(url.hostname, cookie.domain)) return false;
			if (!url.pathname.startsWith(cookie.path ?? "/")) return false;
		} catch {
			// Ignore an unparsable filter URL; the other criteria still apply.
		}
	}
	return true;
}

function appPrivateRoots(): string[] {
	const roots = [
		process.env["ELECTROBUN_ANDROID_STORAGE"],
		process.env["ELECTROBUN_ANDROID_FILES_DIR"],
		process.env["ELECTROBUN_ANDROID_CACHE_DIR"],
	]
		.filter((value): value is string => typeof value === "string" && value.length > 0)
		.map((value) => resolve(value));
	return [...new Set(roots)];
}

function localPathForOpen(pathValue: string): string | undefined {
	let candidate = pathValue;
	if (candidate.startsWith("file://")) {
		try {
			candidate = decodeURIComponent(new URL(candidate).pathname);
		} catch {
			return undefined;
		}
	}
	const absolute = resolve(candidate);
	const insideRoot = appPrivateRoots().some(
		(root) => absolute === root || absolute.startsWith(`${root}${sep}`),
	);
	if (!insideRoot) return undefined;
	try {
		return statSync(absolute).isFile() ? absolute : undefined;
	} catch {
		return undefined;
	}
}

setHostBridgeSyncMethods({
	// Window ids are allocated before the host answers, so the SDK constructor
	// can finish synchronously exactly as it does with the desktop FFI.
	createWindow: (params) => {
		if (nextWindowId !== 1) throw new Error("Android supports one BrowserWindow per Activity");
		const id = nextWindowId++;
		const frame = (params?.frame as typeof display.bounds) ?? { x: 0, y: 0, width: 0, height: 0 };
		windowFrames.set(id, { ...frame });
		windowState.set(id, { visible: true, fullScreen: false });
		hostRequest("createWindow", { ...params, windowId: id });
		return id;
	},
	createWebview: (params) => {
		if (nextWebviewId !== 1) throw new Error("Android supports one BrowserView per Activity");
		const id = nextWebviewId++;
		webviewState.set(id, { zoom: 1, canGoBack: false, canGoForward: false });
		hostRequest("createWebview", { ...params, webviewId: id });
		return id;
	},
	getWindowPointer: (params) => BigInt(Number(params?.winId ?? 0)),
	getWebviewPointer: (params) => BigInt(Number(params?.id ?? 0)),
	getWindowFrame: (params) => {
		const frame = windowFrames.get(Number(params?.winId));
		return frame ? { ...frame } : { x: 0, y: 0, width: 0, height: 0 };
	},
	setWindowFrame: () => false,
	isWindowVisible: (params) => windowState.get(Number(params?.winId))?.visible ?? false,
	showWindow: (params) => {
		const state = windowState.get(Number(params?.winId));
		if (state) state.visible = true;
		hostRequest("showWindow", params);
	},
	hideWindow: (params) => {
		const state = windowState.get(Number(params?.winId));
		if (state) state.visible = false;
		hostRequest("hideWindow", params);
	},
	minimizeWindow: () => false,
	restoreWindow: () => false,
	isWindowMinimized: () => false,
	maximizeWindow: () => false,
	unmaximizeWindow: () => false,
	isWindowMaximized: () => false,
	setWindowFullScreen: (params) => {
		const state = windowState.get(Number(params?.winId));
		if (state) state.fullScreen = params?.fullScreen === true;
		hostRequest("setWindowFullScreen", params);
	},
	isWindowFullScreen: (params) => windowState.get(Number(params?.winId))?.fullScreen ?? false,
	setWindowPosition: () => false,
	setWindowSize: () => false,
	setTitle: (params) => hostRequest("setTitle", params),
	centerWindow: () => false,
	closeWindow: (params) => hostRequest("closeWindow", params),
	requestWindowClose: (params) => hostRequest("requestWindowClose", params),
	activateWindow: (params) => hostRequest("activateWindow", params),
	setWindowAlwaysOnTop: () => false,
	isWindowAlwaysOnTop: () => false,
	setWindowVisibleOnAllWorkspaces: () => false,
	isWindowVisibleOnAllWorkspaces: () => false,
	setWindowButtonPosition: () => false,
	getWindowButtonPosition: () => ({ x: 0, y: 0 }),
	getWindowContentOrigin: () => ({ x: 0, y: 0 }),

	// The Android transport is the Kotlin JS interface, not the core's
	// WebSocket, so host messages are executed in the page. Returning `true`
	// matches the desktop contract once the message is handed to the host.
	sendHostMessageToWebviewViaTransport: (params) => {
		hostRequest("webviewDeliverRpc", {
			webviewId: Number(params?.id),
			messageJson: String(params?.messageJson ?? ""),
		});
		return true;
	},
	sendPreEncryptedHostMessageToWebviewViaTransport: () => false,
	clearWebviewHostTransport: () => true,

	webviewCanGoBack: (params) => webviewState.get(Number(params?.id))?.canGoBack ?? false,
	webviewCanGoForward: (params) => webviewState.get(Number(params?.id))?.canGoForward ?? false,
	webviewSetPageZoom: (params) => {
		const state = webviewState.get(Number(params?.id));
		if (state) state.zoom = Number(params?.zoomLevel ?? 1);
		hostRequest("webviewSetPageZoom", params);
	},
	webviewGetPageZoom: (params) => webviewState.get(Number(params?.id))?.zoom ?? 1,

	// Platform data that the desktop FFI answers synchronously is cached from
	// host events. Reads are real values; freshness depends on the host pushing
	// changes (clipboard changes and display metrics are pushed on startup).
	getPrimaryDisplay: () => display,
	getAllDisplays: () => [display],
	getCursorScreenPoint: () => ({ x: 0, y: 0 }),
	clipboardReadText: () => clipboardText,
	clipboardWriteText: (params) => {
		clipboardText = String(params?.text ?? "");
		clipboardImage = null;
		clipboardFormats = clipboardText.length > 0 ? ["text/plain"] : [];
		hostRequest("clipboardWriteText", params);
		return true;
	},
	clipboardClear: () => {
		clipboardText = "";
		clipboardImage = null;
		clipboardFormats = [];
		hostRequest("clipboardClear", {});
		return true;
	},
	clipboardReadImage: () => (clipboardImage ? new Uint8Array(clipboardImage) : null),
	clipboardWriteImage: (params) => {
		const pngData = params?.pngData;
		if (!(pngData instanceof Uint8Array) || pngData.length === 0) return false;
		clipboardImage = new Uint8Array(pngData);
		clipboardFormats = ["image/png"];
		hostRequest("clipboardWriteImage", {
			pngDataBase64: Buffer.from(pngData).toString("base64"),
		});
		return true;
	},
	clipboardAvailableFormats: () => [...clipboardFormats],
	moveToTrash: () => false,
	showItemInFolder: () => false,
	openExternal: (params) => {
		hostRequest("openExternal", params);
		return true;
	},
	openPath: (params) => {
		const pathValue = String(params?.path ?? "");
		if (pathValue.length === 0) return false;
		if (pathValue.startsWith("content://")) {
			hostRequest("openPath", { path: pathValue });
			return true;
		}
		const localPath = localPathForOpen(pathValue);
		if (!localPath) return false;
		hostRequest("openPath", { path: localPath });
		return true;
	},
	showNotification: (params) => {
		const provided = (params as Record<string, unknown> | undefined)?.["id"];
		const id =
			typeof provided === "string" && provided.length > 0
				? provided
				: String(nextNotificationId++);
		hostRequest("showNotification", { ...(params as object), id });
		return id;
	},
	sessionGetCookies: (params) => {
		const partition = String(params?.partition ?? "");
		const filter = coreParams(params?.filter);
		return [...cookieMirror(partition).values()].filter((cookie) =>
			cookieMatchesFilter(cookie, filter),
		);
	},
	sessionSetCookie: (params) => {
		const partition = String(params?.partition ?? "");
		const cookie = coreParams(params?.cookie);
		const name = typeof cookie["name"] === "string" ? cookie["name"] : "";
		if (name.length === 0) return false;
		const stored = cookie as MirrorCookie;
		cookieMirror(partition).set(cookieKey(stored), stored);
		hostRequest("sessionSetCookie", { partition, cookie });
		return true;
	},
	sessionRemoveCookie: (params) => {
		const partition = String(params?.partition ?? "");
		const name = String(params?.name ?? "");
		const url = String(params?.url ?? "");
		const mirror = cookieMirror(partition);
		let host = "";
		let pathname = "/";
		try {
			const parsed = new URL(url);
			host = parsed.hostname;
			pathname = parsed.pathname;
		} catch {
			// Remove by name alone when the URL is missing or invalid.
		}
		const removed: MirrorCookie[] = [];
		for (const [key, cookie] of mirror) {
			if (cookie.name !== name) continue;
			if (host && !cookieDomainMatches(host, cookie.domain)) continue;
			if (!pathname.startsWith(cookie.path ?? "/")) continue;
			mirror.delete(key);
			removed.push(cookie);
		}
		hostRequest("sessionRemoveCookie", { partition, url, name, cookies: removed });
		return removed.length > 0;
	},
	sessionClearCookies: (params) => {
		const partition = String(params?.partition ?? "");
		cookieMirror(partition).clear();
		hostRequest("sessionClearCookies", { partition });
		return true;
	},
	sessionClearStorageData: (params) => {
		const partition = String(params?.partition ?? "");
		const types = Array.isArray(params?.types) ? params.types.map((type: unknown) => String(type)) : ["all"];
		if (types.includes("all") || types.includes("cookies")) {
			cookieMirror(partition).clear();
		}
		hostRequest("sessionClearStorageData", { partition, types });
		return true;
	},
	setExitOnLastWindowClosed: (params) => {
		hostRequest("setExitOnLastWindowClosed", params);
		return true;
	},
	quitGracefully: (params) => {
		hostRequest("quitGracefully", params);
		return true;
	},
	setDockIconVisible: () => false,
	isDockIconVisible: () => false,
	setDockMenu: () => false,
	setDockBadge: () => false,
	setDockProgress: () => false,
	createTray: () => {
		// Android has no system tray; allocate nothing and let Tray report
		// itself as not visible instead of crashing the app.
		nextTrayId++;
		return 0;
	},
	createWGPUView: () => 0,
	registerGlobalShortcut: () => false,
	unregisterGlobalShortcut: () => false,
	unregisterAllGlobalShortcuts: () => {},
	isGlobalShortcutRegistered: () => false,
});

// --- Inbound host frames ----------------------------------------------------

const WINDOW_EVENT_FACTORY: Record<string, string> = {
	close: "close",
	"will-close": "willClose",
	resize: "resize",
	move: "move",
	focus: "focus",
	blur: "blur",
};

function emitWindowEvent(windowId: number, eventName: string, data: Record<string, unknown>): void {
	const factoryName = WINDOW_EVENT_FACTORY[eventName];
	if (!factoryName) return;
	const factory = (
		electrobunEventEmitter.events.window as unknown as Record<
			string,
			(data: unknown) => { name: string }
		>
	)[factoryName];
	if (!factory) return;
	const event = factory({ id: windowId, ...(data ?? {}) });
	electrobunEventEmitter.emitEvent(event as never, windowId);
	electrobunEventEmitter.emitEvent(event as never);
}

function handleHostEvent(frame: Record<string, unknown>): void {
	const name = String(frame["name"] ?? "");
	const payload = coreParams(frame["payload"]);
	switch (name) {
		case "webview-event": {
			emitWebviewEvent(
				Number(payload["webviewId"] ?? 0),
				String(payload["eventName"] ?? ""),
				String(payload["detail"] ?? ""),
			);
			return;
		}
		case "window-event": {
			const windowId = Number(payload["windowId"] ?? 0);
			const eventName = String(payload["eventName"] ?? "");
			const data = coreParams(payload["data"]);
			if (eventName === "resize" || eventName === "move") {
				const frame = windowFrames.get(windowId) ?? { x: 0, y: 0, width: 0, height: 0 };
				for (const key of ["x", "y", "width", "height"] as const) {
					if (typeof data[key] === "number") frame[key] = data[key] as number;
				}
				windowFrames.set(windowId, frame);
			}
			emitWindowEvent(windowId, eventName, data);
			return;
		}
		case "display": {
			display = {
				id: Number(payload["id"] ?? 1),
				bounds: coreParams(payload["bounds"]) as typeof display.bounds,
				workArea: coreParams(payload["workArea"]) as typeof display.workArea,
				scaleFactor: Number(payload["scaleFactor"] ?? 1),
				isPrimary: true,
			};
			return;
		}
		case "clipboard": {
			clipboardText = String(payload["text"] ?? "");
			const formats = payload["formats"];
			clipboardFormats = Array.isArray(formats) ? formats.map((value) => String(value)) : [];
			const imageBase64 =
				typeof payload["imageBase64"] === "string" ? payload["imageBase64"] : "";
			if (imageBase64.length > 0 && clipboardFormats.includes("image/png")) {
				try {
					clipboardImage = new Uint8Array(Buffer.from(imageBase64, "base64"));
				} catch {
					clipboardImage = null;
				}
			} else {
				clipboardImage = null;
			}
			return;
		}
		case "notification-clicked": {
			const data: Record<string, unknown> = {
				id: String(payload["id"] ?? ""),
				actionIdentifier: String(payload["actionIdentifier"] ?? "default"),
			};
			if (payload["data"] !== undefined) data["data"] = payload["data"];
			electrobunEventEmitter.emitEvent(
				electrobunEventEmitter.events.app.notificationClicked(data as never),
			);
			for (const listener of bridgeListeners) {
				listener({ type: "event", name, payload: data });
			}
			return;
		}
		case "webview-state": {
			const state = webviewState.get(Number(payload["webviewId"]));
			if (state) {
				if (typeof payload["canGoBack"] === "boolean") state.canGoBack = payload["canGoBack"];
				if (typeof payload["canGoForward"] === "boolean") state.canGoForward = payload["canGoForward"];
			}
			return;
		}
		default:
			// Application events (open-url, notification-clicked, ...) are
			// delivered to app.on() through the SDK bridge.
			for (const listener of bridgeListeners) {
				listener({ type: "event", name, payload: frame["payload"] });
			}
	}
}

function handleRendererFrame(frame: Record<string, unknown>): void {
	const webviewId = Number(frame["webviewId"] ?? 0);
	let message = frame["message"];
	if (typeof message === "string") {
		try {
			message = JSON.parse(message);
		} catch {
			return;
		}
	}
	switch (String(frame["envelope"] ?? "")) {
		case "rpc": {
			BrowserView.ensureWrapped(webviewId)?.rpcHandler?.(message);
			return;
		}
		case "event": {
			const payload = coreParams((message as Record<string, unknown>)?.["payload"] ?? message);
			emitWebviewEvent(
				Number(payload["id"] ?? webviewId),
				String(payload["eventName"] ?? ""),
				String(payload["detail"] ?? ""),
			);
			return;
		}
		default:
			// Internal RPC (webview tags, drag regions) has no Android host yet.
			return;
	}
}

function shutdownFromHost(): void {
	if (shuttingDown) return;
	shuttingDown = true;
	clearInterval(keepAlive);
	// `shutdown()` flushes the reporter and joins its worker; after this the
	// core is safe to unload and the process can exit.
	try {
		getNativeCore().shutdown();
	} catch (error) {
		console.error("[electrobun/android] native core shutdown failed:", error);
	}
	const acknowledge = `${JSON.stringify({ type: "shutdown.ack" })}\n`;
	const connection = socket;
	if (connection && connected) {
		connection.write(acknowledge, () => {
			try {
				connection.end();
			} catch {
				// The host may already have closed its end.
			}
			exitProcess(0);
		});
		// Never let a dead socket keep the runtime alive.
		setTimeout(() => exitProcess(0), 1_000);
		return;
	}
	exitProcess(0);
}

process.on("SIGTERM", shutdownFromHost);
process.on("SIGINT", shutdownFromHost);
process.on("exit", () => {
	try {
		getNativeCore().shutdown();
	} catch {
		// Exiting anyway; the reporter may already be gone.
	}
});

function handleLine(line: string): void {
	if (line.trim().length === 0) return;
	let frame: Record<string, unknown>;
	try {
		frame = JSON.parse(line) as Record<string, unknown>;
	} catch (error) {
		console.error("[electrobun/android] invalid frame:", line);
		return;
	}
	switch (frame["type"]) {
		case "request":
			dispatch(frame["id"], String(frame["channel"]), frame["payload"]);
			break;
		case "host-response": {
			for (const listener of bridgeListeners) listener(frame);
			break;
		}
		case "host-progress":
			for (const listener of bridgeListeners) listener(frame);
			break;
		case "init":
			for (const listener of bridgeListeners) listener(frame);
			break;
		case "event":
			handleHostEvent(frame);
			break;
		case "renderer":
			handleRendererFrame(frame);
			break;
		case "shutdown":
			shutdownFromHost();
			break;
		default:
			break;
	}
}

function ensureSocket(): Socket | undefined {
	if (socket) return socket;
	const port = Number(process.env["ELECTROBUN_ANDROID_PORT"] ?? "0");
	if (!port) {
		console.error("[electrobun/android] ELECTROBUN_ANDROID_PORT is not set");
		return undefined;
	}
	const connection = createConnection({ host: "127.0.0.1", port });
	connection.setEncoding("utf8");
	connection.on("connect", () => {
		connected = true;
		connection.write(`${JSON.stringify({ type: "ready", runtime: runtimeInfo() })}\n`);
		for (const queued of queue) connection.write(queued);
		queue.length = 0;
	});
	connection.on("data", (chunk: string) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			handleLine(line);
			index = buffer.indexOf("\n");
		}
	});
	connection.on("error", (error) => {
		console.error("[electrobun/android] socket error:", error.message);
	});
	connection.on("end", () => connection.destroy());
	connection.on("close", () => {
		connected = false;
		queue.length = 0;
		for (const listener of bridgeListeners) listener({ type: "host-disconnected" });
	});
	socket = connection;
	return connection;
}

const queue: string[] = [];

/** Sends a frame to the Android host, buffering until the socket is open. */
function send(frame: Record<string, unknown>): boolean {
	const payload = `${JSON.stringify(frame)}\n`;
	const connection = ensureSocket();
	if (!connection || connection.destroyed) return false;
	if (connected) connection.write(payload);
	else queue.push(payload);
	return true;
}

export { runtimeInfo };

/** Native core status for application-level diagnostics. */
export function getAndroidCoreStatus(): Record<string, unknown> {
	return getNativeCore().status() as unknown as Record<string, unknown>;
}
