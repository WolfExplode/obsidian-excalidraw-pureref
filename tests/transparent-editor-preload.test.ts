import assert from "node:assert/strict";
import * as realFs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

// The preload ships unbundled, so load the shipped file itself.
const require = createRequire(path.join(process.cwd(), "package.json"));
const { configRelativePath, guardConfigFolder } = require("./transparent-editor-preload.cjs") as {
	configRelativePath(target: unknown, configRoot: string): string | null;
	guardConfigFolder(fs: unknown, configRoot: string): void;
};

interface GuardedVault {
	vault: string;
	config: string;
	fs: typeof realFs;
}

/** Runs a test on a throwaway vault, with an fs copy whose config folder is guarded. */
async function withGuardedVault(run: (guarded: GuardedVault) => Promise<void>): Promise<void> {
	const vault = realFs.mkdtempSync(path.join(os.tmpdir(), "epr-preload-"));
	try {
		const config = path.join(vault, ".obsidian");
		realFs.mkdirSync(config);
		const fs = { ...realFs, promises: { ...realFs.promises } };
		guardConfigFolder(fs, config);
		await run({ vault, config, fs });
	} finally {
		realFs.rmSync(vault, { recursive: true, force: true });
	}
}

test("only paths inside the config folder count as config", () => {
	const root = path.resolve("vault", ".obsidian");
	assert.equal(configRelativePath(path.join(root, "plugins", "x", "data.json"), root), "plugins/x/data.json");
	assert.equal(configRelativePath(root, root), "");
	assert.equal(configRelativePath(path.resolve("vault", "Board.excalidraw"), root), null);
	assert.equal(configRelativePath(path.resolve("vault", ".obsidian-backup", "app.json"), root), null);
	assert.equal(configRelativePath(path.resolve("vault"), root), null);
	assert.equal(configRelativePath(7, root), null);
});

test("config writes are dropped in every calling style; vault writes go through", () => withGuardedVault(async ({ vault, config, fs }) => {
	const setting = path.join(config, "app.json");
	realFs.writeFileSync(setting, "original");

	await fs.promises.writeFile(setting, "changed");
	fs.writeFileSync(setting, "changed");
	await new Promise<void>((resolve, reject) => {
		fs.writeFile(setting, "changed", (error) => (error ? reject(error) : resolve()));
	});
	await fs.promises.rename(setting, path.join(vault, "moved.json"));
	await fs.promises.rm(setting);
	assert.equal(realFs.readFileSync(setting, "utf8"), "original");

	const temporary = path.join(vault, "temporary.json");
	await fs.promises.writeFile(temporary, "changed");
	await fs.promises.rename(temporary, setting);
	assert.equal(realFs.readFileSync(setting, "utf8"), "original");

	const board = path.join(vault, "Board.excalidraw");
	await fs.promises.writeFile(board, "board");
	assert.equal(realFs.readFileSync(board, "utf8"), "board");
}));

test("the page sees an empty layout and only the plugins a Board needs", () => withGuardedVault(async ({ config, fs }) => {
	const write = (name: string, value: unknown) => realFs.writeFileSync(path.join(config, name), JSON.stringify(value));
	write("workspace.json", { main: "the user's tabs", floating: "the user's popouts" });
	write("community-plugins.json", ["obsidian-git", "obsidian-excalidraw-plugin", "excalidraw-pureref-fork", "excalidraw-pureref", "extended-file-support"]);
	write("core-plugins.json", { sync: true, canvas: true, "daily-notes": true });
	write("appearance.json", { theme: "obsidian" });
	const read = async (name: string) => JSON.parse(await fs.promises.readFile(path.join(config, name), "utf8"));

	const workspace = await read("workspace.json");
	assert.equal(workspace.floating, undefined);
	assert.deepEqual(workspace.lastOpenFiles, []);
	assert.deepEqual(await read("community-plugins.json"), ["obsidian-excalidraw-plugin", "excalidraw-pureref-fork", "excalidraw-pureref", "extended-file-support"]);
	const core = await read("core-plugins.json");
	assert.deepEqual([core.sync, core["daily-notes"], core.canvas], [false, false, true]);
	assert.deepEqual(await read("appearance.json"), { theme: "obsidian" });

	for (const host of ["obsidian-excalidraw-plugin", "excalidraw-pureref-fork"]) {
		realFs.mkdirSync(path.join(config, "plugins", host), { recursive: true });
		const excalidrawSettings = path.join("plugins", host, "data.json");
		write(excalidrawSettings, { folder: "Boards", showNewVersionNotification: true });
		assert.deepEqual(await read(excalidrawSettings), { folder: "Boards", showNewVersionNotification: false });
	}

	assert.ok(Buffer.isBuffer(await fs.promises.readFile(path.join(config, "workspace.json"))));
	await assert.rejects(fs.promises.readFile(path.join(config, "missing.json"), "utf8"), { code: "ENOENT" });
}));
