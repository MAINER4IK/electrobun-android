import { describe, expect, test } from "bun:test";
import {
	isAndroidArm64SharedLibrary,
	isAndroidSharedLibraryForAbi,
	parseElf,
	ElfError,
} from "../android/elf.js";
import { createElf64 } from "./helpers.js";

describe("parseElf", () => {
	test("reads architecture, type, dependencies, SONAME and exports", () => {
		const data = createElf64({
			needed: ["libc.so", "libdl.so"],
			soname: "libElectrobunCore.so",
			exports: ["installationConfigure", "insightsTrack", "freeCoreString"],
		});

		const elf = parseElf(data);

		expect(elf.bits).toBe(64);
		expect(elf.endian).toBe("little");
		expect(elf.type).toBe("dyn");
		expect(elf.machine).toBe("aarch64");
		expect(elf.machineId).toBe(183);
		expect(elf.dynamic).toBe(true);
		expect(elf.soname).toBe("libElectrobunCore.so");
		expect(elf.needed).toEqual(["libc.so", "libdl.so"]);
		expect(elf.exports.map((symbol) => symbol.name)).toEqual([
			"freeCoreString",
			"insightsTrack",
			"installationConfigure",
		]);
		expect(elf.exports[0]).toMatchObject({ binding: "global", type: "function" });
		expect(isAndroidArm64SharedLibrary(elf)).toBe(true);
	});

	test("supports big-endian objects", () => {
		const elf = parseElf(createElf64({ little: false, needed: ["libc.so"] }));

		expect(elf.endian).toBe("big");
		expect(elf.machine).toBe("aarch64");
		expect(elf.needed).toEqual(["libc.so"]);
	});

	test("rejects non-ELF data", () => {
		expect(() => parseElf(Buffer.from("not an elf file at all"))).toThrow(ElfError);
		expect(() => parseElf(Buffer.alloc(4))).toThrow(/truncated/);
	});

	test("rejects 32-bit objects", () => {
		const data = createElf64();
		data[4] = 1;
		expect(() => parseElf(data)).toThrow(/ELF class 1/);
	});

	test("rejects a truncated section table", () => {
		const data = createElf64();
		expect(() => parseElf(data.subarray(0, data.length - 32))).toThrow(ElfError);
	});

	test("accepts x86_64 shared objects for x86_64 and rejects them for arm64", () => {
		const elf = parseElf(createElf64({ machine: 62 }));

		expect(elf.machine).toBe("x86_64");
		expect(isAndroidArm64SharedLibrary(elf)).toBe(false);
		expect(isAndroidSharedLibraryForAbi(elf, "x86_64")).toBe(true);
		expect(isAndroidSharedLibraryForAbi(elf, "arm64-v8a")).toBe(false);
		expect(isAndroidSharedLibraryForAbi(parseElf(createElf64({ machine: 40 })), "x86_64")).toBe(false);
	});

	test("reports non-shared-object types", () => {
		const elf = parseElf(createElf64({ type: 2 }));

		expect(elf.type).toBe("exec");
		expect(isAndroidArm64SharedLibrary(elf)).toBe(false);
	});
});
