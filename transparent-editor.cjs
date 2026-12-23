"use strict";

/*
 * Main-process side of the Transparent editor (ADR 0019).
 *
 * Creates a transparent window that loads Obsidian's own page, and owns its
 * lifetime. The window is constructed here, not by `window.open`, because that is
 * the only kind that composites see-through (see the transparent Popout
 * investigation).
 *
 * Closing is cooperative: the page must save its Board first, so a close request
 * is held until the page answers. A page that never got ready, crashed, or
 * stopped responding is closed at once.
 *
 * Starting Obsidian's page takes most of the time an opening needs, so a window can
 * also be started ahead, hidden and without a Board (`prepare`). `open` then only
 * hands it a Board. Such a standby window holds nothing that could be lost.
 *
 * Loaded through `@electron/remote.require`, and reloaded from disk on every
 * plugin load. Live windows therefore sit in a
 * process-wide registry instead of module state: a newly loaded copy must still
 * find the window an earlier copy opened.
 */

const { app, BrowserWindow, screen, session: electronSession, shell } = require("electron");
const path = require("path");

const PAGE_URL = "app://obsidian.md/index.html";
const SESSION_ARGUMENT = "--epr-transparent-editor=";
/** Sent to the Obsidian window that opened the editor. */
const HOST_CHANNEL = "epr-transparent-editor-host";
/** Sent to, and received from, the editor's own page. */
const PAGE_CHANNEL = "epr-transparent-editor-page";

const REGISTRY_KEY = Symbol.for("excalidraw-pureref.transparent-editors");
/** Opener window id -> its live editor. Each vault window owns at most one. */
const editors = (globalThis[REGISTRY_KEY] ??= new Map());

function enableRemote(webContents) {
	const remote = require("electron").remote;
	if (remote && typeof remote.enable === "function") {
		remote.enable(webContents);
		return;
	}
	// Obsidian bundles @electron/remote inside its own archive, out of reach of
	// this file's module resolution, so take the instance it already loaded.
	const id = Object.keys(require.cache).find((key) => /@electron[\\/]remote[\\/]dist[\\/]src[\\/]main[\\/]index\.js$/.test(key));
	if (!id) throw new Error("Obsidian's Electron remote module was not found");
	require.cache[id].exports.enable(webContents);
}

function openExternally(url) {
	if (/^(https?|mailto|obsidian):/i.test(url)) void shell.openExternal(url);
}

/**
 * The page has full Node access, so nothing foreign may ever load in it, and no
 * window it opens may inherit that access. Same rules Obsidian applies to its
 * own windows.
 */
function restrictNavigation(webContents) {
	webContents.setWindowOpenHandler(({ url }) => {
		openExternally(url);
		return { action: "deny" };
	});
	webContents.on("will-navigate", (event, url) => {
		if (url.startsWith(PAGE_URL)) return;
		event.preventDefault();
		openExternally(url);
	});
	webContents.on("will-attach-webview", (_event, preferences) => {
		delete preferences.preload;
		preferences.sandbox = true;
		preferences.nodeIntegration = false;
		preferences.nodeIntegrationInWorker = false;
		preferences.nodeIntegrationInSubFrames = false;
		preferences.contextIsolation = true;
		preferences.webSecurity = true;
		preferences.plugins = false;
		preferences.experimentalFeatures = false;
		preferences.webviewTag = false;
	});
	webContents.on("did-attach-webview", (_event, embedded) => {
		embedded.setWindowOpenHandler(({ url }) => {
			if (/^https?:/i.test(url)) openExternally(url);
			return { action: "deny" };
		});
		const webOnly = (event, url) => {
			if (!/^https?:/i.test(url)) event.preventDefault();
		};
		embedded.on("will-navigate", webOnly);
		embedded.on("will-attach-webview", (event) => event.preventDefault());
	});
}

const DEFAULT_SIZE = { width: 1000, height: 700 };

/** Starts a hidden window without a Board, unless this opener already has a window. */
function prepare(options) {
	if (!editors.has(options.openerId)) create(options, DEFAULT_SIZE, false);
}

/** Shows `options.board` in the standby window if there is one, else in a new window. */
function open(options) {
	const bounds = options.bounds ? screen.screenToDipRect(null, options.bounds) : DEFAULT_SIZE;
	let editor = editors.get(options.openerId);
	if (editor?.board) throw new Error("A Transparent editor is already open");
	if (editor) {
		const { win } = editor;
		if (options.bounds) win.setBounds(bounds);
		else {
			win.setSize(bounds.width, bounds.height);
			win.center();
		}
		editor.size = { width: Math.round(bounds.width), height: Math.round(bounds.height) };
	} else {
		editor = create(options, bounds, true);
	}
	editor.board = options.board;
	editor.win.setTitle(path.basename(options.board.filePath));
	// A hidden page draws no frames, and the Board needs them to load.
	editor.win.show();
	deliverBoard(editor);
}

/** The page asks for its Board by reporting that it started; either may come first. */
function deliverBoard({ win, board, started }) {
	if (board && started) win.webContents.send(PAGE_CHANNEL, { type: "open-board", board });
}

function create(options, bounds, show) {
	const opener = BrowserWindow.fromId(options.openerId);
	if (!opener) throw new Error("The Obsidian window that asked for a Transparent editor is gone");

	const payload = Buffer.from(JSON.stringify(options.session)).toString("base64");
	const win = new BrowserWindow({
		...bounds,
		show,
		minWidth: 200,
		minHeight: 150,
		frame: false,
		transparent: true,
		backgroundColor: "#00000000",
		hasShadow: false,
		webPreferences: {
			session: opener.webContents.session ?? electronSession.defaultSession,
			preload: options.preloadPath,
			additionalArguments: [SESSION_ARGUMENT + payload],
			contextIsolation: false,
			nodeIntegration: true,
			nodeIntegrationInWorker: true,
			sandbox: false,
			spellcheck: true,
			webviewTag: true,
		},
	});

	const editor = {
		win,
		/** What the window shows, or null while it is on standby. */
		board: null,
		/** The page runs and can take a Board. */
		started: false,
		/** The Board is loaded, so from here on closing has to save it. */
		ready: false,
		unresponsive: false,
		/** A save failed; the next close request means "discard". */
		saveFailed: false,
		quitting: false,
		/**
		 * The size the window should have. At fractional display scaling a transparent
		 * frameless window reports a slightly larger size after every move, so feeding
		 * getBounds() back into setBounds() makes it grow. Only a resize by the user
		 * changes this.
		 */
		size: { width: Math.round(bounds.width), height: Math.round(bounds.height) },
		/** Last known placement; the native window is gone by the time "closed" fires. */
		bounds: null,
		viewport: null,
	};
	editors.set(options.openerId, editor);

	const tellHost = (message) => {
		if (!opener.isDestroyed()) opener.webContents.send(HOST_CHANNEL, message);
	};
	const destroy = () => {
		if (win.isDestroyed()) return;
		editor.bounds = screen.dipToScreenRect(win, { ...win.getBounds(), ...editor.size });
		win.destroy();
	};

	enableRemote(win.webContents);
	restrictNavigation(win.webContents);
	win.setMenuBarVisibility(false);
	win.setAlwaysOnTop(true, "screen-saver");

	win.webContents.ipc.on(PAGE_CHANNEL, (_event, message) => {
		if (message.type === "started") {
			editor.started = true;
			deliverBoard(editor);
		} else if (message.type === "ready") {
			editor.ready = true;
		} else if (message.type === "saved") {
			editor.viewport = message.viewport;
			destroy();
		} else if (message.type === "save-failed") {
			// Keep the unsaved Board on screen. Closing again is the user's decision
			// to discard it, so the next request must not be held.
			editor.saveFailed = true;
			editor.quitting = false;
		} else if (message.type === "move") {
			win.setBounds({ x: Math.round(message.x), y: Math.round(message.y), ...editor.size });
		} else if (message.type === "open-file") {
			tellHost(message);
			if (!opener.isDestroyed()) opener.focus();
		}
	});

	win.on("close", (event) => {
		if (!editor.board) return;
		event.preventDefault();
		if (editor.ready && !editor.unresponsive && !editor.saveFailed) win.webContents.send(PAGE_CHANNEL, { type: "save-and-close" });
		else destroy();
	});
	// Electron emits "resized" only for a resize by the user, never for setBounds.
	win.on("resized", () => {
		const [width, height] = win.getSize();
		editor.size = { width, height };
	});
	win.webContents.on("render-process-gone", destroy);
	win.on("unresponsive", () => (editor.unresponsive = true));
	win.on("responsive", () => (editor.unresponsive = false));

	// Holding a close cancels an application quit, so remember it and quit again
	// once the Board is saved.
	const onBeforeQuit = () => (editor.quitting = true);
	const onOpenerClose = () => {
		if (!win.isDestroyed()) win.close();
	};
	// A hidden window left behind would keep Obsidian running unseen.
	const onOpenerClosed = () => {
		if (!editor.board) destroy();
	};
	app.on("before-quit", onBeforeQuit);
	opener.on("close", onOpenerClose);
	opener.on("closed", onOpenerClosed);

	win.on("closed", () => {
		app.removeListener("before-quit", onBeforeQuit);
		if (!opener.isDestroyed()) {
			opener.removeListener("close", onOpenerClose);
			opener.removeListener("closed", onOpenerClosed);
		}
		editors.delete(options.openerId);
		if (!editor.board) return;
		tellHost({ type: "closed", filePath: editor.board.filePath, bounds: editor.bounds, viewport: editor.viewport });
		if (editor.quitting) app.quit();
	});

	void win.loadURL(PAGE_URL);
	return editor;
}

/** The Board this opener's editor holds, or null. */
function getOpenFilePath(openerId) {
	return editors.get(openerId)?.board?.filePath ?? null;
}

function hasStandby(openerId) {
	const editor = editors.get(openerId);
	return !!editor && !editor.board;
}

/** Closes the standby window; a window that shows a Board stays. */
function dropStandby(openerId) {
	if (hasStandby(openerId)) editors.get(openerId).win.destroy();
}

/** Ask the editor to save and close. `closed` follows on the host channel. */
function requestClose(openerId) {
	editors.get(openerId)?.win.close();
}

/** Close without saving, for a Board whose file no longer exists at its path. */
function discard(openerId) {
	const editor = editors.get(openerId);
	if (editor) editor.win.destroy();
}

function focus(openerId) {
	editors.get(openerId)?.win.focus();
}

/** Lets the plugin reload this file. Only the main process can clear its own require cache. */
function __evictFromCache() {
	delete require.cache[__filename];
}

module.exports = { prepare, open, getOpenFilePath, hasStandby, dropStandby, requestClose, discard, focus, __evictFromCache };
