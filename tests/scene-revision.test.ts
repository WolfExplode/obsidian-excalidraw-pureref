import { test } from "node:test";
import assert from "node:assert/strict";
import { SceneRevision } from "../src/scene-revision";

test("only scene edits count as changes", () => {
	const revision = new SceneRevision();
	const elements = [{ version: 3 }, { version: 5 }];
	assert.equal(revision.changed(elements), true, "first look");
	assert.equal(revision.changed(elements), false, "camera move");
	elements[1].version++;
	assert.equal(revision.changed(elements), true, "edit in place");
	assert.equal(revision.changed(elements), false);
	elements.push({ version: 0 });
	assert.equal(revision.changed(elements), true, "insert in place");
	assert.equal(revision.changed([...elements]), true, "replaced array, as undo does");
});
