import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { desanitizeAttachmentName, sanitizeAttachmentName } from "../src/popout-drop-bridge";
import { localLinkpath } from "../src/board-render";
import { importFileMatchesVaultPath } from "../src/import-file-match";

/**
 * The sanitize/desanitize pair is load-bearing across module boundaries: the drop
 * bridge renames a dropped file *before* Excalidraw writes it, while
 * media-auto-pack only ever sees the ORIGINAL filename and must still recognise
 * the renamed vault file. If the two ever disagree, imports silently stop being
 * packed — with no error anywhere.
 */
describe("attachment name sanitizing", () => {
	it("replaces every wikilink metacharacter with its full-width look-alike", () => {
		assert.equal(sanitizeAttachmentName("#hash.mp4"), "＃hash.mp4");
		assert.equal(sanitizeAttachmentName("^caret.mp4"), "＾caret.mp4");
		assert.equal(sanitizeAttachmentName("[bracket].mp4"), "［bracket］.mp4");
		assert.equal(sanitizeAttachmentName("pipe|name.mp4"), "pipe｜name.mp4");
	});

	it("handles the documented real-world case", () => {
		assert.equal(sanitizeAttachmentName("#温柔甜美.mp4"), "＃温柔甜美.mp4");
	});

	it("leaves an already-legal name untouched", () => {
		for (const name of ["plain.png", "with space.mp4", "dash-under_score.gif", "dots.in.name.webp", "日本語.png"]) {
			assert.equal(sanitizeAttachmentName(name), name);
		}
	});

	it("round-trips: desanitize undoes sanitize", () => {
		for (const name of [
			"#hash.mp4",
			"^caret.mp4",
			"[bracket].mp4",
			"pipe|name.mp4",
			"#all^the[bad]chars|here.mp4",
			"plain.png",
			"",
		]) {
			assert.equal(desanitizeAttachmentName(sanitizeAttachmentName(name)), name, `round-trip failed for ${name}`);
		}
	});

	it("desanitizing a never-sanitized name is a no-op", () => {
		assert.equal(desanitizeAttachmentName("plain.png"), "plain.png");
	});

	it("converges: the two forms compare equal after desanitizing, which is what media-auto-pack relies on", () => {
		const dropped = "#clip|1.mp4";
		const onDisk = sanitizeAttachmentName(dropped);
		assert.notEqual(onDisk, dropped, "the vault path really does differ");
		assert.equal(desanitizeAttachmentName(onDisk), desanitizeAttachmentName(dropped));
	});
});

describe("import file matching", () => {
	it("matches an unchanged filename and an Obsidian collision suffix", () => {
		assert.equal(importFileMatchesVaultPath("clip.mp4", "WIP/attachments/clip.mp4"), true);
		assert.equal(importFileMatchesVaultPath("clip.mp4", "WIP/attachments/clip_1.mp4"), true);
	});

	it("preserves a numeric suffix that belongs to the source stem", () => {
		assert.equal(importFileMatchesVaultPath("LacePatterns_0.pur", "WIP/attachments/LacePatterns_0_1.pur"), true);
		assert.equal(importFileMatchesVaultPath("LacePatterns_0.pur", "WIP/attachments/LacePatterns_1.pur"), false);
	});

	it("folds the drop bridge's full-width filename substitutions", () => {
		assert.equal(importFileMatchesVaultPath("#clip|1.mp4", "WIP/attachments/＃clip｜1_2.mp4"), true);
	});

	it("does not match a different stem or extension", () => {
		assert.equal(importFileMatchesVaultPath("clip.mp4", "WIP/attachments/other_1.mp4"), false);
		assert.equal(importFileMatchesVaultPath("clip.mp4", "WIP/attachments/clip_1.mov"), false);
	});
});

describe("localLinkpath", () => {
	it("unwraps a plain wikilink", () => {
		assert.equal(localLinkpath("[[folder/clip.mp4]]"), "folder/clip.mp4");
	});

	it("strips an alias and a heading", () => {
		assert.equal(localLinkpath("[[clip.mp4|My Clip]]"), "clip.mp4");
		assert.equal(localLinkpath("[[note.md#Heading]]"), "note.md");
		assert.equal(localLinkpath("[[note.md|Alias#Heading]]"), "note.md");
	});

	it("accepts a bare path with no wikilink brackets", () => {
		assert.equal(localLinkpath("folder/clip.mp4"), "folder/clip.mp4");
	});

	it("rejects web embeds, which the SVG's own iframe already handles", () => {
		for (const link of ["https://example.com/x", "http://example.com", "app://local/x", "obsidian://open"]) {
			assert.equal(localLinkpath(link), null, `${link} should not resolve to a vault file`);
		}
	});

	it("returns null for empty and missing links", () => {
		assert.equal(localLinkpath(null), null);
		assert.equal(localLinkpath(undefined), null);
		assert.equal(localLinkpath(""), null);
		assert.equal(localLinkpath("   "), null);
	});

	it("keeps the full-width characters the drop bridge introduced", () => {
		// The vault path really contains these, so they must survive resolution.
		assert.equal(localLinkpath("[[＃温柔甜美.mp4]]"), "＃温柔甜美.mp4");
	});
});
