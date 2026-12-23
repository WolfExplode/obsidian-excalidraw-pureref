import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkerImageCache, type WorkerImageRequest } from "../src/image-worker-cache";

const source = "data:image/jpeg;base64,/9j/one";
const other = "data:image/jpeg;base64,/9j/two";
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const bitmap = (width = 128, height = 128) => ({ width, height, closed: false, close() { this.closed = true; } });
function fixture(budget = 96 * 1024 * 1024) {
	const jobs: Array<{ request: WorkerImageRequest; resolve: (value: ReturnType<typeof bitmap>) => void }> = [];
	const changes: string[][] = [];
	const cache = new WorkerImageCache<ReturnType<typeof bitmap>>(budget,
		request => new Promise(resolve => jobs.push({ request, resolve })), (ids, retired) => {
			changes.push([...ids]); for (const bitmap of retired) bitmap.close();
		}, error => { throw error; });
	cache.setVisible(new Set(["a", "b"]));
	const get = (id = "a", pixels = 500, dataURL = source) => cache.get(id, dataURL, 1000, 1000, pixels, pixels);
	return { cache, jobs, changes, get };
}

test("pending source never falls through, active jobs are not duplicated, and ready tiers are reused", async () => {
	const { get, jobs, cache } = fixture();
	assert.equal(get(), null); assert.equal(jobs.length, 1);
	get(); get();
	const low = bitmap(); jobs[0].resolve(low); await flush();
	assert.equal(get(), low); assert.equal(jobs.length, 2);
	const high = bitmap(768, 768); jobs[1].resolve(high); await flush();
	assert.equal(get(), high);
	assert.equal(get("a", 100), low);
	assert.equal(get(), high); assert.equal(jobs.length, 2);
	assert.equal(cache.stats().completed, 2);
	cache.dispose(); assert.equal(low.closed, true); assert.equal(high.closed, true);
});

test("source replacement and disposal reject stale decoded pixels", async () => {
	const { get, jobs, cache } = fixture();
	get("a", 100); get("a", 100, other);
	const stale = bitmap(); jobs[0].resolve(stale); await flush();
	assert.equal(stale.closed, true); assert.equal(jobs.length, 2);
	cache.dispose(); const late = bitmap(); jobs[1].resolve(late); await flush();
	assert.equal(late.closed, true); assert.equal(cache.stats().bytes, 0);
});

test("memory pressure preserves visible previews and does not repeatedly regenerate blocked detail", async () => {
	const { get, jobs, cache } = fixture(128 * 128 * 4);
	get(); jobs[0].resolve(bitmap()); await flush();
	assert.equal(jobs.length, 1); // oversized 768px tier never dispatched
	assert.ok(get()); get(); await flush(); assert.equal(jobs.length, 1);
	assert.equal(cache.stats().budgetBlocked, 1);
	cache.dispose();
});

test("new visible previews have priority over queued higher detail, with unsupported sources native", async () => {
	const { get, jobs, cache } = fixture();
	get("a"); get("b"); jobs[0].resolve(bitmap()); await flush();
	assert.equal(jobs[1].request.fileId, "b"); assert.equal(jobs[1].request.tier, 0);
	assert.equal(get("c", 100, "data:image/gif;base64,GIF"), undefined);
	cache.dispose(); jobs[1].resolve(bitmap()); await flush();
});

test("off-screen Board previews survive detail pressure and reappear without decoding", async () => {
	const { cache, jobs, get } = fixture(768 * 768 * 4);
	cache.setBoard(new Map([["a", source], ["b", source], ["c", source]]));
	const a = bitmap(); jobs[0].resolve(a); await flush();
	jobs[1].resolve(bitmap()); await flush();
	jobs[2].resolve(bitmap()); await flush();
	assert.equal(cache.stats().previews, 3);
	assert.equal(cache.stats().queued, 0);
	get("a"); jobs[3].resolve(bitmap(768, 768)); await flush();
	cache.setVisible(new Set(["b"])); get("b");
	jobs[4].resolve(bitmap(768, 768)); await flush();
	assert.equal(a.closed, false);
	assert.equal(cache.stats().previews, 3);
	cache.setVisible(new Set(["a"]));
	assert.equal(get("a", 100), a);
	assert.equal(jobs.length, 5);
	cache.dispose();
});

test("visible detail takes priority over off-screen warming, removed sources release previews", async () => {
	const { cache, jobs, get } = fixture();
	cache.setBoard(new Map([["a", source], ["c", source]])); get("a");
	const a = bitmap(); jobs[0].resolve(a); await flush();
	assert.equal(jobs[1].request.fileId, "a"); assert.equal(jobs[1].request.tier, 768);
	jobs[1].resolve(bitmap(768, 768)); await flush();
	assert.equal(jobs[2].request.fileId, "c"); assert.equal(jobs[2].request.tier, 0);
	cache.setBoard(new Map([["c", source]])); assert.equal(a.closed, true);
	cache.dispose(); jobs[2].resolve(bitmap()); await flush();
});

test("preview resolution shrinks to fit the complete Board in its reserved allowance", async () => {
	const { cache, jobs } = fixture();
	cache.setBoard(new Map(Array.from({ length: 1025 }, (_, i) => [`image${i}`, source])));
	assert.equal(cache.stats().previewSize, 64);
	assert.equal(jobs[0].request.width, 64);
	cache.dispose(); jobs[0].resolve(bitmap(64, 64)); await flush();
});

test("zooming back out cancels queued sharp detail while retaining its preview", async () => {
	const { cache, jobs, get } = fixture();
	get("a", 900); get("a", 100);
	const low = bitmap(); jobs[0].resolve(low); await flush();
	assert.equal(jobs.length, 1);
	assert.equal(get("a", 100), low);
	get("a", 500); assert.equal(jobs[1].request.tier, 768);
	cache.dispose(); jobs[1].resolve(bitmap(768, 768)); await flush();
});

test("failed previews use the native fallback rather than leaving a permanent loading rectangle", async () => {
	let attempts = 0;
	const cache = new WorkerImageCache(1024 * 1024, async () => { attempts++; throw new Error("decode failed"); },
		() => {}, () => {});
	cache.setVisible(new Set(["a"]));
	assert.equal(cache.get("a", source, 1000, 1000, 100, 100), null);
	await flush();
	assert.equal(cache.get("a", source, 1000, 1000, 100, 100), undefined);
	assert.equal(attempts, 1);
	cache.dispose();
});

test("parallel decoding fills every slot without duplicating a request", async () => {
	const jobs: Array<{ request: WorkerImageRequest; resolve: (value: ReturnType<typeof bitmap>) => void }> = [];
	const cache = new WorkerImageCache<ReturnType<typeof bitmap>>(96 * 1024 * 1024,
		request => new Promise(resolve => jobs.push({ request, resolve })), () => {}, error => { throw error; }, undefined, 2);
	const board = new Map([["a", source], ["b", source], ["c", source]]);
	cache.setBoard(board); cache.setBoard(board);
	assert.deepEqual(jobs.map(job => job.request.fileId), ["a", "b"]);
	jobs[1].resolve(bitmap()); await flush();
	assert.deepEqual(jobs.map(job => job.request.fileId), ["a", "b", "c"]);
	jobs[0].resolve(bitmap()); jobs[2].resolve(bitmap()); await flush();
	assert.equal(cache.stats().previews, 3); assert.equal(cache.stats().running, false);
	cache.dispose();
});

test("a large off-screen picture is dropped before small ones, even when it was used last", async () => {
	const jobs: Array<{ request: WorkerImageRequest; resolve: (value: ReturnType<typeof bitmap>) => void }> = [];
	const small = 128 * 128 * 4, large = 768 * 768 * 4;
	const cache = new WorkerImageCache<ReturnType<typeof bitmap>>(small + large,
		request => new Promise(resolve => jobs.push({ request, resolve })), (_, retired) => {
			for (const bitmap of retired) bitmap.close();
		}, error => { throw error; }, 64 * 64 * 4 * 3);
	const settle = async () => {
		for (let job = jobs.shift(); job; job = jobs.shift()) {
			const size = job.request.tier || 64;
			job.resolve(bitmap(size, size)); await flush();
		}
	};
	const get = (id: string, pixels: number) => cache.get(id, source, 1000, 1000, pixels, pixels);
	cache.setVisible(new Set(["a", "b"]));
	cache.setBoard(new Map([["a", source], ["b", source], ["c", source]])); await settle();
	get("a", 100); await settle();
	const thumbnail = get("a", 100);
	get("b", 700); await settle();
	const big = get("b", 700);
	assert.equal(thumbnail?.width, 128); assert.equal(big?.width, 768);

	cache.setVisible(new Set(["c"]));
	get("c", 700); await settle();
	assert.equal(big?.closed, true); assert.equal(thumbnail?.closed, false);
	assert.equal(get("c", 700)?.width, 768);
	cache.dispose();
});

test("previews are sized for the images still loading, not prepared again as they arrive", async () => {
	const { cache, jobs } = fixture();
	cache.setBoard(new Map([["a", source]]), 1025);
	assert.equal(cache.stats().previewSize, 64);
	assert.equal(jobs[0].request.width, 64);
	const first = bitmap(64, 64); jobs[0].resolve(first); await flush();
	cache.setBoard(new Map(Array.from({ length: 1025 }, (_, i) => [i ? `image${i}` : "a", source])), 1025);
	assert.equal(first.closed, false);
	cache.dispose();
});

test("the sharpest pixels stand in while an original loads", async () => {
	const { cache, jobs, get } = fixture();
	assert.equal(cache.best("a"), undefined);
	get(); jobs[0].resolve(bitmap()); await flush();
	const high = bitmap(768, 768); jobs[1].resolve(high); await flush();
	get("a", 100);
	assert.equal(cache.best("a"), high);
	cache.dispose();
});

test("stored pixels are found in batches, and only the rest is decoded", async () => {
	const recalls: Array<{ requests: WorkerImageRequest[]; resolve: (found: Array<ReturnType<typeof bitmap> | null>) => void }> = [];
	const decoded: string[] = [];
	const changes: string[][] = [];
	const cache = new WorkerImageCache<ReturnType<typeof bitmap>>(1e9, async (request) => { decoded.push(`${request.fileId}:${request.tier}`); return bitmap(request.width, request.width); },
		(ids) => changes.push([...ids]), (error) => { throw error; }, undefined, 1,
		(requests) => new Promise((resolve) => recalls.push({ requests, resolve })));
	const ids = Array.from({ length: 300 }, (_, i) => `image${i}`);
	cache.setVisible(new Set(["image299"]));
	cache.setBoard(new Map(ids.map((id) => [id, source])));
	assert.deepEqual(recalls.map(({ requests }) => requests.length), [256, 44]);
	assert.equal(recalls[0].requests[0].fileId, "image299");
	assert.equal(decoded.length, 0);

	const stale = bitmap();
	recalls[0].resolve(recalls[0].requests.map(({ fileId }) => fileId === "image7" ? null : bitmap(64, 64))); await flush();
	assert.equal(changes[0].length, 255);
	assert.deepEqual(decoded, ["image7:0"]);
	cache.dispose();
	recalls[1].resolve([stale]); await flush();
	assert.equal(stale.closed, true);
});

test("a detail that is not stored is looked up once, however often it is drawn", async () => {
	let recalls = 0;
	const jobs: string[] = [];
	const cache = new WorkerImageCache<ReturnType<typeof bitmap>>(1e9, (request) => { jobs.push(`${request.fileId}:${request.tier}`); return new Promise(() => {}); },
		() => {}, () => {}, undefined, 1, async (requests) => { recalls++; return requests.map(() => null); });
	cache.setVisible(new Set(["a"]));
	cache.setBoard(new Map([["a", source]]), 1025);
	const draw = () => cache.get("a", source, 1000, 1000, 100, 100);
	for (let i = 0; i < 5; i++) { draw(); await flush(); }
	assert.equal(recalls, 2); // the 64-pixel preview, then the 128-pixel detail
	assert.deepEqual(jobs, ["a:0"]);
	cache.dispose();
});

test("previews that shrank to fit a large Board are stretched a little before detail is made", async () => {
	const requested: number[] = [];
	const cache = new WorkerImageCache<ReturnType<typeof bitmap>>(1e9, async request => {
		requested.push(request.tier); const side = request.tier || request.width; return bitmap(side, side);
	}, () => {}, error => { throw error; }, 32 * 32 * 4 * 2);
	cache.setVisible(new Set(["a"]));
	cache.setBoard(new Map([["a", source], ["b", source]])); await flush();
	assert.equal(cache.stats().previewSize, 32);
	assert.equal(cache.get("a", source, 1000, 1000, 48, 48)?.width, 32); await flush();
	assert.deepEqual(requested, [0, 0]);
	cache.get("a", source, 1000, 1000, 49, 49); await flush();
	assert.deepEqual(requested, [0, 0, 128]);
	cache.dispose();
});
