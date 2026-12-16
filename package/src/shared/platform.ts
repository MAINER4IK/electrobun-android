import { platform, arch } from "os";

export type SupportedOS = "macos" | "win" | "linux";
export type SupportedArch = "arm64" | "x64";

// Cache platform() result to avoid multiple system calls
const platformName = platform();
const archName = arch();

// Determine OS once
export const OS: SupportedOS = (() => {
	switch (platformName) {
		case "win32":
			return "win";
		case "darwin":
			return "macos";
		case "linux":
		case "android":
			// Android runs the same Bun build as Linux; the Kotlin host owns the
			// platform operations that differ (windowing, files, notifications).
			return "linux";
		default:
			throw new Error(`Unsupported platform: ${platformName}`);
	}
})();

// Runtime architecture follows the executing binary, including under emulation.
export const ARCH: SupportedArch = (() => {
	switch (archName) {
		case "arm64":
			return "arm64";
		case "x64":
			return "x64";
		default:
			throw new Error(`Unsupported architecture: ${archName}`);
	}
})();

// Android runs the main process as a child of the Kotlin host. The SDK uses
// this flag to select platform metadata from the host environment and route
// native operations through the host bridge instead of desktop FFI.
export const IS_ANDROID: boolean = (() => {
	if (typeof process === "undefined") return false;
	if (process.platform === "android") return true;
	return process.env?.["ELECTROBUN_HOST_BRIDGE"] === "1";
})();

// Export functions for backwards compatibility if needed
export function getPlatformOS(): SupportedOS {
	return OS;
}

export function getPlatformArch(): SupportedArch {
	return ARCH;
}
