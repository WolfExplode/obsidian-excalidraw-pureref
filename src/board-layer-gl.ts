import { cellOf, FLOATS, MEDIUM_CELL, PAGE_SIDE, pagesFor } from "./board-layer-plan";

const VERTEX = `#version 300 es
precision highp float;
layout(location=0) in vec4 box; layout(location=1) in vec4 uvBox; layout(location=2) in vec4 look; layout(location=3) in float radius;
uniform vec3 camera; uniform vec2 view;
out vec2 uv; out vec2 local; flat out vec4 uvs; flat out vec3 shape; flat out vec4 style;
void main() {
	vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
	vec2 offset = (corner - .5) * box.zw;
	float s = sin(look.x), c = cos(look.x);
	vec2 at = box.xy + box.zw * .5 + camera.xy + vec2(offset.x * c - offset.y * s, offset.x * s + offset.y * c);
	vec2 clip = at * camera.z / view * 2. - 1.;
	gl_Position = vec4(clip.x, -clip.y, 0, 1);
	uv = mix(uvBox.xy, uvBox.zw, corner);
	uvs = vec4(min(uvBox.xy, uvBox.zw), max(uvBox.xy, uvBox.zw));
	local = offset * camera.z; shape = vec3(box.zw * .5, radius) * camera.z; style = look;
}`;
/** A mip level blends neighbouring pixels, so samples keep half a pixel of that level from the edge. */
const FRAGMENT = `#version 300 es
precision highp float; precision highp sampler2DArray;
uniform sampler2DArray images; uniform sampler2DArray embeds; uniform sampler2DArray medium; uniform sampler2D detail; uniform vec3 empty;
in vec2 uv; in vec2 local; flat in vec4 uvs; flat in vec3 shape; flat in vec4 style;
out vec4 color;
void main() {
	vec2 dx = dFdx(uv), dy = dFdy(uv);
	if (style.w > 3.5) color = vec4(empty, 1);
	else if (style.w > 2.5) color = textureGrad(detail, clamp(uv, uvs.xy, uvs.zw), dx, dy);
	else {
		float side = float(${PAGE_SIDE});
		float inset = clamp(max(length(dx), length(dy)) * side, 1., 4.) * .5 / side;
		vec2 low = uvs.xy + inset, high = uvs.zw - inset;
		vec3 at = vec3(clamp(uv, min(low, high), max(low, high)), style.y);
		color = style.w < .5 ? textureGrad(images, at, dx, dy) : style.w < 1.5 ? textureGrad(embeds, at, dx, dy) : textureGrad(medium, at, dx, dy);
	}
	vec2 q = abs(local) - shape.xy + shape.z;
	float edge = length(max(q, 0.)) + min(max(q.x, q.y), 0.) - shape.z;
	color *= clamp(.5 - edge, 0., 1.) * style.z;
}`;

export interface Batch { start: number; count: number; texture: WebGLTexture | null }

function configure(gl: WebGL2RenderingContext, target: number, maxLevel?: number): void {
	gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
	gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
	gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
	gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, maxLevel === undefined ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR_MIPMAP_NEAREST);
	if (maxLevel !== undefined) gl.texParameteri(target, gl.TEXTURE_MAX_LEVEL, maxLevel);
}

/** Many small pictures of up to `cell` pixels a side, in one texture. */
export class TilePool {
	private texture: WebGLTexture | null = null;
	private pages = 0;
	private free: number[] = [];
	private stale = false;
	/** Cells handed out so far, free ones included. */
	count = 0;
	constructor(private gl: WebGL2RenderingContext, private unit: number, readonly cell: number) { this.reserve(1); }

	/** Makes room for `count` cells, keeping what is there. */
	reserve(count: number): void {
		const { gl } = this, pages = Math.max(1, pagesFor(count, this.cell));
		if (pages <= this.pages) return;
		const old = this.texture;
		this.texture = gl.createTexture();
		this.bind();
		gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 3, gl.RGBA8, PAGE_SIDE, PAGE_SIDE, pages);
		configure(gl, gl.TEXTURE_2D_ARRAY, 2);
		if (old) {
			const buffer = gl.createFramebuffer();
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, buffer);
			for (let page = 0; page < this.pages; page++) {
				gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, old, 0, page);
				gl.copyTexSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, page, 0, 0, PAGE_SIDE, PAGE_SIDE);
			}
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
			gl.deleteFramebuffer(buffer);
			gl.deleteTexture(old);
		}
		this.pages = pages;
		this.stale = true;
	}
	bind(): void { this.gl.activeTexture(this.gl.TEXTURE0 + this.unit); this.gl.bindTexture(this.gl.TEXTURE_2D_ARRAY, this.texture); }
	take(): number {
		const index = this.free.pop() ?? this.count++;
		if (pagesFor(index + 1, this.cell) > this.pages) this.reserve(Math.ceil((index + 1) * 1.5));
		return index;
	}
	release(index: number): void { this.free.push(index); }
	set(index: number, bitmap: ImageBitmap): void {
		const { gl } = this, { page, x, y } = cellOf(index, this.cell);
		this.bind();
		gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, x, y, page, bitmap.width, bitmap.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
		this.stale = true;
	}
	/** Smaller versions follow once per frame at most, not once per picture. */
	refresh(): void { if (this.stale) { this.stale = false; this.bind(); this.gl.generateMipmap(this.gl.TEXTURE_2D_ARRAY); } }

	/** The used rows of each page. */
	private rows(page: number): number {
		const last = cellOf(Math.max(0, this.count - 1), this.cell);
		return page < last.page ? PAGE_SIDE : Math.min(PAGE_SIDE, last.y + this.cell + 1);
	}
	/** Copies the pixels out without holding up a frame. */
	async read(win: Window): Promise<ArrayBuffer[]> {
		const { gl } = this, pages = pagesFor(this.count, this.cell), out: ArrayBuffer[] = [];
		for (let page = 0; page < pages; page++) {
			const rows = this.rows(page), size = PAGE_SIDE * rows * 4;
			const frame = gl.createFramebuffer(), pack = gl.createBuffer();
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, frame);
			gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, this.texture, 0, page);
			gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
			gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
			gl.readPixels(0, 0, PAGE_SIDE, rows, gl.RGBA, gl.UNSIGNED_BYTE, 0);
			gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
			gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
			gl.deleteFramebuffer(frame);
			const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
			gl.flush();
			while (!gl.isContextLost() && gl.getSyncParameter(fence, gl.SYNC_STATUS) !== gl.SIGNALED) await new Promise<void>(resolve => win.requestIdleCallback(() => resolve()));
			gl.deleteSync(fence);
			if (gl.isContextLost()) throw new Error("The graphics context was lost");
			const pixels = new Uint8Array(size);
			gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
			gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
			gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
			gl.deleteBuffer(pack);
			out.push(pixels.buffer);
		}
		return out;
	}
	write(count: number, pages: ArrayBuffer[]): void {
		const { gl } = this;
		this.reserve(count); this.count = count; this.bind();
		pages.forEach((pixels, page) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, page, PAGE_SIDE, pixels.byteLength / PAGE_SIDE / 4, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels)));
		this.stale = true;
	}
	dispose(): void { this.gl.deleteTexture(this.texture); }
	/** Marks every cell free that nothing refers to. */
	keepOnly(used: ReadonlySet<number>): void { this.free = []; for (let i = 0; i < this.count; i++) if (!used.has(i)) this.free.push(i); }
}

/** One WebGL canvas that draws a list of pictures under a camera. */
export class LayerRenderer {
	readonly gl: WebGL2RenderingContext;
	private program: WebGLProgram;
	private buffer: WebGLBuffer | null;
	private uniforms: Record<"camera" | "view" | "empty", WebGLUniformLocation | null>;
	images: TilePool;
	readonly embeds: TilePool;
	/** Images shown larger than their tile in `images`, but not by much. */
	readonly medium: TilePool;
	constructor(readonly canvas: HTMLCanvasElement) {
		// Kept after each frame, because front-of-embed rendering copies from it.
		const gl = canvas.getContext("webgl2", { alpha: true, antialias: false, depth: false, preserveDrawingBuffer: true });
		if (!gl) throw new Error("WebGL 2 is unavailable");
		this.gl = gl;
		const program = this.program = gl.createProgram()!;
		for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
			const shader = gl.createShader(type)!;
			gl.shaderSource(shader, source); gl.compileShader(shader);
			if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? "Shader failed");
			gl.attachShader(program, shader);
		}
		gl.linkProgram(program);
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? "Program failed");
		gl.useProgram(program);
		const at = (name: string) => gl.getUniformLocation(program, name);
		this.uniforms = { camera: at("camera"), view: at("view"), empty: at("empty") };
		gl.uniform1i(at("images"), 0); gl.uniform1i(at("embeds"), 1); gl.uniform1i(at("detail"), 2); gl.uniform1i(at("medium"), 3);
		this.buffer = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
		for (let i = 0; i < 4; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribDivisor(i, 1); }
		gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		this.images = new TilePool(gl, 0, 32);
		this.embeds = new TilePool(gl, 1, MEDIUM_CELL);
		this.medium = new TilePool(gl, 3, MEDIUM_CELL);
	}
	/** Starts over with image tiles of another size. */
	resetImages(cell: number): void { this.images.dispose(); this.images = new TilePool(this.gl, 0, cell); }
	upload(instances: Float32Array): void { this.gl.bufferData(this.gl.ARRAY_BUFFER, instances, this.gl.DYNAMIC_DRAW); }
	createDetail(bitmap: ImageBitmap): WebGLTexture {
		const { gl } = this, texture = gl.createTexture()!;
		gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
		gl.generateMipmap(gl.TEXTURE_2D); configure(gl, gl.TEXTURE_2D);
		return texture;
	}
	draw(batches: readonly Batch[], camera: { scrollX: number; scrollY: number; zoom: number }, scale: number, dark: boolean): void {
		const { gl, canvas } = this;
		for (const pool of [this.images, this.embeds, this.medium]) { pool.refresh(); pool.bind(); }
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
		gl.uniform3f(this.uniforms.camera, camera.scrollX, camera.scrollY, camera.zoom * scale);
		gl.uniform2f(this.uniforms.view, canvas.width, canvas.height);
		const gray = (dark ? 0x2e : 0xe7) / 255;
		gl.uniform3f(this.uniforms.empty, gray, gray, gray);
		gl.activeTexture(gl.TEXTURE2);
		for (const { start, count, texture } of batches) {
			if (texture) gl.bindTexture(gl.TEXTURE_2D, texture);
			const base = start * FLOATS * 4;
			for (let i = 0; i < 4; i++) gl.vertexAttribPointer(i, i < 3 ? 4 : 1, gl.FLOAT, false, FLOATS * 4, base + i * 16);
			gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
		}
	}
	dispose(): void { this.gl.getExtension("WEBGL_lose_context")?.loseContext(); this.canvas.remove(); }
}
