# Loading local media by URL

Any code that hands a vault file to a `<video>`, `<img>`, or `<audio>` element must
use `app.vault.getResourcePath(file)`. It returns an `app://<hash>/…` URL that
Obsidian's windows may load. The Transparent editor runs Obsidian's own page, so the
same rule applies there.

A `file://` URL is **blocked** by `webSecurity`. The failure is quiet: the element
fires `onerror`, reports no dimensions, and renders nothing. No console message
names the scheme as the cause.

[video-aspect.ts](../../src/video-aspect.ts) is an example: it probes a file's true
`videoWidth`/`videoHeight` with an off-screen element before refitting its box.
