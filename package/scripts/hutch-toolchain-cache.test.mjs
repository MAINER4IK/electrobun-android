import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	TOOLCHAIN_KINDS,
	outputMatchesVersion,
	platformKey,
	readPinnedToolchainVersions,
	resolveHutchHome,
	seedHutchToolchainCache,
	validateCachedToolchain,
	validateZigTlsPolicy,
} from "./hutch-toolchain-cache.mjs";

const versions = {
	zig: "0.17.0",
	rust: "1.99.1",
	go: "1.26.10",
	odin: "dev-2026-07a",
};

function sha256(content) {
	return createHash("sha256").update(content).digest("hex");
}

const TEST_ZIG_TLS_FILES = [
	{
		path: "lib/std/crypto/Certificate.zig",
		pristine: "// pristine Certificate\n",
		patched: "// patched Certificate\n",
	},
	{
		path: "lib/std/crypto/tls/Client.zig",
		pristine: "// pristine Client\n",
		patched: "// patched Client\n",
	},
	{
		path: "lib/std/crypto/Certificate/Chain.zig",
		pristine: "// pristine Chain\n",
		patched: "// patched Chain\n",
	},
];

const TEST_ZIG_TLS_POLICY = {
	"0.17.0": TEST_ZIG_TLS_FILES.map((file) => ({
		path: file.path,
		pristineSha256: sha256(file.pristine),
		patchedSha256: sha256(file.patched),
	})),
};

function createFakeVendors(packageDir, overrides = {}) {
	const add = (relative, content, mode) => {
		const path = join(packageDir, "vendors", relative);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, content);
		if (mode) chmodSync(path, mode);
	};
	add("zig/zig.exe", "zig-binary");
	add("zig/zig", "zig-binary");
	add("zig/lib/std/file.zig", "zig-source");
	for (const file of TEST_ZIG_TLS_FILES) {
		add(`zig/${file.path}`, file.pristine);
	}
	add("rust/bin/rustc.exe", "rustc-binary");
	add("rust/bin/rustc", "rustc-binary");
	add("rust/bin/cargo.exe", "cargo-binary");
	add("rust/bin/cargo", "cargo-binary");
	add("rust/lib/rustlib/file.rlib", "rust-lib");
	add("go/bin/go.exe", "go-binary");
	add("go/bin/go", "go-binary");
	add("go/src/file.go", "go-source");
	add("odin/odin.exe", "odin-binary");
	add("odin/odin", "odin-binary");
	add("odin/core/file.odin", "odin-source");
	if (overrides.skip?.includes("zig")) {
		rmSync(join(packageDir, "vendors", "zig"), {
			recursive: true,
			force: true,
		});
	}
}

function fakeProbe(calls, { zigEnv, overrides = {} } = {}) {
	return (binary, args) => {
		calls.push([basename(binary), ...args]);
		const key = `${basename(binary)}:${args.join(" ")}`;
		if (overrides[key] !== undefined) return overrides[key];
		if (basename(binary).startsWith("zig")) {
			if (args[0] === "env") {
				return (
					zigEnv ??
					'{\n .zon_file = "build.zig.zon",\n .target = "x86_64-windows.1.0.0",\n}'
				);
			}
			return versions.zig;
		}
		if (basename(binary).startsWith("rustc")) {
			return `rustc ${versions.rust} (abcdef 2026-01-01)`;
		}
		if (basename(binary).startsWith("cargo")) {
			return `cargo ${versions.rust} (abcdef 2026-01-01)`;
		}
		if (basename(binary).startsWith("go")) {
			return args[0] === "version"
				? `go version go${versions.go} windows/amd64`
				: null;
		}
		if (basename(binary).startsWith("odin")) {
			return "dev-2026-07-nightly:819fdc7";
		}
		return null;
	};
}

function createHome(t) {
	const root = mkdtempSync(join(tmpdir(), "electrobun-hutch-cache-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return join(root, "home");
}

test("resolveHutchHome matches Hutch precedence and empty-value errors", () => {
	assert.equal(
		resolveHutchHome({
			HUTCH_HOME: "/hutch",
			DASH_HOME: "/dash",
			HOME: "/home",
		}),
		"/hutch",
	);
	assert.equal(
		resolveHutchHome({ DASH_HOME: "/dash", HOME: "/home" }),
		"/dash",
	);
	assert.equal(resolveHutchHome({ HOME: "/home" }), join("/home", ".hutch"));
	assert.throws(() => resolveHutchHome({ HUTCH_HOME: "", HOME: "/home" }), {
		message: /HUTCH_HOME must not be empty/,
	});
	assert.throws(() => resolveHutchHome({ DASH_HOME: "", HOME: "/home" }), {
		message: /DASH_HOME must not be empty/,
	});
});

test("platformKey names every supported target", () => {
	assert.equal(platformKey("win32", "x64"), "windows-x64");
	assert.equal(platformKey("win32", "arm64"), "windows-arm64");
	assert.equal(platformKey("linux", "x64"), "linux-x64");
	assert.equal(platformKey("linux", "arm64"), "linux-arm64");
	assert.equal(platformKey("darwin", "x64"), "macos-x64");
	assert.equal(platformKey("darwin", "arm64"), "macos-arm64");
	assert.throws(() => platformKey("freebsd", "x64"), /Unsupported toolchain platform/);
});

test("output matching mirrors hutch version rules", () => {
	assert.equal(outputMatchesVersion("zig", "0.17.0", "0.17.0"), true);
	assert.equal(outputMatchesVersion("zig", "0.17.0", "0.17.1"), false);
	assert.equal(
		outputMatchesVersion("rust", "1.99.1", "rustc 1.99.1 (abc)"),
		true,
	);
	assert.equal(
		outputMatchesVersion("rust", "1.99.1", "rustc 1.99.10 (abc)"),
		false,
	);
	assert.equal(
		outputMatchesVersion("cargo", "1.99.1", "cargo 1.99.1 (abc)"),
		true,
	);
	assert.equal(
		outputMatchesVersion("go", "1.26.10", "go version go1.26.10 linux/amd64"),
		true,
	);
	assert.equal(
		outputMatchesVersion("go", "1.26.1", "go version go1.26.10 linux/amd64"),
		false,
	);
	assert.equal(
		outputMatchesVersion("odin", "dev-2026-07a", "dev-2026-07-nightly:abc"),
		true,
	);
	assert.equal(
		outputMatchesVersion("odin", "dev-2026-07a", "dev-2026-06-nightly:abc"),
		false,
	);
});

test("readPinnedToolchainVersions reads package version sources", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-version-src-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	const shared = join(packageDir, "src", "shared");
	mkdirSync(shared, { recursive: true });
	writeFileSync(
		join(shared, "build-dependencies.ts"),
		'export const ZIG_VERSION = "0.17.0";\n',
	);
	writeFileSync(
		join(shared, "rust-version.ts"),
		'export const RUST_VERSION = "1.99.1";\n',
	);
	writeFileSync(
		join(shared, "go-version.ts"),
		'export const GO_VERSION = "1.26.10";\n',
	);
	writeFileSync(
		join(shared, "odin-version.ts"),
		'export const ODIN_VERSION = "dev-2026-07a";\n',
	);
	assert.deepEqual(readPinnedToolchainVersions(packageDir), versions);
});

test("seeds complete toolchains atomically with marker last and preserves files", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	const calls = [];
	const logs = [];
	const results = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "x64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		probe: fakeProbe(calls),
		log: (line) => logs.push(line),
	});
	assert.deepEqual(
		results.map((result) => `${result.kind}:${result.status}`),
		TOOLCHAIN_KINDS.map((kind) => `${kind}:seeded`),
	);
	for (const kind of TOOLCHAIN_KINDS) {
		const root = join(home, "toolchains", kind, versions[kind], "linux-x64");
		assert.equal(
			readFileSync(join(root, ".hutch-toolchain"), "utf8"),
			versions[kind],
		);
	}
	assert.equal(
		readFileSync(
			join(
				home,
				"toolchains",
				"rust",
				versions.rust,
				"linux-x64",
				"lib",
				"rustlib",
				"file.rlib",
			),
			"utf8",
		),
		"rust-lib",
	);
	assert.equal(
		readFileSync(join(packageDir, "vendors", "zig", "zig.exe"), "utf8"),
		"zig-binary",
	);
	assert.ok(logs.some((line) => line.includes("zig 0.17.0: seeded")));
	// No staging directories or stray lock files remain.
	const versionDir = join(home, "toolchains", "zig", versions.zig);
	assert.deepEqual(
		spawnSync("node", [
			"-e",
			`const fs=require("fs");console.log(JSON.stringify(fs.readdirSync(${JSON.stringify(versionDir)})))`,
		], { encoding: "utf8" }).stdout.trim(),
		'["linux-x64"]',
	);
});

test("already valid cache is kept untouched", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	const probe = fakeProbe([]);
	seedHutchToolchainCache({
		packageDir,
		home,
		platform: "win32",
		arch: "x64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		probe,
		log: () => {},
	});
	const root = join(home, "toolchains", "zig", versions.zig, "windows-x64");
	const sentinel = join(root, "sentinel");
	writeFileSync(sentinel, "keep");
	const calls = [];
	const results = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "win32",
		arch: "x64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		probe: fakeProbe(calls),
		log: () => {},
	});
	assert.ok(results.every((result) => result.status === "valid"));
	assert.equal(readFileSync(sentinel, "utf8"), "keep");
	assert.ok(calls.length > 0, "valid cache still probes versions");
});

test("damaged cache is recreated from vendor sources", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	const probe = fakeProbe([]);
	seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "arm64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		probe,
		log: () => {},
	});
	const rustRoot = join(
		home,
		"toolchains",
		"rust",
		versions.rust,
		"linux-arm64",
	);
	writeFileSync(join(rustRoot, "sentinel"), "stale");
	rmSync(join(rustRoot, "bin", "cargo"));
	const results = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "arm64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		probe,
		log: () => {},
	});
	assert.equal(
		results.find((result) => result.kind === "rust")?.status,
		"recreated",
	);
	assert.equal(existsSync(join(rustRoot, "sentinel")), false);
	assert.equal(existsSync(join(rustRoot, "bin", "cargo")), true);
});

test("link failure falls back to copying file contents", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	const results = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "win32",
		arch: "x64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		kinds: ["zig"],
		probe: fakeProbe([]),
		log: () => {},
		linkSync: () => {
			const error = new Error("cross-device");
			error.code = "EXDEV";
			throw error;
		},
	});
	assert.equal(results[0].status, "seeded");
	const root = join(home, "toolchains", "zig", versions.zig, "windows-x64");
	assert.equal(
		readFileSync(join(root, "lib", "std", "file.zig"), "utf8"),
		"zig-source",
	);
	// Replacing a cache file cannot mutate the vendored source.
	writeFileSync(join(root, "lib", "std", "file.zig"), "patched");
	assert.equal(
		readFileSync(
			join(packageDir, "vendors", "zig", "lib", "std", "file.zig"),
			"utf8",
		),
		"zig-source",
	);
});

test("unexpected link errors are not masked as copies", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	assert.throws(
		() =>
			seedHutchToolchainCache({
				packageDir,
				home,
				platform: "win32",
				arch: "x64",
				versions,
				zigTlsPolicy: TEST_ZIG_TLS_POLICY,
				kinds: ["zig"],
				probe: fakeProbe([]),
				log: () => {},
				linkSync: () => {
					const error = new Error("disk exploded");
					error.code = "EIO";
					throw error;
				},
			}),
		/disk exploded/,
	);
	const root = join(home, "toolchains", "zig", versions.zig, "windows-x64");
	assert.equal(existsSync(root), false);
});

test("invalid or missing vendor sources are skipped without touching cache", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir, { skip: ["zig"] });
	const home = createHome(t);
	const results = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "x64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		kinds: ["zig", "rust"],
		probe: fakeProbe([], {
			overrides: { "cargo:--version": "cargo 1.99.10" },
		}),
		log: () => {},
	});
	assert.deepEqual(
		results.map((result) => `${result.kind}:${result.status}`),
		["zig:skipped", "rust:skipped"],
	);
	assert.equal(existsSync(join(home, "toolchains")), false);
});

test("Windows ARM64 Zig requires native target in zig env", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	const bad = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "win32",
		arch: "arm64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		kinds: ["zig"],
		probe: fakeProbe([], {
			zigEnv: '.target = "x86_64-windows.1.0.0"',
		}),
		log: () => {},
	});
	assert.equal(bad[0].status, "skipped");

	const good = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "win32",
		arch: "arm64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		kinds: ["zig"],
		probe: fakeProbe([], {
			zigEnv: '.target = "aarch64-windows.1.0.0"',
		}),
		log: () => {},
	});
	assert.equal(good[0].status, "seeded");
	const root = join(home, "toolchains", "zig", versions.zig, "windows-arm64");
	assert.equal(
		validateCachedToolchain({
			kind: "zig",
			version: versions.zig,
			root,
			platform: "win32",
			arch: "arm64",
			probe: fakeProbe([], {
				zigEnv: '.target = "aarch64-windows.1.0.0"',
			}),
			zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		}).ok,
		true,
	);
	// A cache that drifted to an x64 compiler must be treated as damaged.
	assert.deepEqual(
		validateCachedToolchain({
			kind: "zig",
			version: versions.zig,
			root,
			platform: "win32",
			arch: "arm64",
			probe: fakeProbe([], {
				zigEnv: '.target = "x86_64-windows.1.0.0"',
			}),
			zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		}),
		{ ok: false, reason: "binary version mismatch" },
	);
});

test("Odin is skipped on Windows ARM64", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	const results = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "win32",
		arch: "arm64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		kinds: ["odin"],
		probe: fakeProbe([]),
		log: () => {},
	});
	assert.equal(results[0].status, "skipped");
	assert.equal(existsSync(join(home, "toolchains")), false);
});

test("platform modes are preserved for copied executable files", (t) => {
	if (process.platform === "win32") return;
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);
	chmodSync(join(packageDir, "vendors", "zig", "zig.exe"), 0o755);
	seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "x64",
		versions,
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		kinds: ["zig"],
		probe: fakeProbe([]),
		log: () => {},
		linkSync: () => {
			const error = new Error("cross-device");
			error.code = "EXDEV";
			throw error;
		},
	});
	const root = join(home, "toolchains", "zig", versions.zig, "linux-x64");
	assert.equal(statSync(join(root, "zig.exe")).mode & 0o777, 0o755);
});

test("Zig TLS policy accepts pristine and patched sources and CRLF, rejects drift", (t) => {
	const root = mkdtempSync(join(tmpdir(), "electrobun-zig-tls-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const validate = () =>
		validateZigTlsPolicy({
			root,
			version: "0.17.0",
			manifest: TEST_ZIG_TLS_POLICY,
		});
	for (const file of TEST_ZIG_TLS_FILES) {
		const path = join(root, file.path);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, file.pristine);
	}
	assert.deepEqual(validate(), { ok: true });
	for (const file of TEST_ZIG_TLS_FILES) {
		writeFileSync(join(root, file.path), file.patched);
	}
	assert.deepEqual(validate(), { ok: true });
	for (const file of TEST_ZIG_TLS_FILES) {
		writeFileSync(
			join(root, file.path),
			file.pristine.replaceAll("\n", "\r\n"),
		);
	}
	assert.deepEqual(validate(), { ok: true });
	const drifted = TEST_ZIG_TLS_FILES[1];
	writeFileSync(join(root, drifted.path), `${drifted.pristine}// drift\n`);
	assert.deepEqual(validate(), {
		ok: false,
		reason: `Zig TLS policy source drift in ${drifted.path}`,
	});
	rmSync(join(root, drifted.path));
	assert.deepEqual(validate(), {
		ok: false,
		reason: `missing ${drifted.path}`,
	});
	// The policy is tied to the compiler version it was authored for.
	assert.deepEqual(
		validateZigTlsPolicy({
			root,
			version: "0.18.0",
			manifest: TEST_ZIG_TLS_POLICY,
		}),
		{ ok: true },
	);
});

test("Zig TLS drift rejects default vendored toolchain and recreates drifted cache", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	createFakeVendors(packageDir);
	const home = createHome(t);

	// Default production manifest must reject synthetic sources.
	const rejected = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "x64",
		versions,
		kinds: ["zig"],
		probe: fakeProbe([]),
		log: () => {},
	});
	assert.equal(rejected[0].status, "skipped");
	assert.match(rejected[0].reason, /Zig TLS policy source drift/);
	assert.equal(existsSync(join(home, "toolchains")), false);

	const seeded = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "x64",
		versions,
		kinds: ["zig"],
		probe: fakeProbe([]),
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		log: () => {},
	});
	assert.equal(seeded[0].status, "seeded");
	const root = join(home, "toolchains", "zig", versions.zig, "linux-x64");
	const tlsFile = join(root, TEST_ZIG_TLS_FILES[0].path);
	// Hutch replaces files via temp+rename; trashing the link's inode directly
	// would also mutate the vendored source when the seed used hardlinks.
	rmSync(tlsFile);
	writeFileSync(tlsFile, "corrupted compiler source\n");
	const recreated = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "x64",
		versions,
		kinds: ["zig"],
		probe: fakeProbe([]),
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		log: () => {},
	});
	assert.equal(recreated[0].status, "recreated");
	assert.equal(
		readFileSync(tlsFile, "utf8"),
		TEST_ZIG_TLS_FILES[0].pristine,
	);
	// Vendored patched compiler sources are accepted and copied verbatim.
	rmSync(tlsFile);
	writeFileSync(
		join(packageDir, "vendors", "zig", TEST_ZIG_TLS_FILES[0].path),
		TEST_ZIG_TLS_FILES[0].patched,
	);
	const patchedSeed = seedHutchToolchainCache({
		packageDir,
		home,
		platform: "linux",
		arch: "x64",
		versions,
		kinds: ["zig"],
		probe: fakeProbe([]),
		zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		log: () => {},
	});
	assert.equal(patchedSeed[0].status, "recreated");
	assert.equal(
		readFileSync(tlsFile, "utf8"),
		TEST_ZIG_TLS_FILES[0].patched,
	);
	assert.deepEqual(
		validateCachedToolchain({
			kind: "zig",
			version: versions.zig,
			root,
			platform: "linux",
			arch: "x64",
			probe: fakeProbe([]),
			zigTlsPolicy: TEST_ZIG_TLS_POLICY,
		}),
		{ ok: true },
	);
});

test("CLI entrypoint seeds into HUTCH_HOME", (t) => {
	const packageDir = mkdtempSync(join(tmpdir(), "electrobun-cli-vendors-"));
	t.after(() => rmSync(packageDir, { recursive: true, force: true }));
	const home = createHome(t);
	mkdirSync(join(packageDir, "scripts"), { recursive: true });
	mkdirSync(join(packageDir, "src", "shared"), { recursive: true });
	writeFileSync(
		join(packageDir, "src", "shared", "build-dependencies.ts"),
		'export const ZIG_VERSION = "0.17.0";\n',
	);
	writeFileSync(
		join(packageDir, "src", "shared", "rust-version.ts"),
		'export const RUST_VERSION = "1.99.1";\n',
	);
	writeFileSync(
		join(packageDir, "src", "shared", "go-version.ts"),
		'export const GO_VERSION = "1.26.10";\n',
	);
	writeFileSync(
		join(packageDir, "src", "shared", "odin-version.ts"),
		'export const ODIN_VERSION = "dev-2026-07a";\n',
	);
	const script = join(packageDir, "scripts", "hutch-toolchain-cache.mjs");
	writeFileSync(
		script,
		readFileSync(
			fileURLToPath(
				new URL("./hutch-toolchain-cache.mjs", import.meta.url),
			),
		),
	);
	const result = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: { ...process.env, HUTCH_HOME: home },
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /\[toolchain-cache\] done: 0 seeded/);
	assert.equal(existsSync(join(home, "toolchains")), false);
});
