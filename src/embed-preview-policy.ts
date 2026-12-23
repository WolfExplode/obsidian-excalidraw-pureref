/** When a still may stand in for a live embed, and where its picture goes. Free of DOM and Obsidian imports. */

/** Longest side on screen, in CSS pixels, up to which an embed is drawn as a still. */
export const TINY_EMBED_SIDE = 64;
/** The same on a Board drawn by the Board layer, where moving stills costs nothing. */
export const LAYER_EMBED_SIDE = 160;
/** Longest side of a still: sharp at that size on displays scaled up to 200%. */
export const PREVIEW_SIDE = 128;

export interface Size { width: number; height: number }
export interface Box extends Size { left: number; top: number }

export function isTinyEmbed({ width, height }: Size, zoom: number, side = TINY_EMBED_SIDE): boolean {
	return Math.max(width, height) * zoom <= side;
}

/** The still's own size, in the shape of the embed. */
export function previewSize({ width, height }: Size): Size {
	const scale = PREVIEW_SIDE / Math.max(width, height);
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Where to draw the media on the still, from both boxes as laid out on screen.
 * `cover` matches `object-fit: cover`; its overflow has to be clipped to `clip`.
 */
export function placeMedia(embed: Box, media: Box, natural: Size, cover: boolean, still: Size): { clip: Box; draw: Box } {
	const sx = still.width / embed.width, sy = still.height / embed.height;
	const clip: Box = { left: (media.left - embed.left) * sx, top: (media.top - embed.top) * sy,
		width: media.width * sx, height: media.height * sy };
	if (!cover) return { clip, draw: clip };
	const scale = Math.max(clip.width / natural.width, clip.height / natural.height);
	const width = natural.width * scale, height = natural.height * scale;
	return { clip, draw: { left: clip.left + (clip.width - width) / 2, top: clip.top + (clip.height - height) / 2, width, height } };
}
