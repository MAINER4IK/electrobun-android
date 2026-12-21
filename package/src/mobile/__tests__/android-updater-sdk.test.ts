import { describe, expect, test } from "bun:test";
import { Android } from "../../sdks/main/core/Android.js";

describe("Android updater SDK wrapper", () => {
	test("validates the source before calling the native plugin", () => {
		expect(() =>
			Android.updater.install({ capability: "install", source: "   " }),
		).toThrow(TypeError);
		expect(() =>
			Android.updater.install({
				capability: "install",
				source: "/data/user/0/com.example.demo/files/update.apk",
				requireUserAction: "always" as never,
			}),
		).toThrow(/requireUserAction/);
	});

	test("reports a clear error outside the Android Bun runtime", async () => {
		await expect(
			Android.updater.status({ capability: "install" }),
		).rejects.toThrow("require the Android Bun runtime");
		await expect(
			Android.updater.openInstallSettings({ capability: "install" }),
		).rejects.toThrow("require the Android Bun runtime");
	});
});
