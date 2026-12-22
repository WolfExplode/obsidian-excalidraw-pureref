import assert from "node:assert/strict";
import { test } from "node:test";
import { planGifPlayback, stillCandidates, stillSide, type VisibleGif } from "../src/gif-budget";

const gif = (id: string, nativePixels: number, shownPixels: number, pinned = false): VisibleGif =>
	({ id, nativePixels, shownPixels, pinned });

test("every GIF plays while the visible set fits the budget", () => {
	assert.deepEqual([...planGifPlayback([gif("a", 40, 1), gif("b", 60, 2)], 100)].sort(), ["a", "b"]);
});

test("over budget, the largest on screen play and no smaller GIF overtakes a still one", () => {
	const playing = planGifPlayback([gif("small", 10, 1), gif("large", 50, 9), gif("middle", 80, 5)], 100);
	assert.deepEqual([...playing], ["large"]);
});

test("a lone oversized GIF still plays", () => {
	assert.deepEqual([...planGifPlayback([gif("huge", 500, 5), gif("other", 10, 1)], 100)], ["huge"]);
});

test("a pinned GIF plays first and spends the budget", () => {
	assert.deepEqual([...planGifPlayback([gif("big", 60, 9), gif("picked", 90, 1, true)], 100)], ["picked"]);
});

test("still candidates span the GIF without repeating frames", () => {
	assert.deepEqual(stillCandidates(1), [0]);
	assert.deepEqual(stillCandidates(3), [0, 1, 2]);
	assert.deepEqual(stillCandidates(80), [0, 10, 20, 30, 40, 50, 60, 70]);
	assert.deepEqual(stillCandidates(0), []);
});

test("stills cover the shown size without exceeding the source", () => {
	assert.equal(stillSide(50, 512), 128);
	assert.equal(stillSide(129, 512), 320);
	assert.equal(stillSide(400, 512), 512);
	assert.equal(stillSide(2000, 1500), 1500);
	assert.equal(stillSide(50, 64), 64);
});
