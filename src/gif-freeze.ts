import type { WorkspaceLeaf } from "obsidian";
import type ExcalidrawPureRefPlugin from "../main";
import { localLinkpath } from "./board-render";
import { getExcalidrawApi, getExcalidrawFileForLeaf, findEmbed, type SceneElement } from "./excalidraw-view";
import { planGifPlayback, stillCandidates, stillSide, type VisibleGif } from "./gif-budget";
import { idleTask } from "./idle-task";
import { isLodImageVisible } from "./image-lod-policy";
import { attachPerLeafScanner } from "./leaf-scanner";
import { SceneRevision } from "./scene-revision";
import { muteSceneZoom } from "./scene-zoom-mute";
import type { GifDecoderConstructor } from "./gif-player";

const FROZEN_CLASS = "epr-gif-frozen";
/** Main-thread time spent preparing stills before yielding a frame. */
const SLICE_MS = 8;

interface Still {
	img: HTMLImageElement;
	parent: HTMLElement;
	canvas: HTMLCanvasElement;
	side: number;
	/** False while the GIF plays; the finished still is kept for next time. */
	shown: boolean;
}
interface Wanted { img: HTMLImageElement; side: number; linkpath: string }
interface State {
	root: HTMLElement;
	win: Window & typeof globalThis;
	stills: Map<string, Still>;
	/** GIF embeds shielded from per-zoom restyling, with the undo for each. */
	muted: Map<string, { img: HTMLImageElement; undo: () => void }>;
	/** GIFs that should be still right now, with the size each needs. */
	wanted: Map<string, Wanted>;
	failed: WeakSet<HTMLImageElement>;
	/** GIF embeds in the scene, found again only when it changes. */
	revision: SceneRevision;
	gifs: { element: SceneElement; linkpath: string }[];
	working: boolean;
	disposed: boolean;
	updates: ReturnType<typeof idleTask>;
	observer: MutationObserver;
	schedule: () => void;
	onLoad: () => void;
}

function hide(still: Still): void {
	if (!still.shown) return;
	still.shown = false;
	still.parent.classList.remove(FROZEN_CLASS);
	still.canvas.remove();
}

function show(still: Still): void {
	if (still.shown) return;
	still.shown = true;
	still.parent.appendChild(still.canvas);
	still.parent.classList.add(FROZEN_CLASS);
}

function discard(state: State, id: string): void {
	const still = state.stills.get(id);
	if (!still) return;
	state.stills.delete(id);
	hide(still);
}

/** Below this share of visible pixels, a still would look like a missing GIF. */
export const EMPTY_COVERAGE = 0.01;
export const PROBE = 32;

export function createProbe(doc: Document): CanvasRenderingContext2D | null {
	const canvas = doc.createElement("canvas");
	canvas.width = canvas.height = PROBE;
	return canvas.getContext("2d", { willReadFrequently: true });
}

export function coverage(probe: CanvasRenderingContext2D, source: CanvasImageSource): number {
	probe.clearRect(0, 0, PROBE, PROBE);
	probe.drawImage(source, 0, 0, PROBE, PROBE);
	const { data } = probe.getImageData(0, 0, PROBE, PROBE);
	let visible = 0;
	for (let i = 3; i < data.length; i += 4) if (data[i]) visible++;
	return visible / (PROBE * PROBE);
}

/**
 * Effect GIFs often fade in from nothing, so their first frame is empty. Redraws
 * `ctx` with the fullest of a few frames spread across the file.
 */
async function drawFullestFrame(plugin: ExcalidrawPureRefPlugin, leaf: WorkspaceLeaf, state: State,
	linkpath: string, ctx: CanvasRenderingContext2D, probe: CanvasRenderingContext2D): Promise<void> {
	const Decoder = (state.win as Window & { ImageDecoder?: GifDecoderConstructor }).ImageDecoder;
	const file = plugin.app.metadataCache.getFirstLinkpathDest(linkpath, getExcalidrawFileForLeaf(leaf)?.path ?? "");
	if (!Decoder || !file) return;
	const decoder = new Decoder({ data: await plugin.app.vault.readBinary(file), type: "image/gif" });
	try {
		await decoder.tracks.ready;
		let best = 0;
		for (const frameIndex of stillCandidates(decoder.tracks.selectedTrack?.frameCount ?? 0)) {
			if (state.disposed) return;
			const { image } = await decoder.decode({ frameIndex });
			try {
				const source = image as unknown as CanvasImageSource;
				const covered = coverage(probe, source);
				if (covered <= best) continue;
				best = covered;
				ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
				ctx.drawImage(source, 0, 0, ctx.canvas.width, ctx.canvas.height);
			} finally { image.close(); }
		}
	} finally { decoder.close(); }
}

/** Swaps wanted GIFs for stills, one at a time; each keeps playing until its still is ready. */
async function prepareStills(plugin: ExcalidrawPureRefPlugin, leaf: WorkspaceLeaf, state: State): Promise<void> {
	if (state.working) return;
	state.working = true;
	try {
		// Runs again and again while the camera moves, mostly with nothing to do.
		let probe: CanvasRenderingContext2D | null = null;
		let sliceStart = state.win.performance.now();
		while (!state.disposed) {
			const next = Array.from(state.wanted).find(([id, want]) =>
				!state.failed.has(want.img) && (state.stills.get(id)?.side ?? 0) < want.side);
			if (!next) return;
			probe ??= createProbe(state.root.ownerDocument);
			if (!probe) return;
			const [id, { img, side, linkpath }] = next;
			try {
				const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
				const bitmap = await state.win.createImageBitmap(img, {
					resizeWidth: Math.max(1, Math.round(img.naturalWidth * scale)),
					resizeHeight: Math.max(1, Math.round(img.naturalHeight * scale)),
					resizeQuality: "medium",
				});
				const canvas = state.root.ownerDocument.createElement("canvas");
				canvas.className = "epr-gif-still";
				canvas.width = bitmap.width;
				canvas.height = bitmap.height;
				// Software-backed: an accelerated canvas becomes a compositor layer of its
				// own, and one per still makes every frame of a pan expensive.
				const ctx = canvas.getContext("2d", { willReadFrequently: true });
				let empty: boolean;
				try {
					if (!ctx) throw new Error("Unable to create GIF still canvas");
					ctx.drawImage(bitmap, 0, 0);
					empty = coverage(probe, bitmap) < EMPTY_COVERAGE;
				} finally { bitmap.close(); }
				if (empty) await drawFullestFrame(plugin, leaf, state, linkpath, ctx, probe);
				// Selection, zoom or the embed itself may have changed meanwhile.
				const parent = img.parentElement;
				if (!state.disposed && parent && state.wanted.get(id)?.img === img) {
					discard(state, id);
					const still: Still = { img, parent, canvas, side, shown: false };
					state.stills.set(id, still);
					show(still);
				}
			} catch (error) {
				state.failed.add(img); // Leave this GIF playing natively.
				plugin.recordDiagnostic("gif-still-error", { message: String(error) });
			}
			if (state.win.performance.now() - sliceStart >= SLICE_MS) {
				await new Promise<void>(resolve => state.win.requestAnimationFrame(() => resolve()));
				sliceStart = state.win.performance.now();
			}
		}
	} finally { state.working = false; }
}

function update(plugin: ExcalidrawPureRefPlugin, leaf: WorkspaceLeaf, state: State): void {
	const api = getExcalidrawApi(leaf);
	if (state.disposed || !api?.getSceneElements) return;
	const view = api.getAppState();
	const selected = Object.keys(view.selectedElementIds ?? {}).filter(id => view.selectedElementIds?.[id]);
	const active = view.activeEmbeddable?.element?.id;
	const scale = view.zoom.value * (state.win.devicePixelRatio || 1);

	const live = new Map<string, { img: HTMLImageElement; linkpath: string }>();
	const visible: VisibleGif[] = [];
	const sides = new Map<string, number>();
	const elements = api.getSceneElements() as readonly (SceneElement & { link?: string | null })[];
	if (state.revision.changed(elements)) {
		state.gifs = elements.flatMap(element => {
			const linkpath = element.type === "embeddable" && !element.isDeleted ? localLinkpath(element.link) : null;
			return linkpath && /\.gif$/i.test(linkpath) ? [{ element, linkpath }] : [];
		});
	}
	for (const { element, linkpath } of state.gifs) {
		const img = findEmbed(state.root, element.id)?.querySelector<HTMLImageElement>("img");
		if (!img) continue;
		live.set(element.id, { img, linkpath });
		if (!img.naturalWidth || !isLodImageVisible(element, view)) continue;
		const width = element.width * scale, height = element.height * scale;
		visible.push({
			id: element.id,
			nativePixels: img.naturalWidth * img.naturalHeight,
			shownPixels: width * height,
			pinned: (selected.length === 1 && selected[0] === element.id) || active === element.id ||
				!!img.parentElement?.querySelector(".epr-gif-frame"),
		});
		sides.set(element.id, stillSide(Math.max(width, height), Math.max(img.naturalWidth, img.naturalHeight)));
	}

	for (const [id, entry] of Array.from(state.muted)) {
		if (live.get(id)?.img === entry.img) continue;
		entry.undo();
		state.muted.delete(id);
	}
	for (const [id, { img }] of live) {
		const node = state.muted.has(id) ? null : img.closest<HTMLElement>(".canvas-node");
		if (node) state.muted.set(id, { img, undo: muteSceneZoom(node.style) });
	}

	const playing = planGifPlayback(visible);
	state.wanted.clear();
	for (const gif of visible) {
		const source = live.get(gif.id), side = sides.get(gif.id);
		if (source && side && !playing.has(gif.id)) state.wanted.set(gif.id, { ...source, side });
	}
	// Off-screen stills stay: Excalidraw already hides them and they cost no decoding.
	for (const [id, still] of Array.from(state.stills)) {
		if (live.get(id)?.img !== still.img || still.img.parentElement !== still.parent) discard(state, id);
		else if (playing.has(id)) hide(still);
		// A smaller still stands in until prepareStills replaces it.
		else if (state.wanted.has(id)) show(still);
	}
	void prepareStills(plugin, leaf, state);
}

/** Keeps a Board full of GIFs responsive by animating only what the decode budget allows. */
export function attachGifFreeze(plugin: ExcalidrawPureRefPlugin): () => void {
	return attachPerLeafScanner<State>(plugin, {
		setup(leaf) {
			const root = leaf.view.containerEl.querySelector<HTMLElement>(".excalidraw");
			const win = root?.ownerDocument.defaultView as (Window & typeof globalThis) | null | undefined;
			if (!root || !win) return null;
			const schedule = () => { if (!state.disposed) state.updates.schedule(); };
			// Embeds mount, and their images load, after the scene change that added them.
			const onLoad = () => schedule();
			const observer = new win.MutationObserver(records => {
				// The GIF toolbar rewrites its frame counter on every frame.
				if (records.some(({ target }) => !(target as Element).closest?.(".epr-gif-controls"))) schedule();
			});
			const state: State = { root, win, stills: new Map(), muted: new Map(), wanted: new Map(), failed: new WeakSet(),
				revision: new SceneRevision(), gifs: [],
				working: false, disposed: false, updates: idleTask(win, () => update(plugin, leaf, state)), observer, schedule, onLoad };
			observer.observe(root, { childList: true, subtree: true });
			root.addEventListener("load", onLoad, true);
			schedule();
			return state;
		},
		scan: (_leaf, state) => state.schedule(),
		teardown(_leaf, state) {
			state.disposed = true;
			state.observer.disconnect();
			state.root.removeEventListener("load", state.onLoad, true);
			state.updates.cancel();
			for (const id of Array.from(state.stills.keys())) discard(state, id);
			for (const { undo } of state.muted.values()) undo();
			state.muted.clear();
		},
	});
}
