/**
 * Shared JS bridge injected into every mobile build's HTML documents.
 *
 * On Android it reaches the host through `@JavascriptInterface`, so
 * application code written against `window.electrobun.mobile` works with the
 * generated Android host.
 *
 * Protocol (JS -> native):
 *   { id: string, channel: string, payload: unknown }
 * Protocol (native -> JS):
 *   window.__electrobunMobileResolve(id, ok, jsonString)
 *   window.__electrobunMobileEmit(name, jsonString)
 */

export interface MobileBridgeMetadata {
	platform: "android";
	name: string;
	identifier: string;
	version: string;
	buildNumber?: string;
}

export const BRIDGE_DIRECTORY = "__electrobun";
export const BRIDGE_FILE = "bridge.js";

export function bridgeRelativePath(): string {
	return `${BRIDGE_DIRECTORY}/${BRIDGE_FILE}`;
}

/** Renders the bridge script with build metadata baked in. */
export function renderBridgeScript(metadata: MobileBridgeMetadata): string {
	const meta = JSON.stringify(metadata);
	return `(function () {
	"use strict";
	var global = typeof globalThis !== "undefined" ? globalThis : window;
	if (global.__electrobunMobile) return;
	var META = ${meta};
	var pending = Object.create(null);
	var listeners = Object.create(null);
	var sequence = 0;

	function post(payload) {
		var text;
		try {
			text = JSON.stringify(payload);
		} catch (error) {
			return false;
		}
		if (global.__electrobunAndroid && typeof global.__electrobunAndroid.postMessage === "function") {
			global.__electrobunAndroid.postMessage(text);
			return true;
		}
		var handlers = global.webkit && global.webkit.messageHandlers;
		var handler = handlers && handlers.electrobun;
		if (handler && typeof handler.postMessage === "function") {
			handler.postMessage(text);
			return true;
		}
		return false;
	}

	function invoke(channel, payload, timeoutMs) {
		return new Promise(function (resolve, reject) {
			if (typeof channel !== "string" || channel.length === 0) {
				reject(new Error("electrobun.mobile.invoke(channel, payload) requires a channel name"));
				return;
			}
			var wait = typeof timeoutMs === "number" && isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
			var id = "eb" + (++sequence) + "-" + Date.now();
			var timer = setTimeout(function () {
				delete pending[id];
				reject(new Error("Electrobun mobile channel timed out: " + channel));
			}, wait);
			pending[id] = { resolve: resolve, reject: reject, timer: timer };
			var sent = post({ id: id, channel: channel, payload: payload === undefined ? null : payload, timeoutMs: wait });
			if (!sent) {
				clearTimeout(timer);
				delete pending[id];
				reject(new Error("Electrobun mobile bridge is not available in this webview"));
			}
		});
	}

	function parse(text) {
		if (text === null || text === undefined || text === "") return null;
		if (typeof text !== "string") return text;
		try {
			return JSON.parse(text);
		} catch (error) {
			return text;
		}
	}

	function onResolve(id, ok, body) {
		var entry = pending[id];
		if (!entry) return;
		delete pending[id];
		clearTimeout(entry.timer);
		var value = parse(body);
		if (ok) entry.resolve(value);
		else entry.reject(new Error(typeof value === "string" ? value : (value && value.message) || "Electrobun mobile channel failed"));
	}

	function emit(name, body) {
		var detail = parse(body);
		var handlers = (listeners[name] || []).slice();
		var wildcard = (listeners["*"] || []).slice();
		var all = handlers.concat(wildcard);
		for (var i = 0; i < all.length; i++) {
			try {
				all[i](detail, name);
			} catch (error) {
				if (global.console && global.console.error) global.console.error(error);
			}
		}
		try {
			if (typeof global.CustomEvent === "function" && typeof global.dispatchEvent === "function") {
				global.dispatchEvent(new CustomEvent("electrobun:" + name, { detail: detail }));
			}
		} catch (error) {
			// CustomEvent is optional; listener callbacks above still ran.
		}
	}

	function on(name, handler) {
		if (typeof name !== "string" || typeof handler !== "function") {
			throw new TypeError("electrobun.mobile.on(name, handler) requires a string and a function");
		}
		if (!listeners[name]) listeners[name] = [];
		listeners[name].push(handler);
		return function unsubscribe() {
			off(name, handler);
		};
	}

	function off(name, handler) {
		var list = listeners[name];
		if (!list) return;
		var index = list.indexOf(handler);
		if (index >= 0) list.splice(index, 1);
		if (list.length === 0) delete listeners[name];
	}

	function once(name, handler) {
		var unsubscribe = on(name, function (detail, eventName) {
			unsubscribe();
			handler(detail, eventName);
		});
		return unsubscribe;
	}

	var api = {
		platform: META.platform,
		isMobile: true,
		app: META,
		invoke: invoke,
		on: on,
		off: off,
		once: once
	};

	global.__electrobunMobileResolve = onResolve;
	global.__electrobunMobileEmit = emit;
	global.__electrobunMobile = api;
	if (!global.electrobun || typeof global.electrobun !== "object") {
		global.electrobun = {};
	}
	global.electrobun.mobile = api;
	post({ id: "", channel: "__electrobun.ready", payload: { platform: META.platform } });
})();
`;
}
