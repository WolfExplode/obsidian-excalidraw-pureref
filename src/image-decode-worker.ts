import { imageFileKey, type ImageSource } from "./image-lod-policy";
import { SMALL_TIER, type WorkerImageRequest } from "./image-worker-cache";

const PREVIEW_DATABASE = "excalidraw-pureref-previews";
const DAY_MS = 24 * 60 * 60 * 1000;
/** Previews of images that no opened Board has used for this long are dropped. */
const PREVIEW_LIFETIME_MS = 90 * DAY_MS;

/**
 * Runs in the worker. Stored previews hold the exact pixels a decode produced:
 * without them, every opening of a Board decodes each full image again only to
 * shrink it to a thumbnail. Storage is optional, so its failures mean "decode".
 */
const WORKER_SOURCE = `
const toBytes = base64 => {
	if (Uint8Array.fromBase64) return Uint8Array.fromBase64(base64);
	const text = atob(base64), bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
	return bytes;
};
const settled = request => new Promise((resolve, reject) => {
	request.onsuccess = () => resolve(request.result);
	request.onerror = () => reject(request.error);
});
let database;
const openDatabase = () => database ??= (async () => {
	const request = indexedDB.open("${PREVIEW_DATABASE}", 1);
	request.onupgradeneeded = () => request.result.createObjectStore("previews").createIndex("seen", "seen");
	const db = await settled(request);
	db.onversionchange = () => { db.close(); database = undefined; };
	return db;
})();
const store = async mode => (await openDatabase()).transaction("previews", mode, { durability: "relaxed" }).objectStore("previews");
const recall = async keys => {
	const previews = await store("readonly");
	const found = await Promise.all(keys.map(key => key ? settled(previews.get(key)) : null));
	const old = found.map((saved, i) => [keys[i], saved]).filter(([, saved]) => saved && Date.now() - saved.seen > ${7 * DAY_MS});
	if (old.length) {
		const writable = await store("readwrite");
		for (const [key, saved] of old) writable.put({ ...saved, seen: Date.now() }, key);
	}
	return Promise.all(found.map(saved => saved ?
		createImageBitmap(new ImageData(new Uint8ClampedArray(saved.pixels), saved.width, saved.height)) : null));
};
const remember = async (key, bitmap) => {
	const { width, height } = bitmap;
	const context = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
	context.drawImage(bitmap, 0, 0);
	const pixels = context.getImageData(0, 0, width, height).data.buffer;
	(await store("readwrite")).put({ width, height, pixels, seen: Date.now() }, key);
};
const expire = async () => {
	const request = (await store("readwrite")).index("seen").openCursor(IDBKeyRange.upperBound(Date.now() - ${PREVIEW_LIFETIME_MS}));
	request.onsuccess = () => { const cursor = request.result; if (cursor) { cursor.delete(); cursor.continue(); } };
};
const load = async ({ url, byteLength }) => {
	const response = await fetch(url);
	const file = await response.blob();
	if (!response.ok || file.size !== byteLength) throw new Error("The image file changed or is gone");
	return file;
};
const decode = async ({ source, width, height }) => {
	const file = typeof source === "string" ? new Blob([toBytes(source.slice(source.indexOf(",") + 1))]) : await load(source);
	const bitmap = await createImageBitmap(file, { resizeWidth: width,
		...(height ? { resizeHeight: height } : {}), resizeQuality: 'high' });
	if (height || bitmap.height <= width) return bitmap;
	try {
		return await createImageBitmap(bitmap, { resizeWidth: Math.max(1, Math.round(bitmap.width * width / bitmap.height)),
			resizeHeight: width, resizeQuality: 'high' });
	} finally { bitmap.close(); }
};
self.onmessage = async ({ data }) => {
	if (data.type === "expire") { expire().catch(() => {}); return; }
	if (data.type === "recall") {
		const bitmaps = await recall(data.keys).catch(() => []);
		self.postMessage({ id: data.id, bitmaps }, bitmaps.filter(Boolean));
		return;
	}
	let bitmap = null;
	try {
		bitmap = await decode(data);
		// Reads the pixels at once, before the bitmap leaves, and stores them later.
		if (data.key) remember(data.key, bitmap).catch(() => {});
		self.postMessage({ id: data.id, bitmap }, [bitmap]);
		bitmap = null;
	} catch (error) { self.postMessage({ id: data.id, error: String(error) }); }
	finally { bitmap?.close(); }
};`;

/** `source` belongs to the renderer and refers to more than a worker can receive. */
const portable = (source: ImageSource) => typeof source === "string" ? source : { url: source.url, byteLength: source.byteLength };

interface Reply { bitmap?: ImageBitmap; bitmaps?: (ImageBitmap | null)[] }

/** Names stored pixels: small tiers of one version of one file. */
const storageKey = (request: WorkerImageRequest) => {
	const fileKey = request.tier <= SMALL_TIER ? imageFileKey(request.source) : undefined;
	return fileKey && `${request.width}x${request.height}|${fileKey}`;
};

/** Pixel decoding, and base64 if need be, happen in the worker's own realm. */
export class ImageDecodeWorker {
	private worker: Worker;
	private sequence = 0;
	private disposed = false;
	private failure: Error | null = null;
	private pending = new Map<number, { resolve: (reply: Reply) => void; reject: (error: Error) => void }>();
	constructor(win: Window) {
		const owner = win as Window & typeof globalThis;
		const url = owner.URL.createObjectURL(new owner.Blob([WORKER_SOURCE], { type: "text/javascript" }));
		try { this.worker = new owner.Worker(url); } finally { owner.URL.revokeObjectURL(url); }
		this.worker.onmessage = event => {
			const { id, error, ...reply } = event.data as Reply & { id: number; error?: string };
			const pending = this.pending.get(id); this.pending.delete(id);
			if (!pending || this.disposed) { reply.bitmap?.close(); reply.bitmaps?.forEach(bitmap => bitmap?.close()); return; }
			if (error) pending.reject(new Error(error)); else pending.resolve(reply);
		};
		this.worker.onerror = event => {
			this.failure = new Error(event.message);
			this.worker.terminate();
			for (const pending of this.pending.values()) pending.reject(this.failure);
			this.pending.clear();
		};
	}
	/** Small tiers of files are kept for next time. */
	async decode(request: WorkerImageRequest): Promise<ImageBitmap> {
		const { bitmap } = await this.post({ ...request, source: portable(request.source), key: storageKey(request) });
		if (!bitmap) throw new Error("Worker returned no image");
		return bitmap;
	}
	/** Finds what an earlier `decode` kept, without needing the images themselves. */
	async recall(requests: WorkerImageRequest[]): Promise<(ImageBitmap | null)[]> {
		return (await this.post({ type: "recall", keys: requests.map(storageKey) })).bitmaps ?? [];
	}
	expirePreviews(): void { this.worker.postMessage({ type: "expire" }); }
	private post(message: object): Promise<Reply> {
		if (this.disposed) return Promise.reject(new Error("Image worker disposed"));
		if (this.failure) return Promise.reject(this.failure);
		const id = ++this.sequence;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			try { this.worker.postMessage({ ...message, id }); }
			catch (error) { this.pending.delete(id); reject(error); }
		});
	}
	dispose(): void {
		this.disposed = true; this.worker.terminate();
		for (const pending of this.pending.values()) pending.reject(new Error("Image worker disposed"));
		this.pending.clear();
	}
}
