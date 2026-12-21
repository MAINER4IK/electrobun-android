import { test, expect } from "bun:test";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

test("Android delivers JSON event values without converting non-objects to empty objects", async () => {
	const values = ["π", false, 0, null, [1, 2], { answer: 42 }];
	const server = createServer(socket => {
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", chunk => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop()!;
			for (const line of lines) {
				const frame = JSON.parse(line);
				if (frame.type !== "host-request") continue;
				for (const payload of values) {
					socket.write(JSON.stringify({ type: "event", name: "plugin:test:event", payload }) + "\n");
				}
				socket.write(JSON.stringify({ type: "host-response", requestId: frame.requestId, success: true }) + "\n");
			}
		});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const entry = pathToFileURL(join(import.meta.dir, "../runtime/android-main.ts")).href;
	const child = Bun.spawn([process.execPath, "-e", `
		const exit = process.exit.bind(process);
		const { app, requestHost } = await import(${JSON.stringify(entry)});
		const events = [];
		app.on("plugin:test:event", data => events.push(data));
		await requestHost("test");
		console.log(JSON.stringify(events));
		exit(0);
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
		expect(output).toContain(JSON.stringify(values));
		expect(await child.exited).toBe(0);
	} finally {
		clearTimeout(watchdog);
		server.close();
	}
});
