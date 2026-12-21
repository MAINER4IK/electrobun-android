import { expect, test } from "bun:test";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

test("Android rejects pending and subsequent async SDK requests after the peer disconnects", async () => {
	const server = createServer(socket => {
		let input = "";
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			input += chunk;
			if (input.includes('"type":"host-request"')) socket.destroy();
		});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const entry = pathToFileURL(join(import.meta.dir, "../runtime/android-main.ts")).href;
	const child = Bun.spawn([process.execPath, "-e", `
		const exit = process.exit.bind(process);
		const { requestHost } = await import(${JSON.stringify(entry)});
		const calls = await Promise.allSettled([requestHost("clipboardReadText"), requestHost("getPrimaryDisplay")]);
		const outcomes = calls.map(call => call.status === "rejected" && call.reason.message);
		outcomes.push(await requestHost("clipboardReadText").catch(error => error.message));
		console.log(JSON.stringify(outcomes));
		exit(outcomes.every(message => message === "Host disconnected") ? 0 : 1);
	`], {
		env: { ...process.env, ELECTROBUN_HOST_BRIDGE: "1",
			ELECTROBUN_ANDROID_PORT: String((server.address() as { port: number }).port),
			ELECTROBUN_ANDROID_STORAGE: "/data/user/0/probe/files" },
		stdout: "pipe",
		stderr: "inherit",
	});
	const watchdog = setTimeout(() => child.kill(), 3000);
	try {
		const output = await new Response(child.stdout).text();
		expect(output).toContain('["Host disconnected","Host disconnected","Host disconnected"]');
		expect(await child.exited).toBe(0);
	} finally {
		clearTimeout(watchdog);
		server.close();
	}
});
