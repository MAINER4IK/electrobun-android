import { describe, expect, test } from "bun:test";
import {
	bridgeRelativePath,
	BRIDGE_DIRECTORY,
	BRIDGE_FILE,
	renderBridgeScript,
} from "../bridge.js";

interface FakeGlobal extends Record<string, unknown> {
	__electrobunMobile: {
		app: Record<string, unknown>;
		invoke: (channel: string, payload?: unknown) => Promise<unknown>;
		on: (name: string, handler: (detail: unknown, name: string) => void) => () => void;
		once: (name: string, handler: () => void) => () => void;
		off: (name: string, handler: () => void) => void;
		platform: string;
	};
	__electrobunMobileResolve: (id: string, ok: boolean, body: string) => void;
	__electrobunMobileEmit: (name: string, body: string) => void;
	electrobun: { mobile: unknown };
}

/** Runs the rendered bridge against a fake webview global. */
function runBridge(): { global: FakeGlobal; posted: Array<Record<string, unknown>> } {
	const posted: Array<Record<string, unknown>> = [];
	const fake: Record<string, unknown> = {
		__electrobunAndroid: {
			postMessage: (text: string) => posted.push(JSON.parse(text) as Record<string, unknown>),
		},
	};
	const script = renderBridgeScript({
		platform: "android",
		name: "Demo",
		identifier: "com.example.demo",
		version: "1.2.3",
	});
	const run = new Function(
		"globalThis",
		"window",
		"setTimeout",
		"clearTimeout",
		"CustomEvent",
		script,
	) as (...args: unknown[]) => void;
	run(fake, fake, () => 0, () => {}, undefined);
	return { global: fake as FakeGlobal, posted };
}

describe("mobile bridge", () => {
	test("exposes metadata and paths", () => {
		expect(BRIDGE_DIRECTORY).toBe("__electrobun");
		expect(BRIDGE_FILE).toBe("bridge.js");
		expect(bridgeRelativePath()).toBe("__electrobun/bridge.js");
	});

	test("announces readiness and records metadata", () => {
		const { global, posted } = runBridge();
		expect(global.__electrobunMobile.platform).toBe("android");
		expect(global.__electrobunMobile.app).toMatchObject({
			name: "Demo",
			identifier: "com.example.demo",
			version: "1.2.3",
		});
		expect(posted[0]).toMatchObject({ id: "", channel: "__electrobun.ready" });
	});

	test("invoke posts the envelope and resolves through the native callback", async () => {
		const { global, posted } = runBridge();
		const pending = global.__electrobunMobile.invoke("app.getInfo", { x: 1 });

		const envelope = posted[1]!;
		expect(envelope["channel"]).toBe("app.getInfo");
		expect(envelope["payload"]).toEqual({ x: 1 });
		expect(typeof envelope["id"]).toBe("string");

		global.__electrobunMobileResolve(envelope["id"] as string, true, '{"name":"Demo"}');
		await expect(pending).resolves.toEqual({ name: "Demo" });
	});

	test("rejects when the native side reports a failure", async () => {
		const { global, posted } = runBridge();
		const pending = global.__electrobunMobile.invoke("app.nope");
		const id = posted[1]!["id"] as string;
		global.__electrobunMobileResolve(id, false, '"unsupported channel"');
		await expect(pending).rejects.toThrow("unsupported channel");
	});

	test("on returns a working unsubscribe function", () => {
		const { global } = runBridge();
		let calls = 0;
		const off = global.__electrobunMobile.on("lifecycle.resume", () => {
			calls++;
		});

		global.__electrobunMobileEmit("lifecycle.resume", "null");
		expect(calls).toBe(1);

		off();
		global.__electrobunMobileEmit("lifecycle.resume", "null");
		expect(calls).toBe(1);
	});

	test("once fires exactly once", () => {
		const { global } = runBridge();
		let calls = 0;
		global.__electrobunMobile.once("bridge.ready", () => {
			calls++;
		});
		global.__electrobunMobileEmit("bridge.ready", "null");
		global.__electrobunMobileEmit("bridge.ready", "null");
		expect(calls).toBe(1);
	});

	test("invoke without a channel name rejects", async () => {
		const { global } = runBridge();
		await expect(global.__electrobunMobile.invoke("")).rejects.toThrow("requires a channel name");
	});
});
