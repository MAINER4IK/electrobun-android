#!/usr/bin/env node
/**
 * Prefixes root-absolute URLs in built docs with the GitHub Pages project path.
 *
 * Astro applies `base` to its own routes and assets, but links written in
 * Markdown (for example `/electrobun/guides/mobile/`) stay root-absolute and
 * would escape the project site at https://<user>.github.io/<repo>/.
 * Run this after `astro build`, before uploading the Pages artifact.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "_site");
const base = (process.argv[3] ?? "/electrobun-extended").replace(/\/+$/, "");
const withoutLeadingSlash = base.replace(/^\/+/, "");
const escaped = withoutLeadingSlash.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pattern = new RegExp(
	`(href|src|srcset|action)="/(?!${escaped}(?:/|"|$))`,
	"g",
);
const replacement = `$1="${base}/`;

function walk(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) {
			walk(path);
			continue;
		}
		if (!entry.name.endsWith(".html")) continue;
		const original = readFileSync(path, "utf8");
		const rewritten = original.replace(pattern, replacement);
		if (rewritten !== original) writeFileSync(path, rewritten);
	}
}

walk(root);
