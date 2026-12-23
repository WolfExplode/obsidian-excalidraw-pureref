import { Plugin } from "obsidian";
import { registerBoardActivityCleanup } from "src/board-activity";
import { GeometryStore } from "src/geometry-store";
import { ExcalidrawPureRefSettingTab } from "src/settings-tab";
import { getActiveExcalidrawFile, getActiveExcalidrawLeaf } from "src/excalidraw-view";
import { exportSelectedMedia } from "src/media-export";
import { importPureRefFile, promptPureRefDrop } from "src/pur2-import";
import { exportBoardToPureRef } from "src/pur1-export";
import { attachBoardGestures } from "src/board-gestures";
import { attachDropBridge } from "src/drop-bridge";
import { attachInsertModalAutoConfirm } from "src/insert-modal-autoconfirm";
import { attachImportConflictBatch } from "src/import-conflict-batch";
import { attachVideoAspectCorrector } from "src/video-aspect";
import { attachMediaAutoPack } from "src/media-auto-pack";
import { attachGifControls } from "src/gif-controls";
import { attachEmbedPreviews } from "src/embed-previews";
import { attachGifFreeze } from "src/gif-freeze";
import { attachSelectionStatus } from "src/selection-status";
import { attachBoardSearch } from "src/board-search";
import { attachBoardLayer } from "src/board-layer";
import { attachImageNavigation } from "src/image-navigation";
import { ImageNavigationSettings } from "src/image-navigation-settings";
import { attachFrontOfEmbedRendering } from "src/front-of-embed-view";
import { installCropDebugHook } from "src/crop-drag";
import { attachRotationResetHotkey } from "src/rotation-reset-hotkey";
import { HotkeyStore } from "src/hotkey-store";
import { syncObsidianHotkeys } from "src/hotkey-sync";
import { PluginDataWriter } from "src/plugin-data-writer";
import { SwitchSetting } from "src/switch-setting";
import { attachUnsupportedEmbedGuard } from "src/unsupported-embeds";
import { TransparentEditorHost } from "src/transparent-editor";
import { getTransparentEditorSession, TransparentEditorPage } from "src/transparent-editor-page";

/**
 * The only persisted state is per-Board window geometry (GeometryStore),
 * user hotkey overrides (HotkeyStore), and two on/off preferences (SwitchSetting). Every plugin
 * hotkey — including the ones backed by a real Obsidian command — is
 * configurable from the plugin's own Settings tab (settings-tab.ts), which is
 * the single place to see and rebind all of them; syncObsidianHotkeys keeps
 * Obsidian's own command hotkeys in lockstep with that store instead of
 * relying on Settings → Hotkeys.
 */
export default class ExcalidrawPureRefPlugin extends Plugin {
	geometry!: GeometryStore;
	hotkeys!: HotkeyStore;
	imageNavigation!: ImageNavigationSettings;
	/** Whether a hidden window is kept ready, so that the Transparent editor opens at once. */
	transparentEditorStandby!: SwitchSetting;
	/** Set in a normal Obsidian window; opens the Transparent editor. */
	private transparentEditor: TransparentEditorHost | null = null;
	/** Set only inside the Transparent editor's own window. */
	private transparentEditorPage: TransparentEditorPage | null = null;
	private diagnosticEvents: Array<{ timestamp: number; type: string; data: unknown }> = [];
	imageNavigationDiagnostics: () => unknown = () => ({ enabled: false, status: "inactive" });
	boardLayerDiagnostics: () => unknown = () => [];

	recordDiagnostic(type: string, data: unknown = {}): void {
		this.diagnosticEvents.push({ timestamp: Date.now(), type, data });
		if (this.diagnosticEvents.length > 2000) this.diagnosticEvents.splice(0, this.diagnosticEvents.length - 2000);
	}

	getDiagnostics(): unknown {
		return {
			pluginId: this.manifest.id,
			loaded: true,
			transparentEditor: this.transparentEditor?.getOpenFilePath() ?? null,
			imageNavigation: this.imageNavigationDiagnostics(),
			boardLayer: this.boardLayerDiagnostics(),
			events: this.diagnosticEvents.slice(),
		};
	}

	async onload(): Promise<void> {
		registerBoardActivityCleanup(this);
		this.recordDiagnostic("plugin-load");
		// One writer serializes every read-modify-write transaction against this
		// plugin's data.json; the domain stores retain their own state/interfaces.
		const dataWriter = new PluginDataWriter(this);
		this.geometry = new GeometryStore(dataWriter);
		await this.geometry.load();

		this.hotkeys = new HotkeyStore(dataWriter);
		await this.hotkeys.load();
		this.imageNavigation = new ImageNavigationSettings(dataWriter);
		await this.imageNavigation.load();

		this.transparentEditorStandby = new SwitchSetting(dataWriter, "transparentEditorStandby");
		await this.transparentEditorStandby.load();

		if (getTransparentEditorSession()) {
			this.transparentEditorPage = new TransparentEditorPage(this);
		} else {
			this.transparentEditor = new TransparentEditorHost(this);
		}
		const editorPage = this.transparentEditorPage;

		// Every PureRef Board gesture (pack, z-order, opacity, hold-C crop, flip,
		// alt-drag blocking, modal transforms, Normalize) bound to this window
		// in one call.
		this.register(attachBoardGestures(window, this.app, {
			hotkeys: this.hotkeys,
			opacity: editorPage ? { onNoSelection: (direction) => editorPage.adjustOpacity(direction) } : undefined,
		}));

		// Refit freshly-inserted local media (videos/animated images) to their true
		// aspect ratio across every Excalidraw view — main window and popouts. Hooks
		// each view's scene changes, so it needs no drop listener.
		// Before everything that asks for a Board's layer.
		this.register(attachBoardLayer(this));
		this.register(attachVideoAspectCorrector(this));
		this.register(attachUnsupportedEmbedGuard(this.app));
		// Keep a multi-file import compact, like PureRef. The observer only packs
		// media newly created by an import; it seeds existing Board content first.
		this.register(attachMediaAutoPack(this));
		this.register(attachGifControls(this));
		this.register(attachGifFreeze(this));
		this.register(attachEmbedPreviews(this));
		this.register(attachSelectionStatus(this));
		this.register(attachBoardSearch(this));
		this.register(attachImageNavigation(this));
		this.register(attachImportConflictBatch(window.document));
		// Sanitize wikilink-unsafe characters out of dropped attachment filenames. Only
		// intervenes when a name needs it; Excalidraw imports everything else itself.
		this.register(attachDropBridge(window.document, {
			onPureRefDrop: (event, files, link) => promptPureRefDrop(this, event, files, link),
		}));
		// Makes elements already in front of an embeddable per scene z-order
		// actually render in front of it, by copying Excalidraw's own static canvas
		// onto a DOM overlay through a mask of those elements' shapes. Spans the main
		// window and every Popout via the same leaf-scanner lifecycle as the
		// correctors above.
		this.register(attachFrontOfEmbedRendering(this));

		// The console hook (window.__eprCropDebug) stays available to drive the
		// hold-C crop primitive (bound above via attachBoardGestures) without a
		// pointer gesture.
		this.register(installCropDebugHook(this.app));
		// Own Alt+R through Obsidian's keymap while a Board is active, where it
		// resets selected rotation. The binding is released everywhere else, so
		// another command using Alt+R keeps working outside Boards. One keymap
		// registration covers the main window and every Popout.
		this.register(attachRotationResetHotkey(this));

		// Skip the Excalidraw "Insert File From Vault" popup when it offers only one
		// option (e.g. a dropped video → "as Embeddable").
		this.register(attachInsertModalAutoConfirm(window.document));

		this.addCommand({
			id: "toggle-transparent-editor",
			name: "Toggle transparent editor",
			checkCallback: (checking) => {
				if (editorPage) {
					if (!checking) editorPage.close();
					return true;
				}
				const file = getActiveExcalidrawFile(this.app);
				if (!file && !this.transparentEditor?.isOpen()) return false;
				if (!checking) void this.transparentEditor?.toggle(file);
				return true;
			},
		});

		this.addCommand({
			id: "decrease-transparent-editor-opacity",
			name: "Decrease transparent editor opacity",
			checkCallback: (checking) => {
				if (!editorPage) return false;
				if (!checking) editorPage.adjustOpacity(-1);
				return true;
			},
		});

		this.addCommand({
			id: "increase-transparent-editor-opacity",
			name: "Increase transparent editor opacity",
			checkCallback: (checking) => {
				if (!editorPage) return false;
				if (!checking) editorPage.adjustOpacity(1);
				return true;
			},
		});

		// Deliberately reassigns Excalidraw's own Ctrl+Shift+E ("Export image" dialog)
		// the same way the opacity commands above already reassign its Ctrl+-/Ctrl+=
		// zoom shortcuts: an Obsidian command's own hotkey wins over Excalidraw's
		// internal bubble-phase handler, so no DOM-capture trick is needed here.
		this.addCommand({
			id: "export-selected-media",
			name: "Export selected media to folder",
			checkCallback: (checking) => {
				const leaf = getActiveExcalidrawLeaf(this.app);
				if (!leaf) return false;
				if (checking) return true;
				void exportSelectedMedia(this.app, leaf);
				return true;
			},
		});

		this.addCommand({
			id: "import-pureref-file",
			name: "Import PureRef file into current Board",
			checkCallback: (checking) => {
				const leaf = this.app.workspace.getMostRecentLeaf();
				if (!getActiveExcalidrawFile(this.app) || !leaf) return false;
				if (checking) return true;
				void importPureRefFile(this, leaf, leaf.view.containerEl.ownerDocument.defaultView ?? window);
				return true;
			},
		});

		this.addCommand({
			id: "export-board-images-to-pureref",
			name: "Export Board images and text to PureRef file (1.x)",
			checkCallback: (checking) => {
				const leaf = this.app.workspace.getMostRecentLeaf();
				if (!getActiveExcalidrawFile(this.app) || !leaf) return false;
				if (checking) return true;
				void exportBoardToPureRef(this.app, leaf, "1.x");
				return true;
			},
		});

		this.addCommand({
			id: "export-board-to-pureref-2x",
			name: "Export Board images and text to PureRef file (2.x)",
			checkCallback: (checking) => {
				const leaf = this.app.workspace.getMostRecentLeaf();
				if (!getActiveExcalidrawFile(this.app) || !leaf) return false;
				if (checking) return true;
				void exportBoardToPureRef(this.app, leaf, "2.x");
				return true;
			},
		});

		// The commands above are registered with no static hotkey: their
		// binding is driven entirely by HotkeyStore/settings-tab.ts, applied here
		// and re-applied on every settings change so the plugin's own hotkey UI
		// is the single source of truth instead of Settings → Hotkeys.
		syncObsidianHotkeys(this, this.hotkeys);
		this.register(this.hotkeys.onChange(() => syncObsidianHotkeys(this, this.hotkeys)));

		this.addSettingTab(new ExcalidrawPureRefSettingTab(this.app, this));
	}

	onunload(): void {
		this.recordDiagnostic("plugin-unload");
		// Saves and closes the window; its Board's file is then current on disk.
		this.transparentEditor?.close();
	}
}
