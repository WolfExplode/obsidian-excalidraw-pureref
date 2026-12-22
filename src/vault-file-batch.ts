import type { App, TFile } from "obsidian";

/** The parts of Obsidian's desktop adapter that `Vault.createBinary` is made of. */
interface QueuedFileAdapter {
	queue<T>(task: () => Promise<T>): Promise<T>;
	getRealPath(path: string): string;
	getFullPath(path: string): string;
	reconcileFileInternal(realPath: string, path: string): Promise<void>;
	fsPromises: { writeFile(path: string, data: Uint8Array, options: { flag: string }): Promise<void> };
}

export interface NewVaultFile { path: string; data: Uint8Array }

/** Lets saves and other vault operations in between during a large import. */
const FILES_PER_SLOT = 128;
const WRITE_CONCURRENCY = 48;

function queuedAdapter(app: App): QueuedFileAdapter | null {
	const adapter = app.vault.adapter as unknown as Partial<QueuedFileAdapter>;
	return typeof adapter.queue === "function" && typeof adapter.getRealPath === "function" &&
		typeof adapter.getFullPath === "function" && typeof adapter.reconcileFileInternal === "function" &&
		typeof adapter.fsPromises?.writeFile === "function" ? adapter as QueuedFileAdapter : null;
}

/** Runs `task` for every item, `limit` at a time. The first failure is thrown once all have ended. */
export async function forEachLimited<T>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<void>): Promise<void> {
	const errors: unknown[] = [];
	let next = 0;
	const work = async () => {
		while (next < items.length && !errors.length) {
			const index = next++;
			try { await task(items[index], index); } catch (error) { errors.push(error); }
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
	if (errors.length) throw errors[0];
}

/**
 * Creates several files at once, never overwriting one. `Vault.createBinary` runs
 * the vault's file operations one at a time and lists the whole folder for each
 * new file; here a group shares one place in that queue. `created` is called for
 * every file that exists, also when another one fails, so callers can clean up.
 */
export async function createVaultFiles(app: App, files: readonly NewVaultFile[], created: (file: TFile, index: number) => void): Promise<void> {
	const adapter = queuedAdapter(app);
	if (!adapter) {
		for (const [index, { path, data }] of files.entries()) created(await app.vault.createBinary(path, data.slice().buffer), index);
		return;
	}
	for (let start = 0; start < files.length; start += FILES_PER_SLOT) {
		await adapter.queue(() => forEachLimited(files.slice(start, start + FILES_PER_SLOT), WRITE_CONCURRENCY, async ({ path, data }, offset) => {
			await adapter.fsPromises.writeFile(adapter.getFullPath(path), data, { flag: "wx" });
			await adapter.reconcileFileInternal(adapter.getRealPath(path), path);
			const file = app.vault.getFileByPath(path);
			if (!file) throw new Error(`Could not create ${path}`);
			created(file, start + offset);
		}));
	}
}
