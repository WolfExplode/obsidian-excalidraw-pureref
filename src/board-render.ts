import type { App, TFile } from "obsidian";

/**
 * The vault-file linkpath an embeddable points at, or null if it's not a local
 * file link (e.g. an `https://` website embed). Handles Obsidian's `[[wikilink|alias#heading]]` form.
 */
export function localLinkpath(link: string | null | undefined): string | null {
	if (!link) return null;
	let s = link.trim();
	if (/^[a-z]+:\/\//i.test(s)) return null; // http(s)/app/etc — not a vault file
	const wiki = s.match(/^\[\[([^\]]+)\]\]$/);
	if (wiki) s = wiki[1];
	s = s.split("|")[0].split("#")[0].trim();
	return s || null;
}

/**
 * Circuit breaker, not a timing heuristic: embeds resolve in well under a second
 * in practice. This only stops a hung or broken one (a future upstream regression,
 * a corrupt file) from blocking an import or export indefinitely.
 */
const SNAPSHOT_TIMEOUT_MS = 15000;

interface EmbedContextLike {
	app: unknown;
	containerEl: HTMLElement;
}

interface EmbedComponentLike {
	scene?: unknown;
	load?(): void;
	unload?(): void;
	loadFile?(): Promise<void>;
}

type EmbedCreatorLike = (context: EmbedContextLike, file: TFile, subpath?: string) => EmbedComponentLike;

/**
 * `app.embedRegistry` is an undocumented Obsidian interface. Keep this shape
 * minimal and re-check it in a live runtime when upgrading Obsidian.
 */
interface EmbedRegistryLike {
	getEmbedCreator?(file: TFile): EmbedCreatorLike | null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = window.setTimeout(() => {
			if (!settled) {
				settled = true;
				resolve(null);
			}
		}, ms);
		promise.then(
			(value) => {
				if (!settled) {
					settled = true;
					window.clearTimeout(timer);
					resolve(value);
				}
			},
			() => {
				if (!settled) {
					settled = true;
					window.clearTimeout(timer);
					resolve(null);
				}
			},
		);
	});
}

interface SnapshotCacheEntry {
	mtime: number;
	size: number;
	dataURL: string;
}

/**
 * Keyed by vault path. The underlying decoders (three.js loaders, pdf.js,
 * webtoon/psd) run synchronously on the main thread, so redoing them for every
 * import and export is real, felt jank — not just wasted work. mtime+size catches an
 * edit to the source file without needing a vault "modify" subscription.
 */
const snapshotCache = new Map<string, SnapshotCacheEntry>();

/**
 * Renders one snapshot-able embeddable's linked file into a `data:` URL PNG,
 * by instantiating whatever component the owning plugin registered for its
 * extension in a detached, off-screen container, then rasterizing whatever it
 * painted.
 */
export async function snapshotEmbeddableFile(app: App, file: TFile): Promise<string | null> {
	const cached = snapshotCache.get(file.path);
	if (cached && cached.mtime === file.stat.mtime && cached.size === file.stat.size) {
		return cached.dataURL;
	}

	const registry = (app as unknown as { embedRegistry?: EmbedRegistryLike }).embedRegistry;
	const creator = registry?.getEmbedCreator?.(file);
	if (!creator) return null;

	const container = document.body.createDiv();
	container.setCssStyles({ position: "fixed", left: "-99999px", top: "-99999px", pointerEvents: "none" });

	let embed: EmbedComponentLike | null = null;
	try {
		embed = creator({ app, containerEl: container }, file);
		embed.load?.();
		const ready = embed.loadFile ? embed.loadFile() : Promise.resolve();
		const outcome = await withTimeout(ready, SNAPSHOT_TIMEOUT_MS);
		if (outcome === null) {
			console.error(`[Excalidraw PureRef] snapshot timed out for ${file.path}.`);
			return null;
		}

		let dataURL: string | null = null;
		const canvas = container.querySelector("canvas");
		const img = container.querySelector("img");
		const out = createEl("canvas");
		if (canvas) {
			// A canvas that a worker draws can only be copied, not encoded.
			out.width = canvas.width;
			out.height = canvas.height;
			out.getContext("2d")?.drawImage(canvas, 0, 0);
			dataURL = out.toDataURL("image/png");
		} else if (img && img.complete && img.naturalWidth > 0) {
			out.width = img.naturalWidth;
			out.height = img.naturalHeight;
			out.getContext("2d")?.drawImage(img, 0, 0);
			dataURL = out.toDataURL("image/png");
		}

		if (dataURL) snapshotCache.set(file.path, { mtime: file.stat.mtime, size: file.stat.size, dataURL });
		return dataURL;
	} catch (error) {
		console.error(`[Excalidraw PureRef] snapshot failed for ${file.path}.`, error);
		return null;
	} finally {
		embed?.unload?.();
		container.remove();
	}
}

