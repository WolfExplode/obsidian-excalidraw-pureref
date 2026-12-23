import type { App } from "obsidian";

interface ExcalidrawSettingsBag {
	zoomToFitOnResize?: boolean;
	zoomToFitOnOpen?: boolean;
	zoomMin?: number;
	zoomMax?: number;
}

interface AppWithPlugins {
	plugins?: { plugins?: Record<string, { settings?: ExcalidrawSettingsBag } | undefined> };
}

function getSettings(app: App): ExcalidrawSettingsBag | undefined {
	return (app as unknown as AppWithPlugins).plugins?.plugins?.["obsidian-excalidraw-plugin"]?.settings;
}

/** The user's zoom range, or Excalidraw's defaults in versions without the setting. */
export function getZoomLimits(app: App): { min: number; max: number } {
	const settings = getSettings(app);
	return { min: settings?.zoomMin || 0.1, max: settings?.zoomMax || 30 };
}

/**
 * Stops Excalidraw from fitting the Board to the window by itself. Moving the
 * window emits resize events, each of which would refit the Board; and the fit on
 * opening runs a moment after loading, over any camera set before (`keepCamera`).
 *
 * Only for the Transparent editor's window: it has its own copy of Excalidraw's
 * settings, shows a single Board, and cannot save settings, so there is nothing
 * to restore. This reaches into the running plugin from outside.
 */
export function disableAutomaticFit(app: App, keepCamera: boolean): void {
	const settings = getSettings(app);
	if (!settings) return;
	settings.zoomToFitOnResize = false;
	if (keepCamera) settings.zoomToFitOnOpen = false;
}
