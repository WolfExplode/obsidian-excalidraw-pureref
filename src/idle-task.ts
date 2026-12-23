/** Longest a task waits on a window that is never idle, e.g. during a long pan. */
const MAX_WAIT_MS = 250;

/**
 * Runs `task` once when the window has time to spare, however often it is asked for.
 * For work that only improves what is on screen, so that moving the camera goes first.
 */
export function idleTask(win: Window, task: () => void): { schedule: () => void; cancel: () => void } {
	let handle = 0;
	return {
		schedule: () => {
			handle ||= win.requestIdleCallback(() => { handle = 0; task(); }, { timeout: MAX_WAIT_MS });
		},
		cancel: () => { win.cancelIdleCallback(handle); handle = 0; },
	};
}
