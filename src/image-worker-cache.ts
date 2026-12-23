import { isProxySource, type ImageSource } from "./image-lod-policy";

export interface ProxyBitmap { width: number; height: number; close(): void }

export interface WorkerImageRequest {
	fileId: string; source: ImageSource; tier: number; width: number; height: number;
	/** Stored pixels were looked for and not found. */
	unstored?: boolean;
}
interface Entry<T> extends WorkerImageRequest { bitmap: T; bytes: number }

/** One round trip to a worker costs about as much as the lookup of many stored images. */
const RECALL_BATCH = 256;

/** The detail a zoomed-out Board asks for, for all of its images at once. */
export const SMALL_TIER = 128;

/**
 * How far a preview is stretched before a sharper one is made, on Boards whose
 * previews had to shrink to fit. Those show thousands of images at once, and sharper
 * ones for all of them are slow to draw.
 */
export const PREVIEW_STRETCH = 1.5;

/** Prepared pixel tiers, not canvases with deferred original-image commands. */
export class WorkerImageCache<T extends ProxyBitmap> {
	private entries = new Map<string, Entry<T>>();
	private byFile = new Map<string, Map<number, Entry<T>>>();
	private queue = new Map<string, WorkerImageRequest>();
	private sources = new Map<string, ImageSource>();
	private failed = new Map<string, ImageSource>();
	private blocked = new Map<string, ImageSource>();
	private visible = new Set<string>();
	private desiredDetail = new Map<string, number>();
	private bytes = 0;
	private previewBytes = 0;
	private previewSize = 128;
	private generation = 0;
	private disposed = false;
	private completed = 0;
	private hits = 0;
	/** Decodes in progress, by request, with the generation each belongs to. */
	private active = new Map<WorkerImageRequest, number>();
	private decodes = 0;
	private recalls = 0;
	constructor(private budget: number, private decode: (request: WorkerImageRequest) => Promise<T>,
		private changed: (ids: ReadonlySet<string>, retired: T[]) => void,
		private error: (error: unknown) => void,
		private previewBudget = 64 * 1024 * 1024, private concurrency = 1,
		/** Finds stored pixels for many requests at once; null where there are none. */
		private recall?: (requests: WorkerImageRequest[]) => Promise<(T | null)[]>) {}

	/**
	 * Board-wide previews have their own allowance and survive detail eviction.
	 * `expected` counts images still loading too: growing past the allowance later
	 * would mean preparing every preview again at a smaller size.
	 */
	setBoard(sources: ReadonlyMap<string, ImageSource>, expected = 0,
		/** Whether something else already shows this preview at this size. */
		isCovered?: (fileId: string, source: ImageSource, size: number) => boolean): void {
		const board = new Map([...sources].filter(([, source]) => isProxySource(source)));
		const size = Math.min(128, Math.max(1, 2 ** Math.floor(Math.log2(Math.sqrt(this.previewBudget / (4 * Math.max(1, board.size, expected)))))));
		if (size < this.previewSize) { this.clear(); this.previewSize = size; }
		for (const [id, source] of this.sources) {
			if (board.get(id) !== source) this.replaceSource(id, board.get(id));
		}
		for (const [id, source] of board) {
			if (this.sources.get(id) !== source) this.replaceSource(id, source);
			if (!isCovered?.(id, source, this.previewSize)) this.enqueuePreview(id, source);
		}
		this.pump();
	}
	private isActive(fileId: string, source: ImageSource, tier: number): boolean {
		for (const [request, generation] of this.active) {
			if (generation === this.generation && request.fileId === fileId && request.tier === tier && request.source === source) return true;
		}
		return false;
	}
	private replaceSource(fileId: string, source?: ImageSource): void {
		// Everything below belongs to a known file, and searching for it takes time
		// proportional to the Board: too much for each image of a Board being opened.
		if (source && !this.sources.has(fileId)) { this.sources.set(fileId, source); return; }
		this.desiredDetail.delete(fileId);
		const retired: T[] = [];
		for (const [key, entry] of this.entries) if (entry.fileId === fileId) {
			this.drop(key, entry); retired.push(entry.bitmap);
		}
		for (const [key, req] of this.queue) if (req.fileId === fileId) this.queue.delete(key);
		for (const key of this.failed.keys()) if (key.startsWith(`${fileId}:`)) this.failed.delete(key);
		for (const key of this.blocked.keys()) if (key.startsWith(`${fileId}:`)) this.blocked.delete(key);
		if (source) this.sources.set(fileId, source); else this.sources.delete(fileId);
		if (retired.length) this.changed(new Set([fileId]), retired);
	}
	private enqueuePreview(fileId: string, source: ImageSource): void {
		const key = `${fileId}:0`;
		if (this.entries.has(key) || this.queue.has(key) || this.failed.get(key) === source || this.blocked.get(key) === source ||
			this.isActive(fileId, source, 0)) return;
		// A zero height asks the worker to discover the aspect ratio without renderer work.
		this.queue.set(key, { fileId, source, tier: 0, width: this.previewSize, height: 0 });
	}

	/** null is a loading preview; undefined is an explicit unsupported/failed native fallback. */
	get(fileId: string, source: ImageSource, naturalWidth: number, naturalHeight: number,
		pixelWidth: number, pixelHeight: number,
		/** How far a preview may be stretched. */
		stretch = this.previewSize < SMALL_TIER ? PREVIEW_STRETCH : 1): T | null | undefined {
		if (this.disposed || !isProxySource(source) || !(naturalWidth > 0 && naturalHeight > 0)) return undefined;
		const needed = Math.max(pixelWidth, pixelHeight);
		const tier = [128, 320, 768, 1600, 3200, 6400].find(size => size >= needed);
		if (!tier || !Number.isFinite(needed)) return undefined;
		if (this.sources.get(fileId) !== source) this.replaceSource(fileId, source);
		const key = `${fileId}:${tier}`;
		if (this.desiredDetail.get(fileId) !== tier) {
			this.desiredDetail.set(fileId, tier);
			for (const [queuedKey, request] of this.queue) {
				if (request.fileId === fileId && request.tier !== 0 && request.tier !== tier) this.queue.delete(queuedKey);
			}
		}
		// Runs per image per frame: the smallest adequate tier, else the sharpest one.
		const enough = Math.min(needed, Math.max(naturalWidth, naturalHeight));
		let adequate: Entry<T> | undefined;
		let sharpest: Entry<T> | undefined;
		for (const entry of this.byFile.get(fileId)?.values() ?? []) {
			const fits = entry.tier >= tier || (entry.tier === 0 && Math.max(entry.bitmap.width, entry.bitmap.height) * stretch >= enough);
			if (fits && (!adequate || entry.tier < adequate.tier)) adequate = entry;
			if (!sharpest || entry.tier > sharpest.tier) sharpest = entry;
		}
		const preview = adequate ?? sharpest;
		if (!preview && this.failed.get(`${fileId}:0`) === source) return undefined;
		if (this.failed.get(key) === source) return preview?.bitmap ?? undefined;
		if (preview) {
			this.hits++;
			const entryKey = `${fileId}:${preview.tier}`;
			this.entries.delete(entryKey); this.entries.set(entryKey, preview);
		}
		this.enqueuePreview(fileId, source);
		if (!adequate && needed > this.previewSize && this.blocked.get(key) !== source) {
			// Detail uses its own allowance; a retained preview stays drawable meanwhile.
			if (!this.queue.has(key) && !this.isActive(fileId, source, tier) && !this.entries.has(key)) {
				const ratio = Math.min(1, tier / Math.max(naturalWidth, naturalHeight));
				const width = Math.max(1, Math.round(naturalWidth * ratio));
				const height = Math.max(1, Math.round(naturalHeight * ratio));
				if (width * height * 4 > this.budget) this.blocked.set(key, source);
				else this.queue.set(key, { fileId, source, tier, width, height });
			}
		}
		this.pump();
		return preview?.bitmap ?? null;
	}

	/** The sharpest pixels at hand, for when the original is not there yet either. */
	best(fileId: string): T | undefined {
		let sharpest: Entry<T> | undefined;
		for (const entry of this.byFile.get(fileId)?.values() ?? []) if (!sharpest || entry.bitmap.width > sharpest.bitmap.width) sharpest = entry;
		return sharpest?.bitmap;
	}

	preview(fileId: string): T | undefined { return this.byFile.get(fileId)?.get(0)?.bitmap; }
	/** Whether every preview asked for has been made. */
	previewsSettled(): boolean {
		for (const { tier } of this.queue.values()) if (tier === 0) return false;
		for (const { tier } of this.active.keys()) if (tier === 0) return false;
		return true;
	}

	/** Cull detail work; Board previews remain queued even when off screen. */
	setVisible(ids: ReadonlySet<string>): void {
		let same = ids.size === this.visible.size;
		if (same) for (const id of ids) if (!this.visible.has(id)) { same = false; break; }
		if (same) return;
		this.blocked.clear();
		this.visible = new Set(ids);
		for (const [key, req] of this.queue) if (req.tier !== 0 && !ids.has(req.fileId)) this.queue.delete(key);
		for (const id of this.desiredDetail.keys()) if (!ids.has(id)) this.desiredDetail.delete(id);
	}

	clear(): void {
		this.generation++;
		const retired = [...this.entries.values()].map(e => e.bitmap);
		const ids = new Set(this.sources.keys());
		this.entries.clear(); this.byFile.clear(); this.queue.clear(); this.sources.clear(); this.failed.clear(); this.blocked.clear(); this.desiredDetail.clear(); this.bytes = 0; this.previewBytes = 0;
		this.changed(ids, retired);
	}
	dispose(): void { this.disposed = true; this.clear(); }
	stats() { return { proxies: this.entries.size, bytes: this.bytes + this.previewBytes,
		previewBytes: this.previewBytes, detailBytes: this.bytes, previewSize: this.previewSize,
		previews: [...this.entries.values()].filter(entry => entry.tier === 0).length,
		boardImages: this.sources.size, queued: this.queue.size,
		running: this.active.size > 0, completed: this.completed, hits: this.hits, failed: this.failed.size, budgetBlocked: this.blocked.size }; }
	private drop(key: string, entry: Entry<T>): void {
		this.entries.delete(key); if (entry.tier === 0) this.previewBytes -= entry.bytes; else this.bytes -= entry.bytes;
		const file = this.byFile.get(entry.fileId);
		file?.delete(entry.tier);
		if (!file?.size) this.byFile.delete(entry.fileId);
	}

	/** Takes what may be stored out of the queue, visible images first. */
	private takeRecallable(): [string, WorkerImageRequest][] {
		if (!this.recall) return [];
		const visible: [string, WorkerImageRequest][] = [];
		const others: [string, WorkerImageRequest][] = [];
		for (const item of this.queue) {
			const [, request] = item;
			if (request.unstored || request.tier > SMALL_TIER) continue;
			(this.visible.has(request.fileId) ? visible : others).push(item);
			if (visible.length === RECALL_BATCH) break;
		}
		const batch = visible.concat(others).slice(0, RECALL_BATCH);
		for (const [key, request] of batch) { this.queue.delete(key); this.active.set(request, this.generation); }
		return batch;
	}

	private async recallBatch(batch: [string, WorkerImageRequest][], generation: number): Promise<void> {
		const found = await this.recall!(batch.map(([, request]) => request)).catch(() => []);
		const ids = new Set<string>();
		const retired: T[] = [];
		batch.forEach(([key, request], i) => {
			this.active.delete(request);
			const bitmap = found[i];
			const current = !this.disposed && generation === this.generation && this.sources.get(request.fileId) === request.source;
			if (current && !bitmap) { if (!this.entries.has(key)) this.queue.set(key, { ...request, unstored: true }); }
			else if (bitmap && !(current && this.install(key, request, bitmap, ids, retired))) bitmap.close();
		});
		if (ids.size) this.changed(ids, retired);
		this.pump();
	}

	/** Visible previews, then visible detail, then the rest of the Board. */
	private next(): [string, WorkerImageRequest] | undefined {
		let detail: [string, WorkerImageRequest] | undefined;
		let any: [string, WorkerImageRequest] | undefined;
		for (const item of this.queue) {
			any ??= item;
			if (!this.visible.has(item[1].fileId)) continue;
			if (item[1].tier === 0) return item;
			detail ??= item;
		}
		return detail ?? any;
	}

	private pump(): void {
		// Two at a time: the next batch is on its way while one is being taken in.
		while (!this.disposed && this.recalls < 2) {
			const batch = this.takeRecallable();
			if (!batch.length) break;
			this.recalls++;
			void this.recallBatch(batch, this.generation).finally(() => { this.recalls--; this.pump(); });
		}
		while (!this.disposed && this.decodes < this.concurrency) {
			const item = this.next();
			if (!item) return;
			this.decodes++;
			this.queue.delete(item[0]);
			this.active.set(item[1], this.generation);
			void this.run(item[0], item[1], this.generation);
		}
	}

	/** Makes room for `bitmap` and keeps it, or returns false. Reports what to redraw and what to free. */
	private install(key: string, req: WorkerImageRequest, bitmap: T, ids: Set<string>, retired: T[]): boolean {
		if (req.tier !== 0 && !this.visible.has(req.fileId)) return false;
		const cost = bitmap.width * bitmap.height * 4;
		const evict: string[] = [];
		const limit = req.tier === 0 ? this.previewBudget : this.budget;
		let available = limit - (req.tier === 0 ? this.previewBytes : this.bytes);
		// Big off-screen pictures go first: one frees the room of dozens of small
		// ones, which would each need a full decode again on zooming back out.
		const passes = [(entry: Entry<T>) => entry.tier > SMALL_TIER && !this.visible.has(entry.fileId),
			(entry: Entry<T>) => entry.tier <= SMALL_TIER || this.visible.has(entry.fileId)];
		for (const matches of req.tier === 0 ? [] : passes) {
			for (const [entryKey, entry] of this.entries) {
				if (available >= cost) break;
				if (entry.tier === 0 || !matches(entry)) continue;
				available += entry.bytes; evict.push(entryKey);
			}
		}
		if (!(cost > 0) || cost > limit || available < cost) { this.blocked.set(key, req.source); return false; }
		ids.add(req.fileId);
		for (const entryKey of evict) {
			const entry = this.entries.get(entryKey)!;
			this.drop(entryKey, entry);
			retired.push(entry.bitmap); ids.add(entry.fileId);
			// Suppress repeated eviction/regeneration while this viewport is stable.
			this.blocked.set(entryKey, entry.source);
		}
		const old = this.entries.get(key);
		if (old) { this.drop(key, old); retired.push(old.bitmap); }
		const entry = { ...req, bitmap, bytes: cost };
		this.entries.set(key, entry); if (req.tier === 0) this.previewBytes += cost; else this.bytes += cost;
		let file = this.byFile.get(req.fileId);
		if (!file) { file = new Map(); this.byFile.set(req.fileId, file); }
		file.set(req.tier, entry);
		this.completed++;
		return true;
	}

	private async run(key: string, req: WorkerImageRequest, generation: number): Promise<void> {
		let bitmap: T | null = null;
		try {
			bitmap = await this.decode(req);
			if (this.disposed || generation !== this.generation || this.sources.get(req.fileId) !== req.source) return;
			const ids = new Set<string>();
			const retired: T[] = [];
			if (this.install(key, req, bitmap, ids, retired)) bitmap = null;
			if (ids.size) this.changed(ids, retired);
		} catch (error) {
			if (!this.disposed && generation === this.generation && this.sources.get(req.fileId) === req.source) {
				this.failed.set(key, req.source); this.error(error); this.changed(new Set([req.fileId]), []);
			}
		} finally {
			bitmap?.close();
			this.active.delete(req);
			this.decodes--;
			this.pump();
		}
	}
}
