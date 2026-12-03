# Video frame callback times off the page's clock, and the audio clock's steps (Safari)

A page for reproducing two WebKit behaviours that keep a page from lining a `<video>` up with Web Audio. Nothing
here is part of the player. Serve the parent folder (`python3 -m http.server 4301 --bind 127.0.0.1`) and open
`http://127.0.0.1:4301/video-frame-callback-time/` (a file) or `…/?mse=1` (the same clip through Media Source).

Measured on Safari 26.6.2, macOS 26.6.2, on 2026-12-03, over 179 frames each:

| | from a file | through Media Source |
| --- | --- | --- |
| `expectedDisplayTime − now` | −39 to −8 ms | −10,587,134 to −10,587,108 ms |
| `presentationTime − now` | the same | the same |
| `now − performance.now()` in the callback | −1 to 0 ms | −1 to 0 ms |

1. **Through Media Source, `expectedDisplayTime` and `presentationTime` are not on the page's timeline.** They sit
   a constant away from `now` that differs from run to run (about −1.4e9 ms in an earlier one). The specification
   makes both `DOMHighResTimeStamp`s comparable with `now`.
2. **From a file they are before `now`:** the frame's "expected display time" is 8 to 39 ms in the past when the
   callback runs, and equals `presentationTime`.
3. **`AudioContext.currentTime` moves in steps of 8 ms** (three 128-frame quanta at 48 kHz) after its first quantum,
   on the built-in output. In Playwright's WebKit build the first step seen was about 17 ms.

`clip.mp4` is FFmpeg's `testsrc2` (160×90, 30 frames a second, 4 s, H.264 Constrained Baseline);
`clip-fragmented.mp4` is the same stream as fragmented MP4.
