/**
 * The region Front-of-embed rendering may paint in, kept free of
 * Obsidian/Excalidraw imports so it can be unit-tested.
 */

import type { Rect } from "./pack-elements";

/** Two decimals is well under a scene unit. */
function round(value: number): number {
	return Math.round(value * 100) / 100;
}

/**
 * The clip region for the front layer, as SVG path data in the layer's own local
 * coordinates (scene coordinates minus the layer's origin).
 *
 * The layer is clipped to the embeddables because it is a *second* copy of
 * elements the Board already drew. Left unclipped, every candidate would
 * be painted twice: invisible for an opaque element, but a semi-transparent one
 * would composite against itself, and a candidate would cover any later element
 * that overlaps it away from the embeddable. Clipped, each copy owns a disjoint
 * region -- the front one over the embeddable, the base one everywhere else.
 *
 * Rectangles are the same rotation-aware AABBs `planFrontOfEmbedCandidates` used
 * to decide the element was in front of the embeddable in the first place, so
 * the clip can never be tighter than the test that admitted the candidate.
 */
export function frontLayerClipPath(rects: readonly Rect[], originX: number, originY: number): string {
	return rects
		.map((rect) => {
			const x0 = round(rect.minX - originX);
			const y0 = round(rect.minY - originY);
			const x1 = round(rect.maxX - originX);
			const y1 = round(rect.maxY - originY);
			return `M${x0} ${y0}H${x1}V${y1}H${x0}Z`;
		})
		.join("");
}
