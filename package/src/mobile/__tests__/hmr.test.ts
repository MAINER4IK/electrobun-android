import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	diffHmrManifests,
	parseHmrModulePath,
	rewriteHmrModuleSource,
} from "../hmr.js";
import { buildMobileAssets } from "../views.js";
import {
	startAndroidDevServer,
	DEV_CLIENT_SOURCE,
	DEV_CLIENT_PATH,
} from "../android/dev-server.js";
import { resolvedAndroidConfig } from "./helpers.js";

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `electrobun-hmr-${label}-`));
	roots.push(dir);
	return dir;
}

function createHmrProject(): string {
	const root = tempDir("project");
	mkdirSync(join(root, "src", "view"), { recursive: true });
	writeFileSync(
		join(root, "src", "view", "index.html"),
		'<!doctype html><html><body><div id="app"></div><script type="module" src="./index.js"></script></body></html>',
	);
	writeFileSync(
		join(root, "src", "view", "message.ts"),
		'export const message = "hello";\n',
	);
	writeFileSync(
		join(root, "src", "view", "index.ts"),
		[
			'import { message } from "./message";',
			'const root = document.getElementById("app");',
			"if (root) root.textContent = message;",
			"if (import.meta.hot) {",
			'  import.meta.hot.accept("./message", (next) => {',
			"    if (root && next) root.textContent = next.message;",
			"  });",
			"}",
			"",
		].join("\n"),
	);
	return root;
}

function createChainProject(): string {
	const root = tempDir("chain");
	mkdirSync(join(root, "src", "view"), { recursive: true });
	writeFileSync(
		join(root, "src", "view", "index.html"),
		'<!doctype html><html><body><script type="module" src="./index.js"></script></body></html>',
	);
	writeFileSync(
		join(root, "src", "view", "index.ts"),
		'import { alpha } from "./alpha";\nconsole.log(alpha);\n',
	);
	writeFileSync(
		join(root, "src", "view", "alpha.ts"),
		'import { beta } from "./beta";\nexport const alpha = () => `alpha-${beta}`;\n',
	);
	writeFileSync(
		join(root, "src", "view", "beta.ts"),
		'export const beta = "one";\n',
	);
	return root;
}

function projectConfig(root: string) {
	return resolvedAndroidConfig(
		root,
		{
			views: [
				{
					name: "mainview",
					entrypoint: "src/view/index.ts",
					bundler: {},
				},
			],
			startView: "mainview",
			startHtml: "views/mainview/index.html",
			copy: { "src/view/index.html": "views/mainview/index.html" },
		},
		{},
	);
}

describe("per-module HMR build", () => {
	test("emits a chunk and graph entry per local module", async () => {
		const root = createHmrProject();
		const outDir = join(root, "out");
		const result = await buildMobileAssets({
			config: projectConfig(root),
			outDir,
			hmr: true,
		});
		const view = result.hmr?.views["mainview"];
		expect(view).toBeDefined();
		expect(Object.keys(view!.modules).sort()).toEqual([
			"src/view/index.ts",
			"src/view/message.ts",
		]);
		expect(view!.entry).toBe("src/view/index.ts");
		const index = view!.modules["src/view/index.ts"]!;
		const message = view!.modules["src/view/message.ts"]!;
		expect(index.imports).toEqual(["src/view/message.ts"]);
		expect(message.importers).toEqual(["src/view/index.ts"]);
		expect(index.file).not.toBe(message.file);
		expect(index.version).toHaveLength(12);
		const manifestText = readFileSync(
			join(outDir, "__electrobun", "hmr.json"),
			"utf8",
		);
		expect(JSON.parse(manifestText)).toEqual(result.hmr);

		const html = readFileSync(
			join(outDir, "views", "mainview", "index.html"),
			"utf8",
		);
		expect(html).toContain(
			`/__electrobun/mod/mainview/src/view/index.ts?v=${index.version}`,
		);
		expect(html.match(/<script type="module"/g)).toHaveLength(1);
		expect(html).not.toContain('src="./index.js"');
	});

	test("production builds keep a single bundle and no HMR manifest", async () => {
		const root = createHmrProject();
		const outDir = join(root, "out");
		const result = await buildMobileAssets({
			config: projectConfig(root),
			outDir,
		});
		expect(result.hmr).toBeUndefined();
		expect(existsSync(join(outDir, "__electrobun", "hmr.json"))).toBe(false);
		const jsFiles = result.files.filter((file) => file.endsWith(".js"));
		// The shared bridge/preload plus one view bundle.
		expect(jsFiles.filter((file) => file.startsWith("views/"))).toHaveLength(1);
	});

	test("rewrites module imports and injects the hot context", async () => {
		const root = createHmrProject();
		const outDir = join(root, "out");
		const result = await buildMobileAssets({
			config: projectConfig(root),
			outDir,
			hmr: true,
		});
		const view = result.hmr!.views["mainview"]!;
		const index = view.modules["src/view/index.ts"]!;
		const message = view.modules["src/view/message.ts"]!;
		const source = rewriteHmrModuleSource({
			source: readFileSync(join(outDir, ...index.file.split("/")), "utf8"),
			view,
			moduleId: index.id,
		});
		expect(source).toContain(
			`/__electrobun/mod/mainview/src/view/message.ts?v=${message.version}`,
		);
		expect(source).toContain(
			'__electrobunHotContext("mainview", "src/view/index.ts")',
		);
		expect(source).toContain("__electrobunHot.accept");
		expect(source).not.toContain("import.meta.hot");
	});

	test("dev server serves rewritten module code and reports HMR readiness", async () => {
		const root = createHmrProject();
		const outDir = join(root, "out");
		const result = await buildMobileAssets({
			config: projectConfig(root),
			outDir,
			hmr: true,
		});
		const view = result.hmr!.views["mainview"]!;
		const index = view.modules["src/view/index.ts"]!;
		const message = view.modules["src/view/message.ts"]!;
		const server = startAndroidDevServer({
			assetsDir: outDir,
			startHtml: "views/mainview/index.html",
		});
		try {
			const health = (await (
				await fetch(`${server.url}/__electrobun/health`)
			).json()) as { hmr: boolean };
			expect(health.hmr).toBe(true);
			const response = await fetch(
				`${server.url}/__electrobun/mod/mainview/src/view/index.ts?v=${index.version}`,
			);
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toContain("javascript");
			const body = await response.text();
			expect(body).toContain(
				`/__electrobun/mod/mainview/src/view/message.ts?v=${message.version}`,
			);
			expect(body).toContain("__electrobunHotContext");
			expect(body).not.toContain("import.meta.hot");

			const messageBody = await (
				await fetch(
					`${server.url}/__electrobun/mod/mainview/src/view/message.ts?v=${message.version}`,
				)
			).text();
			expect(messageBody).toContain("export { message2 as message }");
			expect(
				await fetch(
					`${server.url}/__electrobun/mod/mainview/src/view/missing.ts`,
				).then((res) => res.status),
			).toBe(404);

			const client = await (
				await fetch(`${server.url}${DEV_CLIENT_PATH}`)
			).text();
			expect(client).toBe(DEV_CLIENT_SOURCE);
			expect(client).toContain("hmr-update");
			expect(client).toContain("__electrobunHotContext");
		} finally {
			server.close();
		}
	});

	test("diffs identify changed modules without requiring reload", async () => {
		const root = createHmrProject();
		const outDir = join(root, "out");
		const config = projectConfig(root);
		const first = await buildMobileAssets({ config, outDir, hmr: true });
		writeFileSync(
			join(root, "src", "view", "message.ts"),
			'export const message = "updated";\n',
		);
		const second = await buildMobileAssets({
			config,
			outDir: join(root, "out2"),
			hmr: true,
		});
		const changedFiles = [
			"__electrobun/hmr.json",
			first.hmr!.views["mainview"]!.modules["src/view/message.ts"]!.file,
			second.hmr!.views["mainview"]!.modules["src/view/message.ts"]!.file,
		];
		const diff = diffHmrManifests(first.hmr, second.hmr, changedFiles);
		expect(diff.reloadRequired).toBe(false);
		expect(diff.views).toEqual([
			{
				view: "mainview",
				changed: ["src/view/message.ts"],
				removed: [],
				added: [],
			},
		]);
		expect(
			first.hmr!.views["mainview"]!.modules["src/view/message.ts"]!.version,
		).not.toBe(
			second.hmr!.views["mainview"]!.modules["src/view/message.ts"]!.version,
		);

		const htmlChange = diffHmrManifests(first.hmr, second.hmr, [
			"views/mainview/index.html",
		]);
		expect(htmlChange.reloadRequired).toBe(true);
		expect(htmlChange.unmanagedFiles).toEqual(["views/mainview/index.html"]);
	});

	test("uses the source import graph, not entrypoint hoisting", async () => {
		const root = createChainProject();
		const outDir = join(root, "out");
		const result = await buildMobileAssets({
			config: projectConfig(root),
			outDir,
			hmr: true,
		});
		const view = result.hmr!.views["mainview"]!;
		expect(view.modules["src/view/index.ts"]!.imports).toEqual([
			"src/view/alpha.ts",
		]);
		expect(view.modules["src/view/alpha.ts"]!.imports).toEqual([
			"src/view/beta.ts",
		]);
		expect(view.modules["src/view/beta.ts"]!.importers).toEqual([
			"src/view/alpha.ts",
		]);
		expect(view.modules["src/view/index.ts"]!.importers).toEqual([]);

		const index = view.modules["src/view/index.ts"]!;
		const source = rewriteHmrModuleSource({
			source: readFileSync(join(outDir, ...index.file.split("/")), "utf8"),
			view,
			moduleId: index.id,
		});
		// The entry chunk must not preload the transitive beta chunk; beta is
		// loaded through alpha, and a stale preload would create a second copy.
		expect(source).not.toContain("/src/view/beta.ts");
		expect(source).toContain("/src/view/alpha.ts");
	});

	test("keeps importer versions stable when a dependency value changes", async () => {
		const root = createChainProject();
		const config = projectConfig(root);
		const first = await buildMobileAssets({
			config,
			outDir: join(root, "out-a"),
			hmr: true,
		});
		writeFileSync(
			join(root, "src", "view", "beta.ts"),
			'export const beta = "two";\n',
		);
		const second = await buildMobileAssets({
			config,
			outDir: join(root, "out-b"),
			hmr: true,
		});
		const before = first.hmr!.views["mainview"]!.modules;
		const after = second.hmr!.views["mainview"]!.modules;
		expect(after["src/view/beta.ts"]!.version).not.toBe(
			before["src/view/beta.ts"]!.version,
		);
		expect(after["src/view/alpha.ts"]!.version).toBe(
			before["src/view/alpha.ts"]!.version,
		);
		expect(after["src/view/index.ts"]!.version).toBe(
			before["src/view/index.ts"]!.version,
		);
	});

	test("parses encoded module paths", () => {
		expect(
			parseHmrModulePath("/__electrobun/mod/mainview/src/view/index.ts"),
		).toEqual({ view: "mainview", id: "src/view/index.ts" });
		expect(parseHmrModulePath("/other")).toBeUndefined();
	});
});
