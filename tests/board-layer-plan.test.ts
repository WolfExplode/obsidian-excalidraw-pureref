import assert from "node:assert/strict";
import { test } from "node:test";
import { canDrawImage, cellOf, cornerRadius, FLOATS, Kind, PAGE_SIDE, pagesFor, pixelsNeeded, planOrder, writeInstance, type LayerElement, type Ordered } from "../src/board-layer-plan";
import { WorkerImageCache } from "../src/image-worker-cache";

const image = (extra: Partial<LayerElement> = {}): LayerElement => ({ id: "a", type: "image", fileId: "f", x: 10, y: 20, width: 100, height: 50, ...extra });
const pixels = { x: 0, y: 0, width: 100, height: 50, sideX: 100, sideY: 50 };
const uv = (element: LayerElement, kind: number = Kind.image) => {
	const out = new Float32Array(FLOATS * 2);
	writeInstance(out, FLOATS, element, kind, 3, pixels);
	assert.equal(out[0], 0);
	return [...out.slice(FLOATS + 4, FLOATS + 8)].map(value => Math.round(value * 100) / 100);
};

test("cells do not overlap and stay on their page", () => {
	for (const cell of [32, 64, 128]) {
		const perPage = Math.floor(PAGE_SIDE / (cell + 2)) ** 2;
		const seen = new Set<string>();
		for (let i = 0; i < perPage + 5; i++) {
			const { page, x, y } = cellOf(i, cell);
			assert.ok(x >= 1 && y >= 1 && x + cell < PAGE_SIDE && y + cell < PAGE_SIDE);
			seen.add(`${page}|${x}|${y}`);
		}
		assert.equal(seen.size, perPage + 5);
		assert.equal(pagesFor(perPage, cell), 1);
		assert.equal(pagesFor(perPage + 1, cell), 2);
	}
	assert.equal(pagesFor(0, 32), 0);
});

test("texture boxes follow crop and flip, and an embed's still has its flip already", () => {
	assert.deepEqual(uv(image()), [0, 0, 1, 1]);
	assert.deepEqual(uv(image({ scale: [-1, 1] })), [1, 0, 0, 1]);
	assert.deepEqual(uv(image({ scale: [-1, 1] }), Kind.embed), [0, 0, 1, 1]);
	const crop = { x: 100, y: 50, width: 200, height: 100, naturalWidth: 400, naturalHeight: 200 };
	assert.deepEqual(uv(image({ crop })), [0.25, 0.25, 0.75, 0.75]);
	assert.deepEqual(pixelsNeeded(image({ crop }), 2), { width: 400, height: 200 });
});

test("leaves to Excalidraw what it draws in a special way", () => {
	assert.ok(canDrawImage(image()));
	assert.ok(!canDrawImage(image({ frameId: "frame" })));
	assert.ok(!canDrawImage(image({ customData: { invertBitmapInDarkmode: true } })));
	assert.ok(!canDrawImage(image({ type: "rectangle" })));
});

test("corner radius matches Excalidraw's", () => {
	assert.equal(cornerRadius(image()), 0);
	assert.equal(cornerRadius(image({ roundness: { type: 2 } })), 12.5);
	assert.equal(cornerRadius(image({ roundness: { type: 3 } })), 12.5);
	assert.equal(cornerRadius(image({ width: 1000, height: 800, roundness: { type: 3 } })), 32);
});

test("makes no previews for images that a saved sheet covers", async () => {
	const png = "data:image/png;base64,iVBORw0KGgo";
	const asked: string[] = [];
	const cache = new WorkerImageCache(1e6, request => {
		asked.push(request.fileId);
		return Promise.resolve({ width: 8, height: 8, close() {} });
	}, () => {}, assert.ifError);
	cache.setBoard(new Map([["saved", png], ["new", png]]), 2, id => id === "saved");
	assert.equal(cache.previewsSettled(), false);
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(asked, ["new"]);
	assert.equal(cache.previewsSettled(), true);
	assert.ok(cache.preview("new"));
	assert.equal(cache.preview("saved"), undefined);
});

/** What shows at a point, from the top down to the first thing nothing shows through. */
function visibleAt(items: readonly Ordered[], x: number, y: number): string[] {
	const out: string[] = [];
	for (const item of [...items].reverse()) {
		if (x < item.box[0] || x > item.box[2] || y < item.box[1] || y > item.box[3]) continue;
		out.push(item.id);
		if (item.role === "solid") break;
	}
	return out;
}
/** The same for the three planes together. */
function composedAt(items: readonly Ordered[], x: number, y: number): string[] {
	const { below, cut, promoted } = planOrder(items);
	const covers = ({ box }: Ordered) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
	const isLayer = (item: Ordered) => item.role !== "native" && !promoted.has(item.id);
	let above: Ordered[] = [];
	for (const item of items) {
		if (!covers(item)) continue;
		if (isLayer(item)) { if (cut.has(item.id)) above = []; } else if (!below.has(item.id)) above.push(item);
	}
	return visibleAt([...items.filter(item => below.has(item.id)), ...items.filter(isLayer), ...above], x, y);
}

test("keeps the z-order at every point of random scenes", () => {
	let seed = 7;
	const random = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
	let usedAll = 0;
	for (let scene = 0; scene < 400; scene++) {
		const items: Ordered[] = Array.from({ length: 3 + random(14) }, (_, i) => {
			const x = random(12) * 10, y = random(12) * 10;
			return { id: String(i), role: (["solid", "clear", "native"] as const)[random(3)],
				box: [x, y, x + 10 + random(random(5) ? 5 : 100) * 10, y + 10 + random(5) * 10] as const };
		});
		const { below, cut, promoted } = planOrder(items);
		if (below.size && cut.size && promoted.size) usedAll++;
		for (let x = 5; x < 200; x += 10) for (let y = 5; y < 180; y += 10) assert.deepEqual(composedAt(items, x, y), visibleAt(items, x, y));
	}
	assert.ok(usedAll > 20);
});

test("moves nothing that is not in the way", () => {
	const at = (id: string, role: Ordered["role"], x1: number, y1: number, x2: number, y2: number, hollow = false): Ordered => ({ id, role, box: [x1, y1, x2, y2], hollow });
	const sets = (items: Ordered[]) => { const { below, cut, promoted } = planOrder(items); return [[...below], [...cut], [...promoted]]; };
	// A background, a picture on it, and an arrow over that.
	assert.deepEqual(sets([at("back", "native", 0, 0, 100, 100), at("a", "clear", 10, 10, 50, 50), at("arrow", "native", 20, 20, 90, 30)]), [["back"], [], []]);
	// Neighbours in a packed grid share an edge.
	assert.deepEqual(sets([at("a", "solid", 0, 0, 10, 10), at("gif", "native", 10, 0, 20, 10), at("b", "solid", 19.9999, 0, 30, 10)]), [[], [], []]);
	// A frame around pictures is only an outline.
	assert.deepEqual(sets([at("a", "clear", 10, 10, 20, 20), at("frame", "native", 0, 0, 100, 100, true), at("b", "clear", 30, 30, 40, 40)]), [[], [], []]);
	assert.deepEqual(sets([at("low", "solid", 0, 0, 10, 10), at("shape", "native", 5, 5, 25, 25), at("photo", "solid", 20, 20, 40, 40), at("logo", "clear", 15, 15, 30, 18)]), [[], ["photo"], ["logo"]]);
});
