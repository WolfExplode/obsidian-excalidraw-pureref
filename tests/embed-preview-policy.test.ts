import assert from "node:assert/strict";
import { test } from "node:test";
import { isTinyEmbed, placeMedia, previewSize } from "../src/embed-preview-policy";

test("an embed is tiny by its longest side on screen", () => {
	assert.equal(isTinyEmbed({ width: 640, height: 10 }, 0.1), true);
	assert.equal(isTinyEmbed({ width: 10, height: 641 }, 0.1), false);
});

test("a still has the embed's shape", () => {
	assert.deepEqual(previewSize({ width: 1000, height: 500 }), { width: 128, height: 64 });
	assert.deepEqual(previewSize({ width: 5000, height: 1 }), { width: 128, height: 1 });
});

test("media lands where the page shows it, whatever the zoom", () => {
	const still = { width: 128, height: 64 };
	const embed = { left: 100, top: 50, width: 20, height: 10 };
	const lower = { left: 100, top: 55, width: 20, height: 5 };
	const expected = { left: 0, top: 32, width: 128, height: 32 };
	assert.deepEqual(placeMedia(embed, lower, { width: 9, height: 9 }, false, still), { clip: expected, draw: expected });
	// cover: a square picture in a 2:1 box is cut at top and bottom
	assert.deepEqual(placeMedia(embed, embed, { width: 10, height: 10 }, true, still),
		{ clip: { left: 0, top: 0, width: 128, height: 64 }, draw: { left: 0, top: -32, width: 128, height: 128 } });
});
