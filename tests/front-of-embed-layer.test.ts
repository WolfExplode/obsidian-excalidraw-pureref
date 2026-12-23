import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { frontLayerClipPath } from "../src/front-of-embed-layer";

describe("frontLayerClipPath", () => {
	it("emits one closed subpath per rect, relative to the layer origin", () => {
		const d = frontLayerClipPath([{ id: "e", minX: 100, minY: 200, maxX: 300, maxY: 500 }], 100, 200);
		assert.equal(d, "M0 0H200V300H0Z");
	});

	it("keeps subpaths separate so the region is their union", () => {
		const d = frontLayerClipPath(
			[
				{ id: "a", minX: 0, minY: 0, maxX: 10, maxY: 10 },
				{ id: "b", minX: 20, minY: 20, maxX: 30, maxY: 30 },
			],
			0,
			0,
		);
		assert.equal(d, "M0 0H10V10H0ZM20 20H30V30H20Z");
	});

	it("rounds to two decimals rather than shipping full float precision", () => {
		const d = frontLayerClipPath([{ id: "a", minX: 0.123456, minY: 0, maxX: 1, maxY: 1 }], 0, 0);
		assert.equal(d, "M0.12 0H1V1H0.12Z");
	});
});
