# Smooth image navigation renderer handoff

## Large Boards (current)

Two further patches keep Boards with thousands of images usable:

- [excalidraw-0.18.140-large-boards.patch](excalidraw-0.18.140-large-boards.patch)
  applies on top of the image-navigation patch below (renderer commit `2b5ce9c1`).
- [obsidian-excalidraw-2.28.1-large-boards.patch](obsidian-excalidraw-2.28.1-large-boards.patch)
  applies to consumer tag `2.28.1`.

Build and install as described below. A public Excalidraw update replaces both.

The consumer patch also opens embeds three at a time, when the window is idle
(`src/utils/embedLoadQueue.ts`). All embeds in view mount in one commit, and a Board
with 504 of them used to open every file at once: about 3 frames per second and 9 GB
of memory while loading. The largest embeds in view load first, and closing the Board
drops the ones still waiting.

## Embed previews

[excalidraw-0.18.140-embed-previews.patch](excalidraw-0.18.140-embed-previews.patch)
applies on top of the wheel-zoom patch below. It lets the host plugin draw embeds
that are tiny on screen on the canvas.
Its tests are `embedPreviews.test.ts` and `staticSceneRegions.test.ts` in
`packages/excalidraw/tests`. Without it, every embed stays live.
It also skips link icons smaller than a pixel, which threw an error for every linked
element in every frame below about 7% zoom.

## Zoom gestures

[excalidraw-0.18.140-zoom-gestures.patch](excalidraw-0.18.140-zoom-gestures.patch)
applies on top of the embed-previews patch above. While zooming out, the renderer
copied the whole canvas on almost every step. Those copies made Chromium collect
garbage about every 0.7 s, at 0.1 s each on a large heap. It now copies only when many
elements would have to be drawn again, or when little of the old picture is left, and
always into the same canvas. Zooming in stretches finished pixels up to about 4x, not
2x, and link icons are not made again until the gesture ends.

Its tests are in `packages/excalidraw/tests/staticSceneRegions.test.ts`.

## Camera moves on large Boards

[excalidraw-0.18.140-camera-moves.patch](excalidraw-0.18.140-camera-moves.patch)
applies on top of the zoom-gestures patch above.

- Chromium keeps about 2,000 separate images on the GPU. A view with more sent all of
  them there again for every full redraw: 160 ms for 5,600 images. Images up to 64 px
  are now drawn from packed sheets (`packages/element/src/imageSheet.ts`), in 10 ms.
- When only the camera moved, `App.renderEmbeddables` returns the same React node for
  each embed, so React skips it.
- During a zoom gesture, an embed drawn as a still stays one until the gesture ends.
- A row of images scrolling in no longer makes the redrawn area the whole canvas.

Its tests are `imageSheet.test.ts` in `packages/element/tests`, and `embedPreviews.test.ts`
and `staticSceneRegions.test.ts` in `packages/excalidraw/tests`.

## Board layer (prototype)

[excalidraw-0.18.140-board-layer.patch](excalidraw-0.18.140-board-layer.patch)
applies on top of the camera-moves patch above. It adds `setBoardLayer`: the host
plugin draws images and embed stills on the GPU (`src/board-layer.ts`), below the
canvas and during the canvas's own draw, so both always show the same camera.

The z-order holds across them (`planOrder` in `src/board-layer-plan.ts`). What
Excalidraw draws goes above the layer, or on a second canvas below it where a picture
covers it. If it is over one picture and under another, an opaque upper picture gets an
opening in Excalidraw's canvas, and a see-through one is drawn by Excalidraw.

It is off by default. **Toggle GPU drawing for this Board (experimental)** switches it
per Board, on this device. The small pictures are saved in IndexedDB, outside the vault.

Known limits:

- Many see-through images over a shape that is itself over a picture are drawn by
  Excalidraw, at its usual speed.
- Embeds up to 160 px on screen are stills, so animated ones stand still.
- Images sharpen once the camera has stopped.
- The eyedropper does not see what the layer draws.

Its tests are `boardLayer.test.ts` in `packages/excalidraw/tests`, and the host's
`tests/board-layer-plan.test.ts`.

## Wheel zoom minimum

[excalidraw-0.18.140-wheel-zoom-minimum.patch](excalidraw-0.18.140-wheel-zoom-minimum.patch)
applies on top of the large-boards renderer patch. Without it, wheel zoom stops at
10% whatever Obsidian Excalidraw's **Minimum zoom** setting says; the toolbar
buttons already follow the setting. With it, the wheel follows the setting too.
Below 10%, each wheel step changes the zoom by a quarter instead of a fixed
5 points. Steps above 10% are unchanged, and a zoom that crosses 10% stops there first.

The host plugin now handles wheel zoom itself (`src/wheel-zoom.ts`), so this patch
only matters for zooming with the wheel button held, or with the host plugin disabled.

Its test is `packages/excalidraw/tests/wheelZoomLimits.test.ts`. The upstream
`wheel.test.tsx` cannot load in this fork, because `createTestHook` is commented out.

The host plugin can run against public Obsidian Excalidraw, but worker-backed
JPEG navigation requires the narrow renderer changes in
[excalidraw-0.18.140-image-navigation.patch](excalidraw-0.18.140-image-navigation.patch).
The complete source delta is preserved here because `reference/` is gitignored.
Apply this patch alone; it replaces the earlier experimental patches.

## Matched source and build

- Renderer repository: `https://github.com/zsviczian/excalidraw.git`.
- Base npm 0.18.140 commit: `6a4e51cc8e343f484f47d306ac9c09e1db515cb0`.
- Renderer source: `reference/excalidraw-obsidian`, branch `codex/image-lod-140`.
- Paired implementation commit: `2b5ce9c1afb970357a0ac78ebf30e73825101fe5`.
- Consumer repository: `https://github.com/zsviczian/obsidian-excalidraw-plugin.git`.
- Consumer tag: `2.28.1`, commit `128a9ef4`; use a separate checkout such as
  `reference/obsidian-excalidraw-plugin-render-cache-test` to preserve other work.

With the renderer checked out at the exact base commit and dependencies installed
using Node 22+ and Corepack Yarn, apply the patch and build:

```powershell
git -C reference/excalidraw-obsidian apply ../../docs/patches/excalidraw-0.18.140-image-navigation.patch
corepack yarn --cwd reference/excalidraw-obsidian/packages/excalidraw build:obsidian
```

The build must produce all four files under `packages/excalidraw/dist/obsidian`:
`excalidraw.development.js`, `excalidraw.development.css`,
`excalidraw.production.min.js`, and `excalidraw.production.min.css`.

Install the matched consumer's normal dependencies, then copy those four files
into its ignored `node_modules/@zsviczian/excalidraw/dist/obsidian` directory.
Build the consumer with `npm run build` and use its generated `dist/main.js`
and `dist/styles.css` together. Do not edit the generated bundle, change the
consumer's manifest/version/settings, or replace an unrelated checkout's source.
The verified consumer bundle is 4,989,933 bytes. Local artifact copying changes
no dependency declaration or lockfile and does not publish a release.

For installation, disable the host plugin first, then Obsidian Excalidraw. Back
up the installed `main.js` and `styles.css`; copy both generated files into the
installed Excalidraw directory. Enable Excalidraw, then the host plugin. The
host automatically prepares previews if both provider callbacks are present.
**A public Excalidraw update replaces this custom renderer.** In that case the
host reports navigation optimization as unavailable and uses native rendering.

## Checks and scope

Run host `npm run verify`. In the renderer run `yarn test:update` with the three
`packages/element/tests/image{RenderSource,ZoomCache,ZoomRenderer}.test.ts` files,
helper/test lint, the Obsidian build and `yarn test:typecheck`. The full renderer
typecheck currently has 365 unchanged baseline errors; report them rather than
claiming a clean monorepo typecheck. The focused renderer suite has 14 tests.

The setting **Smooth image navigation** defaults on and persists through reload.
`getDiagnostics().imageNavigation` distinguishes `active`, `disabled`,
`unavailable` and `waiting-for-editor`, with per-view preview/detail counters.
Original files, elements, history and export pixels remain authoritative.

The host verification passes with 243 tests and one existing skip. The cleaned
renderer build, generated declarations, 14 focused tests and helper/test lint
pass. Live reload confirms automatic activation, persisted disabled/enabled
preferences, worker release on disable, all 484 JPEG previews restored without
errors, and unchanged original file bytes, image elements and Board geometry.
Reloading Excalidraw changed version/nonce metadata on 48 embeddables; no content,
geometry or element order changed. That reload metadata is separate from display
pixel preparation. The installed pre-cleanup renderer backup is under
`C:/Users/WXP/.codex/tmp/board-profile/excalidraw-before-image-navigation-20261010/`.

This commits a supported paired local implementation, not a published package
handoff. Before broader distribution,
check cold startup, image replacement and transforms, PNG export, Board switches,
disable/re-enable, closing during decode and editable Popout teardown. Mixed-DPI
Popouts need separate validation. The most likely regression is soft detail
under memory pressure; native sources and unrelated main-thread work can still
pause navigation.
