# Excalidraw interaction overrides

Excalidraw PureRef deliberately changes a small set of Excalidraw interactions
to support a reference-board workflow. These rules apply while the host plugin
is enabled, both in the normal Obsidian Excalidraw view and in an editable
PureRef Popout unless noted otherwise.

## Pointer gestures

| Gesture | Plugin behavior | Replaces or changes |
| --- | --- | --- |
| **Alt-drag** | Moves normally; it does **not** duplicate elements. | Excalidraw's built-in Alt-drag duplication is disabled. |
| **Alt+Shift-drag** with one or more images selected | Dominant left/right movement flips the selected images horizontally; dominant up/down movement flips them vertically. | Replaces the normal drag for that gesture. |
| **Ctrl/Cmd-drag** with one or more elements selected | Draws a rectangle that removes the selected elements it catches from the selection, live as it moves. Follows Excalidraw's Wrap/Overlap box-selection setting; a caught group member deselects its whole group. **Escape** restores the original selection. A Ctrl-click without dragging is passed to Excalidraw unchanged, so Ctrl-click links still open. | Replaces Excalidraw's Ctrl-drag box select, which replaced the selection. With nothing selected, Excalidraw's own behavior is unchanged. |
| Hold **C** and drag with images selected | Crops the selected images to the dragged screen rectangle. | Replaces normal canvas drag while C is held. |
| **Alt+double-click** with cropped images selected | Removes the plugin's custom viewport crop when present; otherwise removes Excalidraw's native crop, restoring each image in place. | Adds a consistent uncrop gesture for both crop layers. |
| Double-click a custom-cropped image | Opens Excalidraw's native crop editor for the generated image. | No longer removes the plugin's custom viewport crop. |
| Right-button drag in an editable PureRef Popout | Moves the Popout OS window. | Replaces the normal right-click drag only in the Popout. |
| **Ctrl/Cmd+wheel** or pinch zoom in an editable PureRef Popout | Changes zoom by Excalidraw's base linear wheel delta, anchored at the cursor. | Removes Excalidraw's additional logarithmic acceleration above 100% zoom. Normal Excalidraw views retain native zoom behavior. |

All image crop and flip operations are one undoable Board change. A gesture with
no selected image is left alone, except that plain Alt-drag is still normalized
to a normal move so it cannot duplicate a newly clicked element.

## Keyboard shortcuts

| Shortcut | Plugin behavior | Scope |
| --- | --- | --- |
| **Ctrl+−** / **Ctrl++** with selected elements | Changes selected element opacity by 10%. | Normal view and editable Popout. |
| **Ctrl+−** / **Ctrl++** without a selection | Does nothing in a normal Excalidraw view. Changes the editable PureRef Popout's whole-window opacity by 5%. | As stated. The Popout consumes this shortcut so Excalidraw does not zoom. |
| **Ctrl+Arrow** | Packs selected packable references toward that edge. | Normal view and editable Popout. |
| **Ctrl+Shift+P** | Rearranges selected packable references into a compact layout. | Normal view and editable Popout. |
| **Ctrl+]** / **Ctrl+[** with a selection | Bring Forward / Send Backward jumps the selection past every element ahead of (or behind) it that its bounding box does not overlap, stopping just past the first one that does. Falls back to Excalidraw's native one-slot-per-press behavior if the selection touches a group or a frame. | Normal view and editable Popout. See [Overlap-aware Bring Forward / Send Backward](overlap-aware-zorder.md). Ctrl+Shift+]/[ (Bring to Front / Send to Back) are untouched — they already jump to the absolute front/back in one native call. |
| **G** / **R** / **S** with selected elements | Starts a Blender-style move, rotation, or uniform scale around the selection center. Move to preview; left-click or Enter commits; Esc or right-click cancels. Hold **Shift** during rotation to snap to 15° increments. The transform runs through Excalidraw's native pointer pipeline, so bound text, connected arrows, frames, snapping, and other element relationships behave like a mouse transform. | Normal view and editable Popout. See [Excalidraw shortcut interception](../integrations/excalidraw-shortcut-interception.md) for how this shadows Excalidraw's own G/R/S bindings, verified live through community plugin 2.27.3. |
| **R** without a selection | Does not select the Rectangle tool. Excalidraw's **2** shortcut remains available. | Normal view and editable Popout. |
| **Alt+R** | Resets selected elements' rotation to 0, each element turning about its own center. With no selection it is a harmless no-op. The host plugin owns the key only while a Board is active, so another Alt+R command (such as Templater's) remains available everywhere else. | Normal view and editable Popout. See [Obsidian hotkey interception](../integrations/obsidian-hotkey-interception.md). |
| **Alt+S** with selected images | Resets each image to 25% of its native pixel size about its own center. A natively cropped image uses 25% of its visible crop, never re-exposing cropped-away content. Rotation and flips are preserved. | Normal view and editable Popout. |
| **Alt+S** otherwise | Does nothing. Excalidraw's "toggle object snap" shortcut is dropped because it also force-disables grid mode; toggle object snap from the canvas context menu instead. | Normal view and editable Popout. |
| **X** | Deletes the selected elements. | Replaces Excalidraw's **X** shortcut for the free-draw tool. Normal Excalidraw deletion rules, including frames, bindings, and groups, still apply. |
| **Ctrl+Alt+Left** / **Right** with two or more images selected | Resizes the selected images, centered in place, to their average displayed height / width. | Normal view and editable Popout. Also available from the canvas context menu: **Normalize → Height / Width**. |
| **Ctrl+Alt+Up** / **Down** with two or more images selected | Resizes the selected images, centered in place, to their average displayed area / average native-image scale. | Normal view and editable Popout. Also available from the canvas context menu: **Normalize → Size / Scale**. |
| **F11** | Opens or closes the PureRef Popout for the active Board. | An Excalidraw Board. |
| **F10** | Switches an existing editable Popout and its read-only transparent reference mode. | Only when one of those modes exists. |
| **Ctrl+Shift+E** | Exports every selected image/video/embed to a folder chosen via the native OS dialog. A natively cropped image is rendered to a fresh PNG holding only its visible crop (flips included); an uncropped vault image or any other local media file is copied byte-for-byte. Externally linked images are also exported, using loaded image bytes when available or reading the external file/HTTP(S) source otherwise. Their native crops follow the same PNG rule. | Normal view and editable Popout, when a Board is the active leaf. |

## Canvas context menu

- **Select media with duplicates is added** when at least two images or embeds
  (GIF, video, audio, PDF, note, web page) are selected. It keeps everything
  selected whose source also appears in another selected element, and deselects
  the rest. Copies outside the selection do not count. If nothing repeats, the
  selection is cleared. This works in the normal Board view and editable Popouts.
  - **Images** match by source file; native and custom crops of one source count
    as copies, following Find Duplicates' shared crop policy.
  - **Embedded files** match by path or, for media up to 512 MB, by contents, so
    a file saved under two names is found. Notes match by path only. Different
    `#` targets, such as two pages of one PDF, are not duplicates.
  - **Web embeds** match by link.
  - An image and an embed of the same file do not match each other.
- **Delete duplicate media is added** beside it when the native Delete action is
  available. It keeps the first selected copy in Board order and removes its
  other selected copies, using the same matching. Elements outside the selection
  and unique elements remain untouched. Deletion uses the target Board's native
  Delete action for binding cleanup and undo; it does not delete vault
  attachments. Surviving original selections remain selected. Both actions show a
  spinner and stop if the selection or Board changes while files are compared.
- **Show in Explorer is added** when exactly one image with a local vault file
  is selected. It opens Windows File Explorer with that file selected, in the
  normal Board view and editable Popouts. A custom crop reveals its generated
  image file; a native crop reveals the underlying source image. Remote images
  and images without a local file do not offer this action.
- **Cut / Copy / Paste are removed** from Excalidraw's native right-click
  context menu. There, they operate on Excalidraw's own element clipboard
  (selected elements only), not the OS clipboard, which read as a bug to
  users expecting ordinary system copy/paste of an image. The **Ctrl+X** /
  **Ctrl+C** / **Ctrl+V** keyboard shortcuts still work exactly as before —
  only the confusing menu entries are gone.
- **Crop image is removed** from the context menu. It's redundant with the
  plugin's own hold-**C**-and-drag crop gesture and with double-clicking a
  custom-cropped image to open the native crop editor (see the pointer
  gestures table above).
- **Find Duplicates is added** to the context menu when exactly one element is
  selected. It searches the whole board for other elements with matching
  content — for images, the same underlying file (by default, any crop of it
  counts too, including this plugin's own hold-C custom crop — see
  `TREAT_CROPS_AS_DUPLICATES` in
  [duplicate-finder.ts](../../src/duplicate-finder.ts)); for embeddables
  (GIF, video, PDF, web embeds), the same file contents or link, as above; for other element types,
  matching geometry, style, and (for text) content — and selects every match
  found alongside the original, or shows a Notice if none exist. **Ctrl/Cmd+F**
  also runs Find Duplicates instead of Excalidraw's native "Find text on
  canvas" whenever exactly one element is selected; with nothing selected (or
  more than one element), Ctrl/Cmd+F still opens the native Find as usual.

## Board search

Excalidraw's Find panel (Ctrl/Cmd+F with no single-element selection) retains
its native text and frame-name results and adds **Files, links & types** results.
These search the current Board's image filenames and vault paths, embedded-file
links, external image URLs, MIME types, and element types, case-insensitively.
For example, `.jpg` finds JPEG images (including `.jpeg` and unnamed JPEG
binaries), `.mp4` finds linked videos, and `rectangle` finds rectangle elements.
Search does not inspect image pixels or the contents of embedded documents.
Search treats `# ^ [ ] |` and the importer's full-width replacements as
equivalent in both queries and metadata: `[AI]` also finds `［AI］` in filenames,
paths, and links. Result labels retain the actual stored spelling.

Click a metadata result to select and center it at the current zoom, or use
**Select all matches** to select the matching elements together. Results update
as the Board changes and work in both the main view and editable Popouts.
The existing single-element Ctrl/Cmd+F Find Duplicates gesture remains available.

## Board selection count

The main window's bottom-right status bar shows the active Board's selected
element count and media count (images and embeds). Groups count their selected
constituents individually. Deleted elements and temporary modal-transform
helpers are excluded. With nothing selected it shows zero; outside a Board it
is hidden. Editable Popouts continue to hide the status bar with other chrome.

## Popout defaults

Editable PureRef Popouts are always-on-top and hide Obsidian chrome. They also
enable Excalidraw's **overlap** box-selection mode, so a marquee selects every
element it touches rather than only elements fully enclosed by it. The plugin
preserves a Popout's viewport and native window opacity across editable/read-only
mode switches. While at least one editable Popout is open, the plugin temporarily
turns off Excalidraw's global **zoom to fit on view resize** setting. This keeps
the canvas from refitting while the Popout is moved or resized, and restores the
user's prior setting after the last Popout closes; because Excalidraw owns this
setting globally, the normal Board view is affected for that interval too.

## Import and media behavior

- Dropping one or more `.pur` files onto an editable Board offers **Import all
  media** or **Link file**. Import reads the dropped files into the Board using
  the same PureRef 1.x/2.x importer as the command palette; Link file passes the
  drop to Excalidraw's existing file-link path. Closing the prompt does nothing.
- The plugin sanitizes dropped attachment filenames that cannot safely appear in
  Obsidian wikilinks, then passes the drop through Excalidraw's normal importer.
  This works around an Obsidian vault-naming limitation, not an Excalidraw
  behavior; see
  [Obsidian wikilink-unsafe attachment names](../integrations/obsidian-wikilink-attachment-names.md).
- If Excalidraw's “Insert File From Vault” dialog presents exactly one choice,
  the plugin selects it automatically.
- When a multi-file drop finds files already in the Vault, choose **Use existing
  for all files in this drop** in one conflict prompt to select the existing
  Vault file for the other conflicts in that drop. A new drop resets the choice.
- Inserted local videos and animated images are resized to their intrinsic aspect
  ratio after Excalidraw has added them.
- For a single external `.gif`/`.webp`/`.apng` drop, Excalidraw offers its
  native **as Image / as Embeddable** choice. For a multi-file external drop,
  Excalidraw inserts animated files as static images; this plugin converts those
  newly imported images to playing embeddables before packing the import. Files
  already on the Board and a deliberate **as Image** choice remain unchanged.
- Animated-image embeddables now stretch to fill their element box when
  resized, matching video/pdf/markdown embeddables. This works around an
  upstream Obsidian Canvas limitation; see
  [Obsidian Canvas image-embed stretch fix](../integrations/obsidian-canvas-image-stretch-fix.md).
- **Known limitation, not fixed by this plugin:** embeddables (video, pdf,
  markdown, animated images, web embeds) always render on top of ordinary
  canvas-drawn elements, regardless of "Send to back" / "Bring to front".
  This is an upstream Excalidraw core limitation; see
  [Excalidraw embeddable z-order limitation](../integrations/excalidraw-embeddable-z-order-limitation.md).
- A multi-file media import is automatically arranged as a compact PureRef-style
  block. Only media created by that import moves; existing Board content stays
  in place. Packing waits for the host plugin's outstanding Board saves and
  synchronizations, including those triggered by animated-image conversion,
  then saves the packed Board. One early synchronization is not enough: later
  import writes can restore the original placement. Animated-image conversion
  saves a deletion marker for each source image so those later writes cannot
  bring back the original beside its packed embeddable.
- Compatible plain images in a multi-file import are inserted together at the
  next redraw, reducing repeated scene updates and save requests while retaining
  Excalidraw's native image registration and save pipeline. Partial imports flush
  without waiting for every file. Hidden views flush on a microtask; hiding a
  view or disabling the host plugin also flushes queued images. Cursor-relative,
  grouped, framed, bound, and other insertion types use their native path.
- Dropped or pasted media is selected automatically after its import finishes,
  in the normal Board view and editable Popouts. A batch selects all its newly
  imported media together, including animated-image replacements, after packing
  and Board saves finish. A single-file import selects that one element.

These integrations are designed to be additive where possible. The explicit
gesture and shortcut overrides above are the intentional exceptions.
