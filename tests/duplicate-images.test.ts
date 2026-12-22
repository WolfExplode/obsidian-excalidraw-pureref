import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectedMediaWithDuplicates, selectedDuplicateMediaIdsToDelete, type DuplicateMediaCandidate } from "../src/duplicate-images";

const cropKey = "crop";
const keys = new Map([["gif", "G"], ["gif2", "G"], ["video", "V"]]);
const embed = (id: string): DuplicateMediaCandidate => ({ id, type: "embeddable" });
const image = (id: string, fileId?: string): DuplicateMediaCandidate => ({ id, type: "image", fileId });
const filter = (elements: DuplicateMediaCandidate[], selected = elements.map(element => element.id), crops = true) =>
	selectedMediaWithDuplicates(elements, Object.fromEntries(selected.map(id => [id, true])), cropKey, crops, keys);

describe("Select media with duplicates", () => {
	it("keeps all copies from every repeated source and removes unique images", () => {
		assert.deepEqual(filter([image("a", "A"), image("b", "B"), image("a2", "A"), image("c", "C"),
			image("b2", "B"), image("a3", "A")]), ["a", "b", "a2", "b2", "a3"]);
	});
	it("matches embeds by what they show, and never against images", () => {
		assert.deepEqual(filter([embed("gif"), image("a", "G"), embed("video"), embed("gif2"), embed("unlinked"), embed("unlinked2")]), ["gif", "gif2"]);
	});
	it("counts duplicates only inside the selection", () => {
		assert.deepEqual(filter([image("a", "A"), image("a2", "A"), image("b", "B")], ["a", "b"]), []);
	});
	it("clears all-unique selections and leaves all-duplicate selections intact", () => {
		assert.deepEqual(filter([image("a", "A"), image("b", "B")]), []);
		assert.deepEqual(filter([image("a", "A"), image("a2", "A")]), ["a", "a2"]);
	});
	it("ignores deleted images, missing file identities, and other element types", () => {
		assert.deepEqual(filter([image("a", "A"), { ...image("deleted", "A"), isDeleted: true },
			image("unknown"), image("unknown2"), { ...image("shape", "A"), type: "rectangle" }]), []);
	});
	it("treats native and custom crops as copies of their source", () => {
		assert.deepEqual(filter([image("original", "A"), { ...image("native", "A"), crop: { width: 5, height: 10 } },
			{ ...image("custom", "generated"), customData: { [cropKey]: { sourceFileId: "A" } } }]), ["original", "native", "custom"]);
	});
	it("respects the shared crop policy when crops should be distinct", () => {
		assert.deepEqual(filter([image("original", "A"), { ...image("native", "A"), crop: { width: 5, height: 10 } },
			{ ...image("custom", "generated"), customData: { [cropKey]: { sourceFileId: "A" } } }], undefined, false), []);
	});
});

describe("Delete duplicate media", () => {
	const remove = (elements: DuplicateMediaCandidate[], selected = elements.map(element => element.id), crops = true) =>
		selectedDuplicateMediaIdsToDelete(elements, Object.fromEntries(selected.map(id => [id, true])), cropKey, crops, keys);

	it("keeps one image per repeated source and preserves unique images", () => {
		assert.deepEqual(remove([image("a", "A"), image("b", "B"), image("a2", "A"), image("unique", "C"),
			image("b2", "B"), image("a3", "A")]), ["a2", "b2", "a3"]);
	});
	it("keeps the first selected copy in Board order, regardless of selection key order", () => {
		assert.deepEqual(remove([image("a", "A"), image("a2", "A"), image("a3", "A")], ["a3", "a2", "a"]), ["a2", "a3"]);
	});
	it("does not count or remove copies outside the selection", () => {
		assert.deepEqual(remove([image("outside", "A"), image("keep", "A"), image("remove", "A")], ["keep", "remove"]), ["remove"]);
		assert.deepEqual(remove([image("outside", "A"), image("keep", "A")], ["keep"]), []);
	});
	it("ignores deleted copies, missing identities, other types, and false selection entries", () => {
		const elements = [{ ...image("deleted", "A"), isDeleted: true }, image("keep", "A"), image("remove", "A"),
			image("unknown"), image("unknown2"), { ...image("shape", "A"), type: "rectangle" }];
		assert.deepEqual(remove(elements), ["remove"]);
		assert.deepEqual(selectedDuplicateMediaIdsToDelete(elements, { keep: true, remove: false }, cropKey, true, keys), []);
	});
	it("uses the existing source policy for native and generated crops", () => {
		const elements = [image("original", "A"), { ...image("native", "A"), crop: { width: 5, height: 10 } },
			{ ...image("custom", "generated"), customData: { [cropKey]: { sourceFileId: "A" } } }];
		assert.deepEqual(remove(elements), ["native", "custom"]);
		assert.deepEqual(remove(elements, undefined, false), []);
	});
	it("removes later copies of an embed and keeps unresolved ones", () => {
		assert.deepEqual(remove([embed("gif"), embed("video"), embed("gif2"), embed("unlinked"), embed("unlinked2")]), ["gif2"]);
	});
	it("makes an empty or all-unique selection a no-op", () => {
		assert.deepEqual(remove([]), []);
		assert.deepEqual(remove([image("a", "A"), image("b", "B")]), []);
	});
});
