/** The parts of CSSStyleDeclaration this needs, so it can be tested without a DOM. */
export interface StyleTarget {
	setProperty(name: string, value: string | null, priority?: string): void;
}

/**
 * Stops one element's style from receiving `--scene-zoom`, and returns the undo.
 *
 * Excalidraw's Obsidian plugin writes that variable on every embed at every zoom
 * step, and each write restyles everything inside the embed. Only for embeds
 * whose content cannot read it. See docs/integrations/excalidraw-embed-scene-zoom.md.
 *
 * Shadows the method on this one object; the shared prototype is untouched.
 */
export function muteSceneZoom(style: StyleTarget): () => void {
	const native = style.setProperty;
	const muted: StyleTarget["setProperty"] = function (this: StyleTarget, name, value, priority) {
		if (name !== "--scene-zoom") native.call(this, name, value, priority);
	};
	style.setProperty = muted;
	return () => {
		// Someone else may have wrapped it since; theirs is not ours to remove.
		if (style.setProperty === muted) delete (style as Partial<StyleTarget>).setProperty;
	};
}
