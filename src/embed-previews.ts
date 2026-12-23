import type ExcalidrawPureRefPlugin from "../main";
import { isTinyEmbed, placeMedia, previewSize } from "./embed-preview-policy";
import { getExcalidrawApi, findEmbed, type ExcalidrawApi, type SceneElement } from "./excalidraw-view";
import { coverage, createProbe, EMPTY_COVERAGE } from "./gif-freeze";
import { attachPerLeafScanner } from "./leaf-scanner";
import { SceneRevision } from "./scene-revision";

/** Main-thread time spent preparing stills before yielding a frame. */
const SLICE_MS = 8;
/** Stills to show at once: every time, the renderer draws the Board again. */
const PUBLISH_COUNT = 100;

type Media = HTMLImageElement | HTMLCanvasElement;
interface PreviewApi extends ExcalidrawApi {
	setEmbedPreviewProvider?(provider: ((element: SceneElement, zoom: number) => ImageBitmap | undefined) | null): void;
	refreshEmbedPreviews?(): void;
}
interface Preview { bitmap: ImageBitmap; media: Media; src: string; shape: string }
interface State { schedule: () => void; stop: () => void }

const srcOf = (media: Media) => media.tagName === "IMG" ? (media as HTMLImageElement).src : "";
/** Anything that changes how the media sits in its embed. */
const shapeOf = ({ width, height, scale }: SceneElement & { scale?: readonly number[] }) =>
	`${(width / height).toFixed(4)}|${width}|${scale?.join() ?? ""}`;

/** The one picture an embed consists of. Notes, PDFs, web pages, video and 3D models have none. */
function mediaOf(embed: HTMLElement | null): Media | null {
	const container = embed?.querySelector(".image-container");
	return container?.querySelector<Media>(":scope > img, :scope > canvas.full-width") ?? null;
}

/** A GIF under the GIF controls shows the frame picked there. */
const isControlled = (media: Media) => !!media.parentElement?.querySelector(":scope > .epr-gif-frame");

async function createPreview(win: Window & typeof globalThis, element: SceneElement, media: Media,
	probe: CanvasRenderingContext2D): Promise<ImageBitmap | null> {
	const inner = media.closest<HTMLElement>(".excalidraw__embeddable-container__inner");
	const node = media.closest<HTMLElement>(".canvas-node");
	if (!inner || !node) return null;
	const embedBox = inner.getBoundingClientRect(), mediaBox = media.getBoundingClientRect();
	if (!embedBox.width || !embedBox.height || !mediaBox.width || !mediaBox.height) return null;
	const isImage = media.tagName === "IMG";
	// A GIF that starts out empty has a better frame here (src/gif-freeze.ts).
	const source = (isImage && media.parentElement?.querySelector<HTMLCanvasElement>(":scope > .epr-gif-still")) || media;
	const natural = source.tagName === "IMG"
		? { width: (source as HTMLImageElement).naturalWidth, height: (source as HTMLImageElement).naturalHeight }
		: { width: source.width, height: source.height };
	const still = previewSize(element);
	const { clip, draw } = placeMedia(embedBox, mediaBox, natural, isImage, still);
	const background = win.getComputedStyle(node).backgroundColor;
	const scaled = await win.createImageBitmap(source, {
		resizeWidth: Math.max(1, Math.round(draw.width)), resizeHeight: Math.max(1, Math.round(draw.height)), resizeQuality: "medium",
	});
	try {
		if (coverage(probe, scaled) < EMPTY_COVERAGE) return null;
		const canvas = win.document.createElement("canvas");
		canvas.width = still.width; canvas.height = still.height;
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		ctx.fillStyle = background;
		ctx.fillRect(0, 0, still.width, still.height);
		ctx.beginPath();
		ctx.rect(clip.left, clip.top, clip.width, clip.height);
		ctx.clip();
		ctx.drawImage(scaled, draw.left, draw.top, draw.width, draw.height);
		return await win.createImageBitmap(canvas);
	} finally { scaled.close(); }
}

/**
 * Draws embeds that are tiny on screen as stills on Excalidraw's own canvas, so
 * that a zoomed-out Board moves as one picture. See docs/adr/0018-large-boards.md.
 */
export function attachEmbedPreviews(plugin: ExcalidrawPureRefPlugin): () => void {
	return attachPerLeafScanner<State>(plugin, {
		setup(leaf) {
			const api = getExcalidrawApi(leaf) as PreviewApi | null;
			const root = leaf.view.containerEl.querySelector<HTMLElement>(".excalidraw");
			const win = root?.ownerDocument.defaultView as (Window & typeof globalThis) | null | undefined;
			if (!api?.setEmbedPreviewProvider || !api.refreshEmbedPreviews || !api.getSceneElements || !root || !win) return null;
			const previews = new Map<string, Preview>();
			/** Pictures that cannot be stills as they are now. */
			const failed = new WeakMap<Media, string>();
			const revision = new SceneRevision();
			let embeds: SceneElement[] = [];
			let disposed = false, working = false, raf = 0;

			const isCurrent = (preview: Preview, element: SceneElement) => preview.media.isConnected &&
				preview.src === srcOf(preview.media) && preview.shape === shapeOf(element) && !isControlled(preview.media);
			const provider = (element: SceneElement, zoom: number) => {
				const preview = isTinyEmbed(element, zoom) ? previews.get(element.id) : undefined;
				return preview && isCurrent(preview, element) ? preview.bitmap : undefined;
			};
			const next = (): { element: SceneElement; media: Media } | null => {
				const zoom = api.getAppState().zoom.value;
				for (const element of embeds) {
					// A rotated embed's layout cannot be read from its box on screen.
					if (element.angle || !isTinyEmbed(element, zoom)) continue;
					const preview = previews.get(element.id);
					if (preview && isCurrent(preview, element)) continue;
					const media = mediaOf(findEmbed(root, element.id));
					// Only one that is mounted, loaded and on screen can be measured.
					if (!media || !media.getClientRects().length || isControlled(media)) continue;
					if (media.tagName === "IMG" && !(media as HTMLImageElement).naturalWidth) continue;
					if (failed.get(media) === stateOf(media, element)) continue;
					return { element, media };
				}
				return null;
			};
			const stateOf = (media: Media, element: SceneElement) =>
				`${srcOf(media)}|${shapeOf(element)}|${!!media.parentElement?.querySelector(":scope > .epr-gif-still")}`;
			const prepare = async () => {
				if (working) return;
				working = true;
				let unpublished = 0;
				const publish = () => { if (unpublished && !disposed) { unpublished = 0; api.refreshEmbedPreviews?.(); } };
				try {
					const probe = createProbe(root.ownerDocument);
					if (!probe) return;
					let sliceStart = win.performance.now();
					for (let job = next(); job && !disposed; job = disposed ? null : next()) {
						const { element, media } = job;
						const src = srcOf(media), shape = shapeOf(element), attempt = stateOf(media, element);
						let bitmap: ImageBitmap | null = null;
						try { bitmap = await createPreview(win, element, media, probe); }
						catch (error) { plugin.recordDiagnostic("embed-preview-error", { message: String(error) }); }
						if (bitmap) {
							previews.set(element.id, { bitmap, media, src, shape });
							if (++unpublished >= PUBLISH_COUNT) publish();
						} else failed.set(media, attempt);
						if (win.performance.now() - sliceStart >= SLICE_MS) {
							await new Promise<void>(resolve => win.requestAnimationFrame(() => resolve()));
							sliceStart = win.performance.now();
						}
					}
				} finally { working = false; publish(); }
			};
			const update = () => {
				if (disposed) return;
				const elements = api.getSceneElements?.() ?? [];
				if (revision.changed(elements)) {
					embeds = elements.filter(element => element.type === "embeddable" && !element.isDeleted);
					const ids = new Set(embeds.map(({ id }) => id));
					for (const id of Array.from(previews.keys())) if (!ids.has(id)) previews.delete(id);
				}
				void prepare();
			};
			const schedule = () => {
				if (!disposed && !raf) raf = win.requestAnimationFrame(() => { raf = 0; update(); });
			};
			// Embeds mount, and their pictures load, after the scene change that added them.
			const observer = new win.MutationObserver(records => {
				if (records.some(({ target }) => !(target as Element).closest?.(".epr-gif-controls"))) schedule();
			});
			observer.observe(root, { childList: true, subtree: true });
			root.addEventListener("load", schedule, true);
			api.setEmbedPreviewProvider(provider);
			schedule();
			return { schedule, stop: () => {
				disposed = true;
				observer.disconnect();
				root.removeEventListener("load", schedule, true);
				win.cancelAnimationFrame(raf);
				api.setEmbedPreviewProvider?.(null);
			} };
		},
		scan: (_leaf, state) => state.schedule(),
		teardown: (_leaf, state) => state.stop(),
	});
}
