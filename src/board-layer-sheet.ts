/** Small pictures of one Board, kept outside the vault so that it opens with all of them. */
export interface SavedSheet {
	/** Side of a picture's cell in pixels. */
	cell: number;
	count: number;
	/** Pixels of each page, up to its last used row. */
	pages: ArrayBuffer[];
	tiles: SavedTile[];
	seen: number;
}
/** `id` is a file id or an element id; `key` names the version of the file shown. */
export interface SavedTile { id: string; key: string; index: number; width: number; height: number }
export type SheetKind = "images" | "embeds";

const DATABASE = "excalidraw-pureref-board-sheets";
const LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;

const settled = <T>(request: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
	request.onsuccess = () => resolve(request.result);
	request.onerror = () => reject(request.error ?? new Error("Sheet storage failed"));
});
async function withStore<T>(win: Window, mode: IDBTransactionMode, work: (store: IDBObjectStore) => Promise<T>): Promise<T> {
	const request = win.indexedDB.open(DATABASE, 1);
	request.onupgradeneeded = () => request.result.createObjectStore("sheets").createIndex("seen", "seen");
	const db = await settled(request);
	try { return await work(db.transaction("sheets", mode).objectStore("sheets")); } finally { db.close(); }
}

export const loadSheet = (win: Window, board: string, kind: SheetKind) =>
	withStore<SavedSheet | undefined>(win, "readonly", store => settled(store.get(`${kind}|${board}`) as IDBRequest<SavedSheet | undefined>));
export const saveSheet = (win: Window, board: string, kind: SheetKind, sheet: SavedSheet) =>
	withStore(win, "readwrite", async store => {
		await settled(store.put(sheet, `${kind}|${board}`));
		for (const old of await settled(store.index("seen").getAllKeys(IDBKeyRange.upperBound(Date.now() - LIFETIME_MS)))) store.delete(old);
	});
