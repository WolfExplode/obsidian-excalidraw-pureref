import assert from "node:assert/strict";
import { test } from "node:test";
import type { App } from "obsidian";
import { embeddedMediaKeys } from "../src/media-identity";

function vault(files: Record<string, string>, unreadable: string[] = []) {
	const read: string[] = [];
	const entries = new Map(Object.entries(files).map(([path, text]) =>
		[path, { path, extension: path.split(".").pop()!, stat: { size: text.length } }]));
	const app = {
		metadataCache: { getFirstLinkpathDest: (path: string) => entries.get(path) ?? null },
		vault: { readBinary: async ({ path }: { path: string }) => {
			read.push(path);
			if (unreadable.includes(path)) throw new Error("unreadable");
			return new TextEncoder().encode(files[path]).buffer;
		} },
	} as unknown as App;
	const keys = (...links: Array<string | null>) =>
		embeddedMediaKeys(app, "board.md", links.map((link, i) => ({ id: String(i), type: "embeddable", link })))
			.then(map => links.map((_, i) => map.get(String(i))));
	return { read, keys };
}

test("a file saved under two names matches; same-size different files do not", async () => {
	const { keys } = vault({ "a.gif": "same", "a 1.gif": "same", "b.gif": "diff" });
	const [a, copy, b] = await keys("[[a.gif]]", "[[a 1.gif|x]]", "[[b.gif]]");
	assert.equal(a, copy);
	assert.notEqual(a, b);
});

test("files are read only when another shares their size", async () => {
	const { keys, read } = vault({ "a.gif": "one", "b.mp4": "longer" });
	const [a, again, b] = await keys("[[a.gif]]", "a.gif", "[[b.mp4]]");
	assert.equal(a, again);
	assert.notEqual(a, b);
	assert.deepEqual(read, []);
});

test("notes with equal text, and different pages of a PDF, stay distinct", async () => {
	const { keys } = vault({ "n.md": "text", "m.md": "text", "d.pdf": "pages" });
	const [n, m, page1, page2, page1Again] = await keys("[[n]]", "[[m.md]]", "[[d.pdf#page=1]]", "[[d.pdf#page=2]]", "[[d.pdf#page=1]]");
	assert.notEqual(n, m);
	assert.notEqual(page1, page2);
	assert.equal(page1, page1Again);
});

test("web and unresolved links match as written; empty links have no key", async () => {
	const { keys } = vault({});
	const [web, web2, other, missing, none] = await keys("https://x.test/v#t=1", "https://x.test/v#t=1", "https://x.test/w", "[[gone.gif]]", null);
	assert.equal(web, web2);
	assert.notEqual(web, other);
	assert.equal(missing, "link:gone.gif");
	assert.equal(none, undefined);
});

test("an unreadable file falls back to its path", async () => {
	const { keys } = vault({ "a.gif": "same", "b.gif": "same" }, ["a.gif"]);
	const [a, again, b] = await keys("a.gif", "[[a.gif]]", "b.gif");
	assert.equal(a, "file:a.gif");
	assert.equal(a, again);
	assert.notEqual(a, b);
});
