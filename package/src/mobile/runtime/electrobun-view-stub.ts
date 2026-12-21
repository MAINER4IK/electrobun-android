/**
 * Build-time stand-in for `electrobun/view` in mobile bundles.
 *
 * A mobile build loads the app's view inside the system WebView, where
 * `window.electrobun.mobile` is the transport. The desktop `Electroview` RPC
 * needs the native webview host and cannot run there. Shared view code still
 * imports `electrobun/view` to support the desktop target, so mobile builds
 * alias the specifier to this module: the import resolves, and touching the
 * desktop transport on the device fails loudly instead of silently doing
 * nothing.
 */

export class Electroview {
	static defineRPC(_config?: unknown): never {
		throw new Error(
			"electrobun/view is not available in a mobile build; use window.electrobun.mobile",
		);
	}

	constructor(_config?: unknown) {}
}

const Electrobun = { Electroview };

export default Electrobun;
