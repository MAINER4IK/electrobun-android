import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IS_ANDROID } from "../../../shared/platform";
import { getNativeCore } from "../../../mobile/runtime/native-core";
import { BuildConfig } from "./BuildConfig";
import { RESOURCES_FOLDER } from "./Paths";
import { paths } from "./Utils";
import { installationNative } from "../proc/installationNative";
import {
	createInstallationClient,
	resolveInstallationConfiguration,
	validateInstallationConfig,
	type InstallationConfig,
} from "./InstallationConfig";

function androidInstallationConfig(): InstallationConfig {
	const storagePath = process.env["ELECTROBUN_ANDROID_STORAGE"]?.trim();
	if (!storagePath) throw new Error("ELECTROBUN_ANDROID_STORAGE is not set");
	// The Android runtime already configured the core with this exact storage
	// path; keep the request identical so identity storage is shared.
	return validateInstallationConfig({ storagePath });
}

const client = createInstallationClient({
	loadConfiguration() {
		if (IS_ANDROID) return androidInstallationConfig();
		const build = BuildConfig.getSync();
		let version: { managed?: { appId?: unknown } } = {};
		try { version = JSON.parse(readFileSync(join(RESOURCES_FOLDER, "version.json"), "utf8")); } catch {}
		// This is the existing identity location; keep it so installed apps retain their IDs.
		return resolveInstallationConfiguration(build, version, join(paths.userData, "insights"));
	},
	configure(json) {
		if (IS_ANDROID) return getNativeCore().status().configured;
		return installationNative.configure(json);
	},
	getId() {
		if (IS_ANDROID) return getNativeCore().installationId;
		return installationNative.getInstallationId();
	},
});

/** Internal shared identity client. Public applications use app.getInstallationId(). */
export const Installation = {
	/** Return the app's persisted install ID without enabling analytics or making a request.
	 * Suitable for a copyable value in the application's About, Help, or settings UI.
	 * Returns null if local identity storage or the native core is unavailable.
	 */
	getId: client.getId,
	/** Optional explicit setup for apps that do not use bundled managed-service settings. */
	configure(config: { appId?: string; storagePath?: string }): boolean {
		try {
			if (IS_ANDROID) return getNativeCore().status().configured;
			return client.configure({ ...config, storagePath: config.storagePath ?? join(paths.userData, "insights") });
		} catch { return false; }
	},
};

export type { InstallationConfig };
