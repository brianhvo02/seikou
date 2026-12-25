# @seikou/lineup

Lines two releases of one episode up by their pictures, for any JavaScript host (no `node:` imports). The encoder uses it to put a second disc's dub and subtitles on a remux, and the NAS server to offer another release's tracks while an episode plays.

The reference, with an example for every function, is at [/developers/lineup](https://bluray.pages.dev/developers/lineup).

## What it does

- A frame's fingerprint is its picture at 64 by 36 (`FINGERPRINT_WIDTH`, `FINGERPRINT_HEIGHT`; `FINGERPRINT_SIZE` values), luma only, passed through `normaliseFingerprint`: the mean subtracted and the spread divided out, so a darker or softer encode of the same picture gives nearly the same values. An episode is a `Fingerprints`: one fingerprint per frame, with the frame rate. Making the 64 by 36 pictures is the caller's (VapourSynth in the encoder, ffmpeg on the server).
- `lineUp(first, second, options)` finds the second episode's frame that shows the first episode's frame 0 (`LineUpResult.offsetFrames`), from the two episodes' scene changes, and checks it minute by minute through the episode (each minute a `LineUpWindow`). It throws a `LineUpError` when the frame rates differ (`frame-rate`), when the pictures match nowhere (`no-match`), or when they match but not all the way through (`differs`, with the time). The first and last two minutes (`EXCUSED_EDGE_MS`) and any `FrameRange` the caller excuses may disagree. `DEFAULT_LINE_UP_THRESHOLDS` are the limits it judges by (`LineUpThresholds`).
- `checkLineUpLength` refuses an episode over three hours (`MAX_LINE_UP_MS`) before anything is decoded.
- `LINE_UP_VERSION` changes whenever the fingerprints or the search do: keep it in the key of any line-up you store.

## Modules

All sources are in `src/`. The package root exports the names listed in `public-api.txt`; every module can also be imported by path (`@seikou/lineup/<module>`), and what the root leaves out is internal and can change without notice.

| Module | What it does |
| --- | --- |
| `fingerprint` | The fingerprint's size and scale, `Fingerprints`, `normaliseFingerprint`. |
| `lineup` | `lineUp`, `checkLineUpLength`, `LineUpError`, and the scene-change signal and coarse search under them. |
