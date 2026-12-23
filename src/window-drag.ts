import { getWindowBoundsById } from "./electron";

const DRAG_THRESHOLD_PX = 4;
const RIGHT_BUTTON = 2;
/** The right button's bit in PointerEvent.buttons. */
const RIGHT_BUTTON_HELD = 2;

interface DragState {
	pointerId: number;
	startScreenX: number;
	startScreenY: number;
	startX: number;
	startY: number;
	dragging: boolean;
	rafId: number | null;
	pendingPosition: { x: number; y: number } | null;
}

/**
 * PureRef-style "hold right mouse button and drag to move the window itself."
 * Only for the Transparent editor's window, never the normal Excalidraw view.
 *
 * A plain right-click (no movement past the threshold) still opens Excalidraw's
 * context menu; after a drag, the contextmenu event that follows is suppressed.
 *
 * A right press on the canvas never reaches Excalidraw. With the hand tool or in
 * view mode Excalidraw pans with any button, and its preventDefault on pointerdown
 * also stops the browser from sending mouse events for the rest of the press. So
 * this has to act on pointer events, and before Excalidraw does.
 *
 * `moveTo` performs the move, because the window's size must not be read back and
 * reapplied (see transparent-editor.cjs).
 */
export function attachWindowDrag(windowId: number, moveTo: (x: number, y: number) => void): () => void {
	let state: DragState | null = null;
	let suppressNextContextMenu = false;

	const applyPendingPosition = () => {
		if (!state) return;
		state.rafId = null;
		if (!state.pendingPosition) return;
		const { x, y } = state.pendingPosition;
		state.pendingPosition = null;
		moveTo(x, y);
	};

	const finish = () => {
		if (!state) return;
		// Apply the last frame's movement, or the window lands slightly behind the
		// point where the button was released.
		if (state.rafId != null) {
			cancelAnimationFrame(state.rafId);
			applyPendingPosition();
		}
		suppressNextContextMenu = state.dragging;
		state = null;
	};

	const onPointerDown = (event: PointerEvent) => {
		if (event.button !== RIGHT_BUTTON || !event.isTrusted) return;
		suppressNextContextMenu = false;
		const bounds = getWindowBoundsById(windowId);
		if (!bounds) return;
		state = {
			pointerId: event.pointerId,
			startScreenX: event.screenX,
			startScreenY: event.screenY,
			startX: bounds.x,
			startY: bounds.y,
			dragging: false,
			rafId: null,
			pendingPosition: null,
		};
		if (!(event.target instanceof HTMLCanvasElement)) return;
		event.stopImmediatePropagation();
		// Keep receiving the drag when the cursor gets ahead of the window.
		event.target.setPointerCapture(event.pointerId);
		// Open menus and popovers close on a press outside them, which they would
		// now miss. The body is outside Excalidraw, so this cannot start a pan.
		document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: RIGHT_BUTTON }));
	};

	const onPointerMove = (event: PointerEvent) => {
		if (!state || event.pointerId !== state.pointerId) return;
		if (!(event.buttons & RIGHT_BUTTON_HELD)) {
			// The release happened where this window could not see it.
			finish();
			return;
		}
		event.stopImmediatePropagation();
		const dx = event.screenX - state.startScreenX;
		const dy = event.screenY - state.startScreenY;
		if (!state.dragging) {
			if (Math.abs(dx) < DRAG_THRESHOLD_PX && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
			state.dragging = true;
		}
		state.pendingPosition = { x: state.startX + dx, y: state.startY + dy };
		state.rafId ??= requestAnimationFrame(applyPendingPosition);
	};

	const onPointerEnd = (event: PointerEvent) => {
		if (!state || event.pointerId !== state.pointerId) return;
		event.stopImmediatePropagation();
		finish();
	};

	const onContextMenu = (event: MouseEvent) => {
		if (!suppressNextContextMenu) return;
		suppressNextContextMenu = false;
		event.preventDefault();
		event.stopImmediatePropagation();
	};

	// Capture on the document: after the window-level Board gestures, which may
	// claim a right-click to cancel a transform, and before Excalidraw.
	document.addEventListener("pointerdown", onPointerDown, true);
	document.addEventListener("pointermove", onPointerMove, true);
	document.addEventListener("pointerup", onPointerEnd, true);
	document.addEventListener("pointercancel", onPointerEnd, true);
	document.addEventListener("contextmenu", onContextMenu, true);

	return () => {
		document.removeEventListener("pointerdown", onPointerDown, true);
		document.removeEventListener("pointermove", onPointerMove, true);
		document.removeEventListener("pointerup", onPointerEnd, true);
		document.removeEventListener("pointercancel", onPointerEnd, true);
		document.removeEventListener("contextmenu", onContextMenu, true);
		if (state?.rafId != null) cancelAnimationFrame(state.rafId);
		state = null;
	};
}
