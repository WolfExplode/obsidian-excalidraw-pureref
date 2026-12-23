import type { App } from "obsidian";
import { getZoomLimits } from "./excalidraw-settings";
import { findExcalidrawLeafForNode, getExcalidrawApi } from "./excalidraw-view";
import { isZoomWheel, wheelZoomFactor, zoomCameraAt } from "./wheel-zoom-math";

/** The surfaces Excalidraw itself zooms over; elsewhere the wheel scrolls menus, notes and so on. */
const ZOOM_SURFACE = "canvas.excalidraw__canvas, textarea.excalidraw-wysiwyg, .frame-name";

/** How long Excalidraw waits after its own wheel zoom before it redraws sharply. */
const SHARPEN_DELAY = 300;

interface WheelZoomState {
	scrollX: number;
	scrollY: number;
	zoom: { value: number };
	offsetLeft: number;
	offsetTop: number;
	allowWheelZoom?: boolean;
	inputDevice?: string;
	scrollConstraints?: unknown;
}

interface WheelZoomApi {
	getAppState(): WheelZoomState;
	updateScene(scene: { appState: Record<string, unknown>; forceFlushSync?: boolean }): void;
}

/**
 * Makes each wheel notch change the zoom by the same ratio, like PureRef.
 * Excalidraw adds a number of percentage points instead, which doubles the size
 * of everything at 10% zoom and is barely visible at 3000%.
 */
export function attachWheelZoom(win: Window, app: App): () => void {
	const sharpenTimers = new Map<WheelZoomApi, number>();

	// While the flag is set, Excalidraw scales the bitmaps it has instead of drawing
	// every element again for each step. Nothing reports the end of a wheel gesture,
	// so, like Excalidraw, this has to wait for the wheel to be quiet.
	const sharpen = (api: WheelZoomApi) => {
		win.clearTimeout(sharpenTimers.get(api));
		sharpenTimers.delete(api);
		try {
			api.updateScene({ appState: { shouldCacheIgnoreZoom: false } });
		} catch {
			// The Board was closed in the meantime.
		}
	};

	const onWheel = (event: WheelEvent) => {
		const target = event.target as Element | null;
		if (!target?.closest?.(ZOOM_SURFACE)) return;
		const leaf = findExcalidrawLeafForNode(app, target);
		const api = getExcalidrawApi(leaf) as unknown as WheelZoomApi | null;
		if (!leaf || !api?.updateScene) return;
		const state = api.getAppState();
		if (state.scrollConstraints || !isZoomWheel(event, state)) return;

		event.preventDefault();
		event.stopImmediatePropagation();
		// Excalidraw's view listens on its container, to hide hover previews while zooming.
		leaf.view.containerEl.dispatchEvent(new WheelEvent("wheel", { deltaY: event.deltaY, ctrlKey: event.ctrlKey }));

		const camera = zoomCameraAt(
			{ scrollX: state.scrollX, scrollY: state.scrollY, zoom: state.zoom.value },
			wheelZoomFactor(event.deltaY),
			event.clientX - state.offsetLeft,
			event.clientY - state.offsetTop,
			getZoomLimits(app),
		);
		if (camera.zoom === state.zoom.value) return;
		// Flushed at once, because the next event starts from the zoom this one sets.
		api.updateScene({
			appState: {
				scrollX: camera.scrollX,
				scrollY: camera.scrollY,
				zoom: { value: camera.zoom },
				shouldCacheIgnoreZoom: true,
			},
			forceFlushSync: true,
		});
		win.clearTimeout(sharpenTimers.get(api));
		sharpenTimers.set(api, win.setTimeout(() => sharpen(api), SHARPEN_DELAY));
	};

	win.addEventListener("wheel", onWheel, { capture: true, passive: false });
	return () => {
		win.removeEventListener("wheel", onWheel, true);
		for (const api of [...sharpenTimers.keys()]) sharpen(api);
	};
}
