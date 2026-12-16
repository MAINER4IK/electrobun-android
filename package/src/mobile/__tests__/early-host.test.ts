import { test, expect } from "bun:test";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

// Transport regression only. The peer records bytes, it never answers for Android.
test("first async SDK request reaches the wire after ready, before any window", async () => {
	const frames: any[] = [];
	let done!: () => void;
	const received = new Promise<void>(resolve => { done = resolve; });
	const server = createServer(socket => {
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", data => {
			buffer += data;
			const lines = buffer.split("\n");
			buffer = lines.pop()!;
			for (const line of lines) frames.push(JSON.parse(line));
			if (frames.length >= 2) done();
		});
		socket.on("error", () => {});
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	const entry = pathToFileURL(join(import.meta.dir, "../runtime/android-main.ts")).href;
	const child = Bun.spawn([process.execPath, "-e", `
		const { Utils } = await import(${JSON.stringify(entry)});
		await Utils.openFileDialog({canChooseDirectory:false});
	`], { env: { ...process.env, ELECTROBUN_HOST_BRIDGE:"1", ELECTROBUN_ANDROID_PORT:String(port),
		ELECTROBUN_ANDROID_STORAGE:"/data/user/0/probe/files" }, stderr:"inherit", stdout:"ignore" });
	try {
		await Promise.race([received, Bun.sleep(2500), child.exited]);
		expect(frames.map(f => f.type)).toEqual(["ready", "host-request"]);
		expect(frames[1].method).toBe("openFileDialog");
		expect(frames[1].params.canChooseDirectory).toBe(false);
	} finally {
		child.kill();
		await child.exited;
		server.close();
	}
});
