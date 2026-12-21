import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestApk } from "../android/dev.js";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `electrobun-dev-${label}-`));
	roots.push(dir);
	return dir;
}

describe("newestApk", () => {
	test("returns undefined for a missing or empty directory", () => {
		expect(newestApk(join(tempDir("missing"), "nope"))).toBeUndefined();
		expect(newestApk(tempDir("empty"))).toBeUndefined();
	});

	test("picks the most recently modified APK", () => {
		const dir = tempDir("apks");
		const older = join(dir, "hello-1.0.0-debug.apk");
		const newer = join(dir, "hello-1.0.1-debug.apk");
		writeFileSync(older, "old");
		writeFileSync(newer, "new");
		utimesSync(older, new Date(2020, 1, 1), new Date(2020, 1, 1));
		expect(newestApk(dir)).toBe(newer);
	});

	test("ignores non-APK files", () => {
		const dir = tempDir("mixed");
		mkdirSync(join(dir, "nested"));
		writeFileSync(join(dir, "notes.txt"), "x");
		expect(newestApk(dir)).toBeUndefined();
	});
});
