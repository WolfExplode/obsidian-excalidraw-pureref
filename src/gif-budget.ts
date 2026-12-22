/** Which GIFs may animate at once. Free of Obsidian and DOM imports so the rule is testable. */

export interface VisibleGif {
	id: string;
	/** Pixels Chromium decodes per frame: the file's own size, however small it is shown. */
	nativePixels: number;
	/** Pixels the GIF covers on screen. */
	shownPixels: number;
	/** Selected, hovered, or under the GIF controls: always plays. */
	pinned: boolean;
}

/**
 * Total native pixels that may animate at once. Chromium decodes every visible
 * GIF at full size: 178 GIFs totalling 40 MP kept 3.3 cores busy (2026-12-20).
 */
export const GIF_PLAYBACK_BUDGET = 4_000_000;

/**
 * The largest GIFs on screen play until the budget is spent. Stopping at the
 * first that does not fit, rather than skipping it, keeps the rule predictable:
 * no GIF is still while a smaller one plays. The largest always plays, so a
 * single oversized GIF never freezes.
 */
export function planGifPlayback(gifs: readonly VisibleGif[], budget = GIF_PLAYBACK_BUDGET): Set<string> {
	const playing = new Set<string>();
	let used = 0;
	for (const gif of gifs) {
		if (!gif.pinned) continue;
		playing.add(gif.id);
		used += gif.nativePixels;
	}
	const rest = gifs.filter(gif => !gif.pinned).sort((a, b) => b.shownPixels - a.shownPixels);
	for (const gif of rest) {
		if (playing.size > 0 && used + gif.nativePixels > budget) break;
		playing.add(gif.id);
		used += gif.nativePixels;
	}
	return playing;
}

/** Evenly spaced frames to consider when a GIF's first frame is empty. */
export function stillCandidates(frameCount: number, limit = 8): number[] {
	const count = Math.min(frameCount, limit);
	return Array.from({ length: count }, (_, i) => Math.floor((i * frameCount) / count));
}

/** Still-frame size: the smallest tier covering the shown size, never above the source. */
export function stillSide(shownSide: number, nativeSide: number): number {
	const tier = [128, 320, 768].find(side => side >= shownSide) ?? nativeSide;
	return Math.max(1, Math.min(tier, nativeSide));
}
