/**
 * Physical-device evidence for the Android native core.
 *
 * Opt-in because it needs a connected phone with the demo app installed and
 * already built with the core:
 *
 *   ELECTROBUN_ANDROID_DEVICE_TEST=1 \
 *   ELECTROBUN_ANDROID_SERIAL=a0f14bed \
 *   bun test package/src/mobile/__tests__/native-core-device.test.ts
 *
 * The test launches the real app twice and reads logcat. It asserts the staged
 * library, the loaded core, a stable installation id across a full core
 * restart and process restart, and that application channels are still served
 * by Bun.
 */

import { describe, expect, test } from "bun:test";

const enabled = process.env["ELECTROBUN_ANDROID_DEVICE_TEST"] === "1";
const packageId = process.env["ELECTROBUN_ANDROID_DEVICE_PACKAGE"] ?? "dev.electrobun.hellomobile";
const serial = process.env["ELECTROBUN_ANDROID_SERIAL"];
const activity = `${packageId}/.ElectrobunActivity`;

interface AdbResult {
	code: number;
	stdout: string;
	stderr: string;
}

function runAdb(args: string[]): AdbResult {
	const result = Bun.spawnSync([process.env["ELECTROBUN_ADB"] ?? "adb", ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		code: result.exitCode ?? -1,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
	};
}

function resolveSerial(): string {
	if (serial && serial.length > 0) return serial;
	const result = runAdb(["devices"]);
	if (result.code !== 0) {
		throw new Error(`adb devices failed: ${result.stderr.trim()}`);
	}
	const ready = result.stdout
		.split(/\r?\n/)
		.map((line) => line.split("\t"))
		.filter((parts) => parts[1] === "device")
		.map((parts) => parts[0] ?? "");
	const device = ready[0];
	if (!device) {
		throw new Error("No authorized adb device; set ELECTROBUN_ANDROID_SERIAL");
	}
	return device;
}

function deviceAdb(target: string, args: string[]): AdbResult {
	return runAdb(["-s", target, ...args]);
}

function mustDeviceAdb(target: string, args: string[]): string {
	const result = deviceAdb(target, args);
	if (result.code !== 0) {
		throw new Error(`adb ${args.join(" ")} failed: ${result.stderr.trim()}`);
	}
	return result.stdout;
}

function startupStatus(logs: string): Record<string, unknown> {
	const match = logs.match(/\[electrobun\/android\] native core (\{[^\n]*\})/);
	if (!match?.[1]) {
		throw new Error("The Bun process did not report its native core status in logcat");
	}
	return JSON.parse(match[1]) as Record<string, unknown>;
}

function restartLine(logs: string): Record<string, unknown> {
	const match = logs.match(/\[electrobun\/android\] core restarted (\{[^\n]*\})/);
	if (!match?.[1]) {
		throw new Error("The core restart probe did not reach logcat");
	}
	return JSON.parse(match[1]) as Record<string, unknown>;
}

async function launchAndCollect(target: string): Promise<string> {
	mustDeviceAdb(target, ["logcat", "-c"]);
	mustDeviceAdb(target, ["shell", "am", "force-stop", packageId]);
	const started = mustDeviceAdb(target, ["shell", "am", "start", "-W", "-n", activity]);
	if (!/Status: ok/.test(started)) {
		throw new Error(`Could not launch ${activity}: ${started.trim()}`);
	}

	const deadline = Date.now() + 30_000;
	let logs = "";
	while (Date.now() < deadline) {
		logs = mustDeviceAdb(target, ["logcat", "-d", "-v", "time"]);
		if (
			logs.includes("core restarted") &&
			logs.includes("served demo.runtime") &&
			logs.includes("native core library staged")
		) {
			return logs;
		}
		await Bun.sleep(1_000);
	}
	return logs;
}

/**
 * The fatal regression this guards: a cancellation signal raised `SIG_DFL` and
 * took the Bun child down with 128 + 29. Any such exit means the guard failed.
 */
function expectRuntimeSurvived(logs: string): void {
	expect(logs).not.toContain("exited with code 157");
	expect(logs).not.toMatch(/Bun runtime exited with code 1(?!\d)/);
}

describe("Android native core on a physical device", () => {
	test.skipIf(!enabled)(
		"loads the packaged core and keeps the installation id across restarts",
		async () => {
			const target = resolveSerial();

			const firstLogs = await launchAndCollect(target);
			expect(firstLogs).toContain("native core library staged");
			expect(firstLogs).toContain("Bun ready");
			expect(firstLogs).toContain("served demo.runtime");
			expectRuntimeSurvived(firstLogs);

			const first = startupStatus(firstLogs);
			expect(first["available"]).toBe(true);
			expect(first["configured"]).toBe(true);
			expect(first["insights"]).toBe(true);
			expect(first["library"]).toContain("libElectrobunCore.so");
			const firstId = first["installationId"];
			expect(typeof firstId).toBe("string");
			expect((firstId as string).length).toBeGreaterThan(7);

			// The restart probe runs before the host serves app channels; both must
			// be visible in one launch, or the report is only half evidence.
			const restartIndex = firstLogs.indexOf("core restarted");
			const servedIndex = firstLogs.indexOf("served demo.runtime");
			expect(restartIndex).toBeGreaterThan(-1);
			expect(servedIndex).toBeGreaterThan(restartIndex);

			const restart = restartLine(firstLogs);
			expect(restart["stableInstallationId"]).toBe(true);
			expect(restart["previous"]).toBe(true);
			expect(restart["current"]).toBe(true);
			expect(restart["error"]).toBeNull();

			const secondLogs = await launchAndCollect(target);
			expectRuntimeSurvived(secondLogs);
			const second = startupStatus(secondLogs);
			expect(second["installationId"]).toBe(firstId);
			expect(restartLine(secondLogs)["stableInstallationId"]).toBe(true);

			// The app still exits cleanly with the core loaded.
			mustDeviceAdb(target, ["shell", "am", "force-stop", packageId]);
		},
		90_000,
	);
});
