import { Notice, type WorkspaceLeaf } from "obsidian";
import type ExcalidrawPureRefPlugin from "../main";
import { LayerRenderer, type Batch, type TilePool } from "./board-layer-gl";
import { canDrawImage, cellOf, FLOATS, Kind, MEDIUM_CELL, PAGE_SIDE, pixelsNeeded, planOrder, type Box, type Order, type Ordered, writeInstance, type LayerElement } from "./board-layer-plan";
import { loadSheet, saveSheet, type SavedTile, type SheetKind } from "./board-layer-sheet";
import { getActiveExcalidrawFile, getExcalidrawApi, type ExcalidrawApi } from "./excalidraw-view";
import { hasImageNavigationSupport, imageFileKey, imageSourceOf, isLodImageVisible, isProxySource, measuredSize, type ImageSource, type LodViewport } from "./image-lod-policy";
import { idleTask } from "./idle-task";
import { attachPerLeafScanner, leafDocument } from "./leaf-scanner";

/**
 * Prototype. Draws a Board's images and embed stills on the GPU, below Excalidraw's
 * canvas. They stay in graphics memory, so moving the camera costs the same for ten
 * images as for ten thousand, and their small versions are saved as one sheet per
 * Board, so that it opens with all of them. Needs a renderer with `setBoardLayer`.
 */

/** What the renderer passes on each draw (reference: renderer/boardLayer.ts). */
interface Frame {
	canvas: HTMLCanvasElement & { sceneRenderCount?: number; sceneContentCount?: number; sceneDamage?: unknown };
	scale: number;
	appState: LodViewport & { theme?: string; croppingElementId?: string | null; shouldCacheIgnoreZoom?: boolean };
	elements: ReadonlyMap<string, LayerElement & { status?: string }>;
	nonce: string;
	embedPreviews?: ReadonlyMap<string, CanvasImageSource>;
	excluded: ReadonlySet<string>;
	/** Null for what is drawn with something else, like a label, or not on a canvas. */
	bounds(element: LayerElement): Box | null;
}
interface LayerApi extends ExcalidrawApi {
	setBoardLayer?(layer: { backdrop: HTMLCanvasElement; below: HTMLCanvasElement; render(frame: Frame): boolean | null;
		owns(element: { id: string }): boolean; isBelow(element: { id: string }): boolean; isCut(element: { id: string }): boolean } | null): void;
	refreshImageRenderSources?(ids: ReadonlySet<string>): void;
}
/** Where the layer gets its pixels: src/image-navigation.ts. */
interface ImageProvider {
	preview(fileId: string): ImageBitmap | undefined;
	/** Null while it is being made, undefined if it cannot be. */
	detail(fileId: string, source: ImageSource, natural: { width: number; height: number }, width: number, height: number): ImageBitmap | null | undefined;
	/** Whether all previews asked for are there. */
	settled(): boolean;
}
interface Tile { key: string | undefined; index: number; width: number; height: number; source?: ImageSource }
interface Detail { texture: WebGLTexture; bytes: number; width: number; height: number; source: ImageSource }

/** Main-thread time per idle period for handing pixels to the GPU. */
const UPLOAD_MS = 6;
/** Images kept at up to 128 pixels: about 320 MB of graphics memory at most. */
const MEDIUM_LIMIT = 3375;
/** Graphics memory for larger ones. */
const DETAIL_BYTES = 384 * 1024 * 1024;
const LARGEST_DETAIL = 6400;
const STORAGE_KEY = "excalidraw-pureref-board-layer";

const layers = new WeakMap<object, BoardLayer>();
const listeners = new WeakMap<object, Set<() => void>>();
export const getBoardLayer = (api: object): BoardLayer | undefined => layers.get(api);
/** Calls back when a Board gets or loses its layer, and when the layer's saved sheet is in. */
export function onBoardLayerChange(api: object, callback: () => void): () => void {
	const all = listeners.get(api) ?? new Set();
	listeners.set(api, all.add(callback));
	return () => { all.delete(callback); };
}
/** JPEG has no transparency. */
const isOpaque = (source: ImageSource) => typeof source === "string" ? /^data:[^,]+,\/9j\//.test(source) : source.signature.startsWith("\xff\xd8\xff");
const announce = (api: object) => { for (const callback of [...listeners.get(api) ?? []]) callback(); };

export class BoardLayer {
	readonly backdrop: HTMLCanvasElement;
	/** Where Excalidraw draws what belongs under the layer. */
	readonly below: HTMLCanvasElement;
	private readonly gl: LayerRenderer;
	/** Stands for a still in the layer. Drawn itself only where the layer cannot be. */
	private readonly token: HTMLCanvasElement;
	private images: ImageProvider | null = null;
	private tiles = new Map<string, Tile>();
	private stills = new Map<string, Tile>();
	private medium = new Map<string, Tile>();
	private details = new Map<string, Detail>();
	private detailBytes = 0;
	/** Files the layer cannot show, in the version it tried. */
	private native = new Map<string, ImageSource | undefined>();
	private pending = new Set<string>();
	/** Previews may have been made before there was a layer. */
	private adopting = false;
	private owned = new Set<string>();
	private order: Order = planOrder([]);
	private ownedImages: LayerElement[] = [];
	private ownedFiles = new Set<string>();
	private instances = new Float32Array(0);
	private batches: Batch[] = [];
	private frame: Frame | null = null;
	private built = "";
	private drawn = "";
	/** The camera at the last look for missing pixels. */
	private lookedAt = "";
	private dirty = true;
	private loaded = false;
	private disposed = false;
	private unsaved = { images: false, embeds: false };
	private saving: Promise<void> = Promise.resolve();
	private readonly work;

	constructor(private plugin: ExcalidrawPureRefPlugin, private api: LayerApi, private win: Window, readonly board: string, private lost: () => void) {
		const create = () => {
			const canvas = win.document.createElement("canvas");
			canvas.className = "epr-board-layer";
			return canvas;
		};
		this.backdrop = create();
		this.below = create();
		this.token = create();
		this.token.width = this.token.height = 1;
		this.gl = new LayerRenderer(create());
		this.gl.canvas.addEventListener("webglcontextlost", () => { if (!this.disposed) this.lost(); });
		this.work = idleTask(win, () => this.improve());
		void this.load();
	}
	/** Everything under Excalidraw's canvas, from the bottom up, each just as large. */
	get canvases(): HTMLCanvasElement[] { return this.order.below.size ? [this.backdrop, this.below, this.gl.canvas] : [this.backdrop, this.gl.canvas]; }
	stats() { return { board: this.board, loaded: this.loaded, owned: this.owned.size, tiles: this.tiles.size, cell: this.gl.images.cell,
		stills: this.stills.size, medium: this.medium.size, details: this.details.size, detailBytes: this.detailBytes, pending: this.pending.size,
		batches: this.batches.length, unsaved: { ...this.unsaved }, native: this.native.size,
		below: this.order.below.size, cut: this.order.cut.size, promoted: this.order.promoted.size }; }

	// Images

	connectImages(images: ImageProvider): void { this.images = images; this.adopting = true; this.work.schedule(); }
	drawsFile(fileId: string): boolean { return this.ownedFiles.has(fileId); }
	imagesChanged(ids: ReadonlySet<string>): void { for (const id of ids) this.pending.add(id); this.work.schedule(); }
	/** While the saved sheet loads, it is assumed to have everything. */
	hasTile(fileId: string, source: ImageSource, size: number): boolean {
		if (!this.loaded) return true;
		if (this.gl.images.cell !== size) { this.gl.resetImages(size); this.tiles.clear(); this.dirty = true; }
		return !!this.tileOf(fileId, source);
	}
	/** The saved tile, unless the file has changed since. */
	private tileOf(fileId: string, source: ImageSource | undefined): Tile | undefined {
		const tile = this.tiles.get(fileId);
		if (!tile || !source || tile.source === source) return tile;
		if (tile.key !== undefined && tile.key === imageFileKey(source)) { tile.source = source; return tile; }
		this.gl.images.release(tile.index);
		this.tiles.delete(fileId);
		return undefined;
	}

	// Embeds

	/** What stands for the embed's still if there is one. */
	still(id: string, key: string): CanvasImageSource | undefined {
		return !this.loaded || this.stills.get(id)?.key === key ? this.token : undefined;
	}
	putStill(id: string, key: string, bitmap: ImageBitmap): void {
		if (!this.loaded) return; // Asked for again once it is.
		this.put(this.stills, this.gl.embeds, id, key, bitmap);
		this.unsaved.embeds = true;
		this.dirty = true;
	}
	stillsSettled(): void { if (this.unsaved.embeds) this.save("embeds"); }

	private put(tiles: Map<string, Tile>, pool: TilePool, id: string, key: string | undefined, bitmap: ImageBitmap, source?: ImageSource): void {
		const index = tiles.get(id)?.index ?? pool.take();
		pool.set(index, bitmap);
		tiles.set(id, { key, index, width: bitmap.width, height: bitmap.height, source });
	}

	// Drawing

	owns(element: { id: string }): boolean { return this.owned.has(element.id); }
	isBelow(element: { id: string }): boolean { return this.order.below.has(element.id); }
	isCut(element: { id: string }): boolean { return this.order.cut.has(element.id); }

	render(frame: Frame): boolean | null {
		if (this.disposed || this.gl.gl.isContextLost()) return null;
		this.frame = frame;
		const { canvas } = this.gl, target = frame.canvas;
		if (canvas.parentElement !== target.parentElement) target.before(this.backdrop, this.below, canvas);
		for (const each of [this.backdrop, this.below, canvas]) {
			if (each.style.width !== target.style.width) each.style.width = target.style.width;
			if (each.style.height !== target.style.height) each.style.height = target.style.height;
		}
		const resized = canvas.width !== target.width || canvas.height !== target.height;
		if (resized) { canvas.width = target.width; canvas.height = target.height; }
		const changed = this.build(frame) || resized;
		this.draw(frame, changed);
		this.work.schedule();
		return changed;
	}

	private previews: Frame["embedPreviews"];
	/** Lists what to draw, if that has changed. Returns whether it has. */
	private build(frame: Frame): boolean {
		const { elements, nonce, embedPreviews, excluded, appState } = frame;
		const state = [nonce, elements.size, appState.croppingElementId, ...excluded].join();
		if (!this.dirty && this.built === state && this.previews === embedPreviews) return false;
		this.dirty = false; this.built = state; this.previews = embedPreviews;
		if (this.instances.length < elements.size * FLOATS) this.instances = new Float32Array(Math.ceil(elements.size * 1.2) * FLOATS);
		const files = this.api.getFiles?.() ?? {};
		const drawsImages = this.plugin.imageNavigation.getEnabled() && hasImageNavigationSupport(this.api);
		const owned = new Set<string>(), ownedFiles = new Set<string>(), ownedImages: LayerElement[] = [], batches: Batch[] = [];
		const items: Ordered[] = [], pictures: { element: LayerElement; draw: () => void }[] = [];
		let count = 0;
		const list = (element: LayerElement, role: Ordered["role"]) => {
			const box = frame.bounds(element);
			if (box) items.push({ id: element.id, box, role, hollow: element.type === "frame" || element.type === "magicframe" });
		};
		const add = (element: LayerElement, kind: number, tile?: Tile, detail?: Detail) => {
			let batch = batches[batches.length - 1];
			if (!batch || (detail && batch.texture && batch.texture !== detail.texture)) batches.push(batch = { start: count, count: 0, texture: null });
			if (detail) batch.texture = detail.texture;
			const cell = tile && cellOf(tile.index, kind === Kind.image ? this.gl.images.cell : MEDIUM_CELL);
			writeInstance(this.instances, count++ * FLOATS, element, kind, cell?.page ?? 0,
				cell && tile ? { x: cell.x, y: cell.y, width: tile.width, height: tile.height, sideX: PAGE_SIDE, sideY: PAGE_SIDE }
					: detail ? { x: 0, y: 0, width: 1, height: 1, sideX: 1, sideY: 1 } : null);
			batch.count++;
			owned.add(element.id);
		};
		for (const element of elements.values()) {
			if (excluded.has(element.id) || element.id === appState.croppingElementId) { list(element, "native"); continue; }
			if (element.type === "embeddable") {
				if (embedPreviews?.get(element.id) !== this.token) { list(element, "native"); continue; }
				const still = this.stills.get(element.id);
				list(element, "solid");
				pictures.push({ element, draw: () => add(element, still ? Kind.embed : Kind.empty, still) });
			} else if (drawsImages && canDrawImage(element)) {
				const fileId = element.fileId!, source = imageSourceOf(files[fileId]);
				if (source ? !isProxySource(source) || this.native.get(fileId) === source : element.status === "error") { list(element, "native"); continue; }
				// Until its file is known, an image is taken for the usual kind.
				list(element, (element.opacity ?? 100) >= 100 && (!source || isOpaque(source)) ? "solid" : "clear");
				const detail = this.details.get(fileId), medium = this.medium.get(fileId);
				pictures.push({ element, draw: () => {
					if (detail && (!source || detail.source === source)) add(element, Kind.detail, undefined, detail);
					else if (medium && (!source || medium.source === source)) add(element, Kind.medium, medium);
					else { const tile = this.tileOf(fileId, source); add(element, tile ? Kind.image : Kind.empty, tile); }
					ownedFiles.add(fileId); ownedImages.push(element);
				} });
			} else list(element, "native");
		}
		this.order = planOrder(items);
		for (const { element, draw } of pictures) if (!this.order.promoted.has(element.id)) draw();
		this.owned = owned; this.ownedFiles = ownedFiles; this.ownedImages = ownedImages; this.batches = batches;
		this.gl.upload(this.instances.subarray(0, count * FLOATS));
		return true;
	}

	private draw({ appState, scale }: Frame, force: boolean): void {
		const { scrollX, scrollY, zoom, theme } = appState;
		const shown = [scrollX, scrollY, zoom.value, scale, theme].join();
		if (!force && shown === this.drawn) return;
		this.drawn = shown;
		this.gl.draw(this.batches, { scrollX, scrollY, zoom: zoom.value }, scale, theme === "dark");
	}

	/** Shows new pixels where the camera is, without Excalidraw drawing anything. */
	private redraw(): void {
		const { frame } = this;
		if (!frame || this.disposed) return;
		const before = this.owned, order = this.order, files = this.ownedFiles;
		if (!this.build(frame)) return;
		this.draw(frame, true);
		const { canvas } = frame;
		canvas.sceneRenderCount = (canvas.sceneRenderCount ?? 0) + 1;
		canvas.sceneContentCount = (canvas.sceneContentCount ?? 0) + 1;
		canvas.sceneDamage = null;
		// Excalidraw has to take over, or give up, what changed hands.
		if (before.size !== this.owned.size || [...before].some(id => !this.owned.has(id)) ||
			(["below", "cut"] as const).some(side => order[side].size !== this.order[side].size || [...order[side]].some(id => !this.order[side].has(id)))) this.api.refreshImageRenderSources?.(new Set([...files, ...this.ownedFiles]));
	}

	// Pixels

	/** Hands over new pixels for a few milliseconds, and asks for what is missing. */
	private improve(): void {
		const { frame, images } = this;
		if (this.disposed || !frame || !images || !this.loaded) return;
		const end = this.win.performance.now() + UPLOAD_MS;
		const isOver = () => this.win.performance.now() >= end;
		const files = this.api.getFiles?.() ?? {};
		let more = false;
		if (this.adopting) {
			this.adopting = false;
			for (const id of this.ownedFiles) if (!this.tiles.has(id)) this.pending.add(id);
		}
		for (const id of this.pending) {
			if (isOver()) { more = true; break; }
			this.pending.delete(id);
			const source = imageSourceOf(files[id]), bitmap = images.preview(id);
			if (!source || !bitmap || this.tileOf(id, source) || Math.max(bitmap.width, bitmap.height) > this.gl.images.cell) continue;
			this.put(this.tiles, this.gl.images, id, imageFileKey(source), bitmap, source);
			this.unsaved.images = true; this.dirty = true;
		}
		// Moving goes before detail: uploads wait until the camera has stayed in place.
		const isMoving = this.lookedAt !== this.drawn || !!frame.appState.shouldCacheIgnoreZoom;
		this.lookedAt = this.drawn;
		if (!more) more = isMoving || this.sharpen(frame, images, files, isOver);
		if (this.dirty) this.redraw();
		if (more) this.work.schedule();
		else if (this.unsaved.images && !this.pending.size && images.settled()) this.save("images");
	}

	/** Returns whether it ran out of time. */
	private sharpen(frame: Frame, images: ImageProvider, files: ReturnType<NonNullable<ExcalidrawApi["getFiles"]>>, isOver: () => boolean): boolean {
		const scale = frame.appState.zoom.value * frame.scale;
		const visible = this.ownedImages.filter(image => isLodImageVisible(image, frame.appState));
		const inUse = new Set(visible.map(({ fileId }) => fileId!));
		let unused = 0;
		for (const id of this.medium.keys()) if (!inUse.has(id)) unused++;
		const isFull = () => this.medium.size >= MEDIUM_LIMIT && !unused;
		for (const image of visible) {
			const fileId = image.fileId!, file = files[fileId], source = imageSourceOf(file);
			if (!source) continue;
			const needed = pixelsNeeded(image, scale), side = Math.max(needed.width, needed.height);
			const tile = this.tiles.get(fileId), medium = this.medium.get(fileId), detail = this.details.get(fileId);
			const best = detail?.source === source ? detail : medium?.source === source ? medium : tile;
			const measured = measuredSize(file);
			const has = best ? Math.max(best.width, best.height) : 0;
			if (best && has >= Math.min(side, measured ? Math.max(measured.width, measured.height) : side)) {
				// The most recently used stay longest.
				if (detail === best) { this.details.delete(fileId); this.details.set(fileId, detail); }
				else if (medium === best) { this.medium.delete(fileId); this.medium.set(fileId, medium); }
				continue;
			}
			// With all places taken by images in view, more cannot be kept.
			if (best && side <= MEDIUM_CELL && isFull()) continue;
			if (isOver()) return true;
			const natural = measured ?? { width: image.width * LARGEST_DETAIL / Math.max(image.width, image.height), height: image.height * LARGEST_DETAIL / Math.max(image.width, image.height) };
			const limit = Math.min(1, LARGEST_DETAIL / side);
			const bitmap = images.detail(fileId, source, natural, needed.width * limit, needed.height * limit);
			if (bitmap === undefined && !best) { this.native.set(fileId, source); this.dirty = true; }
			if (!bitmap || Math.max(bitmap.width, bitmap.height) <= has) continue;
			if (Math.max(bitmap.width, bitmap.height) <= this.gl.images.cell) this.pending.add(fileId);
			else if (Math.max(bitmap.width, bitmap.height) <= MEDIUM_CELL) { if (this.medium.size >= MEDIUM_LIMIT && !medium) unused--; this.putMedium(fileId, source, bitmap, inUse); }
			else this.putDetail(fileId, source, bitmap, inUse);
		}
		return this.pending.size > 0;
	}
	private putMedium(fileId: string, source: ImageSource, bitmap: ImageBitmap, inUse: ReadonlySet<string>): void {
		if (this.medium.size >= MEDIUM_LIMIT && !this.medium.has(fileId)) {
			const [old, tile] = [...this.medium].find(([id]) => !inUse.has(id)) ?? [];
			if (!old || !tile) return;
			this.medium.delete(old); this.gl.medium.release(tile.index);
		}
		this.put(this.medium, this.gl.medium, fileId, undefined, bitmap, source);
		this.dirty = true;
	}
	private putDetail(fileId: string, source: ImageSource, bitmap: ImageBitmap, inUse: ReadonlySet<string>): void {
		this.dropDetail(fileId);
		const bytes = Math.ceil(bitmap.width * bitmap.height * 4 * 4 / 3);
		for (const id of [...this.details.keys()]) {
			if (this.detailBytes + bytes <= DETAIL_BYTES) break;
			if (!inUse.has(id)) this.dropDetail(id);
		}
		if (this.detailBytes + bytes > DETAIL_BYTES) return;
		this.details.set(fileId, { texture: this.gl.createDetail(bitmap), bytes, width: bitmap.width, height: bitmap.height, source });
		this.detailBytes += bytes;
		this.dirty = true;
	}
	private dropDetail(fileId: string): void {
		const detail = this.details.get(fileId);
		if (!detail) return;
		this.gl.gl.deleteTexture(detail.texture);
		this.details.delete(fileId); this.detailBytes -= detail.bytes;
		this.dirty = true;
	}

	// Saved sheets

	private async load(): Promise<void> {
		const read = async (kind: SheetKind) => {
			try { return await loadSheet(this.win, this.board, kind); } catch (error) { this.report(error); return undefined; }
		};
		const [images, embeds] = await Promise.all([read("images"), read("embeds")]);
		if (this.disposed) return;
		const take = (tiles: Map<string, Tile>, pool: TilePool, sheet: { count: number; pages: ArrayBuffer[]; tiles: SavedTile[] }) => {
			pool.write(sheet.count, sheet.pages);
			for (const { id, key, index, width, height } of sheet.tiles) tiles.set(id, { key, index, width, height });
			pool.keepOnly(new Set(sheet.tiles.map(({ index }) => index)));
		};
		if (images) { this.gl.resetImages(images.cell); take(this.tiles, this.gl.images, images); }
		if (embeds?.cell === MEDIUM_CELL) take(this.stills, this.gl.embeds, embeds);
		this.loaded = true; this.dirty = true;
		this.redraw();
		announce(this.api);
	}
	private save(kind: SheetKind): void {
		this.unsaved[kind] = false;
		const isImages = kind === "images", tiles = isImages ? this.tiles : this.stills, pool = isImages ? this.gl.images : this.gl.embeds;
		const present = new Set<string>();
		for (const element of this.frame?.elements.values() ?? []) present.add((isImages ? element.fileId : element.id) ?? "");
		const saved: SavedTile[] = [];
		for (const [id, { key, index, width, height }] of tiles) {
			if (!present.has(id)) { tiles.delete(id); pool.release(index); }
			else if (key !== undefined) saved.push({ id, key, index, width, height });
		}
		if (!saved.length) return;
		const { count, cell } = pool;
		this.saving = this.saving.then(async () => {
			const pages = await pool.read(this.win);
			// Newer pixels may have come in meanwhile, in cells listed here for others.
			if (this.unsaved[kind]) return;
			await saveSheet(this.win, this.board, kind, { cell, count, pages, tiles: saved, seen: Date.now() });
		}).catch(error => this.report(error));
	}
	private report(error: unknown): void { this.plugin.recordDiagnostic("board-layer-error", { message: String(error) }); }

	dispose(): void {
		this.work.cancel();
		if (this.unsaved.embeds) this.save("embeds");
		this.disposed = true;
		this.backdrop.remove(); this.below.remove(); this.gl.canvas.remove();
		void this.saving.finally(() => this.gl.dispose());
	}
}

/** Per Board and off by default; the choice stays on this device. */
export function attachBoardLayer(plugin: ExcalidrawPureRefPlugin): () => void {
	const boards = new Set<string>(plugin.app.loadLocalStorage(STORAGE_KEY) as string[] | null ?? []);
	const create = (leaf: WorkspaceLeaf) => {
		const api = getExcalidrawApi(leaf) as LayerApi | null, win = leafDocument(leaf)?.defaultView;
		if (!api || !win) return null;
		let layer: BoardLayer | null = null, broken = false;
		const detach = () => {
			if (!layer) return;
			layers.delete(api);
			api.setBoardLayer?.(null);
			layer.dispose(); layer = null;
			announce(api);
		};
		const sync = () => {
			const path = (leaf.view as { file?: { path: string } }).file?.path;
			const wanted = !!path && boards.has(path) && !!api.setBoardLayer && !broken;
			if (layer && (!wanted || layer.board !== path)) detach();
			if (!wanted || !path || layer) return;
			try { layer = new BoardLayer(plugin, api, win, path, () => { broken = true; plugin.recordDiagnostic("board-layer-lost"); detach(); }); }
			catch (error) { broken = true; plugin.recordDiagnostic("board-layer-error", { message: String(error) }); return; }
			const current = layer;
			layers.set(api, current);
			announce(api);
			api.setBoardLayer?.({ backdrop: current.backdrop, below: current.below, render: frame => current.render(frame),
				owns: element => current.owns(element), isBelow: element => current.isBelow(element), isCut: element => current.isCut(element) });
		};
		sync();
		return { sync, detach, supported: !!api.setBoardLayer, stats: () => layer?.stats() ?? null };
	};
	return attachPerLeafScanner(plugin, {
		whileLoading: true,
		setup: create,
		scan: (_leaf, state) => state.sync(),
		teardown: (_leaf, state) => state.detach(),
		extras(scanner) {
			plugin.boardLayerDiagnostics = () => scanner.entries().map(([, state]) => state.stats());
			plugin.addCommand({ id: "toggle-board-layer", name: "Toggle GPU drawing for this Board (experimental)",
				checkCallback: checking => {
					const path = getActiveExcalidrawFile(plugin.app)?.path;
					if (!path) return false;
					if (checking) return true;
					if (!scanner.entries().some(([, state]) => state.supported)) {
						new Notice("GPU drawing requires the compatible Excalidraw renderer build."); return true;
					}
					if (!boards.delete(path)) boards.add(path);
					plugin.app.saveLocalStorage(STORAGE_KEY, [...boards]);
					for (const [leaf] of scanner.entries()) scanner.rescan(leaf);
					new Notice(`GPU drawing ${boards.has(path) ? "on" : "off"} for this Board`);
					return true;
				},
			});
			return [];
		},
	});
}
