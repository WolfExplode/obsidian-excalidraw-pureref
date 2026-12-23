import { Notice } from "obsidian";
import type ExcalidrawPureRefPlugin from "../main";
import { getExcalidrawApi, type ExcalidrawApi, type ImageSceneElement } from "./excalidraw-view";
import { attachPerLeafScanner, leafDocument } from "./leaf-scanner";
import { getBoardLayer, onBoardLayerChange } from "./board-layer";
import { imageSourceOf, isLodImageVisible, hasImageNavigationSupport, type ImageSource } from "./image-lod-policy";
import { WorkerImageCache } from "./image-worker-cache";
import { ImageDecodeWorker } from "./image-decode-worker";
import { SceneRevision } from "./scene-revision";

interface DisplayRequest {
	fileId: string; pixelWidth: number; pixelHeight: number; naturalWidth: number; naturalHeight: number;
	/** Set when the renderer has to load the original first: anything to show until then? */
	fallback?: boolean;
}
interface LodApi extends ExcalidrawApi {
	setImageRenderSourceProvider?(provider: ((request: DisplayRequest) => ImageBitmap | null | undefined) | null): void;
	refreshImageRenderSources?(ids: ReadonlySet<string>): void;
}
/**
 * 192 MB fits 128-pixel detail for a whole 4,000-image Board, the most a zoomed-out
 * view asks for. The rest is for zooming in without having to give that up.
 * `deviceMemory` reports at most 8 (GB).
 */
const budgetFor = (win: Window) =>
	((win.navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4) >= 8 ? 384 * 1024 * 1024 : 192 * 1024 * 1024;
/** Decoders per editor. Each may briefly hold one full-size image, so this stays small. */
const decoderCount = (win: Window) => Math.max(1, Math.min(6, Math.floor((win.navigator.hardwareConcurrency || 4) / 4)));

/** Requests per decoder, so that none has to wait for a turn on a busy main thread. */
const DECODER_BACKLOG = 4;

/** Worker image preparation with Board previews; originals remain authoritative. */
export function attachImageNavigation(plugin: ExcalidrawPureRefPlugin): () => void {
	const enabled = () => plugin.imageNavigation.getEnabled();
	return attachPerLeafScanner(plugin, {
		whileLoading: true,
		setup(leaf) {
			const api = getExcalidrawApi(leaf) as LodApi | null;
			const win = leafDocument(leaf)?.defaultView;
			if (!api || !win) return null;
			const supported = hasImageNavigationSupport(api);
			if (!supported) plugin.recordDiagnostic("image-navigation-unavailable", { reason: "compatible-renderer-required" });
			let disposed = false;
			let attached = false;
			let declined = false;
			let workers: ImageDecodeWorker[] = [];
			let nextWorker = 0;
			const decoders = decoderCount(win);
			const stopWorkers = () => { for (const worker of workers) worker.dispose(); workers = []; };
			// Each refresh re-renders the whole Board, so completions share one per frame.
			let refreshIds = new Set<string>();
			let retiredBitmaps: ImageBitmap[] = [];
			let refreshPending = false;
			const refresh = () => {
				refreshPending = false;
				const ids = refreshIds, retired = retiredBitmaps;
				refreshIds = new Set(); retiredBitmaps = [];
				// Drawing the whole Board again is only for what the layer does not draw
				// itself, and for pixels that Excalidraw may still hold.
				const layer = getBoardLayer(api);
				layer?.imagesChanged(ids);
				if (!disposed && attached && (!layer || retired.length || [...ids].some(id => !layer.drawsFile(id)))) api.refreshImageRenderSources?.(ids);
				for (const bitmap of retired) bitmap.close();
			};
			let boardPath = (leaf.view as { file?: { path: string } }).file?.path;
			const worker = () => {
				if (workers.length < decoders) {
					workers.push(new ImageDecodeWorker(win));
					if (workers.length === 1) workers[0].expirePreviews();
				}
				return workers[nextWorker++ % workers.length];
			};
			const cache = new WorkerImageCache<ImageBitmap>(budgetFor(win), req => worker().decode(req), (ids, retired) => {
				// Source replacement can be discovered during rendering, so never refresh
				// synchronously. Pixels close only after the renderer dropped them.
				for (const id of ids) refreshIds.add(id);
				retiredBitmaps.push(...retired);
				if (refreshPending) return;
				refreshPending = true;
				// Hidden windows suspend frames; disposal must not wait for one either.
				if (disposed || win.document.visibilityState !== "visible") win.queueMicrotask(refresh);
				else win.requestAnimationFrame(refresh);
			}, error => plugin.recordDiagnostic("image-navigation-error", { message: String(error) }), undefined, decoders * DECODER_BACKLOG,
				requests => worker().recall(requests));
			const revision = new SceneRevision();
			let scannedFiles: unknown = null;
			let images: ImageSceneElement[] = [];
			const provider = (request: DisplayRequest) => {
				if (!enabled() || disposed) return undefined;
				if (request.fallback) return cache.best(request.fileId);
				const source = imageSourceOf(api.getFiles?.()[request.fileId]);
				if (!source) return undefined;
				return cache.get(request.fileId, source, request.naturalWidth, request.naturalHeight,
					request.pixelWidth, request.pixelHeight);
			};
			const scan = () => {
				if (disposed) return;
				const path = (leaf.view as { file?: { path: string } }).file?.path;
				if (path !== boardPath) { boardPath = path; cache.clear(); scannedFiles = null; }
				if (!enabled() || !supported) {
					// Without a provider the renderer loads every original at once.
					if (!attached && !declined) api.setImageRenderSourceProvider?.(null);
					declined = true;
					if (attached) { attached = false; api.setImageRenderSourceProvider?.(null); cache.clear(); stopWorkers(); scannedFiles = null; }
					return;
				}
				const view = api.getAppState();
				const files = api.getFiles?.();
				const elements = (api.getSceneElements?.() ?? []) as readonly ImageSceneElement[];
				// Excalidraw replaces the files object whenever it adds files.
				const sceneChanged = revision.changed(elements) || files !== scannedFiles;
				let imagesChanged = files !== scannedFiles;
				if (sceneChanged) {
					scannedFiles = files;
					const previous = images;
					images = elements.filter(image => image.type === "image" && !image.isDeleted && !!image.fileId);
					// Moving or cropping an image keeps the Board's list of files.
					imagesChanged ||= images.length !== previous.length || images.some((image, i) => image.fileId !== previous[i].fileId);
				}
				const visible = new Set<string>();
				for (const image of images) {
					if (image.fileId && isLodImageVisible(image, view)) visible.add(image.fileId);
				}
				cache.setVisible(visible);
				if (imagesChanged) {
					const sources = new Map<string, ImageSource>();
					for (const { fileId } of images) {
						const source = fileId ? imageSourceOf(files?.[fileId]) : undefined;
						if (fileId && source) sources.set(fileId, source);
					}
					cache.setBoard(sources, new Set(images.map(image => image.fileId)).size,
						(id, source, size) => !!getBoardLayer(api)?.hasTile(id, source, size));
				}
				if (!attached) { attached = true; declined = false; api.setImageRenderSourceProvider?.(provider); }
			};
			const connectLayer = () => {
				getBoardLayer(api)?.connectImages({
					preview: id => cache.preview(id),
					detail: (id, source, natural, width, height) => cache.get(id, source, natural.width, natural.height, width, height, 1),
					settled: () => attached && cache.previewsSettled(),
				});
				// What the layer has saved decides which previews are still needed.
				scannedFiles = null;
				scan();
			};
			const disconnectLayer = onBoardLayerChange(api, connectLayer);
			const state = { scan, stop: () => {
				disposed = true;
				disconnectLayer();
				if (attached) api.setImageRenderSourceProvider?.(null);
				attached = false; cache.dispose(); stopWorkers();
				if (refreshPending) refresh();
			}, stats: () => ({ supported, attached, worker: workers.length > 0, ...cache.stats() }) };
			connectLayer(); return state;
		},
		scan: (_leaf, state) => state.scan(),
		teardown: (_leaf, state) => state.stop(),
		extras(scanner) {
			plugin.imageNavigationDiagnostics = () => {
				const views = scanner.entries().map(([, state]) => state.stats());
				return { enabled: enabled(), status: !enabled() ? "disabled" :
					views.some(view => view.attached) ? "active" : views.length ? "unavailable" : "waiting-for-editor", views };
			};
			const changed = () => {
				for (const [leaf] of scanner.entries()) scanner.rescan(leaf);
				plugin.recordDiagnostic("image-navigation-preference", { enabled: enabled() });
			};
			plugin.addCommand({ id: "toggle-image-navigation", name: "Toggle smooth image navigation",
				callback: async () => {
					const entries = scanner.entries();
					if (!enabled() && !entries.some(([, state]) => state.stats().supported)) {
						new Notice("Smooth image navigation requires the compatible Excalidraw renderer build."); return;
					}
					try {
						await plugin.imageNavigation.setEnabled(!enabled());
						new Notice(`Smooth image navigation ${enabled() ? "enabled" : "disabled"}`);
					} catch (error) { new Notice(`Could not save image navigation preference: ${String(error)}`); }
				},
			});
			return [plugin.imageNavigation.onChange(changed), () => {
				plugin.imageNavigationDiagnostics = () => ({ enabled: false, status: "inactive" });
			}];
		},
	});
}
