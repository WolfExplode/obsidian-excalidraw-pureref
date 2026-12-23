import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isEditableTarget } from "../src/editable-target";

/** Minimal stand-in for the HTMLElement shape isEditableTarget actually reads. */
function el(tagName: string, isContentEditable = false): EventTarget {
	return { tagName, isContentEditable } as unknown as EventTarget;
}

describe("isEditableTarget", () => {
	it("treats null as not editable", () => {
		assert.equal(isEditableTarget(null), false);
	});

	it("treats a target with no tagName as not editable", () => {
		assert.equal(isEditableTarget({} as EventTarget), false);
	});

	it("treats INPUT and TEXTAREA as editable", () => {
		assert.equal(isEditableTarget(el("INPUT")), true);
		assert.equal(isEditableTarget(el("TEXTAREA")), true);
	});

	it("treats a plain DIV as not editable", () => {
		assert.equal(isEditableTarget(el("DIV")), false);
	});

	it("treats contenteditable as editable regardless of tag", () => {
		assert.equal(isEditableTarget(el("DIV", true)), true);
	});

	it("is case-sensitive on tagName, matching real DOM uppercase tag names", () => {
		assert.equal(isEditableTarget(el("input")), false);
	});
});
