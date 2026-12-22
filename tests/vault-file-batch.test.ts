import { test } from "node:test";
import assert from "node:assert/strict";
import type { App, TFile } from "obsidian";
import { createVaultFiles, forEachLimited } from "../src/vault-file-batch";

function fixture(existing: string[] = []) {
	const disk = new Set(existing), known = new Set(existing);
	let slots = 0, inSlot = false;
	const adapter = {
		async queue<T>(task: () => Promise<T>): Promise<T> {
			assert.equal(inSlot, false); inSlot = true; slots++;
			try { return await task(); } finally { inSlot = false; }
		},
		getRealPath: (path: string) => path,
		getFullPath: (path: string) => path,
		async reconcileFileInternal(_real: string, path: string) { assert.ok(disk.has(path)); known.add(path); },
		fsPromises: { async writeFile(path: string, _data: Uint8Array, options: { flag: string }) {
			assert.ok(inSlot); assert.equal(options.flag, "wx");
			await Promise.resolve();
			if (disk.has(path)) throw new Error("EEXIST");
			disk.add(path);
		} },
	};
	const app = { vault: { adapter, getFileByPath: (path: string) => known.has(path) ? { path } as TFile : null } } as unknown as App;
	return { app, disk, slots: () => slots };
}
const files = (count: number) => Array.from({ length: count }, (_, i) => ({ path: `f${i}`, data: new Uint8Array(1) }));

test("files share queue places and are reported by their own index", async () => {
	const { app, disk, slots } = fixture();
	const seen = new Map<number, string>();
	await createVaultFiles(app, files(130), (file, index) => seen.set(index, file.path));
	assert.equal(disk.size, 130); assert.equal(slots(), 2); assert.equal(seen.size, 130);
	for (const [index, path] of seen) assert.equal(path, `f${index}`);
});

test("an existing file is never overwritten, and every file that was made is reported", async () => {
	const { app, disk } = fixture(["f3"]);
	const made: string[] = [];
	await assert.rejects(createVaultFiles(app, files(10), (file) => made.push(file.path)), /EEXIST/);
	assert.equal(made.includes("f3"), false);
	assert.deepEqual([...disk].filter((path) => path !== "f3").sort(), made.sort());
});

test("without Obsidian's desktop adapter files are created one by one", async () => {
	const order: string[] = [];
	const app = { vault: { adapter: {}, async createBinary(path: string) { order.push(path); return { path }; } } } as unknown as App;
	await createVaultFiles(app, files(3), () => {});
	assert.deepEqual(order, ["f0", "f1", "f2"]);
});

test("limited work stays within its limit and ends before a failure is thrown", async () => {
	let running = 0, peak = 0;
	await assert.rejects(forEachLimited([0, 1, 2, 3, 4, 5], 2, async (item) => {
		peak = Math.max(peak, ++running);
		await Promise.resolve(); running--;
		if (item === 2) throw new Error("stop");
	}), /stop/);
	assert.equal(peak, 2); assert.equal(running, 0);
});
