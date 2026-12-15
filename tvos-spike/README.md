# Apple TV spike

A throwaway measurement, not part of the player: Seikou's M2TS demuxer and BD-J JVM run inside JavaScriptCore on an
Apple TV, where JavaScript has no JIT, and the app prints how fast they go.

1. `./build-js.sh` bundles the benchmark (`js/bench.ts`, with `js/shims.js` for the browser APIs a bare context lacks).
2. `xcodegen generate` writes `SeikouSpike.xcodeproj` from `project.yml` (`brew install xcodegen`).
3. Open the project in Xcode, pick your team under Signing & Capabilities, choose the Apple TV and run.

The app bundles a synthetic clip and the BD-J class library from the repo for the run. It is for a developer's own
device only and is never distributed.

## The whole player

`js/engine-bench.ts` runs Seikou's `Player` on a packed disc with a video decoder and a compositor that do nothing (an
app would have native ones), stepping the player's clock as fast as the script runs. It prints how many times faster
than real time the disc played, the slowest moments and the work per 4 s of film. The app runs it on `build/real.pack`
(`js/pack.mjs` packs a disc folder, keeping a set number of megabytes of the clips named; the pack is never committed).

Measured 2026-12-12 on an Apple TV 4K (2nd generation), tvOS 27.2.1, on 32 s of a disc's opening and 36 s of its film
(46 Mbit/s H.264, LPCM, PG subtitles on, the pop-up menu opened and moved through): 6.7 times real time overall; the
film took 9% of one core, 15% with subtitles and the menu up; a key press took about 0.15 s and opening the pop-up
menu 0.27 s; the film's start paused 3.5 s decoding the pop-up menu's graphics, a bit at a time. With `decodeRle` reading
bytes: 10.7 times real time overall and a 0.5 s pause. `WebAssembly` exists in the app's JavaScript context; `SharedArrayBuffer` does not.

## Video on the hardware decoder

`js/play.ts` plays the packed disc in real time: the app calls `frame()` sixty times a second, and the player's video
decoder is the app's (`Sources/Video.swift`): each H.264 access unit goes to an `AVSampleBufferDisplayLayer` as a
length-prefixed sample with its time on the playlist, and the layer's timebase is kept on the player's clock. Seen on
the Apple TV 2026-12-12: the disc's opening and its film play at their frame rates (30 and 24 a second), with the
script at 7 to 14% of a core for the opening and 23% for the film. No sound, no subtitles or menus drawn, no HEVC.

## Sound, subtitles, the menu and the remote

Sound: `Sources/Audio.swift` plays what the engine's audio ring hands out (stereo, LPCM discs only: the other codecs
need the WASM decoder) through `AVAudioEngine`; the script keeps 0.12 s queued ahead of what has been played and holds
the picture back by that plus the output's latency. Subtitles and menus: `Sources/Overlay.swift` keeps a layer per
plane over the video and replaces its picture with each changed rectangle the engine hands on. The remote: arrows and
select go to the engine as menu keys, play/pause as the pop-up menu key. Launched with `--demo`, the script opens the
pop-up menu itself ten seconds into the film. Seen on the Apple TV 2026-12-12 through a capture of its output: the
pop-up menu over the film and a subtitle line. Not yet checked by a person: sound against picture, and the remote.

The first build with these stuttered a little. Three causes, each fixed: the picture's timebase was set to the
engine's clock whenever the two were 40 ms apart, fifteen jumps a minute, because that clock arrives in uneven steps
(now the timebase runs by itself and follows only the clock's average); the engine keeps eight decoded pictures ahead,
a third of a second, which a busy moment in the script could use up (the decoder now holds back word of twelve more);
and turning a plane's rectangle into colours in the script took 0.3 s for a whole screen (now done in the app).

Leaving the app and coming back: time stands still for the engine while the app is off screen (its clock and timers
read the host's time less the time away, and `frame()` does nothing), whatever the disc allows; a pause would be
refused where the disc masks it, as during an opening. Back on screen, the display layer is flushed and given the
pictures since the last key picture again. Checked from the Mac by launching Settings for ten seconds and the app
again: the clock went on from where it stood.

The jitter that followed was mine: the picture's clock was stopped and set on every frame on which the engine's clock
had not moved, and that clock counts the sound handed over, which some frames hand over none of (about twelve a
second). The picture's clock now stops only when the engine says it is paused or its clock stands for 0.4 s. The app
also asks the television for the stream's frame rate (`AVDisplayCriteria`, measured from the first thirty pictures:
29.970 for this disc's opening, 23.974 for its film); whether it switches is the viewer's Match Frame Rate setting.

The remote and leaving the app, as players on the television behave: play/pause pauses and plays (a disc that refuses
the pause is held by stopping the engine's time instead); select opens the pop-up menu when no menu is up and
activates when one is; back closes a menu, and leaves the app with none up. Leaving the app holds playback, and it
stays held, with a pause symbol, until play is pressed.

## Other codecs

The engine's WASM audio decoder (FFmpeg) in the app's context, where WebAssembly is interpreted (`--script audio`,
`js/audio-bench.ts`), seconds of sound decoded per second on the Apple TV: Dolby Digital 5.1 7.3 (11.2 to stereo),
Dolby Digital Plus 5.1 7.5, DTS 5.1 core 3.8, TrueHD 5.1 at 48 kHz 3.3 and at 96 kHz 1.9. On the Mac without JIT
6 to 36, with JIT 190 to 1270. A promise for a compiling module settles on the thread's run loop, so the frame loop
waits by running it.

`--disc remux-hd [--audio n]` plays `fixtures/synthetic/disc-remux-hd` (4 s of HEVC Main10 HDR10 with TrueHD,
DTS-HD MA and DTS): the display layer takes the HEVC parameter sets (format reads 1920x1080, PQ), all 96 pictures
are queued and none refused; TrueHD decodes whole and DTS-HD as its core, the script at 17 to 31% of a core. Four
seconds show that it starts, not that it holds; whether the television went into HDR was not seen.

## What this route leaves out

The engine never holds a decoded picture here: the display layer shows each one. Disc logic (navigation, menus,
subtitles, stream choice) is the engine's own code and carries over. What the engine does to pictures does not, and
each needs native work or a decision: fast forward, reverse and frame step, deinterlacing, video shaders, HDR to SDR,
picture-in-picture (a second layer), and BD-J placing the video.

## A disc from a NAS

`fetch` in the app is the system's HTTP (`Sources/Net.swift`; the script's thread collects finished requests each
frame), which is all the engine's `RemoteSource` and `HttpTransport` need besides `atob`. `--nas-base <a disc's API
base> --nas-token <session token> [--playlist ID]` opens a disc that way. Checked in the tvOS simulator against
`tools/disc-server` over `fixtures/synthetic`: disc-remux-hd opened from its manifest and played through 5 range
reads. The app has no WebCrypto to pair with, so `js/nas.mts` on the Mac pairs a device (key in the gitignored
`build/nas-device.json`), hands the app an hour's token, and lists discs by id and size.

On the Apple TV against a NAS (the television on the same tailnet), a UHD disc with HDMV menus: the manifest (52
files, 89 GB), First Play's 1080p H.264 logo, then a 3840x2160 HEVC PQ playlist at about 90 Mbit/s (117 MB read in
its first second, 356 MB over 31 s, none refused) with the script at 9 to 28% of a core, then the disc's menu, drawn
over its HEVC background. DTS-HD Master Audio 5.1 started whole and fell back to its core after a few seconds, with
74 frames spent catching the picture's clock up around the change: lossless 5.1 beside a 90 Mbit/s demux is more
than this context does in real time.

The first 4K HEVC runs showed a frozen picture while the clock, the subtitles and the layer's queue all ran and the
layer reported no error. A decoder of its own (`probe` in `Sources/Video.swift`) decoded the first key picture, so
the stream was sound. The picture came once the parameter sets were left in the samples as well as given in the
format description (every set, not the first of each kind); that is the likely cause, not proven by going back.
The television's Match Content was off throughout, so the display never changed mode and the re-feed at the end of
a mode change (`refeed`) has not run yet. `--no-match` leaves the display criteria alone.

## Dropped pictures at 4K, and the app's own decoder

The layer counts what it shows (`sampleBufferRenderer.loadVideoPerformanceMetrics`). Left to decode by itself it
dropped about one picture in eight of the 4K film (62 of the first 540, at the same places each run) and none of
the 1080p film after its start. Handing pictures over two seconds earlier (`--held 48`) and giving each a decode
time changed nothing. With the app decoding (`Sources/Decoder.swift`: a `VTDecompressionSession` fed as pictures
arrive, its output put back in display order and queued on the layer as finished pictures) the same 40 s lost
none: 8 ms a picture, 20 ms at worst, three inside at most. That is the default now; `--layer-decode` is the old
way. It also puts decoded pictures in the app's hands, which the picture work this route leaves out would start from.
Not measured: memory with a second of decoded 4K pictures queued.

## Signing in from the app

The app pairs and signs in by itself (`Sources/Auth.swift`, `nasPair` and `nasToken` in `js/play.ts`): a P-256 key
made by CryptoKit and kept in the keychain, the pairing (API base and device id) in the app's settings, a session
from signing the NAS's challenge (r || s, as WebCrypto signs), a new one every 40 minutes or when the engine says
the NAS asked (`remoteTokenNeeded`), handed over as `remoteToken`. `--pair <API base> <code>` pairs;
`--nas-disc <id>` or `--nas-first` opens a disc of the paired NAS. Checked in the tvOS simulator against a local
server over `fixtures/synthetic`: paired with a code, played; started again from the stored pairing, and played
on through a renewal forced at 8 s (`--renew-test`). Not yet run on the Apple TV or against the owner's NAS, and a
code is typed on the Mac's command line: there is no screen for it.

## Screens

With no disc named at launch the app shows its own screens (`Sources/Front.swift`; the script says what is on screen
through `uiState` and takes what they ask through `uiTake`): **Pair** takes a code, asks the rendezvous service
where its NAS is (`/codes/lookup`; HTTPS only, the WebRTC route is not built here) and pairs; **Library** lists the
NAS's folders and discs (`library?path=`), back goes up a folder, a disc opens and plays; back with no disc menu up
ends the disc and returns to its folder. `--disc real` plays the bundled disc as before; `--status` shows the
measurement line over the picture. For tests, `--nas <API base>` pairs without the lookup and `--ui <command>` /
`--ui-after <seconds> <command>` stand in for the remote. Checked in the simulator against a local server: the pair
screen, pairing by a code, the list, a disc opened from it, back to the list, a second disc. Not checked: typing a
code with a remote, the lookup through the rendezvous service (it did not answer from the Mac at the time), and
any of it on the Apple TV.

Back, as the owner found it on the television: a disc's own main menu counted as "a menu is up", so back only ever
went to the disc and there was no way out to the library. Back now closes only the pop-up menu the viewer opened
over the film (select with no menu up); at any other time it ends the disc. And coming back to the app showed a
black screen: the system takes the hardware decoder away while the app is off screen, so on return the app makes a
new one and decodes the pictures since the last key picture again (`VideoOut.resume`). From the Mac (Settings for
8 s and back, 4K film from the NAS) the new decoder decoded them with no failure; the picture itself is the
owner's to confirm.

The pop-up menu's main-menu entry froze the picture on the film's last frame. The engine makes a new decoder for a
new playlist without resetting the old one, so the screen still held the film's pictures at later times than the
menu's and showed nothing new. A new decoder now flushes the screen first; the picture clock waits at the new
stream's first picture until the engine's clock reaches it, so pictures decoded meanwhile are not late; and the
engine's flush at a stream's end hands on the pictures the reordering held back (a still menu has only a few).
Replayed from the Mac on the same disc with `--key-after` (pop-up, main menu, a button): the menu's picture held at
its still and the film played on after it. Swipes (the touch surface, the phone's remote) are arrow moves now.

## The BD-J loop in C

Seikou's BD-J virtual machine is gaining an instruction loop in C (`packages/bdj/native/`) that runs over the same
block of memory as the TypeScript side; in browsers it is a WebAssembly module, and here it is compiled into the app
(`Sources/NativeLoop.swift`; only `exports.c` is compiled, since it includes the loop, the allocator and `fmod.c`, with
the flags of `tools/bdj-native/native-check.sh`). The C reaches the block only at its start plus a 32-bit offset, so at
most 4 GiB and 16 bytes past it. At launch, before any JavaScript context exists, the app reserves 4 GiB + 64 KiB of
address space that faults on access, so that code corrupting the block can reach nothing else of the process's; the
system grants that once (with it held, the `--reserve` probe is granted no second 4 GiB, so that launch leaves the
block unreserved). A refusal leaves native mode off and says so; it is never fatal.

The first 2 GiB less 64 KiB of the reservation are opened read-write and handed to JavaScript as one `ArrayBuffer`
without a copy. A buffer made that way cannot grow, so the heap is laid out with its size at its maximum from the
start (about 100 MB for the constrained profile, 265 MB for the desktop's); pages it never writes cost nothing. The
module's functions go to JavaScript as `__bdjNative` through the JavaScriptCore C API, numbers in and numbers out, and
`js/native-module.ts` makes from them the `NativeModule` the TypeScript side uses for the WebAssembly one, refusing C
compiled from another layout version than the script's.

`--native-smoke` (`js/native-smoke.ts`) lays the constrained profile's heap on the block, has the C allocator and
TypeScript's take turns over 20,000 objects and checks the block's header, then runs a hand-assembled sum loop of 54
million instructions through the C loop (by the test driver, `native/driver.ts`) and through the TypeScript interpreter.
Measured 2026-12-14 on the Apple TV 4K (2nd generation), tvOS 27.2.1: the right sum from both, 3.1 ns an instruction
in C and 86 ns in the TypeScript interpreter, 27 times as long. In the tvOS simulator on the Mac, where JavaScript
has its JIT: 0.9 ns in C, 2.1 ns in TypeScript. The WebAssembly audio decoders and a disc's playback ran as before
with the block reserved. Java's threads do not run on the loop here yet: that needs the scheduler's driver.
