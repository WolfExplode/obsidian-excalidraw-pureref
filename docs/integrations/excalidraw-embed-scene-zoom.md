# Excalidraw embeds and `--scene-zoom`

Obsidian's Excalidraw plugin writes `--scene-zoom` on every embed's
`.canvas-node` whenever the zoom changes (`setEmbeddableSizeVars` in its
`CustomEmbeddable.tsx`). Custom properties inherit, so each write makes Chromium
restyle everything inside that embed. On a Board of 178 GIFs that is about 4,800
elements per zoom step.

Nothing inside a GIF embed reads the variable, so `src/gif-freeze.ts` drops the
write for GIF embeds only, by shadowing `setProperty` on that one element's style
object (`src/scene-zoom-mute.ts`). Note, PDF and web embeds still receive it,
because a user's CSS may read it there. Unloading the plugin removes the shadow.

Measured on 2026-12-21 with an identical scripted pan and zoom, per frame:

| | Style update | Layerize | Frame rate | Long tasks in 3 s |
| --- | --- | --- | --- | --- |
| Before | 22 ms | 5 ms | 15-16 fps | 10-14 |
| After | 3.5 ms | 2 ms | 23-25 fps | 0-2 |

The first run after a plugin reload is slower (18 fps), while stills are made.
"Before" already includes the GIF playback limit. The layerize saving comes from
drawing stills on software-backed canvases, which do not each become a layer.

Hiding every embed gives 27 fps, so little more can be gained from embeds. The
rest is Excalidraw's own per-frame render (about 23 ms) and GPU work (about 27 ms).

## Rejected

`@property --scene-zoom { inherits: false }` in `styles.css` only reduced style
updates from 22 to 14 ms in Chromium 138, and would apply to every embed type.
