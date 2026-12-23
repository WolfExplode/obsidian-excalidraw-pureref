import { TFile, WorkspaceLeaf, type App } from "obsidian";

/**
 * An embed of a file type that nothing in Obsidian can show makes Obsidian open the
 * file in another app instead, which asks the user first. For a Board that means a
 * prompt per such file, just from looking at it. Say so inside the embed instead.
 *
 * Only a leaf outside every window's tabs that is still empty is an embed being
 * filled. Opening such a file from a tab or a link still goes to the other app.
 */
export function attachUnsupportedEmbedGuard(app: App): () => void {
	const { workspace } = app;
	const { viewRegistry } = app as unknown as { viewRegistry: { getTypeByExtension(extension: string): string | undefined } };
	const roots = () => {
		const { rootSplit, leftSplit, rightSplit, floatingSplit } = workspace as unknown as Record<string, unknown>;
		return [rootSplit, leftSplit, rightSplit, floatingSplit];
	};
	const isTab = (leaf: WorkspaceLeaf) => {
		const known = roots();
		let parent = (leaf as unknown as { parent?: unknown }).parent;
		while (parent && !known.includes(parent)) parent = (parent as { parent?: unknown }).parent;
		return !!parent;
	};
	const prototype = WorkspaceLeaf.prototype;
	const original = prototype.openFile;
	const guarded: typeof original = async function (this: WorkspaceLeaf, file, ...rest) {
		if (!(file instanceof TFile) || viewRegistry.getTypeByExtension(file.extension) ||
			this.view?.getViewType() !== "empty" || isTab(this)) {
			return original.call(this, file, ...rest);
		}
		const { containerEl } = this.view;
		containerEl.empty();
		containerEl.createDiv({ cls: "epr-unsupported-embed", text: `${file.name} has no preview.` });
	};
	prototype.openFile = guarded;
	return () => {
		if (prototype.openFile === guarded) prototype.openFile = original;
	};
}
