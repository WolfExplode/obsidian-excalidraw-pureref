---
status: superseded
---

# Editable Popout keeps its native title bar

> Superseded by [ADR 0019](0019-transparent-editor.md): the plugin no longer opens
> Obsidian Popouts.

The editable Popout uses Obsidian's `openPopoutLeaf()` and retains its native title bar. The title bar provides reliable movement, focus, resizing, and recovery for the mode in which the user is actively editing a Board.

This is accepted product behavior rather than a temporary v1 compromise. The editable Popout strips in-page chrome and applies always-on-top behavior, while the separate transparent read-only mode in ADR 0008 provides the frameless PureRef-style presentation. ADR 0007 records why a single transparent, frameless editable Popout was rejected.
