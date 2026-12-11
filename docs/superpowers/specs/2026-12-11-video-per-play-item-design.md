# Video attributes per play item

Each play item of a playlist has its own stream table, and a join between two items promises nothing about the video on
either side: one playlist may hold a 1080p film item and a 1080i or 480i item, or items of two coding types. A player
takes the video's coding type, format and frame rate from the item it plays. Seikou took them once, from the
playlist's first item, so a later item of another kind was fed to the first item's decoder with the first item's
interlacing and frame rate (audit E3).

## Goals

- An item plays with the decoder, deinterlacing and frame timing of its own video.
- One playlist to the viewer and to the disc's program: one time line, one end, no start reported at the change.

Not a goal: a seamless change. A player sets its decoder up again there (and many re-sync HDMI), so a short gap at the
change is what a disc's author expects.

## Approaches

1. **Reconfigure inside the session.** Flush the decoder at the item's first unit, configure it again (or swap a
   WebCodecs decoder for the WASM one), start or stop deinterlacing, change the frame duration everywhere it is read,
   and re-make the page's video element on the element path. Seamless where the browser allows, but it touches every
   part of the session that reads the video's attributes, on both paths.
2. **Open the playlist again at the change (chosen).** A session plays a *video span*: the run of play items whose
   main-path video has the same coding type, format and rate as the item it starts in. Reading stops at the span's
   end as at the playlist's; when it has played out, the playlist opens again at the next item through the restart
   the player already uses for a changed deinterlacing setting or quality level, which chooses streams, picture,
   decoder or element and compositor anew and tells the program nothing. Small, and every path (canvas, element,
   WASM, no picture) is right by construction. The cost is the gap.

## Design

- `videoSpan(playItems, item)` (`playback/stream-selection.ts`): `{ start, end }`, extended both ways while the first
  main-path video entry has the same `codingType`, `format` and `rate`. Another PID alone is the same video; an item
  that lists no video goes on with what plays. DVD, HD DVD and Video CD titles are one span.
- `PlaybackPipeline` takes the video PID from each item's own table (`videoPid` is the fallback) and stops before
  `endItem`, calling `ended` as at the playlist's end.
- `Player.playPlaylist` takes the video (decoder, `videoRate`, `videoFormat`, `interlaced`, the no-picture decision)
  from the start item, not item 0, and keeps the span on the session.
- At the session's end (`flushed`, nothing left to present, the clock past the last picture) with items left, the
  player calls `openVideoSpan` at the next item's start with autoplay, instead of telling the navigator the playlist
  ended. A still that holds the item's end is honoured first, as before.
- `startAt` (every seek, chapter skip and trick-play step) opens the playlist again when its target lies outside the
  span.

## Left to later

- The gap is a decoder start (and, on the element path, a new media source). Approach 1 could remove it for a change
  of size or rate within one WebCodecs codec.
- No disc in the library is known to mix video kinds in one playlist; this rests on unit tests with a made-up disc.
