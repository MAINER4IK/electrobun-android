/**
 * Minimal ELF64 reader used to verify the Android native core before it is
 * packaged.
 *
 * The bundled Zig build produces a standard AArch64 shared object with section
 * headers, a `.dynamic` section and a `.dynsym` table, so this reader covers
 * exactly what the builder needs: architecture, object type, `DT_NEEDED`,
 * `DT_SONAME` and the exported symbol names. It never executes the library.
 */

import { readFileSync } from "node:fs";

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46] as const;
const ELF_CLASS_64 = 2;
const ELF_DATA_LITTLE = 1;
const ELF_DATA_BIG = 2;

const ET_DYN = 3;

const SHT_DYNAMIC = 6;
const SHT_DYNSYM = 11;
const SHN_UNDEF = 0;

const DT_NULL = 0;
const DT_NEEDED = 1;
const DT_SONAME = 14;

const STB_GLOBAL = 1;
const STB_WEAK = 2;
const STV_DEFAULT = 0;

export type ElfMachine = "aarch64" | "arm" | "x86_64" | "x86" | "unknown";
export type ElfObjectType = "rel" | "exec" | "dyn" | "core" | "other";
export type ElfSymbolBinding = "global" | "weak" | "other";
export type ElfSymbolType = "function" | "object" | "other";

export interface ElfSymbolInfo {
	name: string;
	binding: ElfSymbolBinding;
	type: ElfSymbolType;
}

export interface ElfInfo {
	bits: 32 | 64;
	endian: "little" | "big";
	type: ElfObjectType;
	typeId: number;
	machine: ElfMachine;
	machineId: number;
	dynamic: boolean;
	/** `DT_SONAME`, when the library declares one. */
	soname?: string;
	/** `DT_NEEDED` entries in declaration order, without duplicates. */
	needed: string[];
	/** Defined global/weak symbols from `.dynsym`, sorted by name. */
	exports: ElfSymbolInfo[];
}

/** Raised when bytes are not a supported ELF64 object. */
export class ElfError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ElfError";
	}
}

interface SectionHeader {
	nameOffset: number;
	name: string;
	type: number;
	offset: number;
	size: number;
	link: number;
	entrySize: number;
}

const MACHINE_NAMES: Record<number, ElfMachine> = {
	3: "x86",
	40: "arm",
	62: "x86_64",
	183: "aarch64",
};

const OBJECT_TYPES: Record<number, ElfObjectType> = {
	0: "other",
	1: "rel",
	2: "exec",
	3: "dyn",
	4: "core",
};

/** Reads the ELF object at `path`. */
export function readElfFile(path: string): ElfInfo {
	return parseElf(readFileSync(path));
}

/** Parses an ELF64 object from any contiguous byte view. */
export function parseElf(input: ArrayBufferView): ElfInfo {
	const data = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
	if (data.length < 64) throw new ElfError("ELF header is truncated");
	for (let index = 0; index < ELF_MAGIC.length; index++) {
		if (data[index] !== ELF_MAGIC[index]) throw new ElfError("Not an ELF file (bad magic)");
	}

	const bits = data[4];
	if (bits !== ELF_CLASS_64) {
		throw new ElfError(`Unsupported ELF class ${bits ?? "?"} (expected 64-bit)`);
	}
	const endianByte = data[5];
	if (endianByte !== ELF_DATA_LITTLE && endianByte !== ELF_DATA_BIG) {
		throw new ElfError(`Unsupported ELF byte order ${endianByte ?? "?"}`);
	}
	const little = endianByte === ELF_DATA_LITTLE;
	const endian: ElfInfo["endian"] = little ? "little" : "big";
	const typeId = readUInt16(data, 16, little);
	const machineId = readUInt16(data, 18, little);

	const sectionOffset = readUInt64(data, 40, little);
	const sectionEntrySize = readUInt16(data, 58, little);
	const sectionCount = readUInt16(data, 60, little);
	const sectionNameIndex = readUInt16(data, 62, little);

	if (sectionEntrySize !== 64) {
		throw new ElfError(`Unsupported section header size ${sectionEntrySize} (expected 64)`);
	}
	if (sectionOffset === 0 || sectionCount === 0) {
		throw new ElfError("ELF object has no section headers; cannot inspect dynamic symbols");
	}
	if (sectionCount > 0 && sectionNameIndex >= sectionCount) {
		throw new ElfError("ELF section name table index is out of range");
	}

	const sectionHeaders: SectionHeader[] = [];
	for (let index = 0; index < sectionCount; index++) {
		const base = sectionOffset + index * sectionEntrySize;
		ensureRange(data, base, 64, `section header ${index}`);
		sectionHeaders.push({
			nameOffset: readUInt32(data, base, little),
			name: "",
			type: readUInt32(data, base + 4, little),
			offset: readUInt64(data, base + 24, little),
			size: readUInt64(data, base + 32, little),
			link: readUInt32(data, base + 40, little),
			entrySize: readUInt64(data, base + 56, little),
		});
	}

	const nameSection = sectionHeaders[sectionNameIndex];
	if (!nameSection) throw new ElfError("ELF section name table is missing");
	for (const section of sectionHeaders) {
		section.name = readString(data, nameSection, section.nameOffset, "section name");
	}

	const dynamicSection = sectionHeaders.find((section) => section.type === SHT_DYNAMIC);
	const needed: string[] = [];
	let soname: string | undefined;
	let stringTable: SectionHeader | undefined;
	const dynamicStrings = dynamicSection ? sectionHeaders[dynamicSection.link] : undefined;

	if (dynamicSection) {
		ensureRange(data, dynamicSection.offset, dynamicSection.size, ".dynamic");
		if (!dynamicStrings) throw new ElfError(".dynamic links to a missing string table");
		ensureRange(data, dynamicStrings.offset, dynamicStrings.size, ".dynstr");
		const entrySize = dynamicSection.entrySize || 16;
		const count = Math.floor(dynamicSection.size / entrySize);
		for (let index = 0; index < count; index++) {
			const base = dynamicSection.offset + index * entrySize;
			const tag = readUInt64(data, base, little);
			const value = readUInt64(data, base + 8, little);
			if (tag === DT_NULL) break;
			if (tag === DT_NEEDED) {
				const name = readString(data, dynamicStrings, value, "DT_NEEDED");
				if (!needed.includes(name)) needed.push(name);
			} else if (tag === DT_SONAME) {
				soname = readString(data, dynamicStrings, value, "DT_SONAME");
			}
		}
	}

	const exports: ElfSymbolInfo[] = [];
	const symbolSection = sectionHeaders.find((section) => section.type === SHT_DYNSYM);
	if (symbolSection) {
		stringTable = sectionHeaders[symbolSection.link];
		if (!stringTable) throw new ElfError(".dynsym links to a missing string table");
		ensureRange(data, stringTable.offset, stringTable.size, "symbol strings");
		ensureRange(data, symbolSection.offset, symbolSection.size, ".dynsym");
		const entrySize = symbolSection.entrySize || 24;
		const count = Math.floor(symbolSection.size / entrySize);
		const seen = new Set<string>();
		for (let index = 0; index < count; index++) {
			const base = symbolSection.offset + index * entrySize;
			const nameOffset = readUInt32(data, base, little);
			const info = data[base + 4] ?? 0;
			const other = data[base + 5] ?? 0;
			const sectionIndex = readUInt16(data, base + 6, little);
			if (sectionIndex === SHN_UNDEF || nameOffset === 0) continue;
			if ((other & 0x3) !== STV_DEFAULT) continue;
			const bindingId = info >> 4;
			if (bindingId !== STB_GLOBAL && bindingId !== STB_WEAK) continue;
			const name = readString(data, stringTable, nameOffset, "symbol");
			if (name.length === 0 || seen.has(name)) continue;
			seen.add(name);
			const typeId = info & 0xf;
			exports.push({
				name,
				binding: bindingId === STB_GLOBAL ? "global" : "weak",
				type: typeId === 2 ? "function" : typeId === 1 ? "object" : "other",
			});
		}
	}
	exports.sort((left, right) => left.name.localeCompare(right.name));

	const info: ElfInfo = {
		bits: 64,
		endian,
		type: OBJECT_TYPES[typeId] ?? "other",
		typeId,
		machine: MACHINE_NAMES[machineId] ?? "unknown",
		machineId,
		dynamic: dynamicSection !== undefined,
		needed,
		exports,
	};
	if (soname !== undefined) info.soname = soname;
	return info;
}

/** ELF `e_machine` values for Android ABIs that carry 64-bit native code. */
const ANDROID_ABI_MACHINES = {
	"arm64-v8a": 183,
	x86_64: 62,
} as const;

/** True when the object is a 64-bit shared library for the requested Android ABI. */
export function isAndroidSharedLibraryForAbi(
	info: ElfInfo,
	abi: keyof typeof ANDROID_ABI_MACHINES,
): boolean {
	return info.bits === 64 && info.typeId === ET_DYN && info.machineId === ANDROID_ABI_MACHINES[abi];
}

/** True when the object is a 64-bit AArch64 shared library. */
export function isAndroidArm64SharedLibrary(info: ElfInfo): boolean {
	return isAndroidSharedLibraryForAbi(info, "arm64-v8a");
}

function readString(data: Buffer, section: SectionHeader, index: number, label: string): string {
	if (index < 0 || index >= section.size) {
		throw new ElfError(`${label} string offset ${index} is outside the string table`);
	}
	const start = section.offset + index;
	const end = section.offset + section.size;
	let cursor = start;
	while (cursor < end && data[cursor] !== 0) cursor++;
	return data.toString("utf8", start, cursor);
}

function ensureRange(data: Buffer, offset: number, length: number, label: string): void {
	if (offset < 0 || length < 0 || offset + length > data.length) {
		throw new ElfError(`${label} extends past the end of the file`);
	}
}

function readUInt16(data: Buffer, offset: number, little: boolean): number {
	ensureRange(data, offset, 2, "uint16");
	return little ? data.readUInt16LE(offset) : data.readUInt16BE(offset);
}

function readUInt32(data: Buffer, offset: number, little: boolean): number {
	ensureRange(data, offset, 4, "uint32");
	return little ? data.readUInt32LE(offset) : data.readUInt32BE(offset);
}

function readUInt64(data: Buffer, offset: number, little: boolean): number {
	ensureRange(data, offset, 8, "uint64");
	const value = little ? data.readBigUInt64LE(offset) : data.readBigUInt64BE(offset);
	if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
		throw new ElfError(`ELF offset ${value.toString()} is too large to inspect`);
	}
	return Number(value);
}
