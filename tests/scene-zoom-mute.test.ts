import assert from "node:assert/strict";
import { test } from "node:test";
import { muteSceneZoom } from "../src/scene-zoom-mute";

class Style {
	values = new Map<string, string | null>();
	setProperty(name: string, value: string | null): void { this.values.set(name, value); }
}

test("only --scene-zoom is dropped, only on the muted element, until undone", () => {
	const gif = new Style(), note = new Style();
	const undo = muteSceneZoom(gif);
	for (const style of [gif, note]) {
		style.setProperty("--scene-zoom", "0.5");
		style.setProperty("--embeddable-width", "10px");
	}
	assert.deepEqual([...gif.values.keys()], ["--embeddable-width"]);
	assert.deepEqual([...note.values.keys()], ["--scene-zoom", "--embeddable-width"]);
	undo();
	assert.equal(Object.prototype.hasOwnProperty.call(gif, "setProperty"), false);
	gif.setProperty("--scene-zoom", "0.7");
	assert.equal(gif.values.get("--scene-zoom"), "0.7");
});

test("undo leaves a later wrapper in place", () => {
	const style = new Style();
	const undo = muteSceneZoom(style);
	const later = () => {};
	style.setProperty = later;
	undo();
	assert.equal(style.setProperty, later);
});
