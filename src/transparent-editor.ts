import { Notice, TFile, type WorkspaceLeaf } from "obsidian";
import type ExcalidrawPureRefPlugin from "../main";
import { BOARD_PLACEHOLDER_VIEW_TYPE, BoardPlaceholderView } from "./board-placeholder-view";
import type { ElectronBounds } from "./electron";
import {
	EXCALIDRAW_VIEW_TYPE,
	readMainWindowSceneView,
	saveBoard,
	type ExcalidrawViewport,
	type SceneView,
} from "./excalidraw-view";

/**
 * Obsidian's side of the Transparent editor (ADR 0019): opens the window, and
 * guarantees that its Board is live in only one place.
 *
 * The window runs a second Obsidian, so Excalidraw's own syncing between views of
 * one file does not reach it. Two live views would overwrite each other's saves.
 * While the window is open, every tab showing its Board is therefore replaced by
 * a BoardPlaceholderView, and turned back into the Board once the window has
 * saved and closed.
 *
 * It also keeps a hidden window ready while a Board is open in a tab, because most
 * of an opening is the start of that second Obsidian.
 */

const HELPER_FILE = "transparent-editor.cjs";
const PRELOAD_FILE = "transparent-editor-preload.cjs";
const HOST_CHANNEL = "epr-transparent-editor-host";

/** What the window's page is told at its start (transparent-editor-preload.cjs publishes it). */
export interface TransparentEditorSession {
	vaultId: string;
	vaultPath: string;
	configDir: string;
}

/** What the page is told once the user opens a Board. */
export interface TransparentEditorBoard {
	filePath: string;
	/** Startup camera: a view to re-center, or an exact saved viewport. */
	sceneView: SceneView | null;
	viewport: ExcalidrawViewport | null;
}

type HostMessage =
	| { type: "closed"; filePath: string; bounds: ElectronBounds | null; viewport: ExcalidrawViewport | null }
	| { type: "open-file"; filePath: string };

interface WindowOptions {
	openerId: number;
	preloadPath: string;
	session: TransparentEditorSession;
}

interface TransparentEditorHelper {
	/** Starts a hidden window that a later `open` can use. */
	prepare(options: WindowOptions): void;
	open(options: WindowOptions & { board: TransparentEditorBoard; bounds: ElectronBounds | null }): void;
	getOpenFilePath(openerId: number): string | null;
	hasStandby(openerId: number): boolean;
	dropStandby(openerId: number): void;
	requestClose(openerId: number): void;
	discard(openerId: number): void;
	focus(openerId: number): void;
	__evictFromCache(): void;
}

interface ElectronBridge {
	ipcRenderer: {
		on(channel: string, listener: (event: unknown, message: HostMessage) => void): void;
		removeListener(channel: string, listener: (event: unknown, message: HostMessage) => void): void;
	};
	remote: { require(path: string): unknown; getCurrentWindow(): { id: number } };
}

/** The files a starting window reads once and then holds in memory. */
class StartupFiles {
	private readonly fs = (window as unknown as { require(id: "fs"): NodeFs }).require("fs");
	private readonly configFolder: string;
	private readonly allowedPlugins: string[];

	constructor(private readonly plugin: ExcalidrawPureRefPlugin, folder: string) {
		const { vault } = plugin.app;
		this.configFolder = `${(vault.adapter as unknown as { getBasePath(): string }).getBasePath()}/${vault.configDir}`;
		this.allowedPlugins = (window as unknown as { require(id: string): { ALLOWED_PLUGINS: string[] } })
			.require(`${folder}/${PRELOAD_FILE}`).ALLOWED_PLUGINS;
	}

	/** Changes whenever a window started now would differ from one started before. */
	async stamp(): Promise<string> {
		const { app, manifest } = this.plugin;
		const manifests = (app as unknown as { plugins: { manifests: Record<string, { dir?: string } | undefined> } }).plugins.manifests;
		const theme = (app.vault as unknown as { getConfig(key: string): unknown }).getConfig("cssTheme");
		const snippets = await this.fs.promises.readdir(`${this.configFolder}/snippets`).catch(() => []);
		const files = [
			...["app", "appearance", "hotkeys", "types", "community-plugins", "core-plugins"].map((name) => `${name}.json`),
			...snippets.map((name) => `snippets/${name}`),
			...(typeof theme === "string" && theme ? [`themes/${theme}/theme.css`] : []),
		].map((name) => `${this.configFolder}/${name}`);
		const basePath = this.configFolder.slice(0, -app.vault.configDir.length);
		for (const id of this.allowedPlugins) {
			const dir = manifests[id]?.dir;
			if (!dir) continue;
			for (const name of ["manifest.json", "main.js", "styles.css", "data.json"]) {
				if (id !== manifest.id || name !== "data.json") files.push(`${basePath}${dir}/${name}`);
			}
		}
		const versions = await Promise.all(files.map(async (file) => {
			const stat = await this.fs.promises.stat(file).catch(() => null);
			return `${file}|${stat?.mtimeMs}|${stat?.size}`;
		}));
		// This plugin's own data also holds window positions, which change with every
		// use of the window and are handed over with the Board.
		const own = { ...((await this.plugin.loadData()) as Record<string, unknown> | null) };
		delete own.geometry;
		return [...versions, JSON.stringify(own)].join("\n");
	}
}

interface NodeFs {
	promises: {
		stat(path: string): Promise<{ mtimeMs: number; size: number }>;
		readdir(path: string): Promise<string[]>;
	};
}

export class TransparentEditorHost {
	private readonly electron = (window as unknown as { electron: ElectronBridge }).electron;
	private readonly openerId = this.electron.remote.getCurrentWindow().id;
	private readonly helper: TransparentEditorHelper;
	private readonly folder: string;
	private opening = false;
	/** Tab changes run one after another; two at once could load a Board twice in one tab. */
	private tabUpdates: Promise<void> = Promise.resolve();
	private readonly startupFiles: StartupFiles;
	/** What the standby window read when it started. */
	private standbyStamp = "";
	private idleCallback = 0;
	private unloaded = false;

	constructor(private readonly plugin: ExcalidrawPureRefPlugin) {
		const { vault } = plugin.app;
		const basePath = (vault.adapter as unknown as { getBasePath(): string }).getBasePath();
		this.folder = `${basePath}/${plugin.manifest.dir}`;
		// Reload the helper from disk. Only the helper itself can do that: its cache lives in the main
		// process, and @electron/remote forwards calls but not deletes.
		const helperPath = `${this.folder}/${HELPER_FILE}`;
		(this.electron.remote.require(helperPath) as TransparentEditorHelper).__evictFromCache();
		this.helper = this.electron.remote.require(helperPath) as TransparentEditorHelper;
		this.startupFiles = new StartupFiles(plugin, this.folder);
		// One left by an earlier load of this page or plugin runs an unknown build.
		this.helper.dropStandby(this.openerId);
		plugin.register(plugin.transparentEditorStandby.onChange(() => this.scheduleStandbyUpdate()));
		plugin.registerDomEvent(document, "visibilitychange", () => {
			if (document.hidden && this.idleCallback) this.runStandbyUpdate();
		});
		plugin.register(() => {
			this.unloaded = true;
			window.cancelIdleCallback(this.idleCallback);
			this.helper.dropStandby(this.openerId);
		});

		plugin.registerView(BOARD_PLACEHOLDER_VIEW_TYPE, (leaf) => new BoardPlaceholderView(leaf, this));

		const onMessage = (_event: unknown, message: HostMessage) => void this.handleMessage(message);
		this.electron.ipcRenderer.on(HOST_CHANNEL, onMessage);
		plugin.register(() => this.electron.ipcRenderer.removeListener(HOST_CHANNEL, onMessage));

		// A Board that is out must not become live here through a second tab, and a
		// placeholder must not outlive the window. The second happens after a plugin
		// reload: Obsidian then rebuilds the tabs of a re-registered view on its own time.
		plugin.registerEvent(plugin.app.workspace.on("layout-change", () => void this.updateTabs()));
		plugin.registerEvent(plugin.app.workspace.on("file-open", () => void this.updateTabs()));
		plugin.registerEvent(vault.on("rename", (file, oldPath) => this.handleMoved(oldPath, file.path)));
		plugin.registerEvent(vault.on("delete", (file) => this.handleMoved(file.path, null)));

		// A plugin reload can leave a window behind. Its page belongs to the previous
		// build, so save and close it. Otherwise any placeholder in the restored
		// layout is left over from a quit, and its Board is free again.
		plugin.app.workspace.onLayoutReady(() => {
			if (this.isOpen()) this.close();
			else void this.updateTabs();
		});
	}

	/** The Board currently out in the window, or null. */
	getOpenFilePath(): string | null {
		return this.helper.getOpenFilePath(this.openerId);
	}

	isOpen(): boolean {
		return this.getOpenFilePath() !== null;
	}

	close(): void {
		this.helper.requestClose(this.openerId);
	}

	focus(): void {
		this.helper.focus(this.openerId);
	}

	/** Open `file` in the window, or close the window if one is up. */
	async toggle(file: TFile | null): Promise<void> {
		if (this.isOpen()) {
			this.close();
			return;
		}
		if (!file || this.opening) return;
		this.opening = true;
		try {
			await this.open(file);
		} catch (error) {
			console.error("[Excalidraw PureRef] could not open the Transparent editor.", error);
			new Notice("Could not open the transparent editor. See the developer console for details.");
		} finally {
			this.opening = false;
			await this.updateTabs();
		}
	}

	private async open(file: TFile): Promise<void> {
		const { app, geometry } = this.plugin;
		await this.tabUpdates;
		const mainView = readMainWindowSceneView(app, file.path);
		// Everything live here must be on disk before the window reads the file.
		for (const leaf of this.leavesShowing(file.path)) {
			if (await saveBoard(app, leaf)) continue;
			new Notice("The Board could not be saved, so it was not opened in the transparent editor.");
			return;
		}
		// A standby window that started with other settings would show the Board with those.
		if (this.helper.hasStandby(this.openerId) && this.standbyStamp !== await this.startupFiles.stamp()) {
			this.helper.dropStandby(this.openerId);
		}
		const viewport = geometry.getViewport(file.path);
		for (const leaf of this.leavesShowing(file.path)) await this.replaceTab(leaf, file.path);

		this.helper.open({
			...this.windowOptions(),
			board: { filePath: file.path, sceneView: viewport ? null : mainView, viewport },
			bounds: geometry.get(file.path),
		});
	}

	private windowOptions(): WindowOptions {
		const { app } = this.plugin;
		return {
			openerId: this.openerId,
			preloadPath: `${this.folder}/${PRELOAD_FILE}`,
			session: {
				vaultId: (app as unknown as { appId: string }).appId,
				vaultPath: (app.vault.adapter as unknown as { getBasePath(): string }).getBasePath(),
				configDir: app.vault.configDir,
			},
		};
	}

	/**
	 * Starting a second Obsidian must not compete with a Board that is still opening
	 * here. A hidden window is never reported idle, but nobody waits for it either.
	 */
	private scheduleStandbyUpdate(): void {
		if (this.unloaded || this.idleCallback) return;
		if (document.hidden) this.runStandbyUpdate();
		else this.idleCallback = window.requestIdleCallback(() => this.runStandbyUpdate());
	}

	private runStandbyUpdate(): void {
		window.cancelIdleCallback(this.idleCallback);
		this.idleCallback = 0;
		this.updateStandby().catch((error) => {
			console.error("[Excalidraw PureRef] could not prepare the Transparent editor.", error);
		});
	}

	/** Keep a window ready exactly while the user could open a Board in it. */
	private async updateStandby(): Promise<void> {
		const isWanted = () => !this.unloaded && !this.opening && this.plugin.transparentEditorStandby.getEnabled() &&
			this.plugin.app.workspace.getLeavesOfType(EXCALIDRAW_VIEW_TYPE).some((leaf) => !leaf.isDeferred);
		if (this.isOpen()) return;
		if (!isWanted()) {
			// While opening, the window belongs to `open`.
			if (!this.opening) this.helper.dropStandby(this.openerId);
			return;
		}
		// Taken before the window starts, so a later change always shows.
		const stamp = await this.startupFiles.stamp();
		if (!isWanted() || this.isOpen()) return;
		if (this.helper.hasStandby(this.openerId)) {
			if (stamp === this.standbyStamp) return;
			this.helper.dropStandby(this.openerId);
		}
		this.standbyStamp = stamp;
		this.helper.prepare(this.windowOptions());
	}

	/** Tabs in which `filePath` is live, whatever the view: editing it as Markdown conflicts just the same. */
	private leavesShowing(filePath: string): WorkspaceLeaf[] {
		const leaves: WorkspaceLeaf[] = [];
		this.plugin.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view as unknown as { file?: TFile | null };
			if (view.file?.path === filePath) leaves.push(leaf);
		});
		return leaves;
	}

	private replaceTab(leaf: WorkspaceLeaf, filePath: string): Promise<void> {
		return leaf.setViewState({ type: BOARD_PLACEHOLDER_VIEW_TYPE, state: { file: filePath } });
	}

	/** Make the tabs match who holds the Board: this Obsidian, or the window. */
	private updateTabs(): Promise<void> {
		this.tabUpdates = this.tabUpdates.then(() => this.updateTabsNow()).catch((error) => {
			console.error("[Excalidraw PureRef] could not update the Board's tabs.", error);
		});
		this.scheduleStandbyUpdate();
		return this.tabUpdates;
	}

	private async updateTabsNow(): Promise<void> {
		if (this.opening) return;
		const { vault, workspace } = this.plugin.app;
		const openFilePath = this.getOpenFilePath();
		if (openFilePath !== null) {
			for (const leaf of this.leavesShowing(openFilePath)) await this.replaceTab(leaf, openFilePath);
			return;
		}
		for (const leaf of workspace.getLeavesOfType(BOARD_PLACEHOLDER_VIEW_TYPE)) {
			// The view state also covers a background tab Obsidian has not built yet.
			const filePath = leaf.getViewState().state?.file;
			if (typeof filePath !== "string" || !filePath) continue;
			const exists = vault.getAbstractFileByPath(filePath) instanceof TFile;
			await leaf.setViewState(exists ? { type: EXCALIDRAW_VIEW_TYPE, state: { file: filePath } } : { type: "empty" });
		}
	}

	private async handleMessage(message: HostMessage): Promise<void> {
		const { app, geometry } = this.plugin;
		if (message.type === "open-file") {
			const file = app.vault.getAbstractFileByPath(message.filePath);
			if (file instanceof TFile) await app.workspace.getLeaf("tab").openFile(file);
			return;
		}
		await this.updateTabs();
		if (message.bounds) await geometry.set(message.filePath, message.bounds);
		if (message.viewport) await geometry.setViewport(message.filePath, message.viewport);
	}

	/**
	 * The window's Obsidian sees a move as a deletion, and could only save to a path
	 * that no longer exists.
	 */
	private handleMoved(oldPath: string, newPath: string | null): void {
		if (this.getOpenFilePath() !== oldPath) return;
		for (const leaf of this.plugin.app.workspace.getLeavesOfType(BOARD_PLACEHOLDER_VIEW_TYPE)) {
			const placeholder = leaf.view as BoardPlaceholderView;
			if (newPath !== null && placeholder.filePath === oldPath) placeholder.filePath = newPath;
		}
		this.helper.discard(this.openerId);
		new Notice(
			"The Board's file was moved or deleted, so the transparent editor was closed. " +
				"Changes made since its last autosave were not kept.",
		);
	}
}
