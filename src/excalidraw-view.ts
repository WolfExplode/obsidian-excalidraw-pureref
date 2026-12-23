import { measuredSize, type ImageContent } from "./image-lod-policy";
import type { App, TFile, WorkspaceLeaf } from "obsidian";
import { withBoardActivity } from "./board-activity";
import {
	isPackable,
	planPack,
	planOptimalPack,
	type PackDirection,
	type PackElement,
	type PackMove,
} from "./pack-elements";
import { planOverlapAwareZOrderMove, type ZOrderDirection } from "./zorder";
import { type ImageCrop, type SceneRect } from "./crop-geometry";
import {
	captureElementRevisions,
	commitElementMutation,
	randomVersionNonce,
	type ElementMutationResult,
	type ElementPatch,
	type ElementRevision,
} from "./excalidraw-element-mutation";

/**
 * The Excalidraw community plugin registers its view under this type id.
 * We only ever check the view type / file extension from the outside —
 * per ADR 0001 we never import or depend on the Excalidraw plugin's own code.
 */
export const EXCALIDRAW_VIEW_TYPE = "excalidraw";

export function isExcalidrawLeaf(leaf: WorkspaceLeaf | null): boolean {
	if (!leaf) return false;
	return leaf.view.getViewType() === EXCALIDRAW_VIEW_TYPE;
}

export function getExcalidrawFileForLeaf(leaf: WorkspaceLeaf | null): TFile | null {
	if (!isExcalidrawLeaf(leaf)) return null;
	const view = leaf!.view as unknown as { file?: TFile };
	return view.file ?? null;
}

/** Returns the active Board's file if the currently focused leaf is an Excalidraw view. */
export function getActiveExcalidrawFile(app: App): TFile | null {
	return getExcalidrawFileForLeaf(app.workspace.getMostRecentLeaf());
}

/** The persisted slice of an Excalidraw view's camera: where it's scrolled and how zoomed. */
export interface ExcalidrawViewport {
	scrollX: number;
	scrollY: number;
	zoom: number;
}

/** Viewport plus the container size it was measured against — needed to re-center a mirror. */
interface ExcalidrawViewState extends ExcalidrawViewport {
	width: number;
	height: number;
}

/**
 * The Excalidraw view's live imperative API. Per ADR 0001 we depend only on this
 * public runtime object (the same one the Excalidraw React host exposes), never
 * on the plugin's source. Shapes are the minimal slice we read/write.
 */
/** The Excalidraw element fields we read for bounding-box math and packing. */
export interface SceneElement extends PackElement {
	/** Image binary/EmbeddedFile registry key. */
	fileId?: string | null;
	version?: number;
	versionNonce?: number;
	updated?: number;
	opacity?: number;
	scale?: readonly [number, number];
	/** Nested Excalidraw group ids; the last id is the outermost group. */
	groupIds?: readonly string[];
	frameId?: string | null;
}

export interface ExcalidrawApi {
	getAppState(): {
		scrollX: number;
		scrollY: number;
		zoom: { value: number };
		width: number;
		height: number;
		/** The canvas's top-left offset from the page, used for pointer→scene math. */
		offsetLeft?: number;
		offsetTop?: number;
		zenModeEnabled?: boolean;
		gridModeEnabled?: boolean;
		boxSelectionMode?: "contain" | "overlap";
		selectedElementIds?: Record<string, boolean>;
		selectedGroupIds?: Record<string, boolean>;
		/** Non-null while an iframe/embeddable owns interactive focus. */
		activeEmbeddable?: { element?: { id?: string }; state?: "hover" | "active" } | null;
		/** Non-null while Excalidraw is editing inside a group's constituents. */
		editingGroupId?: string | null;
		/**
		 * `"dark"` means Excalidraw renders the whole scene through
		 * `DARK_THEME_FILTER`, baked into the canvas pixels rather than applied as
		 * CSS -- so anything drawn alongside its canvas has to apply it too.
		 */
		theme?: string;
	};
	getSceneElements?(): readonly SceneElement[];
	/** The scene's binary files, keyed by an image element's `fileId`. */
	getFiles?(): Record<string, {
		dataURL?: string;
		/** Set by hosts that encode `dataURL` on demand. */
		content?: ImageContent;
		mimeType?: string;
		created?: number;
	} | undefined>;
	addFiles?(files: readonly unknown[]): void;
	updateScene?(scene: {
		elements?: readonly unknown[];
		files?: Record<string, {
			dataURL?: string;
			mimeType?: string;
			created?: number;
		} | undefined>;
		captureUpdate?: string;
	}): void;
}

export interface ExcalidrawEmbeddedFileLike {
	getImage?(isDark: boolean): string;
	setImage?(image: {
		imgBase64: string;
		mimeType: string;
		size: { width: number; height: number };
		isDark: boolean;
		isSVGwithBitmap: boolean;
		pdfPageViewProps: null;
		renderScale: number;
	}): void;
	file?: TFile | null;
	linkParts?: { path?: string; original?: string };
}

interface ExcalidrawDataLike {
	getFile?(fileId: string): ExcalidrawEmbeddedFileLike | undefined;
	setFile?(fileId: string, file: unknown): void;
	deleteFile?(fileId: string): void;
}

interface ExcalidrawViewLike {
	containerEl?: HTMLElement;
	file?: TFile;
	_plugin?: unknown;
	excalidrawData?: ExcalidrawDataLike;
	excalidrawAPI?: ExcalidrawApi;
	updateScene?(scene: {
		elements?: readonly unknown[];
		files?: Record<string, { dataURL?: string } | undefined>;
		appState?: Record<string, unknown>;
		captureUpdate?: string;
		commitToHistory?: boolean;
	}): void;
}

interface AppWithPlugins {
	plugins?: { plugins?: Record<string, unknown> };
}

/** Whether the Excalidraw dependency has completed plugin registration. */
export function isExcalidrawPluginAvailable(app: App): boolean {
	return !!(app as unknown as AppWithPlugins).plugins?.plugins?.["obsidian-excalidraw-plugin"];
}

export function getExcalidrawView(leaf: WorkspaceLeaf | null): ExcalidrawViewLike | null {
	if (!isExcalidrawLeaf(leaf)) return null;
	return leaf!.view;
}

export function getExcalidrawApi(leaf: WorkspaceLeaf | null): ExcalidrawApi | null {
	const view = getExcalidrawView(leaf);
	return view?.excalidrawAPI ?? null;
}

export function getExcalidrawData(leaf: WorkspaceLeaf | null): ExcalidrawDataLike | null {
	return getExcalidrawView(leaf)?.excalidrawData ?? null;
}

/** The single durable-write seam for field-level Excalidraw canvas mutations. */
function mutateElements(
	leaf: WorkspaceLeaf | null,
	operation: string,
	change: (element: SceneElement) => ElementPatch<SceneElement> | null,
	expected: readonly ElementRevision[] = [],
): ElementMutationResult {
	const api = getExcalidrawApi(leaf);
	const view = getExcalidrawView(leaf);
	const result = commitElementMutation(
		api?.getSceneElements && view?.updateScene ? {
			readElements: () => api.getSceneElements!(),
			writeElements: (elements) => view.updateScene!({
				elements,
				captureUpdate: "IMMEDIATELY",
				commitToHistory: true,
			}),
		} : null,
		change,
		expected,
	);
	if (result.status === "failed") {
		console.error(`[Excalidraw PureRef] ${operation} mutation failed`, result.error);
	}
	return result;
}

function mutationApplied(result: ElementMutationResult): boolean {
	return result.status === "applied";
}

function updateExcalidrawScene(leaf: WorkspaceLeaf | null, appState: Record<string, unknown>): boolean {
	const view = getExcalidrawView(leaf);
	if (!view?.excalidrawAPI || !view.updateScene) return false;
	try {
		view.updateScene({ appState });
		return true;
	} catch {
		return false;
	}
}

function readViewState(leaf: WorkspaceLeaf | null): ExcalidrawViewState | null {
	const api = getExcalidrawApi(leaf);
	if (!api) return null;
	try {
		const s = api.getAppState();
		if (!s || typeof s.scrollX !== "number") return null;
		return {
			scrollX: s.scrollX,
			scrollY: s.scrollY,
			zoom: s.zoom?.value ?? 1,
			width: s.width,
			height: s.height,
		};
	} catch {
		return null;
	}
}

/** Reads just the camera (scroll + zoom) from a leaf's Excalidraw view, if available. */
export function readViewport(leaf: WorkspaceLeaf | null): ExcalidrawViewport | null {
	const s = readViewState(leaf);
	return s ? { scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom } : null;
}

/** Pushes a camera (scroll + zoom) onto a leaf's Excalidraw view. Returns false if unavailable. */
export function applyViewport(leaf: WorkspaceLeaf | null, vp: ExcalidrawViewport): boolean {
	const api = getExcalidrawApi(leaf);
	if (!api) return false;
	try {
		return updateExcalidrawScene(leaf, {
			...api.getAppState(),
			scrollX: vp.scrollX,
			scrollY: vp.scrollY,
			zoom: { value: vp.zoom },
		});
	} catch {
		return false;
	}
}

/** Enables Excalidraw's own Zen Mode for a view once its API is live. */
export function enableZenMode(leaf: WorkspaceLeaf | null): boolean {
	const api = getExcalidrawApi(leaf);
	if (!api) return false;
	try {
		if (api.getAppState().zenModeEnabled === true) return true;
		return updateExcalidrawScene(leaf, { zenModeEnabled: true });
	} catch {
		return false;
	}
}

/**
 * Switches a view's box-selection to "overlap" (select anything the drag
 * rectangle touches) instead of Excalidraw's default "contain" (must fully
 * enclose) — the PureRef-style behavior. `boxSelectionMode` is a live appState
 * field in current Excalidraw (packages/element/src/selection.ts reads it, the
 * "Select on: Wrap/Overlap" menu flips it); on an older bundled Excalidraw that
 * lacks it, updateScene simply ignores the unknown key, so this degrades to a
 * no-op rather than breaking. Idempotent, mirrors enableZenMode.
 */
export function enableOverlapSelection(leaf: WorkspaceLeaf | null): boolean {
	const api = getExcalidrawApi(leaf);
	if (!api) return false;
	try {
		if (api.getAppState().boxSelectionMode === "overlap") return true;
		return updateExcalidrawScene(leaf, { boxSelectionMode: "overlap" });
	} catch {
		return false;
	}
}

/**
 * Turns the grid off in this view only. The grid setting is part of the Board's
 * file, so every scene the view hands out for saving keeps the value the file
 * had. Toggling the grid afterwards works, and also stays in this view.
 */
export function hideGridInThisView(leaf: WorkspaceLeaf | null): void {
	const api = getExcalidrawApi(leaf);
	if (!api) return;
	const { gridModeEnabled } = api.getAppState();
	type GetScene = (...args: unknown[]) => { appState?: Record<string, unknown> } | null;
	const view = leaf!.view as unknown as Record<string, GetScene | undefined>;
	// Autosave uses the second directly in current versions of the host plugin.
	const names = ["getScene", "getSceneWithAppState"].filter((name) => typeof view[name] === "function");
	// Without them the change would be saved, so leave the grid alone.
	if (names.length === 0) return;
	for (const name of names) {
		const original = view[name]!;
		view[name] = function (this: unknown, ...args: unknown[]) {
			const scene = original.apply(this, args);
			if (scene?.appState) scene.appState.gridModeEnabled = gridModeEnabled;
			return scene;
		};
	}
	if (gridModeEnabled) updateExcalidrawScene(leaf, { gridModeEnabled: false });
}

/**
 * The main-window Excalidraw view's camera for a file, used to seed the Transparent
 * editor the first time it opens a Board. Views in Obsidian's own Popouts (a
 * different `ownerDocument`) are skipped.
 */
export function readMainWindowViewportForFile(app: App, filePath: string): ExcalidrawViewState | null {
	let result: ExcalidrawViewState | null = null;
	app.workspace.iterateAllLeaves((leaf) => {
		if (result || !isExcalidrawLeaf(leaf)) return;
		const view = leaf.view as unknown as { file?: TFile; containerEl?: HTMLElement };
		if (view.file?.path !== filePath) return;
		if (view.containerEl?.ownerDocument !== document) return;
		result = readViewState(leaf);
	});
	return result;
}

/** A view's current container size. */
export function readContainerSize(leaf: WorkspaceLeaf | null): { width: number; height: number } | null {
	const s = readViewState(leaf);
	return s ? { width: s.width, height: s.height } : null;
}

/** Excalidraw has mounted its imperative interface and measured a usable view. */
export function isCanvasReady(leaf: WorkspaceLeaf | null): boolean {
	const size = readContainerSize(leaf);
	return size !== null && size.width > 0 && size.height > 0;
}

/**
 * Excalidraw's "Loading scene…" overlay is still present. A mounted API does not
 * imply that embedded files are ready; callers must gate canvas writes on both.
 */
export function hasLoadingOverlay(leaf: WorkspaceLeaf | null): boolean {
	const view = getExcalidrawView(leaf);
	return !!view?.containerEl?.querySelector(".LoadingMessage");
}

/** Give up on a save that stays busy; each round already waits up to five seconds inside Excalidraw. */
const SAVE_ROUNDS = 12;

/**
 * Save a leaf's file and wait until it is on disk. False when the latest changes
 * are not saved. Also accepts a Board opened as Markdown.
 *
 * Excalidraw's own save is not proof: it skips silently while another save runs,
 * and marks the Board clean before the write finishes.
 */
export async function saveBoard(app: App, leaf: WorkspaceLeaf | null): Promise<boolean> {
	const view = leaf?.view as unknown as {
		file?: TFile | null;
		save?(): Promise<void>;
		forceSave?(silent: boolean, waitIfBusy: boolean): Promise<void>;
		isDirty?(): boolean;
		saveCoordinator?: { isBusy?: boolean };
	} | undefined;
	if (!view?.file) return false;
	try {
		if (view.forceSave) {
			let rounds = 0;
			do await view.forceSave(true, true);
			while (view.saveCoordinator?.isBusy && ++rounds < SAVE_ROUNDS);
		} else {
			await view.save?.();
		}
		if (view.saveCoordinator?.isBusy || view.isDirty?.()) return false;
		// The adapter runs file operations in order, so this read returns only after
		// every write queued before it.
		await app.vault.adapter.read(view.file.path);
		return true;
	} catch (error) {
		console.error("[Excalidraw PureRef] saving the Board failed.", error);
		return false;
	}
}

/**
 * A size-independent camera: the scene coordinate at the center of the view,
 * plus zoom. Carries a camera between two windows of different sizes: the same
 * scene point stays centered at the same zoom.
 *
 * Excalidraw's transform is `viewportPx = (scene + scroll) * zoom`, so the
 * scene point at container-center W/2 is `W/(2*zoom) - scroll`.
 */
export interface SceneView {
	cx: number;
	cy: number;
	zoom: number;
}

function toSceneView(state: ExcalidrawViewState): SceneView {
	const zoom = state.zoom || 1;
	return {
		cx: state.width / (2 * zoom) - state.scrollX,
		cy: state.height / (2 * zoom) - state.scrollY,
		zoom,
	};
}

/** The main window's camera for a Board, if the Board is open there. */
export function readMainWindowSceneView(app: App, filePath: string): SceneView | null {
	const state = readMainWindowViewportForFile(app, filePath);
	return state ? toSceneView(state) : null;
}

/** The leaf's non-deleted scene elements, for bounding-box math. Null if unavailable. */
export function readSceneElements(leaf: WorkspaceLeaf | null): readonly unknown[] | null {
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return null;
	try {
		return api.getSceneElements().filter((el) => !el.isDeleted);
	} catch {
		return null;
	}
}

/**
 * Small gap left between packed elements, in scene units. Kept modest so packed
 * references sit close (PureRef-tight) without touching. Tunable; could become a
 * setting later.
 */
const PACK_GAP = 8;

/** The same ten-percent increment used by Excalidraw's opacity control. */
const ELEMENT_OPACITY_STEP = 10;

/**
 * Changes every currently selected scene element's opacity in one undoable
 * history entry. A false return means there was no concrete element selection,
 * so callers can leave a window-level Ctrl+plus/minus command untouched.
 */
export function adjustSelectedElementsOpacity(leaf: WorkspaceLeaf | null, direction: -1 | 1): boolean {
	const api = getExcalidrawApi(leaf);
	if (!api) return false;
	let selectedIds: Record<string, boolean>;
	try {
		selectedIds = api.getAppState().selectedElementIds ?? {};
	} catch {
		return false;
	}
	return mutationApplied(mutateElements(
		leaf,
		"adjust opacity",
		(el) => (selectedIds[el.id] || (!!el.containerId && selectedIds[el.containerId])) && !el.isDeleted ? {
			opacity: Math.max(0, Math.min(100, (el.opacity ?? 100) + direction * ELEMENT_OPACITY_STEP)),
		} : null,
	));
}

/**
 * Turns the selected reference elements into packing units. An outer Excalidraw
 * group is one unit whose box contains every live member (including labels and
 * decorative shapes), and whose resulting translation is applied to every
 * member. This prevents packing an image away from the rest of its group.
 */
function getPackUnits(
	all: readonly SceneElement[],
	selectedIds: Record<string, boolean>,
	editingGroupId: string | null | undefined,
): {
	units: PackElement[];
	memberIdsByUnit: Map<string, ReadonlySet<string>>;
} {
	const selectedPackable = all.filter((el) => selectedIds[el.id] && isPackable(el));
	// Drilling into a group is Excalidraw's explicit signal that its constituents
	// are being selected as independent elements. In that mode, do not collapse
	// them back into one packing unit merely because every member is selected.
	const selectedGroupIds = editingGroupId
		? new Set<string>()
		: new Set(selectedPackable.flatMap((el) => el.groupIds?.length ? [el.groupIds[el.groupIds.length - 1]] : []));
	const units: PackElement[] = [];
	const memberIdsByUnit = new Map<string, ReadonlySet<string>>();

	const membersByGroup = new Map<string, SceneElement[]>();
	if (selectedGroupIds.size) for (const el of all) {
		const groupId = el.isDeleted ? undefined : el.groupIds?.[el.groupIds.length - 1];
		if (!groupId || !selectedGroupIds.has(groupId)) continue;
		const members = membersByGroup.get(groupId);
		if (members) members.push(el);
		else membersByGroup.set(groupId, [el]);
	}
	for (const groupId of selectedGroupIds) {
		const members = membersByGroup.get(groupId);
		if (!members) continue;
		const bounds = members.map((el) => {
			const angle = el.angle ?? 0;
			const cos = Math.abs(Math.cos(angle));
			const sin = Math.abs(Math.sin(angle));
			const halfWidth = (cos * el.width + sin * el.height) / 2;
			const halfHeight = (sin * el.width + cos * el.height) / 2;
			const centerX = el.x + el.width / 2;
			const centerY = el.y + el.height / 2;
			return { minX: centerX - halfWidth, minY: centerY - halfHeight, maxX: centerX + halfWidth, maxY: centerY + halfHeight };
		});
		const minX = Math.min(...bounds.map((box) => box.minX));
		const minY = Math.min(...bounds.map((box) => box.minY));
		const maxX = Math.max(...bounds.map((box) => box.maxX));
		const maxY = Math.max(...bounds.map((box) => box.maxY));
		const unitId = `group:${groupId}`;
		units.push({ id: unitId, type: "image", x: minX, y: minY, width: maxX - minX, height: maxY - minY });
		memberIdsByUnit.set(unitId, new Set(members.map((el) => el.id)));
	}

	for (const el of selectedPackable) {
		if (el.groupIds?.length && selectedGroupIds.has(el.groupIds[el.groupIds.length - 1])) continue;
		units.push(el);
		memberIdsByUnit.set(el.id, new Set([el.id]));
	}
	return { units, memberIdsByUnit };
}

/**
 * Shared plumbing for the PureRef arranges: read selected packable references,
 * treating Excalidraw groups as indivisible units, then write the resulting
 * translations as one undoable history entry. Returns false (a no-op) when fewer
 * than two units are selected or the plan is empty.
 */
function applyPack(
	leaf: WorkspaceLeaf | null,
	plan: (selected: PackElement[]) => PackMove[],
): boolean {
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return false;

	let all: readonly SceneElement[];
	let selectedIds: Record<string, boolean>;
	let editingGroupId: string | null | undefined;
	try {
		all = api.getSceneElements();
		const appState = api.getAppState();
		selectedIds = appState.selectedElementIds ?? {};
		editingGroupId = appState.editingGroupId;
	} catch {
		return false;
	}

	const { units, memberIdsByUnit } = getPackUnits(all, selectedIds, editingGroupId);
	if (units.length < 2) return false;

	const moves = plan(units);
	if (moves.length === 0) return false;

	const moveById = new Map<string, PackMove>();
	for (const move of moves) {
		for (const memberId of memberIdsByUnit.get(move.id) ?? []) moveById.set(memberId, move);
	}
	return mutationApplied(mutateElements(leaf, "pack elements", (el) => {
		const move = moveById.get(el.id);
		if (!move) return null;
		return {
			x: el.x + move.dx,
			y: el.y + move.dy,
		};
	}));
}

/**
 * Overlap-aware Bring Forward / Send Backward for the current selection (see
 * docs/behavior/overlap-aware-zorder.md and zorder.ts). Writes the reordered
 * scene as one undoable history entry, mirroring applyPack's updateScene call.
 *
 * Returns false -- a deliberate no-op -- when there's no selection, nothing
 * actually moves, or the selection touches a group/frame (editingGroupId, or
 * any selected element with groupIds/frameId). Group/frame z-order has real
 * dedicated semantics in Excalidraw's own zindex.ts that aren't reimplemented
 * here; callers should let the native Ctrl+]/Ctrl+[ handler run instead.
 */
export function bringSelectionPastOverlap(leaf: WorkspaceLeaf | null, direction: ZOrderDirection): boolean {
	const api = getExcalidrawApi(leaf);
	const view = getExcalidrawView(leaf);
	if (!api?.getSceneElements || !view?.updateScene) return false;

	let all: readonly SceneElement[];
	let selectedIds: Record<string, boolean>;
	let editingGroupId: string | null | undefined;
	try {
		all = api.getSceneElements();
		const appState = api.getAppState();
		selectedIds = appState.selectedElementIds ?? {};
		editingGroupId = appState.editingGroupId;
	} catch {
		return false;
	}
	if (editingGroupId) return false;

	const ids = new Set(Object.keys(selectedIds).filter((id) => selectedIds[id]));
	if (ids.size === 0) return false;

	const planned = planOverlapAwareZOrderMove(all, ids, direction);
	if (!planned) return false;
	// Excalidraw writes new order keys into the elements it is handed. Give it
	// copies: changing the live ones first leaves history nothing to compare, and
	// the move could not be undone. Without a key, exactly these get a new one.
	const next = planned.map((el) => ids.has(el.id) ? { ...el, index: null } : el);

	try {
		view.updateScene({ elements: next, captureUpdate: "IMMEDIATELY", commitToHistory: true });
		return true;
	} catch {
		return false;
	}
}

/** A new axis-aligned box for one element, in scene coordinates. */
export interface ElementResize {
	id: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

/** The mutable geometry needed for a modal selection transform. */
export interface TransformElement {
	id: string;
	type: string;
	x: number;
	y: number;
	width: number;
	height: number;
	angle: number;
	locked?: boolean;
	points?: readonly (readonly [number, number])[];
}

/** Returns a stable snapshot of the current selection's transformable elements. */
export function getSelectedTransformElements(leaf: WorkspaceLeaf | null): TransformElement[] {
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return [];
	try {
		const selectedIds = api.getAppState().selectedElementIds ?? {};
		return api.getSceneElements().flatMap((element) => {
			if (!selectedIds[element.id] || element.isDeleted) return [];
			return [{
				id: element.id,
				type: element.type,
				x: element.x,
				y: element.y,
				width: element.width,
				height: element.height,
				angle: element.angle ?? 0,
				locked: (element as SceneElement & { locked?: boolean }).locked,
				points: (element as SceneElement & { points?: readonly (readonly [number, number])[] }).points,
			}];
		});
	} catch {
		return [];
	}
}

/**
 * Deep snapshot of the complete element array before a modal native gesture.
 * Native transforms can mutate bound text, arrows, frames, and other elements
 * outside selectedElementIds, so an exact cancel must cover the whole Board.
 */
export function snapshotSceneElements(leaf: WorkspaceLeaf | null): readonly SceneElement[] | null {
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return null;
	try {
		return structuredClone(api.getSceneElements());
	} catch {
		return null;
	}
}

/** Restores a modal gesture snapshot without producing an undo increment. */
export function restoreSceneElementsEventually(
	leaf: WorkspaceLeaf | null,
	snapshot: readonly SceneElement[],
): boolean {
	const api = getExcalidrawApi(leaf);
	const view = getExcalidrawView(leaf);
	if (!api?.getSceneElements || !view?.updateScene) return false;
	let current: readonly SceneElement[];
	try {
		current = api.getSceneElements();
	} catch {
		return false;
	}
	const currentById = new Map(current.map((element) => [element.id, element]));
	const restored = snapshot.map((element) => {
		const live = currentById.get(element.id);
		return {
			...element,
			version: Math.max(element.version ?? 1, live?.version ?? 1) + 1,
			versionNonce: randomVersionNonce(),
			updated: Date.now(),
		};
	});
	try {
		view.updateScene({ elements: restored, captureUpdate: "EVENTUALLY", commitToHistory: false });
		return true;
	} catch {
		return false;
	}
}

/** A transient invisible rectangle that makes native selection hit-testing deterministic. */
export function installTransformProxy(
	leaf: WorkspaceLeaf | null,
	bounds: { x: number; y: number; width: number; height: number },
	selectedIds: readonly string[],
): string | null {
	const api = getExcalidrawApi(leaf);
	const view = getExcalidrawView(leaf);
	if (!api?.getSceneElements || !view?.updateScene) return null;
	const id = `epr-transform-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
	const proxy = {
		id,
		type: "rectangle",
		x: bounds.x,
		y: bounds.y,
		width: Math.max(1, bounds.width),
		height: Math.max(1, bounds.height),
		angle: 0,
		strokeColor: "transparent",
		backgroundColor: "#000000",
		fillStyle: "solid",
		strokeWidth: 1,
		strokeStyle: "solid",
		roughness: 0,
		opacity: 0,
		groupIds: [],
		frameId: null,
		index: null,
		roundness: null,
		seed: randomVersionNonce(),
		version: 1,
		versionNonce: randomVersionNonce(),
		isDeleted: false,
		boundElements: null,
		updated: Date.now(),
		link: null,
		locked: false,
		customData: { eprTransformProxy: true },
	};
	try {
		view.updateScene({
			elements: [...api.getSceneElements(), proxy],
			captureUpdate: "EVENTUALLY",
			commitToHistory: false,
		});
		// Recent Excalidraw builds discard selection ids for elements that were
		// absent before an elements+appState update. Select the proxy only after
		// the element insertion has reached the live scene.
		view.updateScene({
			appState: {
				selectedElementIds: Object.fromEntries([...selectedIds, id].map((elementId) => [elementId, true])),
				// Excalidraw deliberately blocks selected-element dragging while an
				// embeddable is active. A native click outside exits that interaction
				// state before starting a drag; the keyboard transform must do likewise.
				activeEmbeddable: null,
				showHyperlinkPopup: false,
			},
			captureUpdate: "EVENTUALLY",
			commitToHistory: false,
		});
		return id;
	} catch {
		return null;
	}
}

export function isTransformProxyReady(leaf: WorkspaceLeaf | null, id: string): boolean {
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return false;
	try {
		const state = api.getAppState();
		return api.getSceneElements().some((element) => element.id === id) &&
			!!state.selectedElementIds?.[id] && state.activeEmbeddable == null;
	} catch {
		return false;
	}
}

/** Removes the transient proxy and restores the user's original selection. */
export function removeTransformProxyEventually(
	leaf: WorkspaceLeaf | null,
	id: string,
	selectedIds: readonly string[],
): boolean {
	const api = getExcalidrawApi(leaf);
	const view = getExcalidrawView(leaf);
	if (!api?.getSceneElements || !view?.updateScene) return false;
	try {
		view.updateScene({
			elements: api.getSceneElements().filter((element) => element.id !== id),
			captureUpdate: "EVENTUALLY",
			commitToHistory: false,
		});
		view.updateScene({
			appState: { selectedElementIds: Object.fromEntries(selectedIds.map((elementId) => [elementId, true])) },
			captureUpdate: "EVENTUALLY",
			commitToHistory: false,
		});
		return true;
	} catch {
		return false;
	}
}

/** Applies planned geometry as one durable mutation, optionally revision-guarded. */
export function applySelectionTransform(
	leaf: WorkspaceLeaf | null,
	transforms: readonly TransformElement[],
	expected: readonly ElementRevision[] = [],
): boolean {
	if (transforms.length === 0) return false;
	const byId = new Map(transforms.map((transform) => [transform.id, transform]));
	return mutationApplied(mutateElements(leaf, "apply geometry", (element) => {
		const transform = byId.get(element.id);
		if (!transform) return null;
		return {
			x: transform.x,
			y: transform.y,
			width: transform.width,
			height: transform.height,
			angle: transform.angle,
		};
	}, expected));
}

/**
 * Rewrites the position/size of specific scene elements in one undoable step,
 * leaving every other element untouched. Used by the video aspect-ratio
 * corrector. The shared mutation module owns revision/history handling. Returns
 * false (no-op) if the runtime is unavailable or none of the ids are present.
 */
export function resizeSceneElements(leaf: WorkspaceLeaf | null, resizes: readonly ElementResize[]): boolean {
	if (resizes.length === 0) return false;
	const byId = new Map(resizes.map((r) => [r.id, r]));
	return mutationApplied(mutateElements(leaf, "resize elements", (el) => {
		const r = byId.get(el.id);
		if (!r) return null;
		return {
			x: r.x,
			y: r.y,
			width: r.width,
			height: r.height,
		};
	}));
}

// The crop coordinate math lives in crop-geometry.ts (pure, no Obsidian or
// Excalidraw dependency). ImageCrop and SceneRect are re-exported so existing
// callers -- crop-drag.ts, media-export.ts -- keep importing them from here.
export type { ImageCrop, SceneRect } from "./crop-geometry";

export type ImageFlipAxis = "horizontal" | "vertical";

/** The image-element fields the crop primitive reads. */
export interface ImageSceneElement extends SceneElement {
	angle?: number;
	crop?: ImageCrop | null;
	fileId?: string;
	customData?: Record<string, unknown>;
}

/** Whether an element is a live (non-deleted) Excalidraw image. */
export function isImageElement(el: SceneElement): el is ImageSceneElement {
	return el.type === "image" && !el.isDeleted;
}

/**
 * Decodes an image's natural pixel size from its dataURL, memoized per fileId so
 * a multi-image crop decodes each source at most once. Resolves null on failure.
 */
export function makeNaturalSizeResolver(win: Window, files: Record<string, { dataURL?: string; content?: ImageContent } | undefined>) {
	const cache = new Map<string, Promise<{ w: number; h: number } | null>>();
	return (fileId: string): Promise<{ w: number; h: number } | null> => {
		const hit = cache.get(fileId);
		if (hit) return hit;
		const measured = measuredSize(files[fileId]);
		if (measured) return Promise.resolve({ w: measured.width, h: measured.height });
		const dataURL = files[fileId]?.dataURL;
		const promise: Promise<{ w: number; h: number } | null> = !dataURL
			? Promise.resolve(null)
			: new Promise((resolve) => {
					const img = win.createEl("img");
					img.onload = () =>
						resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? { w: img.naturalWidth, h: img.naturalHeight } : null);
					img.onerror = () => resolve(null);
					img.src = dataURL;
				});
		cache.set(fileId, promise);
		return promise;
	};
}

/** A size this close to the target is already reset — leave it alone. */
const SCALE_RESET_EPSILON = 0.01;
/** Native-image display scale shared by Alt+S and PureRef scene import. */
export const DEFAULT_IMAGE_SCALE = 0.25;

/**
 * Clears every selected element's rotation (Blender's Alt+R). Excalidraw rotates
 * an element about the centre of its unrotated box, so dropping `angle` to 0
 * leaves x/y/width/height — and therefore the centre — exactly where they are.
 * Returns whether the scene changed; keyboard ownership is handled separately
 * and still consumes Alt+R when there is nothing to reset.
 */
export function resetSelectedRotation(leaf: WorkspaceLeaf | null): boolean {
	const rotated = getSelectedTransformElements(leaf).filter((element) => element.angle !== 0);
	if (rotated.length === 0) return false;
	return applySelectionTransform(
		leaf,
		rotated.map((element) => ({ ...element, angle: 0 })),
	);
}

/**
 * Resets every selected image to 25% of its native pixel size (Blender's Alt+S).
 *
 * A natively cropped image uses its *visible* crop measured in natural pixels,
 * never the whole file, so the reset cannot re-expose cropped-away
 * content (that stays Excalidraw's double-click uncrop). Rotation and flips
 * (`scale: [-1, 1]`) are deliberately preserved — this restores size only —
 * and each image resizes about its own centre. One undoable step.
 *
 * Returns false when the selection holds no image that needs resizing.
 */
export async function resetSelectedImageScale(leaf: WorkspaceLeaf | null): Promise<boolean> {
	if (!leaf) return false;
	return await withBoardActivity(leaf, "Calculating image scale…", () => calculateResetImageScale(leaf)) ?? false;
}

async function calculateResetImageScale(leaf: WorkspaceLeaf): Promise<boolean> {
	const api = getExcalidrawApi(leaf);
	const view = getExcalidrawView(leaf);
	if (!api?.getSceneElements || !api.getFiles || !view?.updateScene) return false;

	let all: readonly SceneElement[];
	let selectedIds: Record<string, boolean>;
	let files: Record<string, { dataURL?: string } | undefined>;
	try {
		all = api.getSceneElements();
		selectedIds = api.getAppState().selectedElementIds ?? {};
		files = api.getFiles();
	} catch {
		return false;
	}

	const targets = all.filter((el): el is ImageSceneElement => isImageElement(el) && !!selectedIds[el.id]);
	if (targets.length === 0) return false;

	const win = view.containerEl?.ownerDocument?.defaultView ?? window;
	const naturalSizeOf = makeNaturalSizeResolver(win, files);

	const transforms: TransformElement[] = [];
	for (const el of targets) {
		// A native crop already records its visible size in natural pixels, so only
		// an uncropped image needs its file decoded.
		const natural = el.crop
			? { w: el.crop.width, h: el.crop.height }
			: el.fileId
				? await naturalSizeOf(el.fileId)
				: null;
		if (!natural || natural.w <= 0 || natural.h <= 0) continue;
		const target = { w: natural.w * DEFAULT_IMAGE_SCALE, h: natural.h * DEFAULT_IMAGE_SCALE };
		if (
			Math.abs(el.width - target.w) <= SCALE_RESET_EPSILON * target.w &&
			Math.abs(el.height - target.h) <= SCALE_RESET_EPSILON * target.h
		) {
			continue; // already at the default scale
		}
		const cx = el.x + el.width / 2;
		const cy = el.y + el.height / 2;
		transforms.push({
			id: el.id,
			type: el.type,
			x: cx - target.w / 2,
			y: cy - target.h / 2,
			width: target.w,
			height: target.h,
			angle: el.angle ?? 0,
		});
	}
	if (transforms.length === 0) return false;
	const transformedIds = new Set(transforms.map(({ id }) => id));
	return applySelectionTransform(
		leaf,
		transforms,
		captureElementRevisions(targets.filter(({ id }) => transformedIds.has(id))),
	);
}

/**
 * The vault file a scene `image` element's `fileId` resolves to, straight from
 * the Excalidraw plugin's own file registry (`excalidrawData.getFile`). Used
 * by media import tracking to identify newly inserted vault attachments without
 * maintaining a second fileId-to-path mapping.
 */
export function getSceneElementFile(leaf: WorkspaceLeaf | null, fileId: string): TFile | null {
	try {
		return getExcalidrawData(leaf)?.getFile?.(fileId)?.file ?? null;
	} catch {
		return null;
	}
}

/**
 * The active Excalidraw leaf: the focused leaf when it's an Excalidraw view, else
 * the first Excalidraw view anywhere (main window or a popout). Convenience for
 * command/debug entry points that don't have an event target to locate from.
 */
export function getActiveExcalidrawLeaf(app: App): WorkspaceLeaf | null {
	const recent = app.workspace.getMostRecentLeaf();
	if (isExcalidrawLeaf(recent)) return recent;
	let first: WorkspaceLeaf | null = null;
	app.workspace.iterateAllLeaves((leaf) => {
		if (!first && isExcalidrawLeaf(leaf)) first = leaf;
	});
	return first;
}

/**
 * The union on-canvas bounding box (scene coords) of the currently-selected image
 * elements, or null if none are selected. Uses each element's rendered box, so a
 * rotated image contributes its unrotated box — fine for a debug proxy rect.
 */
export function getSelectedImageSceneBBox(leaf: WorkspaceLeaf | null): SceneRect | null {
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return null;
	let all: readonly SceneElement[];
	let selectedIds: Record<string, boolean>;
	try {
		all = api.getSceneElements();
		selectedIds = api.getAppState().selectedElementIds ?? {};
	} catch {
		return null;
	}
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const el of all) {
		if (!isImageElement(el) || !selectedIds[el.id]) continue;
		minX = Math.min(minX, el.x);
		minY = Math.min(minY, el.y);
		maxX = Math.max(maxX, el.x + el.width);
		maxY = Math.max(maxY, el.y + el.height);
	}
	if (!Number.isFinite(minX)) return null;
	return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/**
 * Converts a client (viewport-pixel) point in the leaf's window to scene
 * coordinates, using the exact transform Excalidraw uses internally
 * (`scene = (client - offset) / zoom - scroll`). Returns null if unavailable.
 */
export function clientToSceneCoords(leaf: WorkspaceLeaf | null, clientX: number, clientY: number): { x: number; y: number } | null {
	const api = getExcalidrawApi(leaf);
	if (!api) return null;
	try {
		const s = api.getAppState();
		const zoom = s.zoom?.value || 1;
		return {
			x: (clientX - (s.offsetLeft ?? 0)) / zoom - s.scrollX,
			y: (clientY - (s.offsetTop ?? 0)) / zoom - s.scrollY,
		};
	} catch {
		return null;
	}
}

/** Converts a scene point to the client coordinates consumed by Excalidraw's pointer handlers. */
export function sceneToClientCoords(leaf: WorkspaceLeaf | null, sceneX: number, sceneY: number): { x: number; y: number } | null {
	const api = getExcalidrawApi(leaf);
	if (!api) return null;
	try {
		const s = api.getAppState();
		const zoom = s.zoom?.value || 1;
		return {
			x: (sceneX + s.scrollX) * zoom + (s.offsetLeft ?? 0),
			y: (sceneY + s.scrollY) * zoom + (s.offsetTop ?? 0),
		};
	} catch {
		return null;
	}
}

/**
 * Replaces the selection. Selection is appState, not scene data, so this adds
 * no undo entry and does not dirty the file. Clears `selectedLinearElement`,
 * whose point-editing handles would otherwise outlive a removed line/arrow.
 */
export function setSelection(
	leaf: WorkspaceLeaf | null,
	selectedElementIds: Record<string, boolean>,
	selectedGroupIds: Record<string, boolean>,
): boolean {
	return updateExcalidrawScene(leaf, { selectedElementIds, selectedGroupIds, selectedLinearElement: null });
}

/** The canvas which owns Excalidraw's native React pointer handlers for a leaf. */
export function getInteractiveCanvas(leaf: WorkspaceLeaf | null): HTMLCanvasElement | null {
	return getExcalidrawView(leaf)?.containerEl?.querySelector<HTMLCanvasElement>("canvas.excalidraw__canvas.interactive") ?? null;
}

/** Ids of the leaf's image elements — the selected ones, or all when `selectedOnly` is false. */
export function getImageIds(leaf: WorkspaceLeaf | null, selectedOnly: boolean): string[] {
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return [];
	try {
		const all = api.getSceneElements();
		const selected = api.getAppState().selectedElementIds ?? {};
		return all.filter((el) => isImageElement(el) && (!selectedOnly || selected[el.id])).map((el) => el.id);
	} catch {
		return [];
	}
}

/**
 * Mirrors image elements around their own centers. `ids` captures the selection
 * at gesture start so a pointer-up cannot accidentally affect a new selection.
 */
export function flipImageElements(leaf: WorkspaceLeaf | null, axis: ImageFlipAxis, ids?: readonly string[]): boolean {
	const api = getExcalidrawApi(leaf);
	if (!api) return false;
	let selectedIds: Record<string, boolean>;
	try {
		selectedIds = api.getAppState().selectedElementIds ?? {};
	} catch {
		return false;
	}

	const idSet = ids ? new Set(ids) : null;
	return mutationApplied(mutateElements(leaf, "flip images", (raw) => {
		if (!isImageElement(raw) || !(idSet ? idSet.has(raw.id) : selectedIds[raw.id])) return null;
		const [scaleX = 1, scaleY = 1] = raw.scale ?? [1, 1];
		return {
			scale: axis === "horizontal" ? [-scaleX, scaleY] : [scaleX, -scaleY],
		};
	}));
}

/**
 * PureRef-style Ctrl+Arrow gravity pack: settle the selection toward `direction`.
 * See applyPack for the no-op contract (lets Excalidraw's arrow-nudge proceed).
 */
export function packSelectedElements(leaf: WorkspaceLeaf | null, direction: PackDirection): boolean {
	return applyPack(leaf, (selected) => planPack(selected, direction, PACK_GAP));
}

/**
 * PureRef-style Ctrl+Shift+P "Optimal" arrange: re-lay the selection into a
 * compact, roughly-square, top-left-anchored block. See applyPack for the no-op
 * contract.
 */
export function optimalPackSelectedElements(leaf: WorkspaceLeaf | null): boolean {
	return applyPack(leaf, (selected) => planOptimalPack(selected, PACK_GAP));
}

/**
 * Lays out a specific group of newly-created reference elements as one compact,
 * PureRef-style block. Unlike the keyboard command this deliberately does not
 * depend on Excalidraw's selection state: an importer is free to clear or alter
 * selection while it is adding files. Existing board elements are left exactly
 * where they are.
 */
export function optimalPackElementsById(leaf: WorkspaceLeaf | null, ids: ReadonlySet<string>): boolean {
	if (ids.size < 2) return false;
	const api = getExcalidrawApi(leaf);
	if (!api?.getSceneElements) return false;

	let all: readonly SceneElement[];
	try {
		all = api.getSceneElements();
	} catch {
		return false;
	}

	const imported = all.filter((el) => ids.has(el.id) && isPackable(el));
	if (imported.length < 2) return false;
	const moves = planOptimalPack(imported, PACK_GAP);
	if (moves.length === 0) return false;

	const moveById = new Map(moves.map((move) => [move.id, move]));
	return mutationApplied(mutateElements(leaf, "pack imported elements", (el) => {
		const move = moveById.get(el.id);
		if (!move) return null;
		return {
			x: el.x + move.dx,
			y: el.y + move.dy,
		};
	}));
}

/**
 * Finds the Excalidraw leaf a keyboard event belongs to. Prefers the leaf whose
 * container actually contains the event target (correct when several Excalidraw
 * views share the main window); falls back to the only Excalidraw view in the
 * event's document (the usual Popout case, where focus sits on the window body).
 */
export function findExcalidrawLeafForNode(app: App, node: Node | null): WorkspaceLeaf | null {
	const doc = node?.ownerDocument ?? null;
	let containing: WorkspaceLeaf | null = null;
	let sameDoc: WorkspaceLeaf | null = null;
	app.workspace.iterateAllLeaves((leaf) => {
		if (containing || !isExcalidrawLeaf(leaf)) return;
		const container = (leaf.view as unknown as { containerEl?: HTMLElement }).containerEl;
		if (!container) return;
		if (node && container.contains(node)) {
			containing = leaf;
		} else if (doc && !sameDoc && container.ownerDocument === doc) {
			sameDoc = leaf;
		}
	});
	return containing ?? sameDoc;
}

/** A leaf's current camera as a SceneView, or null if unavailable. */
export function readSceneView(leaf: WorkspaceLeaf | null): SceneView | null {
	const state = readViewState(leaf);
	return state ? toSceneView(state) : null;
}

/** Applies a SceneView to a leaf, re-centered for its own container size. */
export function applySceneView(leaf: WorkspaceLeaf | null, view: SceneView): boolean {
	const size = readContainerSize(leaf);
	if (!size) return false;
	const zoom = view.zoom || 1;
	return applyViewport(leaf, {
		zoom,
		scrollX: size.width / (2 * zoom) - view.cx,
		scrollY: size.height / (2 * zoom) - view.cy,
	});
}

/**
 * The element CustomEmbeddable (Obsidian Excalidraw) mounts for an embed. Looked up
 * inside one editor: the id repeats in the page when a Board is open twice.
 */
export function findEmbed(root: HTMLElement, elementId: string): HTMLElement | null {
	return root.querySelector<HTMLElement>(`#${CSS.escape(`embed-${elementId}`)}`);
}
