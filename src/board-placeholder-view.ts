import { ItemView, type ViewStateResult, type WorkspaceLeaf } from "obsidian";
import type { TransparentEditorHost } from "./transparent-editor";

export const BOARD_PLACEHOLDER_VIEW_TYPE = "excalidraw-pureref-board-placeholder";

/** Stands in for a Board's tab while that Board is out in the Transparent editor. */
export class BoardPlaceholderView extends ItemView {
	filePath = "";

	constructor(leaf: WorkspaceLeaf, private readonly editor: TransparentEditorHost) {
		super(leaf);
	}

	getViewType(): string {
		return BOARD_PLACEHOLDER_VIEW_TYPE;
	}

	getDisplayText(): string {
		return this.filePath.split("/").pop() || "Board";
	}

	getIcon(): string {
		return "picture-in-picture-2";
	}

	getState(): Record<string, unknown> {
		return { file: this.filePath };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const { file } = (state ?? {}) as { file?: unknown };
		if (typeof file === "string") this.filePath = file;
		await super.setState(state, result);
	}

	async onOpen(): Promise<void> {
		const content = this.contentEl.createDiv({ cls: "epr-board-placeholder" });
		content.createEl("p", { text: "This Board is open in the transparent editor." });
		const buttons = content.createDiv({ cls: "epr-board-placeholder-buttons" });
		buttons.createEl("button", { text: "Show window" }).addEventListener("click", () => this.editor.focus());
		buttons
			.createEl("button", { text: "Edit here instead", cls: "mod-cta" })
			.addEventListener("click", () => this.editor.close());
	}
}
