import { IS_ANDROID } from "../../../shared/platform";
import { bridge, type HostRequestOptions } from "../proc/native";

export interface AndroidInvokeOptions extends HostRequestOptions {
	capability: string;
}

export interface AndroidDocument {
	uri: string;
	persisted: boolean;
	readable: boolean;
	writable: boolean;
}

export interface AndroidPickerOptions {
	mode?: "open" | "create" | "tree";
	mimeType?: string;
	name?: string;
	multiple?: boolean;
	persist?: boolean;
	initialUri?: string;
}

const CHUNK = 64 * 1024;

function getBridge() {
	if (!IS_ANDROID || !bridge) throw new Error("Android plugins require the Android Bun runtime");
	return bridge;
}

async function invoke<T>(
	plugin: string,
	command: string,
	args: Record<string, unknown> = {},
	options: AndroidInvokeOptions,
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? 30_000;
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
		throw new RangeError("Android plugin timeout must be between 1 and 300000 ms");
	}
	return getBridge().requestHost<T>("pluginInvoke", {
		plugin, command, args, capability: options.capability, timeoutMs,
	}, { ...options, timeoutMs });
}

function saf<T>(command: string, args: Record<string, unknown>, options: AndroidInvokeOptions) {
	return invoke<T>("saf", command, args, options);
}

function streamCloser(handle: string, { capability, signal }: AndroidInvokeOptions) {
	let closed: Promise<null> | undefined;
	const abort = () => { void close().catch(() => {}); };
	function close() {
		signal?.removeEventListener("abort", abort);
		closed ??= saf<null>("close", { handle }, { capability });
		return closed;
	}
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	return close;
}

export const Android = {
	invoke,
	on<T>(plugin: string, event: string, callback: (data: T) => void): () => void {
		return getBridge().on(`plugin:${plugin}:${event}`, payload => callback(payload as T));
	},
	fs: {
		pick(args: AndroidPickerOptions, options: AndroidInvokeOptions): Promise<AndroidDocument[] | null> {
			return saf("pick", { ...args }, { timeoutMs: 300_000, ...options });
		},
		list(uri: string, options: AndroidInvokeOptions & { limit?: number }):
			Promise<{ uri: string; name: string; mimeType: string }[]> {
			return saf("list", { uri, limit: options.limit }, options);
		},
		release(uri: string, options: AndroidInvokeOptions): Promise<null> {
			return saf("release", { uri }, options);
		},
		async read(uri: string, options: AndroidInvokeOptions): Promise<ReadableStream<Uint8Array>> {
			const { handle } = await saf<{ handle: string }>("open", { uri, mode: "r" }, options);
			const close = streamCloser(handle, options);
			return new ReadableStream<Uint8Array>({
				async pull(controller) {
					try {
						const { data, eof } = await saf<{ data: string; eof: boolean }>(
							"read", { handle, size: CHUNK }, options,
						);
						if (eof) {
							await close();
							controller.close();
						} else if (data) {
							controller.enqueue(new Uint8Array(Buffer.from(data, "base64")));
						}
					} catch (error) {
						await close().catch(() => {});
						controller.error(error);
					}
				},
				async cancel() { await close(); },
			});
		},
		async write(uri: string, options: AndroidInvokeOptions & { append?: boolean }): Promise<WritableStream<Uint8Array>> {
			const { handle } = await saf<{ handle: string }>("open", { uri, mode: options.append ? "wa" : "wt" }, options);
			const close = streamCloser(handle, options);
			return new WritableStream<Uint8Array>({
				async write(chunk) {
					try {
						for (let offset = 0; offset < chunk.byteLength; offset += CHUNK) {
							const data = Buffer.from(chunk.subarray(offset, offset + CHUNK)).toString("base64");
							await saf("write", { handle, data }, options);
						}
					} catch (error) {
						await close().catch(() => {});
						throw error;
					}
				},
				async close() { await close(); },
				async abort() { await close(); },
			});
		},
	},
};
