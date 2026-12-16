import { describe, expect, test } from "bun:test";
import { MobileBuildError } from "../types.js";
import { parseAdbDevices, selectDevice } from "../android/devices.js";

const SAMPLE = `List of devices attached
a0f14bed               device product:RE54CBL1 model:RMX3472 device:RE54CBL1 transport_id:1
emulator-5554          unauthorized transport_id:2
192.168.0.10:5555      offline transport_id:3
`;

describe("parseAdbDevices", () => {
	test("reads serial, state and attributes", () => {
		const devices = parseAdbDevices(SAMPLE);
		expect(devices).toHaveLength(3);
		expect(devices[0]).toMatchObject({
			serial: "a0f14bed",
			state: "device",
			product: "RE54CBL1",
			model: "RMX3472",
			device: "RE54CBL1",
		});
		expect(devices[1]).toMatchObject({ serial: "emulator-5554", state: "unauthorized" });
		expect(devices[2]).toMatchObject({ serial: "192.168.0.10:5555", state: "offline" });
	});

	test("ignores the header and blank lines", () => {
		expect(parseAdbDevices("\n\nList of devices attached\n\n")).toEqual([]);
	});
});

describe("selectDevice", () => {
	test("picks the first authorized device", () => {
		expect(selectDevice(parseAdbDevices(SAMPLE)).serial).toBe("a0f14bed");
	});

	test("honors an explicit serial", () => {
		expect(selectDevice(parseAdbDevices(SAMPLE), "a0f14bed").serial).toBe("a0f14bed");
	});

	test("reports an unknown serial", () => {
		expect(() => selectDevice(parseAdbDevices(SAMPLE), "missing")).toThrow(MobileBuildError);
		try {
			selectDevice(parseAdbDevices(SAMPLE), "missing");
		} catch (error) {
			expect((error as MobileBuildError).message).toContain("No Android device");
		}
	});

	test("explains an unauthorized device", () => {
		const onlyUnauthorized = parseAdbDevices(
			"List of devices attached\nabc unauthorized transport_id:1\n",
		);
		expect(() => selectDevice(onlyUnauthorized)).toThrow(/unauthorized/);
	});

	test("fails when nothing is connected", () => {
		expect(() => selectDevice([])).toThrow(/No Android device is connected/);
	});
});
