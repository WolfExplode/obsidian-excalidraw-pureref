---
status: accepted
---

# Keep Boards with thousands of images usable

## Decision

Work per frame must follow what changed, not how much is on the Board. This needs
three layers together; the two upstream ones are kept as patches (see
[patches](../patches/README.md)). The public Excalidraw release still works with
the host plugin, without most of the gain.

- **Host plugin.** Camera-only `onChange` calls skip per-element work
  (`src/scene-revision.ts`). JPEG, PNG, WebP and AVIF are decoded by up to six
  workers. The detail budget is 384 MiB with 8 GB of memory or more, else 192 MiB,
  and large off-screen pictures are evicted first. The front-of-embed overlay
  repaints only when its pixels changed. Per-frame loops never write an unchanged
  DOM attribute.
- **Renderer patch.** Panning shifts finished pixels and draws exposed strips;
  edits redraw only the touched area. During a zoom gesture (`shouldCacheIgnoreZoom`)
  finished pixels are stretched, up to about 2x, and drawn sharply when the gesture
  ends. Prepared images are drawn without a canvas each. Scroll and zoom sit on
  two wrapper elements instead of on every embed.
- **Obsidian Excalidraw patch.** Images load 256 at a time, visible first, and are
  published as they become ready. Mounting an embed no longer triggers a workspace
  layout change per step, and an embed's leaf is not made the active one.

The Extended File Support plugin, in its own repository, also changed: it decodes
TGA, DDS, TIFF, EXR and HDR files, and parses and draws 3D models, in workers. It
falls back to the main thread if its worker cannot start.

### Image bytes, not data URLs

Encoding each file as a data URL, only for the browser to parse it back, was most
of the load time. The Excalidraw patch now keeps one `BitmapContent` per vault
bitmap: its `app://` URL and natural size. `dataURL` is still an ordinary property of
the file, but is read from disk and encoded when first used, to the same string as before. The renderer
and the host's workers load originals from the URL. Code that only draws should use `content`, not `dataURL`. Copying
a file with `{ ...file }` works but encodes it; use `cloneFileData` or `shareDataURL`.

### Originals load only when needed

Opening a Board reads no whole bitmap. The Excalidraw patch learns each size from
the first 64 KB of the file, or from what it remembered last time (IndexedDB
`Excalidraw bitmap sizes <appId>`, per Board, dropped after 90 days unused). The
renderer holds a deferred entry with that size, and loads the original only when
no prepared pixels can stand in, or when cropping or exporting asks for it. With
smooth image navigation off, every original loads; without the host plugin, each
one loads when it is first drawn. So do formats without previews, such as GIF.

Consequences:

- A bitmap that changes on disk is refreshed in an open Board.
- A bitmap deleted while its Board is open shows its preview until the Board is
  reopened. Previously the already loaded original stayed on screen.

The Excalidraw patch also fixes a Board that opened as raw Markdown when reopened
between a save and Obsidian re-indexing the file.

### Stored previews

Workers keep the small tiers (128 px and below) as exact pixels in the IndexedDB
database `excalidraw-pureref-previews`, by path, modification time, file size and
tier, and read them back 256 at a time. It is outside the vault and does not sync. Entries unused for 90 days are
dropped; deleting the database only costs one slower opening.

`ImageDecoder` was 1.8 times faster than `createImageBitmap` on a Blob, but was
rejected: JPEG pixels differed by up to 8/255 and transparent edges by more.

### Attaching to a Board that opens

`attachPerLeafScanner` attaches on Excalidraw's first change after loading, not at the
next 300 ms retry. Per-image work while opening must not search the whole cache, parse
URLs, or read pixels back on the main thread: together these took over a second on the
test Board. Stills for tiny embeds are made in a worker (`src/embed-still-worker.ts`).

### Embeds coming into view

The first pan after opening stuttered because embeds mount when first seen, and
each one restyled the whole window. Three rules keep that cheap:

- A mounted embed sends Obsidian's "layout-change" event, but does not ask for a
  window layout update. That takes the classes off the body and every tab bar and
  puts them back, although an embed changes nothing about the window.
- Every embed keeps an empty place in the page from the start. Obsidian's CSS has
  sibling rules, so inserting one between others restyled all of them.
- Extended File Support reads a `.pur` file only as far as its preview.

Look an embed up with `findEmbed`, inside its own editor. Its id repeats when a
Board is open twice, which used to stop GIFs from being held still there.

### Tiny embeds are drawn on the canvas

Every live embed is page content with browser layers of its own. Zoomed out below
about 3%, the test Board has some 440 of them in view. After each camera move there the
browser needed 0.3 to 0.6 s to get them ready; meanwhile the images had moved and
the embeds had not, and the screen caught up afterwards.

An embed that is at most 64 px on its longest side is therefore drawn as a still on
Excalidraw's canvas, and its live content is hidden but stays mounted. The host makes
the stills (`src/embed-previews.ts`) and the renderer patch asks for them
(`setEmbedPreviewProvider`). The canvas and the live embeds read one list per render,
so an embed is always shown by exactly one of them.

- Only embeds that are one picture have a still: images, GIFs, and the pictures that
  Extended File Support draws. Notes, PDFs, web pages, video, 3D models and rotated
  embeds stay live. So do a single selected embed, an active one, and a GIF under
  the GIF controls.
- Animated images do not move while they are this small.
- A still sits at its embed's place in the z-order, so the front-of-embed overlay,
  which copies the canvas, stays correct.

Same scripted pan at zoom 0.0178, two runs each, stills against live embeds: median
frame 17-20 ms instead of 64, p95 129-139 ms instead of 212-218, and live embeds in
view 7 instead of about 410. The browser's wait for embed layers fell from about 16 ms
per frame to under 2; the 0.3 to 0.6 s waits above were recorded with real input.

The camera and the embed layer were in step at every paint, so moving the canvas
draw into a layout effect would not help. Why Chromium shows the two at different
positions during that wait was not found; a reduced page in Electron 35 and 39 did
not reproduce it.

### Operations on a large selection

Work per operation must be proportional to the selection, never to its square.
Every slow one repeated a whole-Board step for each selected element: undo copied
the element map, the lock overlay recounted its group in every frame, the context
menu rebuilt the list of selected ids, and optimal arrange built a full layout for
each row width it tried. Build a map or a set once, outside the loop.

Do not hand reordered live elements to `updateScene`. Obsidian Excalidraw writes
their new order keys before history compares them, so the change cannot be undone;
Ctrl+] and Ctrl+[ had this fault. Pass copies of the moved elements, without a key.

### Imports

Obsidian runs one file operation at a time and lists the whole folder for each new
file. Imported files share a place in that queue instead, written with a flag that
never overwrites (`src/vault-file-batch.ts` here, `binaryFileBatch.ts` in the
Excalidraw patch). Dropped images are inserted from the bytes already in memory.
PureRef import encodes its flattened PNGs on worker threads.

## Evidence

### Loading and importing

Same Board on an idle machine with a freshly reloaded window, 2026-12-22. Import
targets had 3,700 other attachments. Seconds; import runs are one or two each.

| Operation | Original | Now |
| --- | --- | --- |
| Images known and Board usable | 65 | 1.0-1.3 |
| Everything ready, including animated images | 97 | 3-5 |
| Everything ready, first opening ever (before originals were deferred) | 97 | 16 |
| Drop 200 images (84 MB) on an empty Board | 4.2 | 2.3 |
| Drop the same on this Board | 13.6 | 4.1 |
| Import a 54 MB `.pur` with 165 images | 18.0 | 6-8 |

All 3,986 bitmaps in the Board's folder decoded to identical pixels by URL and by
data URL, and all 3,369 sizes read from headers match the browser's. Deferring
originals left 18 views (rotated, flipped, cropped, transparent, several zooms)
pixel-identical, and took the JavaScript heap from 2,190 MB to about 250 MB. All
Extended File Support images and still 3D models are pixel-identical too. Stored and fresh previews differed by at most 5/255 at rest. Imported
`.pur` elements were identical, and flattened pixels within 1/255.

### Navigation and editing

Milliseconds per frame or per input, median / p95; ranges are over repeated runs.
The busy columns are one round of each build while other programs used most of the
processor, and use scripted edits; the idle columns use real mouse input.

| Operation | Original, idle | Now, idle | Original, busy | Now, busy |
| --- | --- | --- | --- | --- |
| Wheel zoom, 0.1 to 0.8 | 26-28 / 41-419 | 17 / 22-36 | 90 / 1,460 | 25 / 65 |
| Pan at zoom 0.1 | 33-117 / 56-363 | 17 / 23-28 | 86 / 110 | 35 / 51 |
| Pan at zoom 0.6 | 20-23 / 44-67 | 17 / 19-34 | 61 / 134 | 36 / 50 |
| Select | 67 / 90 | 33 / 73 | 72 / 86-99 | 17 / 17-18 |
| Drag 1 or 50 images | 22-75 / 33-181 | 18 / 19-20 | 76-93 / 93-158 | 17-19 / 20-26 |
| Crop one image | - | - | 77 / 88-116 | 17 / 17-22 |

Saving is unchanged: about 0.45 s, pausing the window for about 50 ms at most. The
display refreshes every 17 ms, so an idle median cannot go lower.

At rest, images are as sharp as in the original build or sharper: that one left
some of them blurred. While a Board opens, its longest pauses
(0.2 to 0.5 s) come from laying out embeds and browser compositing.

First pan after opening, 40 frames that bring 39 embeds into view, three runs each:

| | Before | Now |
| --- | --- | --- |
| Median frame | 27-37 ms | 22-23 ms |
| p95 | 143-165 ms | 54-91 ms |
| Frames over 50 ms | 16-18 | 2-4 |

What remains is mostly each embed's own first load, such as Obsidian's PDF viewer.

### Operations with everything selected

The same Board after it grew to 6,293 elements (5,786 images, 506 embeds).
Milliseconds from the key press or click until frames are smooth again, one run each.

| Operation | Before | Now |
| --- | --- | --- |
| Lock | 24,900 | 70 |
| Open the context menu | 14,900 | 90 |
| Undo | 3,100 | 70 |
| Undo a delete | 4,200 | 550 |
| Optimal arrange | 3,100 | 570 |
| Normalize height | 840 | 130 |
| Delete duplicate media | 660 | 220 |
| Bring 1,000 elements forward | 580 | under 45 |
| Select media with duplicates | 510 | under 45 |
| Reset image scale | 260 | 150 |
| Flip | 230 | 140 |
| Align, distribute, gravity arrange | 130-160 | 95-145 |

Undo is the time to undo an align; it was about 3 s after any of these. With 100
elements selected everything takes under 60 ms. Results, compared element by
element, are the same as before.
