const WORKER_SOURCE = `self.onmessage = async ({ data: { id, bitmap } }) => {
	try {
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		canvas.getContext("2d").drawImage(bitmap, 0, 0);
		bitmap.close();
		const png = await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer();
		self.postMessage({ id, png }, [png]);
	} catch (error) { self.postMessage({ id, error: String(error) }); }
};`;

/** Encodes canvases as PNG on worker threads: large ones take long enough to freeze the window. */
export class PngEncoder {
	private workers: Worker[] = [];
	private sequence = 0;
	private pending = new Map<number, { resolve(png: Uint8Array): void; reject(error: Error): void }>();

	constructor(readonly size: number) {}

	async encode(canvas: HTMLCanvasElement): Promise<Uint8Array> {
		const bitmap = await createImageBitmap(canvas);
		const id = this.sequence++;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.worker(id % this.size).postMessage({ id, bitmap }, [bitmap]);
		});
	}

	dispose(): void {
		for (const worker of this.workers) worker.terminate();
		this.fail(new Error("PNG encoder disposed"));
	}

	private fail(error: Error): void {
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
	}

	private worker(index: number): Worker {
		if (this.workers[index]) return this.workers[index];
		const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
		try {
			const worker = new Worker(url);
			worker.onmessage = ({ data }: MessageEvent<{ id: number; png?: ArrayBuffer; error?: string }>) => {
				const pending = this.pending.get(data.id);
				this.pending.delete(data.id);
				if (data.png) pending?.resolve(new Uint8Array(data.png));
				else pending?.reject(new Error(data.error ?? "PNG encoding failed"));
			};
			worker.onerror = (event) => this.fail(new Error(event.message));
			return this.workers[index] = worker;
		} finally { URL.revokeObjectURL(url); }
	}
}
