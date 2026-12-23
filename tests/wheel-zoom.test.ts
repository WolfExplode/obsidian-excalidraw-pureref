import assert from "node:assert/strict";
import { test } from "node:test";
import { isZoomWheel, NOTCH_FACTOR, wheelZoomFactor, zoomCameraAt } from "../src/wheel-zoom-math";

const limits = { min: 0.01, max: 30 };
const near = (actual: number, expected: number) =>
	assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("a notch is the same ratio at every zoom", () => {
	for (const zoom of [0.05, 0.1, 1, 2, 10]) {
		const next = zoomCameraAt({ scrollX: 0, scrollY: 0, zoom }, wheelZoomFactor(-100), 0, 0, limits);
		near(next.zoom / zoom, NOTCH_FACTOR);
	}
});

test("zooming in and back out returns to the same camera", () => {
	const start = { scrollX: -120, scrollY: 45, zoom: 0.37 };
	for (const delta of [3, 53, 100, 240]) {
		const there = zoomCameraAt(start, wheelZoomFactor(-delta), 300, 200, limits);
		const back = zoomCameraAt(there, wheelZoomFactor(delta), 300, 200, limits);
		near(back.zoom, start.zoom);
		near(back.scrollX, start.scrollX);
		near(back.scrollY, start.scrollY);
	}
});

test("larger deltas never zoom less, and count as several notches", () => {
	let last = 1;
	for (let delta = 1; delta <= 400; delta++) {
		const factor = wheelZoomFactor(-delta);
		assert.ok(factor >= last);
		last = factor;
	}
	near(wheelZoomFactor(-300), NOTCH_FACTOR ** 3);
	near(wheelZoomFactor(-2), Math.exp(0.02));
});

test("the point under the cursor stays put, also at a limit", () => {
	const start = { scrollX: 10, scrollY: -20, zoom: 25 };
	const next = zoomCameraAt(start, wheelZoomFactor(-500), 640, 360, limits);
	assert.equal(next.zoom, limits.max);
	near(640 / next.zoom - next.scrollX, 640 / start.zoom - start.scrollX);
	near(360 / next.zoom - next.scrollY, 360 / start.zoom - start.scrollY);
	assert.deepEqual(zoomCameraAt(next, 2, 640, 360, limits), next);
});

test("the wheel zooms when Excalidraw's preferences say so", () => {
	const plain = { deltaY: 100, deltaMode: 0, buttons: 0, ctrlKey: false, metaKey: false, shiftKey: false };
	const ctrl = { ...plain, ctrlKey: true };
	assert.equal(isZoomWheel(ctrl, {}), true);
	assert.equal(isZoomWheel(plain, { inputDevice: "auto" }), false);
	assert.equal(isZoomWheel(plain, { inputDevice: "mouse" }), true);
	assert.equal(isZoomWheel(plain, { allowWheelZoom: true }), true);
	assert.equal(isZoomWheel(ctrl, { allowWheelZoom: true }), false);
	assert.equal(isZoomWheel({ ...ctrl, shiftKey: true }, {}), false);
	assert.equal(isZoomWheel({ ...ctrl, buttons: 4 }, {}), false);
	assert.equal(isZoomWheel({ ...ctrl, deltaY: 0 }, {}), false);
});
