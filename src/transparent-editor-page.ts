import { Notice, WorkspaceLeaf, type App, type TFile } from "obsidian";
import type ExcalidrawPureRefPlugin from "../main";
import { applyChromeHiding, CHROME_HIDDEN_CLASS } from "./chrome-hider";
import { adjustWindowOpacityById } from "./electron";
import { disableAutomaticFit } from "./excalidraw-settings";
import {
	adjustSelectedElementsOpacity,
	applySceneView,
	applyViewport,
	enableOverlapSelection,
	enableZenMode,
	EXCALIDRAW_VIEW_TYPE,
	hasLoadingOverlay,
	hideGridInThisView,
	isCanvasReady,
	isExcalidrawPluginAvailable,
	readViewport,
	saveBoard,
	type ExcalidrawViewport,
} from "./excalidraw-view";
import { isLeafStillLoading } from "./leaf-scanner";
import type { TransparentEditorBoard, TransparentEditorSession } from "./transparent-editor";
import { attachWindowDrag } from "./window-drag";

/**
 * The plugin's side inside the Transparent editor window (ADR 0019): shows one
 * Board without chrome or background, and saves it before the window closes.
 * transparent-editor.ts is the counterpart in the user's normal Obsidian window.
 */

const PAGE_CHANNEL = "epr-transparent-editor-page";
const OPACITY_STEP = 0.05;

type PageMessage =
	| { type: "started" }
	| { type: "ready" }
	| { type: "saved"; viewport: ExcalidrawViewport | null }
	| { type: "save-failed" }
	| { type: "move"; x: number; y: number }
	| { type: "open-file"; filePath: string };

type PageRequest = { type: "open-board"; board: TransparentEditorBoard } | { type: "save-and-close" };
type PageListener = (event: unknown, request: PageRequest) => void;

interface PageElectron {
	ipcRenderer: {
		on(channel: string, listener: PageListener): void;
		removeListener(channel: string, listener: PageListener): void;
		send(channel: string, message: PageMessage): void;
	};
	remote: { getCurrentWindow(): { id: number; close(): void } };
}

/** What this window was told at its start, or null in a normal Obsidian window. */
export function getTransparentEditorSession(): TransparentEditorSession | null {
	return (window as unknown as { __eprTransparentEditor?: TransparentEditorSession }).__eprTransparentEditor ?? null;
}

/** Excalidraw finished loading the file, and has reported the scene that came out of it. */
function hasLoadedScene(leaf: WorkspaceLeaf): boolean {
	return (leaf.view as unknown as { isLoaded?: boolean }).isLoaded === true && !isLeafStillLoading(leaf);
}

async function catchUpWithDisk(app: App, filePath: string): Promise<void> {
	const adapter = app.vault.adapter as unknown as {
		getRealPath?(path: string): string;
		reconcileFile?(realPath: string, path: string, notifyOfDeletion: boolean): Promise<void>;
	};
	await adapter.reconcileFile?.(adapter.getRealPath?.(filePath) ?? filePath, filePath, false);
}

export class TransparentEditorPage {
	private readonly electron = (window as unknown as { electron: PageElectron }).electron;
	private readonly window = this.electron.remote.getCurrentWindow();
	private leaf: WorkspaceLeaf | null = null;
	/** Null while the window waits, hidden, for the user to open a Board. */
	private board: TransparentEditorBoard | null = null;
	private unloaded = false;

	constructor(private readonly plugin: ExcalidrawPureRefPlugin) {
		document.body.classList.add(CHROME_HIDDEN_CLASS);
		plugin.register(() => (this.unloaded = true));
		plugin.register(applyChromeHiding(document));
		plugin.register(attachWindowDrag(this.window.id, (x, y) => this.send({ type: "move", x, y })));
		plugin.register(keepBoardBackgroundTransparent());
		plugin.register(this.keepOnlyBoardOpen());

		const onRequest: PageListener = (_event, request) => {
			if (request.type === "save-and-close") void this.saveAndClose();
			else this.openBoard(request.board).catch((error) => {
				console.error("[Excalidraw PureRef] the Transparent editor could not open its Board.", error);
				this.showStartupProblem("The Board could not be opened.");
			});
		};
		this.electron.ipcRenderer.on(PAGE_CHANNEL, onRequest);
		plugin.register(() => this.electron.ipcRenderer.removeListener(PAGE_CHANNEL, onRequest));

		plugin.app.workspace.onLayoutReady(() => this.send({ type: "started" }));
	}

	/** Goes through the native close request, so the Board is saved first. */
	close(): void {
		this.window.close();
	}

	/** Selected elements take precedence over the window as a whole. */
	adjustOpacity(direction: -1 | 1): void {
		if (adjustSelectedElementsOpacity(this.leaf, direction)) return;
		adjustWindowOpacityById(this.window.id, direction * OPACITY_STEP);
	}

	private send(message: PageMessage): void {
		this.electron.ipcRenderer.send(PAGE_CHANNEL, message);
	}

	private showStartupProblem(text: string): void {
		const label = document.getElementById("epr-boot");
		if (label) label.textContent = `${text} Press Alt+F4 to close this window.`;
	}

	private async openBoard(board: TransparentEditorBoard): Promise<void> {
		const { app } = this.plugin;
		this.board = board;
		if (!isExcalidrawPluginAvailable(app)) {
			this.showStartupProblem("The Excalidraw plugin is not enabled.");
			return;
		}
		const { filePath, sceneView, viewport } = board;
		disableAutomaticFit(app, !!(sceneView || viewport));
		// This Obsidian learns of files from the file system, and the other one saved
		// or even created this file a moment ago.
		await catchUpWithDisk(app, filePath);

		const leaf = app.workspace.getLeaf(false);
		this.leaf = leaf;
		// "Close tab" would tear the view down without waiting for its save.
		leaf.detach = () => this.close();
		await leaf.setViewState({ type: EXCALIDRAW_VIEW_TYPE, state: { file: filePath }, active: true });

		// The canvas exists before the saved scene is in it, and loading the scene
		// resets the camera. Images may still be on their way: waiting for the last one
		// would keep a usable Board out of sight.
		while (!isCanvasReady(leaf) || hasLoadingOverlay(leaf) || !hasLoadedScene(leaf)) {
			if (this.unloaded) return;
			await new Promise(requestAnimationFrame);
		}
		enableZenMode(leaf);
		enableOverlapSelection(leaf);
		hideGridInThisView(leaf);
		if (sceneView) applySceneView(leaf, sceneView);
		else if (viewport) applyViewport(leaf, viewport);

		document.documentElement.setAttribute("data-epr-ready", "");
		this.send({ type: "ready" });
	}

	private async saveAndClose(): Promise<void> {
		if (await saveBoard(this.plugin.app, this.leaf)) {
			this.send({ type: "saved", viewport: readViewport(this.leaf) });
			return;
		}
		this.send({ type: "save-failed" });
		new Notice("The Board could not be saved, so this window stays open. Close it again to discard the changes.", 0);
	}

	/**
	 * Following a link would replace the Board, or open a tab nobody can see here.
	 * Send such files to the normal Obsidian window. Notes embedded in the Board
	 * also use leaves, but theirs do not hang off the workspace's own root.
	 */
	private keepOnlyBoardOpen(): () => void {
		const { app } = this.plugin;
		const send = (filePath: string) => this.send({ type: "open-file", filePath });
		const isTab = (leaf: WorkspaceLeaf) => {
			let parent = (leaf as unknown as { parent?: unknown }).parent;
			while (parent && parent !== app.workspace.rootSplit) parent = (parent as { parent?: unknown }).parent;
			return !!parent;
		};
		const getBoardLeaf = () => this.leaf;
		const getBoardPath = () => this.board?.filePath;
		const original = WorkspaceLeaf.prototype.openFile;
		const redirecting = async function (this: WorkspaceLeaf, file: TFile, ...rest: unknown[]): Promise<void> {
			if (file.path === getBoardPath() || !isTab(this)) {
				return (original as (file: TFile, ...rest: unknown[]) => Promise<void>).call(this, file, ...rest);
			}
			send(file.path);
			const boardLeaf = getBoardLeaf();
			if (!boardLeaf || boardLeaf === this) return;
			this.detach();
			app.workspace.setActiveLeaf(boardLeaf, { focus: true });
		};
		WorkspaceLeaf.prototype.openFile = redirecting;
		return () => {
			if (WorkspaceLeaf.prototype.openFile === redirecting) WorkspaceLeaf.prototype.openFile = original;
		};
	}
}

/**
 * Excalidraw starts each frame of a Board by filling the whole canvas with the
 * Board's background color. Clear instead of filling. Changing the color itself
 * would be saved into the Board and show up in every other view of it.
 */
function keepBoardBackgroundTransparent(): () => void {
	const prototype = CanvasRenderingContext2D.prototype;
	const { fillRect, clearRect } = prototype;
	const filling = function (this: CanvasRenderingContext2D, x: number, y: number, width: number, height: number): void {
		const { canvas } = this;
		if (x === 0 && y === 0 && canvas.classList?.contains("excalidraw__canvas") && canvas.classList.contains("static")) {
			const { a, b, c, d, e, f } = this.getTransform();
			const coversCanvas = width * a >= canvas.width - 1 && height * d >= canvas.height - 1;
			if (b === 0 && c === 0 && e === 0 && f === 0 && coversCanvas) {
				clearRect.call(this, x, y, width, height);
				return;
			}
		}
		fillRect.call(this, x, y, width, height);
	};
	prototype.fillRect = filling;
	return () => {
		if (prototype.fillRect === filling) prototype.fillRect = fillRect;
	};
}
