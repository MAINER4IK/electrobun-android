import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMobileAssets } from "../views.js";
import { resolvedAndroidConfig, writeDemoProject } from "./helpers.js";

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "electrobun-mobile-views-"));
	writeDemoProject(root);
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("mobile view assets", () => {
	test("injects the bundled entrypoint when the document omits it", async () => {
		writeFileSync(
			join(root, "src/mainview/index.html"),
			"<!doctype html><html><head><title>Demo</title></head><body><h1>Demo</h1></body></html>",
		);

		const result = await buildMobileAssets({
			config: resolvedAndroidConfig(root),
			outDir: join(root, "out"),
		});

		expect(result.files).toContain("views/mainview/index.js");
		const html = readFileSync(join(result.assetsDir, "views/mainview/index.html"), "utf8");
		expect(html).toContain('<script type="module" src="./index.js"></script>');
		// Injected at the end of the body, so the document parses first.
		expect(html.indexOf('src="./index.js"')).toBeLessThan(html.indexOf("</body>"));
	});

	test("does not duplicate a script tag the document already has", async () => {
		const result = await buildMobileAssets({
			config: resolvedAndroidConfig(root),
			outDir: join(root, "out"),
		});

		const html = readFileSync(join(result.assetsDir, "views/mainview/index.html"), "utf8");
		expect(html.match(/src="\.\/index\.js"/g)?.length).toBe(1);
	});

	test("writes the bridge ahead of the view script", async () => {
		writeFileSync(
			join(root, "src/mainview/index.html"),
			"<!doctype html><html><head><title>Demo</title></head><body></body></html>",
		);

		const result = await buildMobileAssets({
			config: resolvedAndroidConfig(root),
			outDir: join(root, "out"),
		});

		const html = readFileSync(join(result.assetsDir, "views/mainview/index.html"), "utf8");
		expect(result.files).toContain("__electrobun/bridge.js");
		expect(html).toContain('data-electrobun-bridge="true"');
		expect(html.indexOf("data-electrobun-bridge")).toBeLessThan(
			html.indexOf('src="./index.js"'),
		);
	});

	test("writes the SDK preload and runs it before the mobile bridge", async () => {
		writeFileSync(
			join(root, "src/mainview/index.html"),
			"<!doctype html><html><head><title>Demo</title></head><body></body></html>",
		);

		const result = await buildMobileAssets({
			config: resolvedAndroidConfig(root),
			outDir: join(root, "out"),
		});

		expect(result.files).toContain("__electrobun/preload.js");
		const preload = readFileSync(
			join(result.assetsDir, "__electrobun/preload.js"),
			"utf8",
		);
		expect(preload).toContain('window.__electrobunPlatform = "android"');
		expect(preload).toContain("__electrobunHostBridge");
		expect(preload).toContain("window.__electrobun =");

		const html = readFileSync(join(result.assetsDir, "views/mainview/index.html"), "utf8");
		expect(html.indexOf("data-electrobun-preload")).toBeLessThan(
			html.indexOf("data-electrobun-bridge"),
		);
	});

	test("bundles the real renderer SDK for electrobun/view", async () => {
		writeFileSync(
			join(root, "src/mainview/index.ts"),
			'import { Electroview } from "electrobun/view";\nconsole.log(typeof Electroview);\n',
		);

		const result = await buildMobileAssets({
			config: resolvedAndroidConfig(root),
			outDir: join(root, "out"),
		});

		const bundle = readFileSync(
			join(result.assetsDir, "views", "mainview", "index.js"),
			"utf8",
		);
		expect(bundle).toContain("Electroview");
		expect(bundle).toContain("receiveMessageFromHost");
	});

	test("fails when the configured start document is missing", async () => {
		const config = resolvedAndroidConfig(root, {
			copy: {},
			startHtml: "views/mainview/index.html",
		});

		await expect(
			buildMobileAssets({ config, outDir: join(root, "out") }),
		).rejects.toThrow("was not produced by the build");
	});
});
