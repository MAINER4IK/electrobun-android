// Seeds Hutch's managed toolchain cache from toolchains already vendored by
// package/build.ts. CI runners have no pre-populated ~/.hutch cache: without
// this, each Kitchen build/variant re-downloads Zig/Rust/Go/Odin (or hangs on
// static.rust-lang.org). Hutch still owns version/marker validation and applies
// its Zig TLS policy; this helper only publishes an ordinary, complete cache
// entry with the exact layout Hutch expects:
//   <hutchHome>/toolchains/<kind>/<version>/<platformKey>/.hutch-toolchain
// Files are hardlinked when the vendor directory and home share a volume and
// copied otherwise (CI checks out on D: while the runner home is on C:).
// Hutch's lock file is the sibling `<root>.lock`, so the seeded root must be an
// ordinary directory, never a junction/symlink to the vendor tree.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	constants as fsConstants,
	copyFileSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TOOLCHAIN_KINDS = ["zig", "rust", "go", "odin"];

const VERSION_SOURCES = {
	zig: { file: "build-dependencies.ts", symbol: "ZIG_VERSION" },
	rust: { file: "rust-version.ts", symbol: "RUST_VERSION" },
	go: { file: "go-version.ts", symbol: "GO_VERSION" },
	odin: { file: "odin-version.ts", symbol: "ODIN_VERSION" },
};

export function resolveHutchHome(environment = process.env) {
	for (const name of ["HUTCH_HOME", "DASH_HOME"]) {
		const value = environment[name];
		if (value !== undefined) {
			if (!value) throw new Error(`${name} must not be empty`);
			return value;
		}
	}
	if (environment.HOME) return join(environment.HOME, ".hutch");
	if (process.platform === "win32" && environment.USERPROFILE) {
		return join(environment.USERPROFILE, ".hutch");
	}
	throw new Error(
		"Unable to resolve Hutch home: set HUTCH_HOME or HOME/USERPROFILE",
	);
}

export function platformKey(platform = process.platform, arch = process.arch) {
	if (platform === "darwin" || platform === "macos") {
		return arch === "arm64" ? "macos-arm64" : "macos-x64";
	}
	if (platform === "linux") {
		return arch === "arm64" ? "linux-arm64" : "linux-x64";
	}
	if (platform === "win32" || platform === "windows") {
		return arch === "arm64" ? "windows-arm64" : "windows-x64";
	}
	throw new Error(`Unsupported toolchain platform: ${platform}/${arch}`);
}

export function readPinnedToolchainVersions(
	packageDir,
	kinds = TOOLCHAIN_KINDS,
) {
	const versions = {};
	for (const kind of kinds) {
		const source = VERSION_SOURCES[kind];
		if (!source) throw new Error(`Unknown toolchain kind: ${kind}`);
		const path = join(packageDir, "src", "shared", source.file);
		const text = readFileSync(path, "utf8");
		const match = text.match(
			new RegExp(
				`export\\s+const\\s+${source.symbol}\\s*=\\s*["']([^"']+)["']`,
			),
		);
		if (!match?.[1]) {
			throw new Error(
				`Could not read ${source.symbol} from ${path}`,
			);
		}
		versions[kind] = match[1];
	}
	return versions;
}

function executableName(kind, windows) {
	const names = {
		zig: "zig",
		rust: "rustc",
		go: "go",
		odin: "odin",
	};
	return windows ? `${names[kind]}.exe` : names[kind];
}

function installedBinaryPath(kind, root, windows) {
	return kind === "rust" || kind === "go"
		? join(root, "bin", executableName(kind, windows))
		: join(root, executableName(kind, windows));
}

function installedCargoPath(root, windows) {
	return join(root, "bin", windows ? "cargo.exe" : "cargo");
}

function isWindowsPlatform(platform) {
	return platform === "win32" || platform === "windows";
}

function defaultProbe(file, args) {
	const result = spawnSync(file, args, {
		encoding: "utf8",
		windowsHide: true,
		timeout: 120_000,
	});
	if (result.error || result.status !== 0) return null;
	const output = `${result.stdout ?? ""}`.trim();
	return output || null;
}

export function outputMatchesVersion(kind, version, output) {
	const trimmed = String(output ?? "").trim();
	switch (kind) {
		case "zig":
		case "bun":
			return trimmed === version;
		case "rust":
			return trimmed.startsWith(`rustc ${version} `);
		case "cargo":
			return trimmed.startsWith(`cargo ${version} `);
		case "go":
			return trimmed.startsWith(`go version go${version} `);
		case "odin": {
			let prefix = version;
			if (prefix.length > 0 && /[A-Za-z]$/.test(prefix)) {
				prefix = prefix.slice(0, -1);
			}
			return trimmed.includes(prefix);
		}
		default:
			throw new Error(`Unknown toolchain kind: ${kind}`);
	}
}

function zigEnvIsNativeWindowsArm64(output) {
	for (const line of String(output ?? "").split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith(".target = ")) {
			return trimmed.startsWith('.target = "aarch64-windows.');
		}
	}
	return false;
}

function versionArguments(kind) {
	return kind === "zig" || kind === "odin" || kind === "go"
		? ["version"]
		: ["--version"];
}

export function binaryMatchesVersion({
	kind,
	version,
	binary,
	platform,
	arch,
	probe = defaultProbe,
}) {
	const output = probe(binary, versionArguments(kind));
	if (output == null) return false;
	if (!outputMatchesVersion(kind, version, output)) return false;
	if (
		kind === "zig" &&
		isWindowsPlatform(platform) &&
		arch === "arm64"
	) {
		if (output.trim() !== version) return false;
		const env = probe(binary, ["env"]);
		return env != null && zigEnvIsNativeWindowsArm64(env);
	}
	return true;
}

function vendorBinaryPath(kind, vendorDir, windows) {
	return installedBinaryPath(kind, vendorDir, windows);
}

const ZIG_TLS_POLICY = {
	"0.17.0": [
		{
			path: "lib/std/crypto/Certificate.zig",
			pristineSha256: "df5db175d5194c460bb1465817a046734b0420528c5cb9778442d8df71061918",
			patchedSha256: "a498368dcffcdd3f5bbb509f1ce51964065072ce81f958918e05bcd9d3e0e2f5",
		},
		{
			path: "lib/std/crypto/tls/Client.zig",
			pristineSha256: "c6fbf80138bcf5cf5e46090294e94159815e2e175df56256679ddec87cf64d2c",
			patchedSha256: "51b2564400bd8de85778412800e72dddc3b2d41a44468c6f9cd5b3c1c6988c63",
		},
		{
			path: "lib/std/crypto/Certificate/Chain.zig",
			pristineSha256: "c55fb4fd33c9f05b6d8b3e3fbe4d64b4c8d08bf9e548e77bf9bcdaa32d1c30e2",
			patchedSha256: "53ae10ca105c3b271a68ca012c15fd0e47c4b1ac26ef0f6f95adab9ef418631a",
		},
	],
};

function normalizeCrlf(bytes) {
	const out = Buffer.allocUnsafe(bytes.length);
	let length = 0;
	for (let index = 0; index < bytes.length; index += 1) {
		const byte = bytes[index];
		if (byte === 0x0d && bytes[index + 1] === 0x0a) continue;
		out[length] = byte;
		length += 1;
	}
	return out.subarray(0, length);
}

export function validateZigTlsPolicy({
	root,
	version,
	manifest = ZIG_TLS_POLICY,
	readFile = readFileSync,
}) {
	const files = manifest[version];
	if (!files) return { ok: true };
	for (const file of files) {
		const path = join(root, file.path);
		let raw;
		try {
			raw = readFile(path);
		} catch {
			return { ok: false, reason: `missing ${file.path}` };
		}
		const source = normalizeCrlf(Buffer.from(raw));
		const digest = createHash("sha256").update(source).digest("hex");
		if (digest !== file.pristineSha256 && digest !== file.patchedSha256) {
			return {
				ok: false,
				reason: `Zig TLS policy source drift in ${file.path}`,
			};
		}
	}
	return { ok: true };
}

export function validateVendoredToolchain({
	kind,
	version,
	vendorDir,
	platform,
	arch,
	probe = defaultProbe,
	zigTlsPolicy = ZIG_TLS_POLICY,
}) {
	if (!existsSync(vendorDir)) {
		return { ok: false, reason: "vendor directory is missing" };
	}
	const windows = isWindowsPlatform(platform);
	if (kind === "odin" && windows && arch === "arm64") {
		return { ok: false, skip: true, reason: "Odin has no Windows ARM64 toolchain" };
	}
	const binary = vendorBinaryPath(kind, vendorDir, windows);
	if (!existsSync(binary)) {
		return { ok: false, reason: `missing ${binary}` };
	}
	if (
		!binaryMatchesVersion({
			kind,
			version,
			binary,
			platform,
			arch,
			probe,
		})
	) {
		return { ok: false, reason: `version output does not match ${version}` };
	}
	if (kind === "rust") {
		const cargo = installedCargoPath(vendorDir, windows);
		if (!existsSync(cargo)) {
			return { ok: false, reason: `missing ${cargo}` };
		}
		const output = probe(cargo, ["--version"]);
		if (output == null || !outputMatchesVersion("cargo", version, output)) {
			return { ok: false, reason: `cargo version output does not match ${version}` };
		}
	}
	if (kind === "zig") {
		const tls = validateZigTlsPolicy({
			root: vendorDir,
			version,
			manifest: zigTlsPolicy,
		});
		if (!tls.ok) return tls;
	}
	return { ok: true };
}

function isOrdinaryDirectory(path) {
	try {
		const info = lstatSync(path);
		return info.isDirectory() && !info.isSymbolicLink();
	} catch {
		return false;
	}
}

export function validateCachedToolchain({
	kind,
	version,
	root,
	platform,
	arch,
	probe = defaultProbe,
	zigTlsPolicy = ZIG_TLS_POLICY,
}) {
	if (!isOrdinaryDirectory(root)) {
		return { ok: false, reason: "missing or non-directory cache root" };
	}
	const windows = isWindowsPlatform(platform);
	const marker = join(root, ".hutch-toolchain");
	try {
		if (readFileSync(marker, "utf8").trim() !== version) {
			return { ok: false, reason: "marker version mismatch" };
		}
	} catch {
		return { ok: false, reason: "missing marker" };
	}
	const binary = installedBinaryPath(kind, root, windows);
	if (!existsSync(binary)) {
		return { ok: false, reason: `missing ${binary}` };
	}
	if (
		!binaryMatchesVersion({
			kind,
			version,
			binary,
			platform,
			arch,
			probe,
		})
	) {
		return { ok: false, reason: "binary version mismatch" };
	}
	if (kind === "rust") {
		const cargo = installedCargoPath(root, windows);
		if (!existsSync(cargo)) {
			return { ok: false, reason: `missing ${cargo}` };
		}
		const output = probe(cargo, ["--version"]);
		if (output == null || !outputMatchesVersion("cargo", version, output)) {
			return { ok: false, reason: "cargo version mismatch" };
		}
	}
	if (kind === "zig") {
		const tls = validateZigTlsPolicy({
			root,
			version,
			manifest: zigTlsPolicy,
		});
		if (!tls.ok) return tls;
	}
	return { ok: true };
}

function copyOrLinkTree(source, destination, platform, linkFile = linkSync) {
	const preserveMode = !isWindowsPlatform(platform);
	const visit = (from, to) => {
		const entries = readdirSync(from, { withFileTypes: true });
		mkdirSync(to, { recursive: true });
		if (preserveMode) {
			try {
				chmodSync(to, statSync(from).mode & 0o777);
			} catch {}
		}
		for (const entry of entries) {
			const sourcePath = join(from, entry.name);
			const targetPath = join(to, entry.name);
			if (entry.isDirectory()) {
				visit(sourcePath, targetPath);
				continue;
			}
			if (entry.isSymbolicLink()) {
				throw new Error(`Vendored toolchain contains a symlink: ${sourcePath}`);
			}
			if (!entry.isFile()) {
				throw new Error(`Vendored toolchain contains an unsupported entry: ${sourcePath}`);
			}
			const link = () => {
				try {
					// Hardlinks are per-file: Hutch's temp+rename writes replace the
					// cache entry and never mutate the vendored source inode.
					linkFile(sourcePath, targetPath);
					return true;
				} catch (error) {
					const code = /** @type {NodeJS.ErrnoException} */ (error).code;
					if (
						code === "EXDEV" ||
						code === "EPERM" ||
						code === "EACCES" ||
						code === "ENOTSUP" ||
						code === "ENOSYS" ||
						code === "EINVAL"
					) {
						return false;
					}
					throw error;
				}
			};
			if (!link()) {
				copyFileSync(sourcePath, targetPath, fsConstants.COPYFILE_EXCL);
				if (preserveMode) {
					try {
						chmodSync(targetPath, statSync(sourcePath).mode & 0o777);
					} catch {}
				}
			}
		}
	};
	visit(source, destination);
}

function stagingSuffix() {
	return `${process.pid}-${randomBytes(4).toString("hex")}`;
}

export function seedHutchToolchainCache({
	packageDir = resolve(import.meta.dirname, ".."),
	home = resolveHutchHome(),
	platform = process.platform,
	arch = process.arch,
	versions,
	kinds = TOOLCHAIN_KINDS,
	probe = defaultProbe,
	zigTlsPolicy = ZIG_TLS_POLICY,
	log = (message) => console.log(message),
	linkSync: injectedLinkSync,
} = {}) {
	const resolvedVersions =
		versions ?? readPinnedToolchainVersions(packageDir, kinds);
	const results = [];
	for (const kind of kinds) {
			const version = resolvedVersions[kind];
			if (!version) throw new Error(`Missing pinned version for ${kind}`);
			const vendorDir = join(packageDir, "vendors", kind);
			const platformName = platformKey(platform, arch);
			const root = join(
				home,
				"toolchains",
				kind,
				version,
				platformName,
			);
			if (!existsSync(vendorDir)) {
				results.push({ kind, version, status: "skipped", reason: "vendor missing" });
				log(`[toolchain-cache] ${kind} ${version}: skipped (vendor missing)`);
				continue;
			}
			const source = validateVendoredToolchain({
				kind,
				version,
				vendorDir,
				platform,
				arch,
				probe,
				zigTlsPolicy,
			});
			if (!source.ok) {
				results.push({
					kind,
					version,
					status: "skipped",
					reason: source.reason,
				});
				log(
					`[toolchain-cache] ${kind} ${version}: skipped (${source.reason})`,
				);
				continue;
			}
			const existing = validateCachedToolchain({
				kind,
				version,
				root,
				platform,
				arch,
				probe,
				zigTlsPolicy,
			});
			if (existing.ok) {
				results.push({ kind, version, status: "valid" });
				log(`[toolchain-cache] ${kind} ${version}: already valid`);
				continue;
			}
			const hadExisting = existsSync(root);
			if (hadExisting) rmSync(root, { recursive: true, force: true });
			const staging = `${root}.seed-${stagingSuffix()}`;
			try {
				copyOrLinkTree(vendorDir, staging, platform, injectedLinkSync);
				// Hutch's marker is the final commit point for an entry.
				writeFileSync(join(staging, ".hutch-toolchain"), version);
				rmSync(root, { recursive: true, force: true });
				renameSync(staging, root);
			} catch (error) {
				rmSync(staging, { recursive: true, force: true });
				throw error;
			}
			const status = hadExisting ? "recreated" : "seeded";
			const verified = validateCachedToolchain({
				kind,
				version,
				root,
				platform,
				arch,
				probe,
				zigTlsPolicy,
			});
			if (!verified.ok) {
				throw new Error(
					`Seeded ${kind} ${version} cache failed validation: ${verified.reason}`,
				);
			}
			results.push({ kind, version, status });
			log(
				`[toolchain-cache] ${kind} ${version}: ${status} at ${root}`,
			);
	}
	return results;
}

function canonicalPath(path) {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

function isMainModule() {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return canonicalPath(entry) === canonicalPath(fileURLToPath(import.meta.url));
	} catch {
		return false;
	}
}

if (isMainModule()) {
	try {
		const results = seedHutchToolchainCache();
		const seeded = results.filter(
			(result) =>
				result.status === "seeded" || result.status === "recreated",
		);
		console.log(
			`[toolchain-cache] done: ${seeded.length} seeded, ${results.filter((result) => result.status === "valid").length} already valid, ${results.filter((result) => result.status === "skipped").length} skipped`,
		);
	} catch (error) {
		console.error(
			`[toolchain-cache] failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		process.exitCode = 1;
	}
}
