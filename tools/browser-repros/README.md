# Browser reproduction pages

Small standalone pages that show a browser behaviour Seikou has to work around, each with its measurements, so the
behaviour can be shown to the browser's developers without the player. Serve this folder
(`python3 -m http.server 4301 --bind 127.0.0.1`) and open a page's folder.

- [webaudio-delay-ratchet](webaudio-delay-ratchet/README.md): in Safari, a stalled audio thread leaves all of a
  tab's Web Audio late by the length of the stall, and the reported latency doesn't change.
- [video-frame-callback-time](video-frame-callback-time/README.md): in Safari, `requestVideoFrameCallback`'s times
  are off the page's clock through Media Source and already past from a file; `AudioContext.currentTime` moves in
  8 ms steps.
