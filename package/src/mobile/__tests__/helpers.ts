import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CommandResult, CommandRunner, RunOptions } from "../exec.js";
import type { ResolvedMobileConfig } from "../types.js";

/** Builds a stored (uncompressed) ZIP file good enough for the entry reader. */
export function createZipFile(
	file: string,
	entries: Record<string, string | Uint8Array>,
): void {
	mkdirSync(dirname(file), { recursive: true });
	const names = Object.keys(entries);
	const localChunks: Buffer[] = [];
	const centralChunks: Buffer[] = [];
	let offset = 0;

	for (const name of names) {
		const content = entries[name]!;
		const data = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
		const nameBytes = Buffer.from(name, "utf8");

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0, 12);
		local.writeUInt32LE(0, 14);
		local.writeUInt32LE(data.length, 18);
		local.writeUInt32LE(data.length, 22);
		local.writeUInt16LE(nameBytes.length, 26);
		local.writeUInt16LE(0, 28);
		localChunks.push(local, nameBytes, data);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0, 14);
		central.writeUInt32LE(0, 16);
		central.writeUInt32LE(data.length, 20);
		central.writeUInt32LE(data.length, 24);
		central.writeUInt16LE(nameBytes.length, 28);
		central.writeUInt16LE(0, 30);
		central.writeUInt16LE(0, 32);
		central.writeUInt16LE(0, 34);
		central.writeUInt16LE(0, 36);
		central.writeUInt32LE(0, 38);
		central.writeUInt32LE(offset, 42);
		centralChunks.push(central, nameBytes);

		offset += 30 + nameBytes.length + data.length;
	}

	const centralDirectory = concatChunks(centralChunks);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(0, 4);
	end.writeUInt16LE(0, 6);
	end.writeUInt16LE(names.length, 8);
	end.writeUInt16LE(names.length, 10);
	end.writeUInt32LE(centralDirectory.length, 12);
	end.writeUInt32LE(offset, 16);
	end.writeUInt16LE(0, 20);

	writeFileSync(file, concatChunks([...localChunks, centralDirectory, end]));
}

/** Buffer.concat types disagree with @types/node's generic Buffer; concat manually. */
function concatChunks(chunks: readonly unknown[]): Uint8Array {
	const parts = chunks as Uint8Array[];
	const total = parts.reduce((sum, chunk) => sum + chunk.length, 0);
	const output = new Uint8Array(total);
	let offset = 0;
	for (const chunk of parts) {
		output.set(chunk, offset);
		offset += chunk.length;
	}
	return output;
}

export interface HandledRunner extends CommandRunner {
	commands: string[];
	options: Array<RunOptions | undefined>;
}

/**
 * Command runner whose output is selected by a predicate, so tests can
 * simulate aapt2/apksigner/d8 without a native toolchain.
 */
export function createHandledRunner(
	handler: (file: string, args: string[]) => Partial<CommandResult> | undefined,
): HandledRunner {
	const commands: string[] = [];
	const options: Array<RunOptions | undefined> = [];
	return {
		commands,
		options,
		run(file, args, runOptions) {
			commands.push([file, ...args].join(" "));
			options.push(runOptions);
			const partial = handler(file, args) ?? {};
			return {
				command: [file, ...args].join(" "),
				code: 0,
				stdout: "",
				stderr: "",
				...partial,
			};
		},
	};
}

/** Sample `aapt2 dump badging` output for a validated release. */
export const SAMPLE_BADGING = `package: name='com.example.demo' versionCode='10203' versionName='1.2.3' platformBuildVersionName='15'
uses-permission: name='android.permission.INTERNET'
minSdkVersion:'24'
targetSdkVersion:'35'
application-label:'Demo'
launchable-activity: name='com.example.demo.ElectrobunActivity'  label='' icon=''
`;

/** Fully resolved Android debug configuration used by builder tests. */
export function resolvedAndroidConfig(
	root: string,
	overrides: Partial<ResolvedMobileConfig> = {},
	androidOverrides: Partial<NonNullable<ResolvedMobileConfig["android"]>> = {},
): ResolvedMobileConfig {
	const base: ResolvedMobileConfig = {
		root,
		platform: "android",
		mode: "debug",
		buildFolder: "build",
		artifactFolder: "artifacts",
		app: {
			name: "demo",
			displayName: "Demo",
			identifier: "com.example.demo",
			version: "1.2.3",
		},
		startView: "mainview",
		startHtml: "views/mainview/index.html",
		views: [
			{
				name: "mainview",
				entrypoint: "src/mainview/index.ts",
				bundler: {},
			},
		],
		copy: {
			"src/mainview/index.html": "views/mainview/index.html",
		},
		android: {
			packageId: "com.example.demo",
			displayName: "Demo",
			minSdk: 24,
			targetSdk: 35,
			versionCode: 10203,
			versionName: "1.2.3",
			abis: ["arm64-v8a"],
			permissions: ["android.permission.INTERNET"],
			orientation: "any",
			backend: "toolchain",
			format: "apk",
			...androidOverrides,
		},
	};
	return {
		...base,
		...overrides,
		...(overrides.android ? { android: overrides.android } : {}),
	};
}

/** Minimal project on disk: HTML + view entrypoint + copy map. */
export function writeDemoProject(root: string): void {
	mkdirSync(`${root}/src/mainview`, { recursive: true });
	writeFileSync(
		`${root}/src/mainview/index.ts`,
		`const message: string = "hello from the view";\ndocument.body.dataset.message = message;\n`,
	);
	writeFileSync(
		`${root}/src/mainview/index.html`,
		`<!doctype html><html><head><title>Demo</title></head><body><h1>Demo</h1><script type="module" src="./index.js"></script></body></html>`,
	);
}

export interface Elf64FixtureOptions {
	/** `e_machine`; defaults to 183 (AArch64). */
	machine?: number;
	/** `e_type`; defaults to 3 (ET_DYN). */
	type?: number;
	/** `DT_NEEDED` libraries. */
	needed?: string[];
	/** `DT_SONAME`, omitted by default. */
	soname?: string;
	/** Exported (defined, global) function names. */
	exports?: string[];
	/** Byte order; defaults to little-endian. */
	little?: boolean;
}

/**
 * Builds a small but structurally valid ELF64 shared object with section
 * headers, `.dynstr`, `.dynsym` and `.dynamic`, sufficient for the parser used
 * by the Android native-core verifier.
 */
export function createElf64(options: Elf64FixtureOptions = {}): Uint8Array {
	const little = options.little ?? true;
	const machine = options.machine ?? 183;
	const type = options.type ?? 3;
	const needed = options.needed ?? ["libc.so"];
	const exports = options.exports ?? [
		"installationConfigure",
		"getInstallationId",
		"freeCoreString",
		"insightsConfigure",
		"insightsTrack",
		"insightsSetEnabled",
		"insightsGetState",
		"insightsFlush",
		"insightsShutdown",
		"electrobun_core_last_error",
	];
	const dynstr: number[] = [0];
	const stringOffsets = new Map<string, number>();
	const addString = (value: string): number => {
		const existing = stringOffsets.get(value);
		if (existing !== undefined) return existing;
		const offset = dynstr.length;
		for (const byte of Buffer.from(value, "utf8")) dynstr.push(byte);
		dynstr.push(0);
		stringOffsets.set(value, offset);
		return offset;
	};
	const neededOffsets = needed.map((name) => addString(name));
	const sonameOffset = options.soname ? addString(options.soname) : undefined;
	const exportOffsets = exports.map((name) => addString(name));

	const dynstrBuffer = Buffer.from(dynstr);

	const symbolEntries: Buffer[] = [Buffer.alloc(24)];
	for (const nameOffset of exportOffsets) {
		const entry = Buffer.alloc(24);
		if (little) entry.writeUInt32LE(nameOffset, 0);
		else entry.writeUInt32BE(nameOffset, 0);
		entry.writeUInt8((1 << 4) | 2, 4); // STB_GLOBAL, STT_FUNC
		entry.writeUInt8(0, 5);
		if (little) entry.writeUInt16LE(1, 6); // defined in section 1
		else entry.writeUInt16BE(1, 6);
		symbolEntries.push(entry);
	}
	const dynsymBuffer = concatChunks(symbolEntries);

	const dynamicEntries: Buffer[] = [];
	const pushDynamic = (tag: number, value: number) => {
		const entry = Buffer.alloc(16);
		if (little) {
			entry.writeBigUInt64LE(BigInt(tag), 0);
			entry.writeBigUInt64LE(BigInt(value), 8);
		} else {
			entry.writeBigUInt64BE(BigInt(tag), 0);
			entry.writeBigUInt64BE(BigInt(value), 8);
		}
		dynamicEntries.push(entry);
	};
	for (const offset of neededOffsets) pushDynamic(1, offset); // DT_NEEDED
	if (sonameOffset !== undefined) pushDynamic(14, sonameOffset); // DT_SONAME
	pushDynamic(0, 0); // DT_NULL
	const dynamicBuffer = concatChunks(dynamicEntries);

	const shstrtabValues = ["", ".dynstr", ".dynsym", ".dynamic", ".shstrtab"];
	const shstrtab: number[] = [];
	const shstrtabOffsets = new Map<string, number>();
	for (const name of shstrtabValues) {
		shstrtabOffsets.set(name, shstrtab.length);
		for (const byte of Buffer.from(name, "utf8")) shstrtab.push(byte);
		shstrtab.push(0);
	}
	const shstrtabBuffer = Buffer.from(shstrtab);

	const headerSize = 64;
	const dynstrOffset = headerSize;
	const dynsymOffset = dynstrOffset + dynstrBuffer.length;
	const dynamicOffset = dynsymOffset + dynsymBuffer.length;
	const shstrtabOffset = dynamicOffset + dynamicBuffer.length;
	const sectionHeaderOffset = shstrtabOffset + shstrtabBuffer.length;
	const sectionCount = 5;

	const header = Buffer.alloc(headerSize);
	header[0] = 0x7f;
	header[1] = 0x45; // E
	header[2] = 0x4c; // L
	header[3] = 0x46; // F
	header[4] = 2; // ELFCLASS64
	header[5] = little ? 1 : 2;
	header[6] = 1;
	const write16 = (value: number, offset: number) =>
		little ? header.writeUInt16LE(value, offset) : header.writeUInt16BE(value, offset);
	const write32 = (value: number, offset: number) =>
		little ? header.writeUInt32LE(value, offset) : header.writeUInt32BE(value, offset);
	const write64 = (value: number, offset: number) =>
		little ? header.writeBigUInt64LE(BigInt(value), offset) : header.writeBigUInt64BE(BigInt(value), offset);
	write16(type, 16);
	write16(machine, 18);
	write32(1, 20);
	write64(0, 24);
	write64(0, 32);
	write64(sectionHeaderOffset, 40);
	write32(0, 48);
	write16(64, 52);
	write16(0, 54);
	write16(0, 56);
	write16(64, 58);
	write16(sectionCount, 60);
	write16(4, 62);

	const sectionHeaders = Buffer.alloc(sectionCount * 64);
	const writeSection16 = (value: number, offset: number) =>
		little
			? sectionHeaders.writeUInt16LE(value, offset)
			: sectionHeaders.writeUInt16BE(value, offset);
	const writeSection32 = (value: number, offset: number) =>
		little
			? sectionHeaders.writeUInt32LE(value, offset)
			: sectionHeaders.writeUInt32BE(value, offset);
	const writeSection64 = (value: number, offset: number) =>
		little
			? sectionHeaders.writeBigUInt64LE(BigInt(value), offset)
			: sectionHeaders.writeBigUInt64BE(BigInt(value), offset);
	const writeSection = (
		index: number,
		name: string,
		sectionType: number,
		offset: number,
		size: number,
		link: number,
		entrySize: number,
	) => {
		const base = index * 64;
		writeSection16(0, base);
		writeSection32(shstrtabOffsets.get(name) ?? 0, base);
		writeSection32(sectionType, base + 4);
		writeSection64(0, base + 8);
		writeSection64(offset, base + 24);
		writeSection64(size, base + 32);
		writeSection32(link, base + 40);
		writeSection32(0, base + 44);
		writeSection64(1, base + 48);
		writeSection64(entrySize, base + 56);
	};
	writeSection(1, ".dynstr", 3, dynstrOffset, dynstrBuffer.length, 0, 0);
	writeSection(2, ".dynsym", 11, dynsymOffset, dynsymBuffer.length, 1, 24);
	writeSection(3, ".dynamic", 6, dynamicOffset, dynamicBuffer.length, 1, 16);
	writeSection(4, ".shstrtab", 3, shstrtabOffset, shstrtabBuffer.length, 0, 0);

	return concatChunks([
		header,
		dynstrBuffer,
		dynsymBuffer,
		dynamicBuffer,
		shstrtabBuffer,
		sectionHeaders,
	]);
}

/** Writes a fake Android Bun binary header accepted by the config resolver. */
export function writeFakeAndroidBun(binary: string, machine = 183): void {
	const data = Buffer.alloc(64);
	data[0] = 0x7f;
	data[1] = 0x45;
	data[2] = 0x4c;
	data[3] = 0x46;
	data[4] = 2;
	data[5] = 1;
	data.writeUInt16LE(2, 16);
	data.writeUInt16LE(machine, 18);
	mkdirSync(dirname(binary), { recursive: true });
	writeFileSync(binary, Uint8Array.from(data));
}

/** Creates a throwaway NDK layout with the files the core builder checks. */
export function writeFakeAndroidNdk(root: string): string {
	mkdirSync(join(root, "toolchains", "llvm", "prebuilt", "host"), { recursive: true });
	writeFileSync(
		join(root, "source.properties"),
		"Pkg.Desc = Android NDK\nPkg.Revision = 28.2.13676358\n",
	);
	return root;
}
