/**
 * Formats Bun bundler diagnostics for terminal output.
 *
 * `Bun.build` rejects with a generic `Bundle failed` error whose useful
 * messages live in `error.errors`; the resolved result carries them in `logs`.
 * Both shapes are read here so a syntax error names its file and position
 * instead of only saying the bundle failed.
 */

interface BuildMessagePosition {
	file?: string;
	line?: number;
	column?: number;
}

interface BuildMessageLike {
	message?: string;
	position?: BuildMessagePosition | null;
}

/** One line per diagnostic, with `file:line:column` when known. */
export function describeBunBuildMessages(messages: readonly unknown[]): string[] {
	const lines: string[] = [];
	for (const entry of messages) {
		if (entry === null || typeof entry !== "object") {
			const text = String(entry).trim();
			if (text) lines.push(text);
			continue;
		}
		const message = entry as BuildMessageLike;
		const text = typeof message.message === "string" ? message.message.trim() : "";
		if (!text) continue;
		const position = message.position;
		lines.push(
			position?.file
				? `${position.file}:${position.line ?? 1}:${position.column ?? 1}: ${text}`
				: text,
		);
	}
	return lines;
}

/** Diagnostics from a thrown `Bun.build` failure, or its message as a fallback. */
export function describeBunBuildError(error: unknown): string[] {
	if (error !== null && typeof error === "object" && "errors" in error) {
		const details = describeBunBuildMessages(
			(error as { errors: readonly unknown[] }).errors ?? [],
		);
		if (details.length > 0) return details;
	}
	const message = error instanceof Error ? error.message : String(error);
	return [message];
}
