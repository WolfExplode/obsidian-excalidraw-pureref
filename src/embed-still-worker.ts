import { EMPTY_COVERAGE, PROBE } from "./gif-freeze";

interface Rect { left: number; top: number; width: number; height: number }

/** Where the picture goes in the still, and what is behind it. */
export interface StillLayout {
	width: number; height: number; background: string; clip: Rect; draw: Rect;
}

/**
 * Runs in the worker. Reading pixels back waits for the graphics card, a few
 * milliseconds each time: hundreds of embeds stalled a Board while it opened.
 */
const WORKER_SOURCE = `
const probe = new OffscreenCanvas(${PROBE}, ${PROBE}).getContext("2d", { willReadFrequently: true });
const isEmpty = picture => {
	probe.clearRect(0, 0, ${PROBE}, ${PROBE});
	probe.drawImage(picture, 0, 0, ${PROBE}, ${PROBE});
	const { data } = probe.getImageData(0, 0, ${PROBE}, ${PROBE});
	let visible = 0;
	for (let i = 3; i < data.length; i += 4) if (data[i]) visible++;
	return visible / ${PROBE * PROBE} < ${EMPTY_COVERAGE};
};
const compose = (picture, { width, height, background, clip, draw }) => {
	const canvas = new OffscreenCanvas(width, height);
	const context = canvas.getContext("2d");
	context.fillStyle = background;
	context.fillRect(0, 0, width, height);
	context.beginPath();
	context.rect(clip.left, clip.top, clip.width, clip.height);
	context.clip();
	context.drawImage(picture, draw.left, draw.top, draw.width, draw.height);
	return canvas.transferToImageBitmap();
};
self.onmessage = ({ data: { id, picture, layout } }) => {
	try {
		const still = isEmpty(picture) ? null : compose(picture, layout);
		self.postMessage({ id, still }, still ? [still] : []);
	} catch (error) { self.postMessage({ id, error: String(error) }); }
	finally { picture.close(); }
};`;

type Pending = { resolve: (still: ImageBitmap | null) => void; reject: (error: Error) => void };

/** Turns the picture of an embed into its still, away from the main thread. */
export class EmbedStillWorker {
	private readonly worker: Worker;
	private readonly pending = new Map<number, Pending>();
	private sequence = 0;
	private failure: Error | null = null;

	constructor(win: Window & typeof globalThis) {
		const url = win.URL.createObjectURL(new win.Blob([WORKER_SOURCE], { type: "text/javascript" }));
		try { this.worker = new win.Worker(url); } finally { win.URL.revokeObjectURL(url); }
		this.worker.onmessage = event => {
			const { id, still, error } = event.data as { id: number; still?: ImageBitmap | null; error?: string };
			const pending = this.pending.get(id);
			this.pending.delete(id);
			if (!pending) still?.close();
			else if (error) pending.reject(new Error(error));
			else pending.resolve(still ?? null);
		};
		this.worker.onerror = event => this.fail(new Error(event.message));
	}

	/** Takes over `picture`. Null when there is next to nothing to see in it. */
	compose(picture: ImageBitmap, layout: StillLayout): Promise<ImageBitmap | null> {
		if (this.failure) { picture.close(); return Promise.reject(this.failure); }
		const id = ++this.sequence;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.worker.postMessage({ id, picture, layout }, [picture]);
		});
	}

	dispose(): void { this.fail(new Error("Embed still worker disposed")); }

	private fail(error: Error): void {
		this.failure = error;
		this.worker.terminate();
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
	}
}
