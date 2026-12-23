import { test } from "node:test";
import { strict as assert } from "node:assert";
import { imageFileKey, imageSourceOf, measuredSize, isLodImageVisible, isProxySource, hasImageNavigationSupport } from "../src/image-lod-policy";

test("proxy eligibility checks bytes rather than the MIME label", () => {
	assert.equal(isProxySource("data:image/jpeg;base64,/9j/4AAQ"), true);
	assert.equal(isProxySource("data:image/jfif;base64,/9j/4AAQ"), true);
	assert.equal(isProxySource("data:image/jpg;base64,/9j/4AAQ"), true);
	assert.equal(isProxySource("data:image/pjpeg;base64,/9j/4AAQ"), true);
	const encode = (...parts: Array<string | number[]>) =>
		Buffer.concat(parts.map(part => Buffer.from(part as string, "latin1"))).toString("base64");
	for (const size of [[0, 0, 0, 0], [255, 255, 255, 255], [26, 7, 90, 1]]) {
		assert.equal(isProxySource(`data:image/jpeg;base64,${encode("RIFF", size, "WEBPVP8 ")}`), true);
		assert.equal(isProxySource(`data:image/webp;base64,${encode("RIFF", size, "WAVEfmt ")}`), false);
	}
	assert.equal(isProxySource(`data:image/avif;base64,${encode([0, 0, 0, 28], "ftypavif", [0, 0, 0, 0])}`), true);
	assert.equal(isProxySource(`data:image/avif;base64,${encode([0, 0, 0, 32], "ftypavif", [0, 0, 0, 0])}`), true);
	assert.equal(isProxySource("data:image/png;base64,iVBORw0KGgoAAAAN"), true);
	assert.equal(isProxySource(`data:image/gif;base64,${encode("GIF89a")}`), false);
	assert.equal(isProxySource(`data:image/svg+xml;base64,${encode("<svg xmlns=")}`), false);
	assert.equal(isProxySource("data:image/jpeg;base64,"), false);
});

test("image navigation requires both renderer callbacks and rejects partial or malformed support", () => {
	assert.equal(hasImageNavigationSupport(null), false);
	assert.equal(hasImageNavigationSupport({}), false);
	assert.equal(hasImageNavigationSupport({ setImageRenderSourceProvider: () => {} }), false);
	assert.equal(hasImageNavigationSupport({ setImageRenderSourceProvider: true, refreshImageRenderSources: () => {} }), false);
	assert.equal(hasImageNavigationSupport({ setImageRenderSourceProvider: () => {}, refreshImageRenderSources: () => {} }), true);
});

test("culling uses scroll, zoom, and conservative rotated bounds", () => {
	const view = { scrollX: 0, scrollY: 0, width: 100, height: 100, zoom: { value: 1 } };
	const image = { x: 110, y: 0, width: 10, height: 100 };
	assert.equal(isLodImageVisible(image, view), false);
	assert.equal(isLodImageVisible({ ...image, angle: Math.PI / 2 }, view), true);
	assert.equal(isLodImageVisible(image, { ...view, scrollX: -100 }), true);
	assert.equal(isLodImageVisible(image, { ...view, zoom: { value: 0.5 } }), true);
});

const fileContent = (signature: string, mimeType = "image/png", url = "app://host/a.png?17") => ({ url, byteLength: 9, mimeType, signature });

test("files are recognised by the same signatures as data URLs", () => {
	const eligible = (signature: string) => isProxySource(fileContent(signature));
	assert.equal(eligible("\xff\xd8\xff\xe0\0\x10JFIF"), true);
	assert.equal(eligible("\x89PNG\r\n\x1a\n...."), true);
	assert.equal(eligible("RIFF\n\r\0\xffWEBP"), true);
	assert.equal(eligible("RIFF\n\r\0\xffWAVE"), false);
	assert.equal(eligible("\0\0\0\x1cftypavif"), true);
	assert.equal(eligible("GIF89a......"), false);
	assert.equal(eligible("<svg/>"), false);
	assert.equal(eligible(""), false);
});

test("a file's data URL is not read when the file itself is available", () => {
	const content = fileContent("");
	const lazy = { content, get dataURL(): string { throw new Error("read"); } };
	assert.equal(imageSourceOf(lazy), content);
	assert.equal(imageSourceOf({ dataURL: "data:image/png;base64,AA" }), "data:image/png;base64,AA");
	assert.equal(imageSourceOf({ dataURL: "data:application/octet-stream;base64,AA", content: fileContent("", "application/octet-stream") }),
		"data:application/octet-stream;base64,AA");
	assert.equal(imageSourceOf(undefined), undefined);
});

test("a file version is named by path, modification time and size", () => {
	assert.equal(imageFileKey(fileContent("")), "9|/a.png?17");
	assert.equal(imageFileKey(fileContent("", "image/png", "app://host/a.png")), undefined);
	assert.equal(imageFileKey("data:image/png;base64,AA"), undefined);
});

test("a stored preview keeps its key however the URL is read", () => {
	for (const path of ["C:/Users/me/a%20b.png", "a/./b.png", "a/../b.png", "a/%2e%2e/b.png", "a'b.png", "ä b.png", "a/.hidden.png", "a%E4%B8%AD(1)&x=y.jpg"]) {
		const url = `app://0a1b2c/${path}?17`;
		const { pathname, search } = new URL(url);
		assert.equal(imageFileKey(fileContent("", "image/png", url)), `9|${pathname}${search}`, path);
	}
});

test("only files with a size of their own count as measured", () => {
	assert.deepEqual(measuredSize({ content: { ...fileContent(""), width: 3, height: 2 } }), { width: 3, height: 2 });
	assert.equal(measuredSize({ content: fileContent("") }), null);
	assert.equal(measuredSize(undefined), null);
});
