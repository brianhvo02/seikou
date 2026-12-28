# Apple TV spike

A throwaway measurement, not part of the player: Seikou's M2TS demuxer and BD-J JVM run inside JavaScriptCore on an
Apple TV, where JavaScript has no JIT, and the app prints how fast they go.

1. `./build-js.sh` bundles the benchmark (`js/bench.ts`, with `js/shims.js` for the browser APIs a bare context lacks).
2. `xcodegen generate` writes `SeikouSpike.xcodeproj` from `project.yml` (`brew install xcodegen`). Building it needs
   Xcode's Metal Toolchain (`xcodebuild -downloadComponent MetalToolchain`), for the shaders among the app's player files.
3. Open the project in Xcode, pick your team under Signing & Capabilities, choose the Apple TV and run.

The app bundles a synthetic clip and the BD-J class library from the repo for the run. It is for a developer's own
device only and is never distributed.

The player's native side (`Video`, `Decoder`, `Audio`, `Overlay`, `Net`, `NativeLoop`, `JavaThread` and what they use)
and `java.ts`, `shims.js` and the pixel loops have moved to the app in `tvos/`, and this project builds with them from
there. The measuring arguments that went into those files are gone: `--layer-decode`, `--no-match`, `--no-dts` and the
decoder probe, and on Java's thread `--slice`, `--trail` and `--bdj-verify-off` (they still work with `--one-thread`),
with the counters of Java's exits in the log.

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

`--script audio` (`js/audio-bench.ts`) times FFmpeg's sound decoders, each case twice: the app's own, compiled for
the Apple TV (`tvos/build-audio.sh`, which `build-js.sh` runs), and the engine's `audio.wasm` in the app's context,
where WebAssembly is interpreted. It prints both speeds in seconds of sound decoded per second, for the committed
tones and for every `*.thd`, `*.dts` and `*.dtshd` in `local/` (not committed; `build-js.sh` makes it, and copies
FFmpeg's DTS-HD Master Audio test streams into it when `bash scripts/fetch-dts-samples.sh` has fetched them), at six
and at eight channels out. Put your own samples of a disc's tracks there, then run `build-js.sh`, `xcodegen generate`
and the build again. The log names the fetched streams and numbers the others.

Before the app had decoders of its own, `audio.wasm` alone on the Apple TV: Dolby Digital 5.1 7.3 (11.2 to stereo),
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
`--ui-after <seconds> <command>` stand in for the remote. `--ui-after 6 reopen` opens the disc opened last (`openpath <folder>/<disc>` one by its folders' names), and
`--key-after <seconds> <key>` presses a key, so a fixed run through a disc's menus can be repeated and two builds
compared on the same pages; `xcrun devicectl device capture screenshot` and `screenrecording` show what the television
shows. Checked in the simulator against a local server: the pair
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

## A thread for Java

Java and the player shared one thread here, where a browser gives Java a worker; now it has a thread of its own (`--one-thread` puts it back). The
BD-J worker then runs in a script engine of its own on its own thread (`js/java.ts`, `Sources/JavaThread.swift`), as
the package was written to run, and nothing in the packages changes:

- **Messages** go between the two engines through the app (`js/mail.ts`, `Mailbox`): JSON with the buffers beside it.
  Each thread is woken when one arrives, so a call from Java into the player is answered then, not at the next frame.
- **The memory a browser's workers share** is the app's own, seen by both engines (`Shared`): the player's
  `SharedArrayBuffer` makes its buffers of it (the registers, the status block), the graphics plane and the JVM's
  block are the mappings both engines open (`NativeLoop`), and the class library's mapped files cross by address.
- **The plane's lock** waits with a short sleep of the app's on Java's side, since `Atomics.wait` is refused on memory
  the app hands in, and the player's side takes it while it copies the changed rectangle to the screen. Java's engine
  writes through its own buffer of the plane, or the module's C copy is not taken (64 ms a drawing in script).
- Only a NAS disc's Java goes there (a bundled disc's files cannot cross between the engines, so its Java stays on
  the player's thread), and only in native mode.

`--two-engines` is the check made first: on the Apple TV 4K (2nd generation), JIT off, a loop that keeps to itself
takes 26 ms alone and 27 and 28 ms with a second beside it; `Atomics.add` from both counted every one of 800,000 adds
where a plain add lost a third; loops that write the same words slow each other (34 ms to 57 ms).

Measured with a fixed run (`--ui-after 6 'openpath …'` and ten `--key-after`s through one disc's settings pages), the
animated drawings a refresh apart:

| | drawings a refresh apart | drawings in the run | first drawing |
|---|---|---|---|
| one thread (five runs) | 38 to 57% | 61 to 67 | 7.9 to 8.1 s |
| a thread for Java (three runs) | 73% each | 78 to 84 | 6.1 to 6.2 s |
| and both threads at the highest class (two runs) | 79 and 80% | 84 and 87 | |

Java's own time a drawing is higher with the two threads (17 ms against 12, the C loop's share 12 against 8), so the
two slow each other where the check's plain loops did not; what that is (memory, or a slower core) is not known. Not
checked: sound and picture by ear and eye, a disc that changes title, a stop, and anything but this one disc.

## The BD-J loop in C

Seikou's BD-J virtual machine has an instruction loop in C (`packages/bdj/native/`) that runs over the same block of
memory as the TypeScript side, with the heavy natives in C beside it: zlib's inflate (vendored, unmodified) for
`Inflater` and the class library's jars, image and span drawing, pixels through a colour model, PNG rows, and the copy
of Java's back buffer into the graphics plane. In browsers it is a WebAssembly module; here it is compiled into the
app (`project.yml`: `exports.c`, which includes the module's other C files, with the flags of
`tools/bdj-native/native-check.sh`, and zlib's six files as that script compiles them). Both are built with `Z_PREFIX`,
which renames zlib's functions (`z_inflate` and so on): the app also links the system's zlib for the TypeScript mode's
`Inflater` (`Sources/Zlib.swift`), and the module's copy, built with `Z_SOLO`, must not stand in for it.

The app is a native host as the Mac's benchmark host is (`tools/bdj-bench/native-host/`), and does what the design
asks of one (`docs/superpowers/specs/2026-12-15-bdj-natives-in-c-design.md`, 4.3a). `Sources/NativeLoop.swift` mirrors
that host's `main.swift` function for function (the Mac host is a script whose state is its own top-level code, so
the two are kept in step by hand); the TypeScript that makes a `NativeModule` of it is the Mac host's own
(`tools/bdj-bench/native-host/native-module.ts`, through `js/native-module.ts`), and so are the counters around the
loop (`host.c`, compiled into the app).

- **The reservation.** At launch, before any JavaScript context exists, the app reserves 4 GiB + 64 KiB of address
  space that faults on access and attaches the module to its start (`bdj_attach`). The C reaches the block only at its
  start plus a 32-bit offset, so code corrupting the block can reach nothing else of the process's. JavaScript opens
  the block's bytes once, at the heap's maximum (`open`), as one `ArrayBuffer` over that memory without a copy; the
  rest stays a guard. The system grants that once (with it held, the `--reserve` probe is granted no second 4 GiB, so
  that launch leaves the block unreserved). A refusal leaves native mode off and says so; it is never fatal.
- **The inflate streams' memory.** `bdj_stream_memory` is given `malloc` and `free`: zlib's state lives outside the
  reservation, where no Java reference can name it. Discarding the heap closes every stream still open
  (`onHeapDiscard` in the package, which calls the module's `inflate_close`).
- **The plane.** The app maps the BD-J graphics plane itself (`plane_open`), records its pointer and size, and copies
  Java's back buffer into it in C (`plane_copy`); JavaScript passes only the Java array and the rectangle. Each BD-J
  session gets that plane made new (`sessionPlane`).

**Native mode** is the default whenever the block was reserved: the heap goes on the app's block at the BD-J boot, at
the sizes the runtime asks for, Java's threads run on the C loop, and the natives call C. The app's own Swift loops
for inflate, span and image drawing, the PNG CRC and the plane copy are left out then; `isBackBufferClear` and PNG
unfiltering (which the package has no intrinsic for) and `Arrays.fill` keep the app's. `--bdj-ts` runs BD-J on the
TypeScript interpreter with the app's Swift loops, as before, for comparison. `--jit-off` turns JavaScriptCore's JIT
off in the simulator (the Apple TV has none); the app logs whether the JIT is on at every launch.

`--native-smoke` (`js/native-smoke.ts`) lays the constrained profile's heap on the block, has the C allocator and
TypeScript's take turns over 20,000 objects and checks the block's header, then runs a hand-assembled sum loop of 54
million instructions through the C loop and through the TypeScript interpreter. Measured 2026-12-14 on the Apple TV
4K (2nd generation), tvOS 27.2.1, before the natives were in C: the right sum from both, 3.1 ns an instruction in C
and 86 ns in the TypeScript interpreter, 27 times as long.

`--script bench` runs the conformance programs Arith, Strings, Collections and Sorted three times each, checking every
run's output against what HotSpot prints (`tests/bdj/conformance/*.out`, bundled), and logs the C loop's exits by
kind after the boot and each program. `--script interp [--bench-args "<rounds> [micro|each|count]"]` runs the Mac
host's own benchmark (`tools/bdj-bench/interp-bench.ts`, nine conformance programs checked against HotSpot, cold and
warm rounds, then a counted warm round with the exits by kind and the time of JavaScript each kind costs), bundled as
the Mac host bundles it (`build-js.sh`, with `js/interp-host.js` standing in for that host's functions).

### In the tvOS simulator, 2026-12-16

Simulator figures: it runs on the Mac's CPU (an M-series Mac), so its times are the Mac's, not the television's.
Release build, `--jit-off` (a counting loop 3.95 ns a turn: the JIT off), Apple TV 4K (4th generation) simulator,
tvOS 27.2.

- `--native-smoke`: the block reserved (4,096 MB), the heap on it (100 MB open), the plane copy offered and the
  streams in host memory; the self-test right; 10,000 allocations by C and 10,000 by TypeScript, none refused, the
  block's header valid; the sum right from both, 0.72 ns an instruction in C and 27.05 in TypeScript (37 times).
- `--script bench`: every output right in native mode and in the TypeScript mode (4 programs, 3 runs each).
- `--script interp --bench-args 5`, beside the Mac host run the same day (`sh tools/bdj-bench/native-host/run.sh 5`;
  `sh tools/bdj-bench/run-jsc.sh 5` for the TypeScript mode), medians of five rounds, all outputs right in all four:

  | | simulator | Mac host |
  |---|---|---|
  | C loop, cold | 291 ms | 277 ms |
  | C loop, warm | 151 ms | 146 ms |
  | TypeScript interpreter, cold | 435 ms | 395 ms (jsc shell) |
  | TypeScript interpreter, warm | 1,321 ms | 1,296 ms (jsc shell) |
  | counted warm round: instructions, calls of the C loop | 20.03 M, 25,795 | the same |
  | ns an instruction in C; ns of JavaScript an exit | 2.67; 3,754 | 2.71; 3,571 |
  | exits by kind | CALL 22,863, BUDGET 1,920, NO_ROOM 360, RETURNED 300, THROW_NEW 220, MONITOR 60, RESOLVE 52, THROW 20 | the same |

- `--disc disc-bdj-menu` (`fixtures/synthetic/disc-bdj-menu`, packed into `build/disc-bdj-menu.pack`) with
  `--key-after 15 down`: in native mode the heap on the block, the plane copy in C, the menu drawn 2.3 s after the
  start (Java busy 1.0 s of it; 4.48 M instructions in C, one collection), and the focus move drawn 170 to 252 ms after
  the key (3 drawings). In the TypeScript mode the same menu 2.6 s after the start (Java 1.5 s), the move 158 to
  241 ms (2 drawings). This disc's Java is small: it shows that native mode plays a BD-J menu here, not how fast.

A Debug build runs the app's Swift loops unoptimised: there `isBackBufferClear` alone took 233 ms for three calls on
that disc. Measure with a Release build.

## For the television session (plan Task 11, steps 3 and 4)

This needs the owner at the Apple TV; nothing here has been run on it since the natives moved into C.

**Build and install.** On the Mac, in `tvos-spike/`:

1. `sh build-js.sh && xcodegen generate` (after any change to the scripts or `project.yml`).
2. Build for the device in Release, signed with your team (the team id is read from the git-ignored
   `build/team.txt`):
   `xcodebuild -project SeikouSpike.xcodeproj -scheme SeikouSpike -sdk appletvos -configuration Release -derivedDataPath build/dd -allowProvisioningUpdates DEVELOPMENT_TEAM="$(cat build/team.txt)" build`
   (built and signed this way on 2026-12-16).
3. Install it: `xcrun devicectl device install app --device "<the Apple TV's name>" build/dd/Build/Products/Release-appletvos/SeikouSpike.app`
   (or in Xcode: Product > Scheme > Edit Scheme > Run > Build Configuration: Release, then run on the Apple TV).
4. Launch it with its log on the Mac:
   `xcrun devicectl device process launch --device "<the Apple TV's name>" --console --terminate-existing dev.seikou.spike.bench -- <arguments>`
   (or set the arguments in the scheme and read Xcode's console). Keep each run's log.

**First, a check that native mode is on there:** launch with `--native-smoke`, then `--script interp`. Expect
`native block: 4096 MB reserved`, `JIT is off`, `selftest ok`, both sums right, `all outputs right` and a `bench exit 0`.
Note the C loop's cold and warm figures and the counted round's exits by kind beside the simulator's above.

**The two BD-J discs** (BDJ_DISC_A and BDJ_DISC_B), from the NAS the app is paired with: open each from the Library
screen, or launch with `--nas-disc <id>` (`npx tsx js/nas.mts discs` on the Mac lists the discs by id and size). Then once each with
`--bdj-ts` added, for the TypeScript mode beside it. Press the keys that drew the slow menu changes before (on
BDJ_DISC_B `right`, then `ok` into its menu page; on BDJ_DISC_A `right`, `ok` and `up`), waiting for the menu to be
still before each. What the app logs:

- `BD-J: native mode (the C loop, natives in C)` and `BD-J: the heap on the app's block …, plane copy in C, inflate
  state in host memory`: native mode is on. `BD-J: TypeScript mode (…)` says why it is not.
- `BD-J: first drawing <s> s after the start (Java busy <s> s of it)`: the start-up time and Java's share of it, against
  the spec's 25 s and 19 s. The next line, `BD-J start-up: C loop … calls, … M instructions; exits <kind> <count>
  (<ms of JavaScript>), …; collections <n> (<ms>)`, is where that time went.
- After each key: `drawing <ms> ms after the key (Java <ms> ms)` for each drawing in the eight seconds after it, then
  `BD-J change after <key>: <n> drawings, the first … and the last … ms after the key, <rate> a second from the first
  to the last; Java <ms> ms` and the same exits and collections line for the change. Before: 8 to 10 frames a second.
- Every five seconds, `BD-J natives:` (the natives that took over half a millisecond a call) and `BD-J: longest Java
  turn`.

**The gates (plan Task 11, step 4).** On the lagging disc (BDJ_DISC_B): its menu change comes at 25 drawings a
second or better (the `BD-J change after ok` rate), and its Java start-up work is under 5 s (the `Java busy` of the
first drawing). Write the figures into the spec's section 8 beside the Mac host's.

**If a gate fails,** record from the same runs: the `BD-J start-up` and `BD-J change after` lines (exits per kind with
their JavaScript time, the C loop's own time and instructions, collections and their time), the `BD-J natives` lines,
and the same disc's `--bdj-ts` lines. An exit kind above 5% of a menu frame's time is what the plan's next step
(Task 12, step 3) would move into C; report to the owner before going on.

The app never asks for local-network access and runs no server; its NAS reads go through the pairing it already has.
