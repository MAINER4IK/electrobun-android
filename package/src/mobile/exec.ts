/** Small process runner shared by the mobile builders. */

export interface RunOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
}

export interface CommandResult {
	command: string;
	code: number;
	stdout: string;
	stderr: string;
}

/** Injectable so tests can record and simulate native toolchains. */
export interface CommandRunner {
	run(file: string, args: string[], options?: RunOptions): CommandResult;
}

export function formatCommand(file: string, args: string[]): string {
	return [file, ...args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ");
}

/**
 * Windows batch tools (`d8.bat`, `apksigner.bat`) need cmd.exe; everything else
 * is spawned directly so arguments are never re-parsed by a shell.
 */
export function spawnTarget(
	file: string,
	args: string[],
	platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
	if (platform === "win32" && /\.(bat|cmd)$/i.test(file)) {
		return { file: process.env["COMSPEC"] ?? "cmd.exe", args: ["/d", "/s", "/c", file, ...args] };
	}
	return { file, args };
}

export const systemRunner: CommandRunner = {
	run(file, args, options = {}) {
		const target = spawnTarget(file, args);
		const env: Record<string, string> = {};
		for (const [key, value] of Object.entries({ ...process.env, ...options.env })) {
			if (value !== undefined) env[key] = value;
		}
		const result = Bun.spawnSync([target.file, ...target.args], {
			...(options.cwd ? { cwd: options.cwd } : {}),
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		return {
			command: formatCommand(file, args),
			code: result.exitCode ?? 1,
			stdout: result.stdout.toString(),
			stderr: result.stderr.toString(),
		};
	},
};

/** Records commands without executing them (unit tests). */
export function createRecordingRunner(
	result: Partial<CommandResult> = {},
): CommandRunner & { commands: string[] } {
	const commands: string[] = [];
	return {
		commands,
		run(file, args) {
			commands.push(formatCommand(file, args));
			return { command: formatCommand(file, args), code: 0, stdout: "", stderr: "", ...result };
		},
	};
}

export function outputOf(result: CommandResult): string {
	return `${result.stdout}\n${result.stderr}`.trim();
}
