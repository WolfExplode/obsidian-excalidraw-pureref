---
status: accepted
---

# Run a second Obsidian page for a transparent, editable Board

This is the plugin's only reference window. It replaced the editable Popout (F11)
and the read-only transparent window (F10) of [ADR 0008](0008-editable-and-transparent-modes-use-separate-windows.md),
which were removed on 2026-12-23. Their code is in git history up to `66bad04`.

## Context

A window that comes from Obsidian's `window.open` never composites transparently.
A `BrowserWindow` the plugin constructs does. [ADR 0007](0007-transparent-frameless-popout.md)
concluded that no live Board could be put in such a window, because nothing could
be loaded there. That was wrong: Obsidian opens every vault by loading
`app://obsidian.md/index.html` in an ordinary `BrowserWindow`, and that page also
starts in a window the plugin creates. Verified on Obsidian 1.16.2 with Electron 37.

## Decision

The **Transparent editor** (F10) is a transparent, frameless window that loads that
page. It is a complete second Obsidian with the real Excalidraw plugin, reduced to
one Board by this plugin.

Two Obsidians on one vault can overwrite each other's work, so three rules hold:

1. **A Board is live in one place.** While it is in the Transparent editor, every
   tab showing it is replaced by a placeholder.
2. **The second Obsidian never writes to the vault's config folder.** Settings,
   plugin data, and the workspace layout belong to the normal window. The preload
   script enforces this below Obsidian, in `fs`. The window's position and camera
   are sent to the normal window, which stores them.
3. **Closing waits for the save.** The native close is held until the Board is on
   disk. If saving fails the window stays, and a second close discards the changes.

Only Excalidraw, this plugin, and Extended File Support start in the window. Sync,
Publish, File Recovery, Daily Notes, and Workspaces stay off. Automatic work, such
as a Git plugin's commits, must not run twice.

### Standby window

Starting the second Obsidian is most of an opening, so it happens ahead of time.
While a Board is open in a tab, a hidden window without a Board is kept ready, and
F10 only hands it one. It closes with the last Board tab. The setting **Keep the
transparent editor ready** turns this off.

- It starts when the normal window is idle, or at once if that window is hidden:
  Chromium never reports a hidden window idle.
- It holds no Board, so none of the three rules above is at stake.
- It read its settings when it started. Opening compares the files it read
  (`StartupFiles` in `src/transparent-editor.ts`) and starts a fresh window if one
  changed. A new file that the window reads at its start must be added there.
- Before showing a Board it checks that file on disk, as its own file watcher may not
  have seen the latest save yet.

The Board is shown once its scene is loaded; images may still be appearing. Milliseconds
from F10 to a visible Board, vault of 8,650 files, 2026-12-23, one to three runs each:

| Board | Before | Standby | No standby |
| --- | --- | --- | --- |
| Empty | 970 | 135-155 | 940 |
| 180 elements, 56 images | 1,210-1,230 | 200 | 1,050 |
| 6,055 elements, 5,550 images | 3,050-3,390 | 730-770 | 1,530 |

| File | Role |
| --- | --- |
| `transparent-editor.cjs` | Main process: window, navigation limits, close and quit order |
| `transparent-editor-preload.cjs` | Before Obsidian's code: vault identity, read-only config, transparent layers |
| `src/transparent-editor.ts` | Normal window: hands the Board over and takes it back |
| `src/transparent-editor-page.ts` | Inside the window: opens and saves the Board |

## Consequences

- It costs a second renderer: about 240 MB for a nearly empty vault, 350 MB for a
  real one, also on standby. Without one, opening takes as long as Obsidian needs to
  load the vault.
- It depends on undocumented Obsidian internals: the page URL, the `vault` message,
  and the config file names. An Obsidian update can break it, and there is
  no other reference window to fall back to.
- Settings changed inside the window are not kept.
- Moving or deleting the Board's file closes the window without saving. Changes
  since the last autosave are lost, and a notice says so.
- Notes embedded in the Board can be edited in both windows. That behaves like any
  file changed by another program.
- The Board's background color is not painted, and is not changed in the file.
- A thin border marks the window's edge. At fractional display scaling it sits up to
  two pixels inside on the right and bottom: the page can be that much larger than the
  window, and Windows cuts off the rest.
- The grid starts off. Toggling it in the window is not saved into the Board.
- Excalidraw's plugin and script update notices show only in the normal window.

## Not yet verified

Editing large Boards, video and GIF embeds, resizing the window by hand, and monitors with
different scaling. The right-button drag was checked with simulated input only.
