/** Size change of one mouse wheel notch, the same at every zoom level. */
export const NOTCH_FACTOR = 1.15;

/** `deltaY` of one mouse wheel notch in Chromium. */
const NOTCH_DELTA = 100;
/** Pinches arrive as many small deltas, which need a higher rate than a notch's. */
const PINCH_RATE = 0.01;

export interface Camera {
	scrollX: number;
	scrollY: number;
	zoom: number;
}

export interface ZoomLimits {
	min: number;
	max: number;
}

/**
 * The factor a wheel event scales the Board by; positive deltas zoom out.
 * Opposite deltas give reciprocal factors, so zooming in and back out returns
 * to the same zoom. Small deltas (a pinch) follow the fingers, up to one notch;
 * from there one notch is the least a mouse wheel does, and larger deltas count
 * as several.
 */
export function wheelZoomFactor(deltaY: number): number {
	const size = Math.abs(deltaY);
	const notch = Math.log(NOTCH_FACTOR);
	const amount = Math.max(Math.min(size * PINCH_RATE, notch), (size / NOTCH_DELTA) * notch);
	return Math.exp(-Math.sign(deltaY) * amount);
}

/** Zooms by `factor`, keeping the Board point under (x, y) in place. (x, y) is relative to the canvas. */
export function zoomCameraAt(camera: Camera, factor: number, x: number, y: number, limits: ZoomLimits): Camera {
	const zoom = Math.min(limits.max, Math.max(limits.min, camera.zoom * factor));
	return {
		zoom,
		scrollX: camera.scrollX + x / zoom - x / camera.zoom,
		scrollY: camera.scrollY + y / zoom - y / camera.zoom,
	};
}

export interface WheelInput {
	deltaY: number;
	deltaMode: number;
	buttons: number;
	ctrlKey: boolean;
	metaKey: boolean;
	shiftKey: boolean;
}

/**
 * Whether Excalidraw would zoom on this event, following its own preferences for
 * what a plain wheel does. A held button is left to Excalidraw: its drag-pan then
 * owns the camera.
 */
export function isZoomWheel(event: WheelInput, state: { allowWheelZoom?: boolean; inputDevice?: string }): boolean {
	if (!event.deltaY || event.deltaMode !== 0 || event.buttons || event.shiftKey) return false;
	const modifier = event.ctrlKey || event.metaKey;
	return modifier !== !!state.allowWheelZoom || state.inputDevice === "mouse";
}
