/**
 * Minimal ZIP central-directory reader used to validate build artifacts
 * (APKs, AABs and IPAs) without third-party dependencies.
 *
 * Only entry names are read: that is enough to prove the payload, the native
 * binary and the web assets actually made it into the archive.
 */

import { readFileSync, statSync, writeFileSync } from "node:fs";
import { MobileBuildError } from "./types.js";

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_ENTRY = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY_SIZE = 22;
const MAX_COMMENT_SIZE = 65_535;

export interface ZipInspection {
	entries: string[];
	size: number;
}

/** Reads the archive's entry names. Throws `MobileBuildError` when the file is not a ZIP. */
export function readZipEntries(file: string): ZipInspection {
	const size = statSync(file).size;
	const buffer = readFileSync(file);
	const end = findEndOfCentralDirectory(buffer);

	if (end < 0) {
		throw new MobileBuildError(
			"validation-failed",
			`${file} is not a readable ZIP archive (no end-of-central-directory record).`,
			["The build produced a corrupt artifact; delete the build folder and rebuild."],
		);
	}

	const entryCount = buffer.readUInt16LE(end + 10);
	const directoryOffset = buffer.readUInt32LE(end + 16);
	if (entryCount === 0xffff || directoryOffset === 0xffffffff) {
		throw new MobileBuildError(
			"validation-failed",
			`${file} uses ZIP64, which is not supported by the artifact validator.`,
			["This is unexpected for APK/AAB output; please report it."],
		);
	}

	const entries: string[] = [];
	let cursor = directoryOffset;
	for (let index = 0; index < entryCount; index++) {
		if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_ENTRY) {
			throw new MobileBuildError(
				"validation-failed",
				`${file} has a malformed ZIP central directory (entry ${index + 1} of ${entryCount}).`,
			);
		}
		const nameLength = buffer.readUInt16LE(cursor + 28);
		const extraLength = buffer.readUInt16LE(cursor + 30);
		const commentLength = buffer.readUInt16LE(cursor + 32);
		const nameStart = cursor + 46;
		entries.push(buffer.toString("utf8", nameStart, nameStart + nameLength));
		cursor = nameStart + nameLength + extraLength + commentLength;
	}

	return { entries, size };
}

function findEndOfCentralDirectory(buffer: Buffer): number {
	const earliest = Math.max(0, buffer.length - END_OF_CENTRAL_DIRECTORY_SIZE - MAX_COMMENT_SIZE);
	for (let offset = buffer.length - END_OF_CENTRAL_DIRECTORY_SIZE; offset >= earliest; offset--) {
		if (buffer.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) return offset;
	}
	return -1;
}

/** True when the archive contains an entry at exactly `path`. */
export function hasZipEntry(entries: string[], path: string): boolean {
	return entries.includes(path);
}

/** True when any entry matches the pattern. */
export function hasZipEntryMatching(entries: string[], pattern: RegExp): boolean {
	return entries.some((entry) => pattern.test(entry));
}

/** Human-readable file size, matching the style used by the build output. */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * aapt2 on Windows stores asset entry names with backslashes
 * (`assets\www\index.html`). Android's AssetManager resolves assets with `/`,
 * so those entries would be unreachable at runtime. Rewriting the names in
 * place is safe because `\` and `/` are both one byte.
 *
 * Returns the number of entries that were rewritten.
 */
export function normalizeZipSeparators(file: string, prefixes: string[] = []): number {
	const buffer = readFileSync(file);
	const end = findEndOfCentralDirectory(buffer);
	if (end < 0) {
		throw new MobileBuildError(
			"validation-failed",
			`${file} is not a readable ZIP archive (no end-of-central-directory record).`,
		);
	}
	const entryCount = buffer.readUInt16LE(end + 10);
	const directoryOffset = buffer.readUInt32LE(end + 16);
	let cursor = directoryOffset;
	let patched = 0;

	const selected = (name: string): boolean =>
		prefixes.length === 0 || prefixes.some((prefix) => name.startsWith(prefix));

	for (let index = 0; index < entryCount; index++) {
		if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_DIRECTORY_ENTRY) {
			throw new MobileBuildError(
				"validation-failed",
				`${file} has a malformed ZIP central directory (entry ${index + 1} of ${entryCount}).`,
			);
		}
		const nameLength = buffer.readUInt16LE(cursor + 28);
		const extraLength = buffer.readUInt16LE(cursor + 30);
		const commentLength = buffer.readUInt16LE(cursor + 32);
		const localOffset = buffer.readUInt32LE(cursor + 42);
		const nameStart = cursor + 46;
		const name = buffer.toString("utf8", nameStart, nameStart + nameLength);

		if (name.includes("\\") && selected(name)) {
			replaceBackslashes(buffer, nameStart, nameLength);
			if (
				localOffset + 30 <= buffer.length &&
				buffer.readUInt32LE(localOffset) === 0x04034b50
			) {
				const localNameLength = buffer.readUInt16LE(localOffset + 26);
				if (localNameLength === nameLength) {
					replaceBackslashes(buffer, localOffset + 30, localNameLength);
				}
			}
			patched++;
		}

		cursor = nameStart + nameLength + extraLength + commentLength;
	}

	if (patched > 0) {
		writeFileSync(file, new Uint8Array(buffer));
	}
	return patched;
}

function replaceBackslashes(buffer: Buffer, start: number, length: number): void {
	for (let index = start; index < start + length; index++) {
		if (buffer[index] === 0x5c) buffer[index] = 0x2f;
	}
}
