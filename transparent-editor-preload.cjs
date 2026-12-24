"use strict";

/*
 * Preload for the Transparent editor window.
 *
 * That window loads Obsidian's own page a second time, so a complete second
 * Obsidian runs on the same vault. This file runs before any of Obsidian's code
 * and makes that safe:
 *
 * - It tells the page which vault to open. Obsidian only knows the windows it
 *   created itself, and a page without a vault closes itself.
 * - It makes the vault's config folder read-only. Both copies hold settings,
 *   plugin data and the workspace layout in memory; two writers would silently
 *   overwrite each other. The first window stays the only writer.
 * - It replaces the workspace layout with one empty tab, and limits which plugins
 *   start. Restoring every tab would be slow, and plugins that act on their own
 *   (sync, automatic commits) must not run twice on one vault.
 *
 * Obsidian reads and writes through `original-fs`, plugins mostly through `fs`,
 * so both are patched.
 */

const path = require("path");

const SESSION_ARGUMENT = "--epr-transparent-editor=";

/** Plugins a Board needs. Everything else stays off in this window. */
const ALLOWED_PLUGINS = ["obsidian-excalidraw-plugin", "excalidraw-pureref-fork", "excalidraw-pureref", "extended-file-support"];

/** Core plugins that write on their own, or open something at startup. */
const DISABLED_CORE_PLUGINS = ["sync", "publish", "file-recovery", "daily-notes", "workspaces"];

const emptyTabs = (id) => ({
	id: `${id}-tabs`,
	type: "tabs",
	children: [{ id: `${id}-leaf`, type: "leaf", state: { type: "empty", state: {} } }],
});
const EMPTY_WORKSPACE = {
	main: { id: "epr-main", type: "split", children: [emptyTabs("epr-main")], direction: "vertical" },
	left: { id: "epr-left", type: "split", children: [emptyTabs("epr-left")], direction: "horizontal", width: 200, collapsed: true },
	right: { id: "epr-right", type: "split", children: [emptyTabs("epr-right")], direction: "horizontal", width: 200, collapsed: true },
	active: "epr-main-leaf",
	lastOpenFiles: [],
};

function readSession(argv) {
	const argument = argv.find((value) => value.startsWith(SESSION_ARGUMENT));
	if (!argument) return null;
	return JSON.parse(Buffer.from(argument.slice(SESSION_ARGUMENT.length), "base64").toString("utf8"));
}

/** The path of `target` relative to the config folder ("" for the folder itself), or null when it lies outside. */
function configRelativePath(target, configRoot) {
	if (target instanceof URL) target = require("url").fileURLToPath(target);
	if (Buffer.isBuffer(target)) target = target.toString();
	if (typeof target !== "string") return null;
	const relative = path.relative(configRoot, path.resolve(target.replace(/^\\\\\?\\(?!UNC)/, "")));
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null;
	return relative.split(path.sep).join("/");
}

/** What this window should see instead of a config file's real content. Null means "the real content". */
function overrideConfigContent(relative, readOriginal) {
	if (relative === "workspace.json") return JSON.stringify(EMPTY_WORKSPACE);
	if (relative === "community-plugins.json") {
		const enabled = JSON.parse(readOriginal());
		return JSON.stringify(Array.isArray(enabled) ? enabled.filter((id) => ALLOWED_PLUGINS.includes(id)) : []);
	}
	if (relative === "core-plugins.json") {
		const config = JSON.parse(readOriginal());
		if (Array.isArray(config)) return JSON.stringify(config.filter((id) => !DISABLED_CORE_PLUGINS.includes(id)));
		for (const id of DISABLED_CORE_PLUGINS) config[id] = false;
		return JSON.stringify(config);
	}
	if (relative === "plugins/obsidian-excalidraw-plugin/data.json" || relative === "plugins/excalidraw-pureref-fork/data.json") {
		// The normal window already announces plugin and script updates.
		return JSON.stringify({ ...JSON.parse(readOriginal()), showNewVersionNotification: false });
	}
	return null;
}

/** Method name -> which arguments name a path that the call would change. */
const WRITERS = {
	writeFile: [0],
	appendFile: [0],
	truncate: [0],
	unlink: [0],
	rm: [0],
	rmdir: [0],
	mkdir: [0],
	utimes: [0],
	copyFile: [1],
	rename: [0, 1],
};

/** Make `configRoot` read-only, and virtual where overrideConfigContent says so, for one fs module. */
function guardConfigFolder(fs, configRoot) {
	const blocks = (args, positions) => positions.some((index) => configRelativePath(args[index], configRoot) !== null);
	const readFileSync = fs.readFileSync;
	const contentFor = (target, options) => {
		const relative = configRelativePath(target, configRoot);
		if (relative === null) return null;
		const content = overrideConfigContent(relative, () => readFileSync.call(fs, target, "utf8"));
		if (content === null) return null;
		const encoding = typeof options === "string" ? options : options && options.encoding;
		return encoding ? content : Buffer.from(content);
	};

	for (const [name, positions] of Object.entries(WRITERS)) {
		const asynchronous = fs.promises[name];
		fs.promises[name] = async function (...args) {
			if (blocks(args, positions)) return undefined;
			return asynchronous.apply(this, args);
		};
		const synchronous = fs[`${name}Sync`];
		fs[`${name}Sync`] = function (...args) {
			if (blocks(args, positions)) return undefined;
			return synchronous.apply(this, args);
		};
		const callback = fs[name];
		fs[name] = function (...args) {
			if (!blocks(args, positions)) return callback.apply(this, args);
			const done = args[args.length - 1];
			if (typeof done === "function") queueMicrotask(() => done(null));
			return undefined;
		};
	}

	const readFile = fs.promises.readFile;
	fs.promises.readFile = async function (target, options) {
		return contentFor(target, options) ?? readFile.call(this, target, options);
	};
	fs.readFileSync = function (target, options) {
		return contentFor(target, options) ?? readFileSync.call(this, target, options);
	};
}

/** Answer Obsidian's "which vault is this window?" and drop messages that would save this window's state. */
function identifyVault(ipcRenderer, session) {
	const sendSync = ipcRenderer.sendSync;
	ipcRenderer.sendSync = function (channel, ...args) {
		if (channel === "vault") return { id: session.vaultId, path: session.vaultPath };
		return sendSync.call(this, channel, ...args);
	};
	const send = ipcRenderer.send;
	ipcRenderer.send = function (channel, ...args) {
		if (channel === "startup-snapshot-save") return undefined;
		return send.call(this, channel, ...args);
	};
}

/*
 * Every layer Obsidian and Excalidraw paint behind a Board becomes transparent.
 * `:not(.excalidraw *)` keeps notes embedded in the Board readable: their panes
 * use the same class names. Until the plugin marks the Board ready, the starting
 * interface stays invisible and only a small status label shows.
 */
const TRANSPARENT_LAYERS = [
	".app-container",
	".horizontal-main-container",
	".workspace",
	".workspace-split",
	".workspace-tabs",
	".workspace-tab-container",
	".workspace-leaf",
	".workspace-leaf-content",
	".view-content",
	".excalidraw-wrapper",
	".excalidraw-container",
].map((selector) => `${selector}:not(.excalidraw *)`);

const STYLE = `
html, body, ${TRANSPARENT_LAYERS.join(", ")}, .excalidraw {
	background: transparent !important;
	border-color: transparent !important;
	box-shadow: none !important;
}
.titlebar { display: none !important; }
/* The window's edge. A light and a dark line, so one of them shows on any desktop. */
html::after {
	content: ""; position: fixed; inset: 0; box-sizing: border-box;
	border: 1px solid #9a9a9a; outline: 1px solid #000a; outline-offset: -2px;
	z-index: 100001; pointer-events: none;
}
/* At fractional display scaling the page can be up to two pixels larger than the
   window, depending on where the window is, and Windows cuts off the rest. */
@media not ((resolution: 1dppx) or (resolution: 2dppx) or (resolution: 3dppx)) {
	html::after { inset: 0 2px 2px 0; }
}
html:not([data-epr-ready]) body > :not(#epr-boot) { opacity: 0 !important; }
html[data-epr-ready] #epr-boot { display: none; }
#epr-boot {
	position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
	max-width: 80%; padding: 10px 16px; border-radius: 8px;
	background: #1e1e1e; color: #ddd; font: 14px system-ui, sans-serif; text-align: center;
	z-index: 100000; pointer-events: none;
}`;

function installPresentation(document) {
	const style = document.createElement("style");
	style.textContent = STYLE;
	document.head.append(style);
	const label = document.createElement("div");
	label.id = "epr-boot";
	label.textContent = "Opening Board…";
	document.body.append(label);
}

const session = readSession(process.argv);
if (session) {
	const configRoot = path.join(session.vaultPath, session.configDir);
	guardConfigFolder(require("original-fs"), configRoot);
	guardConfigFolder(require("fs"), configRoot);
	identifyVault(require("electron").ipcRenderer, session);
	window.__eprTransparentEditor = session;
	window.addEventListener("DOMContentLoaded", () => installPresentation(document), { once: true });
}

module.exports = { ALLOWED_PLUGINS, configRelativePath, guardConfigFolder, overrideConfigContent };
