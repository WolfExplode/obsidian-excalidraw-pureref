/**
 * Thin wrapper around Electron's BrowserWindow, reached via `window.require`
 * since Obsidian plugins run with full Node/Electron access on desktop.
 * Adapted from the window-control patterns in reference/obsidian-synaptic-hatch-master/src/electron.ts.
 */

export interface ElectronBounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface ElectronBrowserWindow {
	id: number;
	setOpacity(opacity: number): void;
	getOpacity(): number;
	getBounds(): ElectronBounds;
}

interface ElectronOpenDialogResult {
	canceled: boolean;
	filePaths: string[];
}

interface ElectronDialog {
	showOpenDialog(
		win: ElectronBrowserWindow | null,
		options: { title?: string; properties?: string[]; filters?: Array<{ name: string; extensions: string[] }> },
	): Promise<ElectronOpenDialogResult>;
	showSaveDialog(
		win: ElectronBrowserWindow | null,
		options: { title?: string; defaultPath?: string; filters?: Array<{ name: string; extensions: string[] }> },
	): Promise<{ canceled: boolean; filePath?: string }>;
}

interface ElectronRemoteModule {
	getCurrentWindow?(): ElectronBrowserWindow | null;
	dialog?: ElectronDialog;
	BrowserWindow?: {
		fromId?(id: number): ElectronBrowserWindow | null;
	};
}

type ElectronModule = ElectronRemoteModule & { remote?: ElectronRemoteModule };
type ElectronRequire = (moduleId: string) => unknown;

const MODULE_IDS = ["@electron/remote", "electron"] as const;

/** Reveal a local file with Electron's native shell API, without a shell command. */
export function showFileInExplorer(path: string): boolean {
	const req = getElectronRequire();
	if (!req) return false;
	for (const moduleId of ["electron", "@electron/remote"]) {
		try {
			const module = req(moduleId) as { shell?: { showItemInFolder(path: string): void } };
			if (!module.shell?.showItemInFolder) continue;
			module.shell.showItemInFolder(path);
			return true;
		} catch (error) {
			console.warn("[Excalidraw PureRef] Could not reveal file in Explorer:", error);
		}
	}
	return false;
}

function getElectronRequire(): ElectronRequire | null {
	const globalWindow = window as Window & { require?: ElectronRequire };
	return globalWindow.require ?? null;
}

function resolveRemoteModule(moduleExport: unknown): ElectronRemoteModule | null {
	if (!moduleExport || typeof moduleExport !== "object") return null;
	const candidate = moduleExport as ElectronModule;
	if (candidate.getCurrentWindow || candidate.BrowserWindow) return candidate;
	if (candidate.remote) return candidate.remote;
	return null;
}

let loggedResolutionFailure = false;

function getElectronRemoteModule(): ElectronRemoteModule | null {
	const globalWindow = window as Window & { electron?: { remote?: ElectronRemoteModule } };
	if (globalWindow.electron?.remote) {
		return globalWindow.electron.remote;
	}

	const electronRequire = getElectronRequire();
	if (!electronRequire) {
		if (!loggedResolutionFailure) {
			console.error("[Excalidraw PureRef] window.require is not available — cannot reach Electron at all.");
			loggedResolutionFailure = true;
		}
		return null;
	}

	for (const moduleId of MODULE_IDS) {
		try {
			const resolved = resolveRemoteModule(electronRequire(moduleId));
			if (resolved) return resolved;
		} catch (error) {
			console.warn(`[Excalidraw PureRef] require("${moduleId}") threw:`, error);
		}
	}

	if (!loggedResolutionFailure) {
		console.error("[Excalidraw PureRef] could not resolve an Electron remote module from any candidate.");
		loggedResolutionFailure = true;
	}
	return null;
}

export function getBrowserWindowById(id: number): ElectronBrowserWindow | null {
	const remoteModule = getElectronRemoteModule();
	if (!remoteModule?.BrowserWindow?.fromId) return null;
	try {
		return remoteModule.BrowserWindow.fromId(id) ?? null;
	} catch {
		return null;
	}
}

/**
 * Resolve the Electron remote module from a specific DOM window's own bridge,
 * so calls made against it (getCurrentWindow, dialog, …) execute in that
 * window's renderer realm instead of being inferred from the global one.
 */
function resolveRemoteModuleForDomWindow(target: Window | null): ElectronRemoteModule | null {
	if (!target) return null;
	try {
		const targetWithElectron = target as Window & {
			electron?: { remote?: ElectronRemoteModule };
			require?: ElectronRequire;
		};
		let remoteModule = targetWithElectron.electron?.remote ?? null;
		if (!remoteModule && targetWithElectron.require) {
			for (const moduleId of MODULE_IDS) {
				try {
					remoteModule = resolveRemoteModule(targetWithElectron.require(moduleId));
					if (remoteModule) break;
				} catch {
					// Try the next Electron bridge exposed in this renderer.
				}
			}
		}
		return remoteModule;
	} catch {
		return null;
	}
}

/**
 * Opens the native "choose a folder" dialog anchored to whichever window
 * (main or Popout) the export command was triggered from. Resolves to null on
 * cancel or when the dialog can't be reached at all.
 */
export async function pickDirectoryForDomWindow(target: Window | null, title: string): Promise<string | null> {
	const remoteModule = resolveRemoteModuleForDomWindow(target);
	if (!remoteModule?.dialog?.showOpenDialog) return null;
	try {
		const owner = remoteModule.getCurrentWindow?.() ?? null;
		const result = await remoteModule.dialog.showOpenDialog(owner, {
			title,
			properties: ["openDirectory", "createDirectory"],
		});
		if (result.canceled || result.filePaths.length === 0) return null;
		return result.filePaths[0];
	} catch {
		return null;
	}
}

/** Choose an external PureRef file from the window that invoked the command. */
export async function pickPureRefFileForDomWindow(target: Window | null): Promise<string | null> {
	const remoteModule = resolveRemoteModuleForDomWindow(target);
	if (!remoteModule?.dialog?.showOpenDialog) return null;
	const owner = remoteModule.getCurrentWindow?.() ?? null;
	const result = await remoteModule.dialog.showOpenDialog(owner, {
		title: "Import PureRef file",
		properties: ["openFile"],
		filters: [{ name: "PureRef scene", extensions: ["pur"] }],
	});
	return result.canceled ? null : result.filePaths[0] ?? null;
}

/** Choose a destination for an exported PureRef interchange file. */
export async function pickPureRefExportPath(target: Window | null, defaultPath: string): Promise<string | null> {
	const remoteModule = resolveRemoteModuleForDomWindow(target);
	if (!remoteModule?.dialog?.showSaveDialog) throw new Error("The native save dialog is unavailable");
	const result = await remoteModule.dialog.showSaveDialog(remoteModule.getCurrentWindow?.() ?? null, {
		title: "Export Board images to PureRef",
		defaultPath,
		filters: [{ name: "PureRef file", extensions: ["pur"] }],
	});
	return result.canceled ? null : result.filePath ?? null;
}

/** The slice of Node's `fs` used for PureRef files outside the vault. */
interface ExternalFs {
	promises: {
		readFile(path: string): Promise<Uint8Array>;
		writeFile(path: string, data: Uint8Array): Promise<void>;
	};
}

function getExternalFs(): ExternalFs {
	const electronRequire = getElectronRequire();
	if (!electronRequire) throw new Error("File system access is unavailable");
	return electronRequire("fs") as ExternalFs;
}

/** Reads a file chosen through the native dialog, which may lie outside the vault. */
export async function readExternalFile(path: string): Promise<Uint8Array> {
	return new Uint8Array(await getExternalFs().promises.readFile(path));
}

/** Writes a file to a path chosen through the native dialog, which may lie outside the vault. */
export async function writeExternalFile(path: string, data: Uint8Array): Promise<void> {
	await getExternalFs().promises.writeFile(path, data);
}

export function adjustWindowOpacityById(id: number, delta: number): number | null {
	const win = getBrowserWindowById(id);
	if (!win) return null;
	try {
		const opacity = Math.max(0.2, Math.min(1, Math.round((win.getOpacity() + delta) * 100) / 100));
		win.setOpacity(opacity);
		return opacity;
	} catch {
		return null;
	}
}

export function getWindowBoundsById(id: number): ElectronBounds | null {
	const win = getBrowserWindowById(id);
	if (!win) return null;
	try {
		return win.getBounds();
	} catch {
		return null;
	}
}

