# BD-J presentation: the video's place, media-time events, a title's own sounds, JPEG images

Date: 2026-12-04. Audit items F5, F7, F8 and F9 (`docs/real-player-audit.md`).

## Intent

A Java (BD-J) title asks the player for four things libbluray's Java stack accepts and then does nothing with, so
Seikou did nothing either:

- **Where the video goes (F5).** A menu shows the film at half or quarter size in a corner while its own graphics fill
  the rest. Seikou always drew the picture over the whole screen, under the menu.
- **Media-time events (F9).** `MediaTimeEventControl.notifyWhen` asks to be told when playback reaches a time. The
  listener was never called.
- **Its own sounds (F7).** `HSound` plays a clip the title loads from the disc, its jar or its saved data. They were
  silent.
- **JPEG images (F8).** The class library had only the PNG decoder, so a JPEG loaded in Java failed.

A player does all four. The goal is that a disc which relies on them behaves here as on a player.

## Goals and non-goals

- Goals: the four behaviours above, in the player only. Every libbluray comparison (the trace harness, the recording
  host) stays as it is: each behaviour is reached through an optional method of the host that only the player's host
  has.
- Non-goals: the video's clip region on the element path; picture-in-picture placed by Java (`PiPControl`, which
  shares the class); GIF; the gain and panning controls; a JPEG decoder of our own.
- Anti-goal: changing the libbluray jars. The class library is rebuilt only to add the JRE's JPEG decoder class.

## Approaches

1. **Patch libbluray's Java** and rebuild its jars. Everything would live where the gap is, but the jars stop being
   libbluray's, and every later comparison with libbluray carries the patch.
2. **Replace the Java methods with TypeScript natives** (`NativeTable.replace`), as the background still already
   does for `HStillImageBackgroundConfiguration.displayImage`. The jars stay as built; the replacement keeps what
   libbluray's body does (its fields) and adds what a player does. **Chosen.**
3. **Infer it outside Java** (for example, guess the video window from the menu's transparent hole). Not what the
   disc asked for, and wrong whenever the guess is.

## Design

All four are natives under `packages/bdj/src/jvm/natives/`, registered by `BdjRuntime`, each doing its work through an
optional `BdjHost` method that `WorkerBdjHost` implements and `RecordingHost` does not.

### The video's place (`video.ts`)

- Replaces `playlist/VideoControl.setVideoArea(HScreenRectangle)`, which both
  `BackgroundVideoPresentationControl.setVideoTransformation` and `AWTVideoSizeControl.setSize` reach. It sets
  `dstArea` as libbluray does, and for the primary video's control hands `host.videoArea` the rectangle and the clip
  region (`srcArea`, set by `setClipRegion` just before). The whole picture on the whole screen is sent as null.
- Replaces `BackgroundVideoPresentationControlImpl.setVideoTransformation` as well. libbluray sizes the rectangle
  from the stream's picture size, which is 0 by 0 until the playlist is prefetched, and uses the horizontal factor
  for both sides; a menu that sets its transformation before starting the playlist would get an empty rectangle.
  Here a picture of unknown size counts as filling the screen, each factor scales its own side, and it is the clip
  region that is scaled (the MHP reading). The clip region is still set by libbluray's own `setClipRegion`.
- The picture-in-picture control (`PiPControlImpl`) is the same class; it is left as libbluray has it.
- Replaces `BDHandler.doClose()` (empty in libbluray): a playlist player that closes takes its rectangle with it, if
  its control is the one whose rectangle is in force.
- Worker to engine: `FromBdj` `videoArea`; the session's `onVideoArea`; `Player` keeps it for the BD-J title, gives it
  to `Compositor.setVideoArea` and repaints. It is forgotten when the title is left (`stopBdj`).
- `Compositor.drawVideo`: the area is a part of the 1920×1080 menu rectangle fitted to the canvas; the clip region is
  a part of the picture; the clip is fitted into the area keeping its shape (Java's own rectangle already has the
  picture's shape; an SD picture is not stretched). The shader stage is asked for the whole picture at the size that
  puts the clip at its place. The background still shows around a small picture as before.
- Element path: under HDR overlays the page already places the video element at the rectangle the compositor names
  (`hdrOverlayPlace`), so the area is applied there, without the clip region. Without the overlay layer the element
  fills the screen (known issue).
- Any scale is drawn, so `checkSize` and `getClosestMatch`, which accept any, are honest as they are.

### Media-time events (`media-time.ts`)

- Replaces both `MediaTimeEventControlImpl.notifyWhen` forms. A request is kept (listener, control, time in
  nanoseconds, id; id 0 for the form without one).
- While any request waits, one Java thread looks at the playlist's time every 20 ms (`host.mediaTime`, the status
  block's time, not the traced `tellTime`). A request whose time lies between two looks that are less than a second
  apart, with time moving forward, is reached: its listener gets an `org.davic.media.MediaTimeEvent` (source the
  control) once, on that thread, in time order. A listener that throws is logged.
- A jump (a seek, another playlist) reaches nothing; a time already behind is reached only if playback comes to it
  again; nothing is reached while time stands still. Players differ here; this is the cautious reading.
- The thread ends when nothing waits.

### A title's own sounds (`sound.ts`)

- Replaces `HSound.load(URL)`, `set(byte[])`, `play`, `loop`, `stop` and `dispose` (`load(String)` reaches
  `load(URL)`). The JMF player libbluray makes for it is not used.
- A clip is a file in the format of `sound.bdmv` (the audit's source); the first sound of the file is the clip.
  `load` reads a `file:` URL or a `jar:file:` URL through the virtual file system. A file that cannot be read fails
  with `IOException`, as on a player; bytes in another format are logged and the sound stays silent (libbluray never
  fails here, and a disc must not break on our reading of the format).
- `host.sound(key, 'play' | 'loop' | 'stop', clip)`; `FromBdj` `sound`; the session's `onSound`; the player emits
  `soundClip` to the page and remembers the keys that may be sounding, stopping them when the title is left.
- Page: `AudioOutput.playClip` / `stopClip`, through the same gain as the menu button sounds (volume and mute), one
  source per key; a new play of a key stops its last.

### JPEG images (`jpeg.ts`)

- `sun/awt/image/JPEGImageDecoder` (with `ImageFormatException`) is added to `classes.txt` and `rt-bdj.jar` rebuilt
  (`npm run bdj-classlib:build`). The toolkit already picks the decoder by the file's first bytes.
- Its native `readImage(InputStream, byte[])` reads the stream to its end, has `host.decodeJpeg` decode it (the
  worker's entry gives the browser's: `createImageBitmap` and an `OffscreenCanvas`), then calls the decoder's
  `sendHeaderInfo` once and `sendPixels(int[], y)` for each row, as opaque RGB, as the JRE's native does.
- Bytes that cannot be decoded, a picture over 4096×4096, or no host decoder fail with `ImageFormatException`, so the
  image loads as a damaged file does in a JRE.
- The browser's decoder is not libjpeg, so pixels can differ by a level or two from a JRE's. Not compared with
  HotSpot.

## Tests

- `natives/video.test.ts`, `media-time.test.ts`, `sound.test.ts`, `jpeg.test.ts`: each native in a booted JVM with the
  real class library.
- `render/compositor.test.ts`: the picture's place, the clip region, the shader stage's size, the still around it, the
  element's place under HDR overlays.
- `player-bdj.test.ts`: the area and the sounds from the worker to the compositor and the page, and their end with the
  title. `player-controller.test.ts`: `soundClip` to the audio output.

## Left open

- No disc in the fixtures uses any of the four; none is checked on a real disc.
- The clip region and the area on the element path without HDR overlays.
- `HSound`'s file format rests on the audit's source, not on a disc seen here.
