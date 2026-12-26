# Background stills of a disc's Java in the Apple TV app

Date: 2026-12-26. Status: built, and tested in parts in the tvOS simulator; no run has shown a still through the whole
app with a Java disc, and what a television has to show is in `docs/known-issues.md`, "Apple TV app". Approved under
the owner's delegation for the night of 2026-12-26 ("approve your own recommendations until the morning"); every call
made here without the owner is listed in section 10. Written against the code as it stood on the branch
`tvos-deinterlace` that night; the plan (`docs/superpowers/plans/2026-12-26-apple-tv-background-stills.md`) was carried
out after the deinterlacing plan, on top of it.

What building it showed:

- In the simulator (tvOS 27.2, Xcode 27.3) the video's layer lets the still through in its bars and once its picture is
  removed, so the way round that section 7 allows for was not needed. A television may differ.
- The units of interlaced video go to the app by a call of their own (`vtKeep`). They too tell the script that a stream
  has begun (`unitGiven`, section 5.2), so an ended interlaced film's last picture is taken away under a still as a
  progressive one's is.
- tvOS gives a picture for a file that is cut short, where sections 5.2 and 5.3 expect a refusal.
- A file whose horizontal and vertical dots per inch differ is decoded directly, as the call that turns a picture
  squeezes it; one that also has an EXIF turn is still squeezed.
- The engine's report of a refused still (section 5.2) did not reach the app's log, whose filter passed only lines with
  "error", "exception" or "fail". The filter now lets the engine's two messages about a still through as well.

## 1. Why

A disc's Java (BD-J) can put a still picture behind its menu (HAVi's
`HStillImageBackgroundConfiguration.displayImage`), and can put the film in a window of the screen with the still
around it. The site shows both (`docs/known-issues.md`, "HAVi background stills"). The Apple TV app shows neither:
"the menu shows without them" (`tvos/README.md`, "What is not built"), so a menu drawn for a still stands on black, and
a film meant for a window plays over the whole screen under a menu drawn around a window. The owner asked for the
stills on the television; they were approved in principle with the roadmap ("The Apple TV app's picture").

## 2. Goals, non-goals, anti-goals

Goals:

- A still a disc's Java shows is seen on the television where Java put it, under the film and under the menu, as on
  the site.
- Where Java places the film in part of the screen, the film is shown there, so the still around it is seen.
- When no playlist is open, a still is not hidden by the last picture of the playlist that ended.
- The still goes when the engine says so, on every path: Java clears it, Java stops, the title changes, the disc
  closes.
- No pixel of a still crosses into the script, which runs without a JIT.

Non-goals (this stage):

- The clip region of a placed film (`VideoArea.clip`, the part of the picture Java wants shown): the whole picture is
  fitted into the area. The first such disc is logged.
- A still of more than the engine's budget (16 MB decoded on the app's memory profile: two 1920×1080 stills, not one
  3840×2160).
- A gain for a still under an HDR film: it is shown as the menu planes are (section 5.5).
- Anything the engine does not do for stills on the site: the background colour, the scaling flag, animated GIFs
  beyond their first picture.
- An end-to-end run in the simulator against the NAS stand-in, which has no title for the fixture (section 8).

Anti-goals:

- No rule of the player written in Swift: which still shows, where, whether it fits, and when it goes is decided by
  the engine's `BackgroundStill` (`packages/bdj/src/background.ts`) and `Player`. Swift decodes a file, keeps the
  picture under a number, and puts a layer where it is told.
- No change to what the site draws.
- No new native call, and no changed one, for a disc that shows no still and places no video.

## 3. How it works today

Java runs in a script context of its own and sends the still's encoded bytes with its rectangle to the engine as a
`background` message (`packages/bdj/src/bdj-worker.ts`, over `JavaWorkers` and `tvos/js/mail.ts`, which carries byte
arrays). In the engine `Player`'s `onBackground` shows it only when the BD-J provider has a `decodeImage`, and clears
otherwise. The site gives `createImageBitmap` (`src/engine-worker.ts`); `createNativeEngine` in
`tvos/js/engine-host.ts` gives none, so the bytes are dropped on arrival. Its compositor stand-in has no
`setBackground` and no `setVideoArea` either, so Java's placing of the video (`setBdjVideoArea`) is dropped too, and
its `drawVideo` does nothing, so "no picture" (`drawVideo(null)` at the end of `teardownSession`) is never heard.

The picture is an `AVSampleBufferDisplayLayer` filling the player's view (`VideoOut.place(in:)`, `Video.swift`), with
the three planes as layers over it at the 16:9 screen rectangle (`Overlay.swift`). The view is black. The layer has no
background colour of its own, and it keeps its last picture through `flush()`; only `clear()` (`vtClear`, sent when a
disc closes) removes it. So after a playlist ends under a Java title, its last picture stays on screen under the menu.

`Jpeg.swift` decodes JPEG files with ImageIO for the pictures Java loads itself, on Java's thread, handing pixels to
Java. That is another path and is not touched.

The app runs the `constrained` memory profile (`tvos/js/main.ts`), whose `bdjDecodedImageBytes` is 16 MB
(`packages/engine/src/memory-profile.ts`). `BackgroundStill` reads a still's size from its header before decoding,
refuses one over the budget, lets the shown one go first when both would not fit, and closes a decode that finishes
after a newer still or a clear.

## 4. Approaches

A. **The app decodes and keeps the picture; the script holds a stand-in (chosen).** The provider's `decodeImage`
   hands the encoded bytes to the app, which decodes them with ImageIO and keeps the picture under a number. The
   script gets back an object with the picture's width and height and a `close()` that frees the app's picture: all
   the engine ever uses of an `ImageBitmap` there. `BackgroundStill` runs unchanged, with its budget and its
   generations. The compositor stand-in's `setBackground` tells the app which kept picture to show in which
   rectangle, on a layer under the video's.
B. **Decode in the script, or hand pixels across.** The app's JPEG path does this for Java. A 1920×1080 still is 8 MB
   of pixels to carry into a script with no JIT and back to a layer, for nothing the script does with them. Rejected.
C. **The app draws the still from the `background` message itself, beside the engine.** Fewer calls, but the app
   would decide what fits, which still is current and when it goes: player rules in Swift. Rejected by the app's
   first rule.

For the video's place, three sizes were weighed:

1. **Stills only.** The fixture looks right (its 4:3 film leaves the still's left edge free), but a menu that puts the
   film in a window would have the film over the whole screen and the still seen nowhere while it plays. Too little.
2. **Stills and the video's area (chosen).** The layer's frame is the area's part of the 16:9 rectangle the planes
   already use, and the layer's own gravity fits the picture into it, which is the site's arithmetic when the clip is
   the whole picture. A few lines in `place(in:)`, and it holds for deinterlaced pictures, which go to the same
   layer.
3. **Area and clip.** Cropping needs the picture's own size and a masking layer around the video's. The site itself
   leaves the clip out where its video is an element (`setVideoArea`'s comment in `compositor.ts`). Not built; the
   whole picture is fitted, and the log says so once a disc.

## 5. Design

### 5.1 The engine (`packages/engine/src/render/`)

`Compositor.placeVideo` holds the arithmetic of a video area: the area made finite and not negative, the clip kept
inside the picture, the fitting. It moves to a file of pure functions (`video-place.ts`: `videoBox`, `videoClip`,
`placeVideo`) that the compositor calls, so the app's script takes the area from the same function and no rule is
written twice. The site draws what it drew.

### 5.2 The script (`tvos/js/stills.ts`)

One class, `StillScreen`, over the natives of 5.4:

- `decode` is the provider's `decodeImage`: `stillDecode(bytes)` answers `[id, width, height]` or null, at once. A
  null is a rejected promise, which `BackgroundStill` reports through `bdjLog` and treats as a clear. The answer
  becomes a `KeptStill` (`id`, `width`, `height`, `close()`); `close()` calls `stillFree(id)` once.
- `setBackground(still)`: a `KeptStill` with a rectangle that has width and height is `stillShow(id, x, y, width,
  height)`, in the engine's normalised numbers; null, or a rectangle with none, is `stillHide()`. The engine calls it
  before it closes the still it replaces, so the app shows the new one before it frees the old.
- `setVideoArea(area)`: `videoPlace(x, y, width, height)` with `videoBox(area)`, or `videoWhole()` for null. A clip
  that is not the whole picture is logged once until the next `reset`.
- **A picture that is gone.** `playlistCleared()` (the engine's event of that name, sent by `teardownSession`) notes
  that the video layer may hold a dead playlist's last picture; `unitGiven()` (the first unit of the next stream
  handed to the app) ends that. While it is so and a still is shown, the script calls `vtClear()` once, which removes
  the layer's picture, so the still is seen: what the site's `drawVideo(null)` does by painting black and then the
  still. With no still shown nothing is cleared and the last picture stays, as today.
- `reset()`, when a disc has closed: hides and frees whatever is still shown or kept and puts the video back, calling
  the app only for what was set. After the engine's own `stopBdj` it finds nothing to do.

`createNativeEngine` gives `decode` to `seikouBdjProvider`, the two setters to its compositor stand-in, hears
`playlistCleared` in `emit`, and calls `reset()` beside `vtClear` in `setOpen(false)`.

### 5.3 The app (`tvos/app/Sources/Player/`)

A new `Still.swift`: `StillOut`, with one `CALayer` and the kept pictures by number.

- Decoding is ImageIO, at once and wholly (a failure must be known when the script is told, not when the layer draws):
  PNG, JPEG and GIF only, the three whose headers the engine reads; the first picture of a file; turned as its EXIF
  orientation says, as `createImageBitmap` turns it on the site; nothing over 4096×4096, the app's own guard as in
  `Jpeg.swift`. The picture keeps its file's colour profile and is drawn through the system's colour management.
- The still's layer lies under the video's layer in the player's view, put there by `VideoOut.place(in:)`. Its frame
  is the told rectangle of the 16:9 screen rectangle the planes use, and its picture is stretched to it, as the site's
  `drawImage` stretches it.
- `VideoOut` gains the video's area: the layer's frame is that part of the same rectangle, or the view's bounds
  without one, as today. The layer's gravity (`resizeAspect`) fits the picture, whoever made it (the decoder or the
  deinterlacer).
- A picture freed while it is shown stays on the layer until the layer is told otherwise; the layer holds it.
- Installing the natives for a new script context forgets every kept picture, hides the layer and puts the video
  back, so a restarted script finds nothing left.
- `VideoOut.clear()` and `resume()` are not changed. `clear()` removes the video's picture only; the still goes when
  the script says. Coming back to the app, a layer's picture is still there, so nothing is sent again.

### 5.4 Natives

In `StillNatives` beside `OverlayNatives` (`tvos/js/engine-parts.ts`), none of them a name the deinterlacer uses:
`stillDecode`, `stillFree`, `stillShow`, `stillHide`, `videoPlace`, `videoWhole`. Rectangles are the engine's
normalised numbers of the 16:9 screen. `stillDecode` answers at once; the others only set a layer and never wait.

### 5.5 HDR and colour

Under an HDR film the television is in an HDR mode and the system draws the still as it draws the menu planes today:
as SDR content at its own reference white. A still and the menu over it are then equally bright, which is what makes a
menu look whole; both are dimmer than the film's highlights. The site has a gain for its overlays on HDR
(`?hdrgain`); the app has none for its planes, and a still gets none either. It matters little: a still is seen in a
menu with no film, or around a film in a window.

## 6. Memory and time

The engine's budget decides, 16 MB on the app's profile. The app holds what the engine has not closed: at most the
still shown and the one replacing it. A 1920×1080 PNG decodes in some tens of milliseconds on the script's thread,
once a still; the sound is kept 0.35 s ahead (`AHEAD_FRAMES`), so it is not heard.

## 7. What can go wrong

- **The video layer may paint its own bars.** The fixture's still is seen only beside a 4:3 picture, in the layer's
  bars. If `AVSampleBufferDisplayLayer` paints them black, the layer's frame must be the picture's fitted rectangle,
  not its box. The plan's Swift task finds out in the simulator first and names the way round.
- **A still left on screen** after Java stops or the disc closes. The engine clears on every stop (`stopBdj`); the
  script's `reset()` is the second line, and the natives' install the third.
- **A film that never comes back** after `vtClear` under a still: `vtClear` also flushes the decoder, so it must never
  be sent once a unit of the next stream has gone to the app. `unitGiven()` is what prevents it.
- **A clip region** on a disc that uses one: the picture is whole in its window, so its proportions can differ from
  the window Java drew. Logged.
- **A still in a format ImageIO reads and the three do not cover:** refused, as an undecodable still is on the site.
- **A very large still** stalls the script for its decode. The budget keeps it to about four million pixels.

## 8. Tests

- Engine: `video-place.ts` against the numbers the compositor's tests already expect; those tests and
  `tests/e2e/bdj-menu.spec.ts` unchanged.
- Script (`vitest --project tvos`): `StillScreen` on fake natives (decode, a refused file, show, hide, replace order,
  an empty rectangle, the area, the clip's log line, the gone picture in each order, reset); and
  `fixtures/synthetic/disc-bdj-background` with Java in the process (`javaInProcess`): the still of the fixture's
  `bg.png` is decoded once, shown in the left half, and hidden and freed when the disc closes. A disc with no Java
  causes no still call.
- Swift (`-scheme Seikou`, simulator): files made in the test (PNG, JPEG, GIF, a JPEG turned by EXIF, bytes that are
  no picture); the layer's frame for a rectangle; the layer's place under the video; the video's frame for an area and
  without one; the natives by name.
- End to end in the simulator: not built. The stand-in's titles do not include the fixture, and adding one changes the
  library every NAS test and recorded state sees. The script test runs the real engine, Java and disc; what it cannot
  show is the television's own drawing, which is the owner's check.

## 9. Documents

`tvos/README.md` (what it does, what is not built), `docs/known-issues.md` (the Apple TV section: the entry
"Background stills of a disc's Java never show" becomes what is so, with what only a television shows),
`docs/roadmap.md`, `CLAUDE.md` (a row for this spec), `CHANGELOG.md` (one line under Unreleased).

## 10. Calls made here without the owner

Each is reversible; the cost if wrong is in brackets.

1. The video's area is built with the stills, its clip region is not (a masking layer and the picture's size, later;
   until then a disc that clips shows the whole picture in its window).
2. With a still shown and no playlist open, the last picture of the ended playlist is removed (one rule in
   `StillScreen`; without it a still shown after a film would hide behind that film's last frame). Without a still the
   last picture stays as today, though the site paints black there (not this feature's to change).
3. The still is decoded on the script's thread, at once (a queue and a take, as the network's answers, if a
   television shows a stall).
4. PNG, JPEG and GIF only (one line to widen).
5. The budget stays the constrained profile's 16 MB, so a 3840×2160 still is refused (a figure in the profile, or a
   profile of the app's own).
6. No gain for a still under HDR: it is as bright as the menu planes (a constant on both, together).
7. The arithmetic of a video area moves out of the site's `Compositor` into functions both call, as `drawPlan` did
   for the deinterlacer (none: the site's tests say it draws what it drew).
8. No end-to-end run in the simulator against the NAS stand-in (a made-up title for the fixture in the stand-in, with
   the recorded states that follow).
9. What the simulator cannot show waits for the television: the still under a real menu, the film in its window, a
   still after a film has ended, a still under an HDR film, leaving the app and coming back with a still up.
