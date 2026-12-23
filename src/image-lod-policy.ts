import type { ImageCrop } from "./crop-geometry";

export interface LodImage {
	x: number; y: number; width: number; height: number; angle?: number;
	crop?: ImageCrop | null;
}
export interface LodViewport {
	scrollX: number; scrollY: number; width: number; height: number;
	zoom: { value: number };
}

/** What a renderer build knows of an image that it loads from a file when needed. */
export interface ImageContent {
	/** Path and modification time, where the image can be fetched. */
	url: string;
	byteLength: number;
	mimeType: string;
	/** The first bytes, one character each. */
	signature: string;
	/** Set for images with a size of their own. */
	width?: number; height?: number;
}

/** An image's file, or a data URL from renderers that only have that. */
export type ImageSource = ImageContent | string;

/** Names this version of the file. */
export function imageFileKey(source: ImageSource): string | undefined {
	if (typeof source === "string") return undefined;
	// Parsing is slow for the thousands of images of a large Board, and changes
	// nothing about a URL that is already in this form.
	const plain = /^[a-z]+:\/\/[\w-]+((?:\/(?!\.)(?:[\w\-.~!$&()*+,;=:@]|%(?!2e)[\da-f]{2})*)+)(\?\d+)$/i.exec(source.url);
	const [pathname, search] = plain ? plain.slice(1) : (({ pathname, search }) => [pathname, search])(new URL(source.url));
	return search ? `${source.byteLength}|${pathname}${search}` : undefined;
}

/** Reading `dataURL` loads and encodes the image if the renderer also offers its file. */
export function imageSourceOf(file: { dataURL?: string; content?: ImageContent } | undefined): ImageSource | undefined {
	return file?.content?.mimeType.startsWith("image/") ? file.content : file?.dataURL;
}

/** The displayed size of an image whose file has already been measured. */
export function measuredSize(file: { content?: ImageContent } | undefined): { width: number; height: number } | null {
	const { width, height } = file?.content ?? {};
	return width && height ? { width, height } : null;
}

const fileIsProxySource = new WeakMap<ImageContent, boolean>();

/**
 * Formats a worker can decode to the pixels the renderer would have drawn. MIME
 * labels can be stale, so this reads the file's own signature, here in base64:
 * JPEG FF D8 FF; PNG 89 "PNG"; WebP "RIFF"....  "WEBP"; AVIF "ftypavif". GIF and
 * SVG stay native: a GIF animates, and an SVG has no fixed resolution.
 */
export function isProxySource(source: ImageSource): boolean {
	if (typeof source !== "string") {
		// Runs per image per frame.
		let supported = fileIsProxySource.get(source);
		if (supported === undefined) {
			supported = /^(?:\xff\xd8\xff|\x89PNG\r\n\x1a\n|RIFF[^]{4}WEBP|[^]{4}ftypavif)/.test(source.signature);
			fileIsProxySource.set(source, supported);
		}
		return supported;
	}
	return /^data:image\/[\w.+-]+;base64,(?:\/9j\/|iVBORw0KGgo|UklGR[\w+/]{6}XRUJQ|AAAA[\w+/]GZ0eXBhdmlm)/.test(source);
}

/** Public releases without the display-readiness seam keep their native renderer. */
export function hasImageNavigationSupport(api: {
	setImageRenderSourceProvider?: unknown; refreshImageRenderSources?: unknown;
} | null): boolean {
	return typeof api?.setImageRenderSourceProvider === "function" && typeof api.refreshImageRenderSources === "function";
}

/** Conservative rotated bounds; false positives cost work, false negatives hide detail. */
export function isLodImageVisible(image: LodImage, view: LodViewport): boolean {
	const zoom = view.zoom.value;
	if (!(zoom > 0 && view.width > 0 && view.height > 0)) return false;
	const c = Math.abs(Math.cos(image.angle ?? 0));
	const s = Math.abs(Math.sin(image.angle ?? 0));
	const halfW = (image.width * c + image.height * s) / 2;
	const halfH = (image.width * s + image.height * c) / 2;
	const cx = image.x + image.width / 2 + view.scrollX;
	const cy = image.y + image.height / 2 + view.scrollY;
	return cx + halfW >= 0 && cy + halfH >= 0 &&
		cx - halfW <= view.width / zoom && cy - halfH <= view.height / zoom;
}
