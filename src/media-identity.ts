import type { App, TFile } from "obsidian";

/** An embed as this module needs it; only `embeddable` elements are considered. */
export interface EmbeddedMedia {
	id: string;
	type: string;
	link?: string | null;
}

/** Two notes with equal text are still two notes, so these match by path only. */
const DOCUMENT_EXTENSIONS = new Set(["md", "canvas", "base"]);

/** Comparing contents loads the whole file, so larger files match by path only. */
const MAX_COMPARED_BYTES = 512 * 1024 * 1024;

/**
 * An embeddable's `link`, normalized so the same target compares equal
 * regardless of how it's written: `[[note.mp4]]` and `note.mp4` are the same
 * vault file, and a `|alias` suffix doesn't change what's embedded. Unlike
 * board-render.ts's `localLinkpath`, this keeps `http(s)://` links -- two
 * embeds of the same web video are duplicates too -- and the `#` part, since
 * two pages of one PDF are not.
 */
export function normalizedLink(link: string | null | undefined): string | null {
	if (!link) return null;
	let s = link.trim();
	const wiki = s.match(/^\[\[([^\]]+)\]\]$/);
	if (wiki) s = wiki[1];
	s = s.split("|")[0].trim();
	return s || null;
}

async function contentHash(app: App, file: TFile): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", await app.vault.readBinary(file));
	return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * What each embed shows, by element id: equal values mean duplicate media.
 * A vault file saved under two names is recognized by its contents, which are
 * read only for files that share an exact byte size with another one here.
 */
export async function embeddedMediaKeys(
	app: App, boardPath: string, elements: readonly EmbeddedMedia[],
): Promise<Map<string, string>> {
	const keys = new Map<string, string>();
	const embeds: Array<{ id: string; file: TFile; subpath: string }> = [];
	const bySize = new Map<number, Map<string, TFile>>();
	for (const { id, type, link: raw } of elements) {
		const link = type === "embeddable" ? normalizedLink(raw) : null;
		if (!link) continue;
		const hash = link.indexOf("#");
		const path = hash < 0 ? link : link.slice(0, hash);
		const file = /^[a-z][a-z\d+.-]*:\/\//i.test(link) ? null : app.metadataCache.getFirstLinkpathDest(path, boardPath);
		if (!file) { keys.set(id, `link:${link}`); continue; }
		embeds.push({ id, file, subpath: hash < 0 ? "" : link.slice(hash) });
		if (DOCUMENT_EXTENSIONS.has(file.extension.toLowerCase()) || file.stat.size > MAX_COMPARED_BYTES) continue;
		const sameSize = bySize.get(file.stat.size) ?? new Map<string, TFile>();
		bySize.set(file.stat.size, sameSize.set(file.path, file));
	}

	const contents = new Map<string, string>();
	for (const files of bySize.values()) {
		if (files.size < 2) continue;
		// One at a time: these can be large videos.
		for (const file of files.values()) {
			try {
				contents.set(file.path, `content:${await contentHash(app, file)}`);
			} catch (error) {
				console.warn("[Excalidraw PureRef] could not compare media contents; matching by path.", file.path, error);
			}
		}
	}
	for (const { id, file, subpath } of embeds) keys.set(id, `${contents.get(file.path) ?? `file:${file.path}`}${subpath}`);
	return keys;
}
