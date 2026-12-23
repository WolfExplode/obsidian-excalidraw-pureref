/** Geometry of the Board layer (src/board-layer.ts). Free of DOM and Obsidian imports. */

/** Side of one page of small pictures, in pixels. */
export const PAGE_SIDE = 2048;
/** Floats per drawn picture: box, texture box, then angle, page, opacity, kind, then corner radius. */
export const FLOATS = 13;
/** Where the shader finds a picture's pixels. */
export const Kind = { image: 0, embed: 1, medium: 2, detail: 3, empty: 4 } as const;
/** Longest side of an embed's still, and of images shown at about that size. */
export const MEDIUM_CELL = 128;

export interface LayerElement {
	id: string; type: string; x: number; y: number; width: number; height: number;
	angle?: number; opacity?: number; version?: number; link?: string | null; fileId?: string | null; frameId?: string | null;
	scale?: readonly [number, number];
	roundness?: { type: number; value?: number } | null;
	crop?: { x: number; y: number; width: number; height: number; naturalWidth: number; naturalHeight: number } | null;
	customData?: { pdfPageViewProps?: unknown; invertBitmapInDarkmode?: unknown } | null;
}

/** Pixels in a texture: `x` and `y` are its corner, `side` the texture's own size. */
export interface Pixels { x: number; y: number; width: number; height: number; sideX: number; sideY: number }

/** What the layer draws like Excalidraw does. The rest stays on Excalidraw's canvas, above it. */
export function canDrawImage(element: LayerElement): boolean {
	return element.type === "image" && !!element.fileId && !element.frameId &&
		!element.customData?.pdfPageViewProps && !element.customData?.invertBitmapInDarkmode;
}

/** The place of picture `index` on pages of square cells with a free pixel around each. */
export function cellOf(index: number, cell: number): { page: number; x: number; y: number } {
	const columns = Math.floor(PAGE_SIDE / (cell + 2)), perPage = columns * columns;
	const onPage = index % perPage;
	return { page: Math.floor(index / perPage), x: (onPage % columns) * (cell + 2) + 1, y: Math.floor(onPage / columns) * (cell + 2) + 1 };
}
export function pagesFor(count: number, cell: number): number {
	return count ? cellOf(count - 1, cell).page + 1 : 0;
}

/** Excalidraw's corner radius: a share of the shorter side, or a fixed one. */
export function cornerRadius({ width, height, roundness }: LayerElement): number {
	if (!roundness) return 0;
	const side = Math.min(width, height), share = side * 0.25;
	if (roundness.type !== 3) return share;
	const fixed = roundness.value ?? 32;
	return side <= fixed / 0.25 ? share : fixed;
}

/** Writes one picture at `offset`. A flip swaps the texture box's edges. */
export function writeInstance(out: Float32Array, offset: number, element: LayerElement, kind: number, page: number, pixels: Pixels | null): void {
	const { x, y, width, height, crop, scale } = element;
	let u1 = 0, v1 = 0, u2 = 0, v2 = 0;
	if (pixels) {
		const left = crop ? crop.x / crop.naturalWidth : 0, top = crop ? crop.y / crop.naturalHeight : 0;
		const right = crop ? left + crop.width / crop.naturalWidth : 1, bottom = crop ? top + crop.height / crop.naturalHeight : 1;
		u1 = (pixels.x + left * pixels.width) / pixels.sideX; u2 = (pixels.x + right * pixels.width) / pixels.sideX;
		v1 = (pixels.y + top * pixels.height) / pixels.sideY; v2 = (pixels.y + bottom * pixels.height) / pixels.sideY;
		if (kind !== Kind.embed && (scale?.[0] ?? 1) < 0) [u1, u2] = [u2, u1];
		if (kind !== Kind.embed && (scale?.[1] ?? 1) < 0) [v1, v2] = [v2, v1];
	}
	out[offset] = x; out[offset + 1] = y; out[offset + 2] = width; out[offset + 3] = height;
	out[offset + 4] = u1; out[offset + 5] = v1; out[offset + 6] = u2; out[offset + 7] = v2;
	out[offset + 8] = element.angle ?? 0; out[offset + 9] = page; out[offset + 10] = (element.opacity ?? 100) / 100; out[offset + 11] = kind;
	out[offset + 12] = cornerRadius(element);
}

/** Screen pixels the whole picture would cover, cropped parts included. */
export function pixelsNeeded({ width, height, crop }: LayerElement, scale: number): { width: number; height: number } {
	return { width: width * scale * (crop ? crop.naturalWidth / crop.width : 1), height: height * scale * (crop ? crop.naturalHeight / crop.height : 1) };
}

export type Box = readonly [x1: number, y1: number, x2: number, y2: number];
/** Something drawn, listed from the bottom of the z-order up. */
export interface Ordered {
	id: string;
	box: Box;
	/** The layer can draw it, and `solid` if nothing below shows through. The rest is Excalidraw's. */
	role: "solid" | "clear" | "native";
	/** Only an outline, like a frame: what is well inside does not touch it. */
	hollow?: boolean;
}
/** Where things go so that the z-order holds, with the layer between two of Excalidraw's canvases. */
export interface Order {
	/** Excalidraw's, but drawn under the layer. */
	below: Set<string>;
	/** Drawn by the layer, with an opening above it in Excalidraw's canvas. */
	cut: Set<string>;
	/** Better drawn by Excalidraw. */
	promoted: Set<string>;
}

/** Packed Boards have images that share an edge, give or take a rounding error. */
const TOUCHING = 0.5;
const OUTLINE = 4;
/** Cells an item may span before it is listed apart. */
const LARGE = 64;

/** Finds overlaps without comparing everything with everything. */
class Overlaps {
	private cells = new Map<number, Ordered[]>();
	private large: Ordered[] = [];
	constructor(private side: number) {}
	private visit(box: Box, visit: (cell: number) => boolean): boolean {
		const at = (value: number) => Math.floor(value / this.side);
		for (let x = at(box[0]); x <= at(box[2]); x++) for (let y = at(box[1]); y <= at(box[3]); y++) if (visit(x * 0x4000000 + y)) return true;
		return false;
	}
	private isLarge([x1, y1, x2, y2]: Box): boolean { return ((x2 - x1) / this.side + 1) * ((y2 - y1) / this.side + 1) > LARGE; }
	add(item: Ordered): void {
		if (this.isLarge(item.box)) { this.large.push(item); return; }
		this.visit(item.box, cell => {
			const items = this.cells.get(cell);
			if (items) items.push(item); else this.cells.set(cell, [item]);
			return false;
		});
	}
	has(item: Ordered): boolean {
		const isHit = (other: Ordered) => overlap(item, other);
		if (this.large.some(isHit)) return true;
		if (!this.isLarge(item.box)) return this.visit(item.box, cell => !!this.cells.get(cell)?.some(isHit));
		for (const items of this.cells.values()) if (items.some(isHit)) return true;
		return false;
	}
}
function overlap(a: Ordered, b: Ordered): boolean {
	const [ax1, ay1, ax2, ay2] = a.box, [bx1, by1, bx2, by2] = b.box;
	if (ax1 + TOUCHING >= bx2 || bx1 + TOUCHING >= ax2 || ay1 + TOUCHING >= by2 || by1 + TOUCHING >= ay2) return false;
	const isInside = ([x1, y1, x2, y2]: Box, [ox1, oy1, ox2, oy2]: Box) => x1 > ox1 + OUTLINE && y1 > oy1 + OUTLINE && x2 < ox2 - OUTLINE && y2 < oy2 - OUTLINE;
	return !(a.hollow && isInside(b.box, a.box)) && !(b.hollow && isInside(a.box, b.box));
}

/**
 * Excalidraw's things go above the layer, or below it where a picture covers them.
 * One that is over one picture and under another can do neither, so there the upper
 * picture gives way: Excalidraw's canvas opens above it, or draws it if it is see-through.
 */
export function planOrder(items: readonly Ordered[]): Order {
	const order: Order = { below: new Set(), cut: new Set(), promoted: new Set() };
	if (!items.some(({ role }) => role === "native")) return order;
	let sum = 0;
	for (const { box } of items) sum += Math.max(box[2] - box[0], box[3] - box[1]);
	const side = Math.max(1, sum / items.length);
	const pictures = new Overlaps(side), fixed = new Overlaps(side), movable = new Set<Ordered>();
	for (const item of items) {
		if (item.role === "native") {
			if (pictures.has(item) || fixed.has(item)) fixed.add(item); else movable.add(item);
		} else if (!fixed.has(item)) pictures.add(item);
		else if (item.role === "solid") { order.cut.add(item.id); pictures.add(item); }
		else { order.promoted.add(item.id); fixed.add(item); }
	}
	// Above is the default, so that the canvas below is only there when needed.
	const covering = new Overlaps(side);
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item.role === "native") {
			if (!movable.has(item) || !covering.has(item)) continue;
			order.below.add(item.id);
		} else if (order.promoted.has(item.id)) continue;
		covering.add(item);
	}
	return order;
}
