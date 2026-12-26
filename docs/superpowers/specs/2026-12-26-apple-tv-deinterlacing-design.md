# Deinterlacing in the Apple TV app

Date: 2026-12-26. Status: built, and seen only in the tvOS simulator; what a television has to show is in
`docs/known-issues.md`, "Apple TV app". Approved under the owner's delegation for the night of 2026-12-26 ("approve your own
recommendations until the morning"); every call made here without the owner is listed in section 10. Corrected the
same night against the code, while the plan was written (`docs/superpowers/plans/2026-12-26-apple-tv-deinterlacing.md`):
sections 3, 5, 6, 7 and 8 say what the code allows, and calls 7 to 13 of section 10 are the decisions that came of it.

## 1. Why

The Apple TV app shows interlaced video (1080i, 480i, 576i) as the decoder gives it: both fields woven into one
picture, so moving edges show combs, and film carried as 3:2 pulldown judders. The site deinterlaces
(`2026-11-17-deinterlacing-design.md`): live footage to one picture a field (59.94 or 50 a second), film back to its
own 24 pictures a second. The owner asked for the same in the app: "60 pictures a second for video-sourced 1080i,
true 24 for film-sourced, as the site".

## 2. Goals, non-goals, anti-goals

Goals:

- An interlaced H.264 stream played at Original is deinterlaced in the app by the same rules as the site: the same
  cadence detector deciding progressive, film or video, the same picture operations (weave, field match, one field
  interpolated bwdif-style).
- Pictures are still shown by the system's display layer at their times, so their spacing does not depend on the
  script, which runs without a JIT.
- The television is asked for the rate the pictures really have (59.94, 50 or 23.976), as it is today for
  progressive video.
- When the deinterlacer cannot work (no Metal device, a failed draw), the stream plays woven as it does today.

Non-goals (this stage):

- No setting to turn it off. The site has one because WebGL can be slow; here it is always on for interlaced video.
- MPEG-2 and VC-1 (the app has no decoder for them).
- HDR: interlaced video on Blu-ray is 8-bit SDR. Progressive and HDR streams keep today's path untouched, byte for
  byte.
- The site's step-downs under load beyond what section 6 names.
- Showing the deinterlacer's state on screen.

Anti-goals:

- No rule of the deinterlacer written in Swift or in a shader: what a picture is made from, and when it shows, is
  decided by the engine's `Deinterlacer` and `CadenceDetector` (`packages/engine/src/deinterlace/`). Swift and Metal
  measure and draw what they are told.
- No change to what the site does.

## 3. How it works today

`tvos/js/engine-parts.ts` `hardwareVideo` stands in for WebCodecs' decoder: each access unit goes to
`VideoOut.decode` (`tvos/app/Sources/Player/Video.swift`), which hands it to `OwnDecoder` (VideoToolbox, decoding
ahead, pictures put back in display order) and on to an `AVSampleBufferDisplayLayer` whose timebase follows the
engine's clock. The script never sees a picture; the engine is told one "came out" so its bookkeeping runs. The
engine's own deinterlacing path (`InterlacedVideo` in `player.ts`) needs the picture's planes in script and a canvas
to draw on, so on the television it finds no backend and the frames are "woven", which here means untouched. With no
backend the engine's decoder wrapper is never asked for field flags either (`onFieldInput` stays null), so nothing in
the engine reads a unit's `pic_struct` there. The rate asked of the television is taken from the times of the first
thirty units as they are handed to the decoder (`askRate` in `VideoOut.decode`), not from pictures shown.

## 4. Approaches

A. **The engine's `Deinterlacer` inside the app's decoder stand-in, with a Metal backend (chosen).** The stand-in
   notices an interlaced stream, and then every decoded picture is kept by the app instead of going to the layer.
   The script feeds the engine's `Deinterlacer` one entry a frame, naming the picture by its time; the backend's
   `upload`, `measure` and `render` are calls into the app, which binds the decoded picture to a slot, measures it
   on the GPU, and draws the picture the detector asked for into a new pixel buffer that goes to the layer with the
   picture's time. All rules stay in the engine's TypeScript; the per-frame script work is the detector alone.
B. **The engine's own `InterlacedVideo` path with a native backend.** Closest to the site, but that path draws a
   picture when the script's presenter selects it, so picture timing would hang on a script with no JIT, and it
   needs frame planes and a compositor the app does not have. Rejected for the timing.
C. **A native deinterlacer with its own cadence logic** (or the system's: VideoToolbox offers none on tvOS that
   decides film against video). Fastest to write, but it writes player rules in Swift and would drift from the
   site. Rejected by the app's first rule.

## 5. Design

### 5.1 Which streams

The stand-in decides per stream, from the stream itself: an H.264 stream whose sequence parameter set has
`frame_mbs_only_flag` 0 is interlaced (`avcIsInterlaced` in `@seikou/bdmv/codecs/h264`, on the parameter set
`analyzeAvc` finds in the unit's own bytes, which the stand-in's chunk still holds). The decision is taken at each
key unit with a new parameter set; the other units are not searched for one, as that means reading the whole unit in a
script without a JIT. HEVC and progressive H.264 take today's path. A quality level below Original
arrives progressive from the NAS and takes today's path. The app must also say it can (`vtCanDeinterlace`: a Metal
device and its shaders, which are compiled with the app; the first interlaced stream has the device make its pipelines
from them).

### 5.2 The script side (`tvos/js/`)

A new file `tvos/js/deinterlace.ts` holds a `DeinterlaceBackend` over the app's natives and the feeding logic; the
decoder stand-in uses it when a stream is interlaced.

- Decoded pictures are named by their timestamp. A unit goes to the app (`vtKeep`, beside `vtDecode`, which stays as
  it is: its picture is kept, not shown), and its entry waits in the script until six later units have come (the
  number the app's decoder holds back to restore display order, `reorder` in `Decoder.swift`); entries then go to
  `Deinterlacer.push` in time order, with the field flags the stand-in reads itself from the unit's picture timing
  SEI (`avcTiming`, `avcPicStruct`, `flagsFromPicStruct`) and planes that carry no bytes. An entry earlier than one
  already pushed is given up (`vtForget`).
- The planes of an entry are a `YuvPlanes` with one more field, the picture's time; `Deinterlacer` hands them to
  `upload` untouched, so the engine's class and types do not change. `upload(slot, planes)` tells the app to bind the
  kept picture of that time to the slot (`vtBind`). `measure(prev, cur, next, fieldOrder)` asks the app
  (`vtMeasure`), which answers ten whole numbers, the counts of the site's last measuring pass; the script makes
  the `FrameMetrics` of them with the engine's `metricsFromCounts`. `render(op, slots, fieldOrder, matrix, cheap)`
  asks the engine's `drawPlan` (the choice of rows and frames, moved out of the WebGL backend's `render` so that both
  backends share it) and tells the app either which slot gives the even rows and which the odd (`vtDrawRows`), or
  which field of which slot to keep and how to interpolate the other (`vtDrawField`); the stand-in then tells the
  app the picture's time and duration (`vtShow`), and the app sends it to the layer. Pictures are drawn as soon as
  the detector decides them (`onPictures`, where `Deinterlacer.render` may be called at once: a picture holds its
  slots until it is closed), never when a presenter selects them, and closed once drawn.
- The detector holds five frames back and the script six, so an interlaced stream is decoded twelve pictures
  further ahead than a progressive one: the engine hears of that many more pictures late.
- The app works through these calls in order on one queue, and a call naming a picture not yet decoded waits for
  it, so the script never waits on the decoder.
- When the ring has no free slot the entry waits in the script, as `InterlacedVideo` parks frames. The stand-in's
  `decodeQueueSize` is the number of entries that wait, so the engine feeds no more at eight and goes on as slots come
  free. Should more than thirty wait all the same, the feed fails (below), so that kept pictures can't pile up. Playback
  doesn't reach that bound, as the engine stops at eight: it is a guard, not the answer to a slow television.
- A television that draws too slowly is found by how late its pictures are. When, while playing, they are more than two
  seconds late and none has been less late for a second, the feed fails (below): the engine feeds no more than is drawn
  and reads the sound with the video, so the sound would run out next. Pictures that catch up, as those between a key
  picture and a seek's target do, are waited for. It doesn't wait for the step-downs (section 6).
- Only the decoder made last deinterlaces. When another is made, the stream of the one before it is no longer kept: its
  units go to `vtDecode`.
- A decoder reset (a seek) resets the deinterlacer and tells the app to drop every kept picture and slot; a flush
  (the end of a stream, a still) flushes the deinterlacer so every frame becomes pictures, then drains.
- A failure reported by the app (a picture that never came, a failed draw) turns the stream to today's path from the
  next unit: the decoder session goes on, its later pictures go to the layer as they come, and the pictures kept
  but not shown are dropped (up to half a second of picture). It is logged once.
- The script asks the television for the pictures' rate (`vtRate`), from the steps between the times of the pictures
  it shows. It only ever asks for one of two: film's 23.976, or the stream's field rate (59.94 or 50). A step as long as
  a frame counts as the field rate, because a television in that mode shows each such picture for two refreshes, evenly:
  live video that stands still, or is stepped down to a picture a frame, changes nothing. (A stream whose own frames are
  film's counts as film.) The first rate is asked for once thirty steps in a row are of it (film is found only after some
  frames have gone out as video, so the first thirty pictures of a film do not say its rate), and the other only
  once every step of ten seconds has been of that one, so that a film with video-rate inserts does not make the
  television change mode back and forth. A film that opens on a second or more of black passes for progressive until
  something moves: the field rate is asked for first, and film's after ten seconds of film.
- An interlaced stream shown as decoded (after a failure, once another decoder has been made, or where the app can't
  deinterlace) has the television asked for the rate asked last, or for the stream's own of the two. The app counts the
  times of units it shows, and those of such a stream would say 29.97 or 25, so the script tells it the rate after each
  unit that has it count anew: the first after a flush, and one with other parameter sets.

### 5.3 The app side (`tvos/app/Sources/Player/`)

A new `Deinterlace.swift` (the slots, the queue, the pixel buffer pool) and two Metal files, `Deinterlace.metal` (the
measurements and the rows pass) and `DeinterlaceBwdif.metal` (the field pass). Xcode compiles both into the app's
default library, so building the app needs Xcode's Metal Toolchain component.

- A slot holds a decoded `CVPixelBuffer` (8-bit 4:2:0 biplanar, video range), its two planes seen as Metal textures
  through a texture cache, with no copy. The decoder gives whatever format it likes today (only an IOSurface is
  asked for); a session made for a kept stream asks for that format and for Metal compatibility. Sessions of
  progressive and HDR streams are made as today.
- Measuring is the engine's `FrameMetrics`, as `packages/engine/src/deinterlace/cadence.ts` defines it and
  `gl-backend.ts`'s three measuring passes and `metrics-cpu.ts` compute it: the passes are ported to Metal, the last
  one's ten words are copied to a buffer the processor can read, and they are read when the GPU says the work is
  done, never by waiting for it. The counts must equal those `metrics-cpu.ts` gives for the same frames.
- Drawing writes luma and chroma planes of a new pixel buffer of the same format, from a pool: rows taken from one
  or two slots (a weave, a field match), or one field interpolated (the port of the site's bwdif shader, or with
  `cheap` the line average). No conversion to RGB: the picture keeps the stream's own values, and the new buffer
  carries the source's colour and pixel aspect attachments, less the two that say it has fields, so the layer shows
  it exactly as it would the source.
- The drawn buffer goes to the display layer with the picture's time and duration. The rate asked of the television
  is the script's to say for a kept stream (5.2); the count of units' times is not used for it.
- Coming back on screen (`vtResume`), the system has taken the decoder away: the units are decoded again from the group
  before the one a picture still awaited needs, those whose pictures are still wanted kept and the others thrown away
  unseen, and the drawn pictures not yet due, with those that were due in the last tenth of a second and the one before
  them, are sent to the layer again (the clock is set back a little when playback stops).
- Shaders ported from `gl-shaders.ts` keep its licence (LGPL-2.1-or-later, ported from FFmpeg's bwdif) and its
  upstream lines; the file is recorded as the repo's licence rules require.

### 5.4 Natives

Named for what they do, in `DeinterlaceNatives` beside `VideoNatives`: `vtCanDeinterlace`, `vtKeep`, `vtBind`,
`vtForget`, `vtMeasure`, `vtDrawRows`, `vtDrawField`, `vtShow`, `vtRate`, `vtDeinterlaceReset`, and
`vtDeinterlaceTake`, which the script calls each frame and between frames for what the app has to tell (measurements
answered, a failure, pictures shown and how late): the way `netTake` brings the network's answers, the app waking
the script's thread when there is something. `VideoOut.status()` gains the app's counts. The signatures are the
plan's.

## 6. Under load

The app notes how late each drawn picture reached the layer. Each frame the script hands the worst of them to the
engine's `PacingMonitor`, as one display tick's observation, and does with its verdict what `InterlacedVideo` does
on the site (`restartPacing`, or `notePacing`), so the `Deinterlacer` steps down as there: the cheap interpolation
first, then one picture a frame. Where that is too slow, or the pictures are two seconds late before it is tried, the
stream goes on with both fields in one picture, combed, and with its sound (5.2), and the log says so.
`returnToFieldRate` follows the viewer's seek and chapter skip (the commands `seek`, `nextChapter` and `prevChapter`),
not a disc's own jumps, as on the site. The step-downs' thresholds are the engine's.

## 7. What can go wrong

- The decoder in the simulator might not have decoded interlaced H.264, or have given another pixel format. It decodes
  it, in the format asked for, so the end-to-end run covers it; but its colours beside a moving edge are wrong on the
  test stream, in the decoder's own output (known issues).
- A stream that changes between interlaced and progressive parameter sets: the decision is taken again at each new
  parameter set, and the deinterlacer is flushed first.
- Memory: beyond the decoder's own, the ring keeps at most ten decoded pictures (the constrained profile's
  `deinterlaceRing`), and at most fourteen more wait for a slot (six for display order, eight for the ring), however far
  the GPU falls behind. If the engine fed on regardless, the feed would fail at thirty waiting for the ring, 36 in all.
  The drawn pictures not yet due are the larger part: a unit is fed about a second before its picture is seen, and live
  video has two for each frame, about 75 in the script's tests. At 3.1 MB for a 1080 picture that makes about 307 MB
  at worst (24 and 75 pictures), by calculation, and about 270 MB in normal playback, where the two are not at their most
  together. It is bounded, because the engine feeds only so far ahead of its clock: the length of the disc, a slow GPU
  and a pause don't make it grow.
- A stream coded in field pictures (PAFF): the fixture is coded in frames (x264 writes MBAFF only), so this is not
  tested. A Blu-ray unit holds both fields, the decoder is given it as one sample, and the first field's `pic_struct`
  (1 or 2) names the field order; the owner's check on a disc settles it.
- The texture cache, render targets on a picture's planes and the readable buffer of counts all work in the simulator,
  so no way round was built. A television has not been tried.
- Stills and the end of a stream: every held frame must come out, or a menu's background would never show.

## 8. Tests

- Script (`vitest --project tvos`): the stand-in with fake natives. Order of pushes against decode order; a seek
  mid-stream; a flush; a still; parked frames; the failure path back to woven; progressive and HEVC streams never
  touch the deinterlacer; the cadence coming out as film on a 3:2 sequence and as video on live fields, using the
  engine's own metric sequences where they exist (`metric-sequences.ts`).
- Swift (`-scheme Seikou`, simulator): the Metal measurements against counts recorded from `metrics-cpu.ts` for
  made frames (a tool writes the frames and the expected counts, committed as a fixture), equal number for number;
  each drawing operation against `bwdif-cpu.ts`'s output and `drawPlan`'s rows for the same frames, byte for byte
  (the shaders work in whole numbers, as the site's do); the output buffer's attachments.
- End to end (`sim-e2e.ts`): two discs of 40 seconds, live video and film in 3:2 pulldown, which
  `tvos/tools/interlaced-discs.ts` makes from the clips of `fixtures/synthetic/disc-interlaced`. That disc itself cannot
  be opened in the app: it has no program, and its playlists last four seconds. The remote's tests look for combs on the
  screen, and the script's `deinterlace: …` lines in the app's log say which mode the detector took.

## 9. Documents

`tvos/README.md` (what it does, what is not built), `docs/known-issues.md` (the Apple TV section and what only a
television shows), `docs/roadmap.md`, `CLAUDE.md` (a row for this spec), `CHANGELOG.md` (one line under
Unreleased).

## 10. Calls made here without the owner

Each is reversible; the cost if wrong is in brackets.

1. No off switch in this stage (a row in the panel later).
2. Interlaced is decided from the stream's parameter set, not the clip's format code as on the site (a few lines).
3. Pictures are drawn when decided, not when presented, and keep the stream's YUV values (none: this is what makes
   the timing native).
4. The ring is ten slots (a constant).
5. Only H.264 (HEVC interlaced does not occur on discs the app plays).
6. If the simulator could not decode interlaced video, the end-to-end proof would have waited for the television. It
   can; the owner's check on a television is still to come (combs gone on live footage, smooth pans on film, sound in
   step).
7. The choice of rows and frames for a picture moves out of the site's WebGL backend into a function both backends
   call (`drawPlan`), so that no such rule is written a second time or in Swift; the site draws what it drew (its
   tests and `deinterlace.spec.ts` say so). `Deinterlacer` itself is not changed.
8. The app answers a measurement with counts, and the script makes the metrics with the engine's own function (none:
   it is what keeps the definition in one place).
9. The script holds six units back for display order, the app's own number (a stream that reorders further loses the
   late picture, as the app's decoder does today).
10. An interlaced stream is decoded twelve pictures further ahead (memory: about 3 MB a picture at 1080i, and live video
    is drawn as two for each).
11. A failure turns the stream to today's path from the next unit, not the next key picture (up to half a second of
    picture lost once, in place of up to a second of standing picture).
12. The television is asked for film's rate or the stream's field rate and no other, for the first once thirty pictures
    in a row are of it, and for the other only after ten seconds of it (two constants; a film whose credits are video
    stays at the film's rate for their first ten seconds, and one that opens on black starts at the field rate and
    changes once). A picture a frame counts as the field rate.
13. The derived shader is recorded in a new `tvos/NOTICE`, which `scripts/licence-check.sh` learns to read, and the
    check learns to read `.metal` headers (the check knew only packages and `.ts`, `.tsx` and `.c`).
