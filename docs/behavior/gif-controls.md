# GIF playback and frame extraction

Select one local GIF embeddable on an editable Board to reveal Play/Pause,
previous/next frame, a frame scrubber, playback speed (0.25×–4×), and Extract.
Stepping, scrubbing, and extraction pause playback. Extract saves the displayed
full-resolution frame as a PNG in the configured attachment location and inserts
it beside the GIF in one undoable Excalidraw Automate operation.

The controls attach through the shared per-leaf scanner in the main window and
editable Popouts. Chromium's native ImageDecoder composites GIF frames (including
disposal and transparency); each decoded frame is closed immediately after
drawing. No full-animation bitmap cache is retained. A temporary canvas inside
the native embeddable retains upstream placement, opacity, clipping, and z-order.
The original GIF is unchanged. Playback loops with the GIF's frame durations.

Playback state is per open view and is not written to the Board. Deselecting hides
the toolbar but retains the paused frame or controlled playback until the view
closes. Unloading the host plugin restores the native GIF image. Image elements,
remote GIFs, multi-selection, and the F10 read-only window do not expose controls.
An unavailable native decoder leaves the original image visible and shows a Notice.

New extracted images use upstream Excalidraw Automate to register and persist
their files, following the existing PureRef import path. Before insertion, failures
delete only the newly created PNG. Once insertion has started, an unconfirmed
outcome retains the PNG to avoid deleting a possibly referenced attachment.

## Boards with many GIFs

Chromium decodes every visible GIF at its full size, however small it is drawn.
`src/gif-freeze.ts` therefore limits how many animate at once: the GIFs shown
largest play until their combined native size reaches 4 megapixels
(`GIF_PLAYBACK_BUDGET` in `src/gif-budget.ts`), and the rest show a still frame. The still is the first
frame, or the fullest of eight sampled frames when the first is empty.
The largest always plays, and so does a GIF that is selected on its own, hovered
as an active embed, or already under the GIF controls. Zooming in leaves fewer
GIFs on screen, so they resume. A GIF of at most 64 px on screen is drawn as a still
on the canvas instead; see [ADR 0018](../adr/0018-large-boards.md). Nothing is written to the Board, and unloading
the plugin restores native playback. Animated WebP/APNG, remote GIFs and the F10
read-only window are not limited.

Measured on a Board with 178 visible GIFs (40 MP): 3,698 frames decoded in four
seconds, using 13 CPU-seconds, with the main thread waiting on commits for 37% of
that time. Chromium 138 has no CSS control for pausing animated images, so the
still is a small canvas over the hidden image.

The limit helps navigation less. An identical scripted pan and zoom, run twice
each way with the plugin off and on (2026-12-21), cut decoding from about 15.7 to
1.6 CPU-seconds and halved main-thread long tasks, but the frame rate only rose
from 13 to 15 fps. The next cause was restyling every embed on each zoom step; see
[Excalidraw embeds and `--scene-zoom`](../integrations/excalidraw-embed-scene-zoom.md).

Manual verification: select a GIF in each editable window, pause, scrub quickly,
change speed, extract, undo/redo, and reopen the Board to confirm PNG persistence.
Close the Board or disable the host plugin during decoding to check cleanup.
