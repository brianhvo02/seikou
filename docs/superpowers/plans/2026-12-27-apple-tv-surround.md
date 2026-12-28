# Apple TV Surround and Lossless Sound Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Apple TV app plays 5.1 and 7.1 discretely on a route that takes them, and decodes TrueHD and DTS-HD whole with FFmpeg's decoders compiled into the app, the core as fallback.

**Architecture:** FFmpeg's `libavcodec`/`libavutil` are built as static libraries for tvOS and linked into the app with the engine's own `shim.c`. Swift offers the shim's functions over one arena of memory, and the script wraps them as an `AudioWasm`, so `WasmFrameDecoder`, `LosslessDecoder` and the rest of the engine's sound path run unchanged. Swift reports the route's channels; the script makes the ring with that count and the engine mixes for it.

**Tech Stack:** TypeScript (Vitest, project `tvos` and `unit`), Swift/AVFoundation (XCTest in the tvOS simulator), C (FFmpeg n9.0.2, `packages/engine/wasm/audio/shim.c`), shell.

**Spec:** `docs/superpowers/specs/2026-12-27-apple-tv-surround-design.md`

## Global Constraints

- Work in `/Users/takeakisoba/seikou/.worktrees/followups` on branch `tvos-surround`. Add files by name; no `git add -A`, no `git stash`, never push, no subagents.
- Commits end with the two attribution lines the dispatch gives.
- No rule of the player in Swift: which stream, which decoder, when to fall back and how to mix are the engine's. Swift decodes what it is handed, reports the route and plays the ring.
- `packages/engine/wasm/audio/shim.c`, `build.sh`, `patches/` and `audio.wasm` are not modified.
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`. Nothing is copied from FFmpeg into a new file.
- Never a wrong loudspeaker: a layout the app cannot place with certainty plays in stereo.
- The site's `desktop` and `constrained` profiles read exactly as today.
- The repo is public: no real title, artist or disc name anywhere; local discs only by alias; nothing from `fixtures/local/` is committed. No team id, device name, UDID or home path in a repo file.
- Text a person reads says "Seikō"; identifiers, paths, comments and logs say "Seikou".
- A user-facing change adds its line under `## Unreleased` in `CHANGELOG.md` in the same commit.
- After a change under `packages/*/src` run `npm run devsite:model` before tests; `npx vitest run tests/documentation.test.ts tests/public-api.test.ts` must pass (every export has a doc comment; no comment names a task or plan).
- Nothing is installed on, or launched on, the Apple TV by a task. Tasks stop at the simulator.

## Review Focus

- A route change while a disc plays (receiver off, AirPods connect): sound carries on, the clock's frames-played count does not jump. Task 6.
- A route whose channels tvOS gives no positions for: stereo, never a guess. Task 5.
- The arena running out with several decoders open (primary, secondary, a lossless decoder's two): `malloc` answers 0 and the engine's "out of memory" path runs, nothing is overwritten. Task 3.
- A build without the FFmpeg libraries: the app still builds and plays from `audio.wasm`, on cores. Tasks 2 and 4.
- A frame the native decoder refuses: a negative code, as the WASM module gives, so `LosslessDecoder` falls back. Task 3.

---

### Task 1: The engine's profile for a television

**Files:**
- Modify: `packages/engine/src/memory-profile.ts`, `packages/engine/src/memory-profile.test.ts` (create if absent)
- Modify as the compiler asks: any exhaustive use of `MemoryProfileName` (`src/ui/memory-profile.ts` must still return only `desktop` or `constrained`)

**Interfaces:**
- Produces: `MemoryProfileName = 'desktop' | 'constrained' | 'constrained-lossless'`; `MEMORY_PROFILES['constrained-lossless']` equals `constrained` with `losslessAudio: true`.

- [ ] **Step 1: Failing test** `the television's profile is the constrained one with lossless sound`: every key of `MEMORY_PROFILES['constrained-lossless']` equals `constrained`'s except `losslessAudio === true` (compare `maxQueuedFrames` by its answers for 1920 and 3840); `desktop.losslessAudio === true` and `constrained.losslessAudio === false` still.
- [ ] **Step 2:** Run `npx vitest run packages/engine/src/memory-profile.test.ts`; it fails on the missing name.
- [ ] **Step 3:** Add the name and the entry (spread of `constrained`). The `?memory=` flag and `chooseMemoryProfile` keep accepting only the two site names.
- [ ] **Step 4:** `npm run devsite:model && npm run typecheck && npx vitest run packages/engine/src/memory-profile.test.ts src/ui tests/documentation.test.ts tests/public-api.test.ts` pass.
- [ ] **Step 5:** Commit `feat(engine): a memory profile with the constrained limits and lossless sound, for a host with fast decoders`.

### Task 2: FFmpeg's decoders built for tvOS and linked into the app

**Files:**
- Create: `tvos/build-audio.sh`, `tvos/app/Sources/Player/shim-include/emscripten/emscripten.h` (defines `EMSCRIPTEN_KEEPALIVE` empty; nothing else)
- Modify: `tvos/app/project.yml`, `tvos/README.md` (build section), `tvos/NOTICE`, `.gitignore` if `tvos/app/build/` is not already ignored

**Interfaces:**
- Produces: `tvos/app/build/ffmpeg/<appletvos|appletvsimulator>/{libavcodec.a,libavutil.a}`, headers at `tvos/app/build/ffmpeg/include/`, and a stamp file `tvos/app/build/ffmpeg/stamp` holding the tag, the decoder list and the sha256 of each patch. The app links the libraries of its SDK and compiles `packages/engine/wasm/audio/shim.c`, so the C symbols `audio_open`, `audio_open_raw`, `audio_decode`, `audio_channels`, `audio_channel`, `audio_sample_rate`, `audio_profile`, `audio_reset`, `audio_close` exist in the app. A Swift compilation condition `SEIKOU_NATIVE_AUDIO` is set only when the libraries were built.

- [ ] **Step 1:** Write `build-audio.sh`. It reads `FFMPEG_TAG` and the `--enable-decoder=` list out of `packages/engine/wasm/audio/build.sh` with `sed` and fails with a message when either is not found. It clones FFmpeg at that tag into `tvos/app/build/ffmpeg/src` (shallow), applies `packages/engine/wasm/audio/patches/*.patch` with `git apply --exclude='tests/*'`, and configures once per SDK (`appletvos` arm64, `appletvsimulator` arm64) with the WASM build's flags that are not emscripten's: `--enable-cross-compile --target-os=darwin --arch=arm64 --cc="xcrun -sdk <sdk> clang" --disable-asm --disable-inline-asm --disable-runtime-cpudetect --disable-autodetect --disable-everything --disable-programs --disable-doc --disable-debug --disable-avdevice --disable-avformat --disable-avfilter --disable-swresample --disable-swscale --disable-network --disable-pthreads --enable-decoder=<list> --extra-cflags="-O2 -mtvos-version-min=<the project's deployment target>"` (simulator: `-mtvos-simulator-version-min`). It builds only `libavcodec/libavcodec.a libavutil/libavutil.a`, copies them and the public headers the shim includes (plus FFmpeg's generated `libavutil/avconfig.h`), and writes the stamp. When the stamp already matches it prints one line and exits 0 without network.
- [ ] **Step 2:** Run `sh tvos/build-audio.sh`; both pairs of libraries exist; `xcrun nm -g` on a `libavcodec.a` shows `_avcodec_send_packet`; a second run prints the "up to date" line in under two seconds.
- [ ] **Step 3:** `project.yml`: a pre-build script before "Bundle the scripts" runs `build-audio.sh` and, unlike the scripts' step, does not fail the build when it fails (it prints a `warning:` naming the script). `shim.c` is compiled with header search paths `Sources/Player/shim-include` and `build/ffmpeg/include`, and the libraries of `$(PLATFORM_NAME)` are linked, both only when the stamp exists; `SEIKOU_NATIVE_AUDIO` likewise. How the "only when" is expressed (an xcconfig the script writes into `build/`, as `Team.xcconfig` is read) is yours.
- [ ] **Step 4:** `(cd tvos/app && xcodegen generate) && xcodebuild -project tvos/app/Seikou.xcodeproj -scheme Seikou -sdk appletvsimulator -configuration Debug -derivedDataPath tvos/app/build/dd build` succeeds, and `xcrun nm` on the built app binary shows `_audio_open`. Move `tvos/app/build/ffmpeg/stamp` aside, generate and build again: the build succeeds without `_audio_open`; put the stamp back.
- [ ] **Step 5:** `tvos/NOTICE` records FFmpeg (LGPL-2.1-or-later) as linked into the app, with the tag and the patches' names, and `shim.c` as compiled from the engine's package. `tvos/README.md` names the script, what it needs (git, Xcode's command line tools) and that a build without it plays from `audio.wasm`. `npm run licence-check` passes.
- [ ] **Step 6:** Commit `build(tvos): FFmpeg's sound decoders built for tvOS and linked into the app with the engine's shim`.

### Task 3: The shim's functions for the script, as an `AudioWasm`

**Files:**
- Create: `tvos/app/Sources/Player/AudioDecoders.swift`, `tvos/js/native-audio.ts`, `tvos/js/native-audio.test.ts`, `tvos/app/Tests/AudioDecodersTests.swift`
- Modify: `tvos/app/Sources/Player/PlayerNatives.swift` (install them), `tvos/js/engine-host.ts` (`PlayerNatives` type), `tvos/js/fake-natives.ts`

**Interfaces:**
- Produces (script, `tvos/js/native-audio.ts`):
  - `interface AudioNatives { audioArena(): ArrayBuffer | null; audioOpen(codec: number, outChannels: number): number; audioOpenRaw(codec: number, channels: number, sampleRate: number): number; audioDecode(handle: number, input: number, length: number, output: number, maxFrames: number): number; audioChannels(handle: number): number; audioChannel(handle: number, index: number): number; audioSampleRate(handle: number): number; audioProfile(handle: number): number; audioReset(handle: number): void; audioClose(handle: number): void }` — `input` and `output` are byte offsets into the arena; a handle is a small positive integer, 0 a failure.
  - `nativeAudio(native: AudioNatives): AudioWasm | null` — null when `audioArena()` is null (the app was built without the libraries). `memory` is `{ buffer: arena }`; `malloc`/`free` are a first-fit allocator over the arena kept in the script (8-byte aligned, offset 0 never given out, 0 when nothing fits, freed neighbours joined).
- Produces (Swift): the ten natives above, installed by `installPlayerNatives`. The arena is 16 MiB, allocated once, handed to the script without a copy. Without `SEIKOU_NATIVE_AUDIO`, `audioArena` answers null and the rest answer 0.
- Consumes: Task 2's C symbols.

- [ ] **Step 1: Failing script tests** in `native-audio.test.ts`, against a fake `AudioNatives` over a 64 KiB arena:
  - `gives no module when the app has no arena`.
  - `hands out room in the arena, never offset 0, and 0 when nothing fits`: three `malloc(1000)` answer distinct non-zero multiples of 8 that do not overlap; `malloc(70_000)` is 0.
  - `joins freed neighbours`: fill the arena with 8 blocks, free two neighbours, a block of their joint size fits.
  - `passes each call through`: `audio_open(3, 6)` calls `audioOpen(3, 6)` and returns its answer; likewise the other eight.
  - `a WasmFrameDecoder decodes through it`: with a fake whose `audioDecode` writes `[0.25, -0.25]` at `output` and answers 1 frame, 2 channels with ids 0 and 1, rate 48000, `new WasmFrameDecoder(module, WasmCodec.AC3, 2).decode(new Uint8Array(4))` gives `{ sampleRate: 48000, channels: ['FL', 'FR'], samples: [0.25, -0.25] }`, and the fake saw the frame's bytes at `input`.
  - `out of room, the decoder's own error`: with an arena too small for the output buffer, the constructor throws `audio decoder is out of memory` and `audioClose` was called.
- [ ] **Step 2:** Run `npx vitest run tvos/js/native-audio.test.ts`; fails on the missing module.
- [ ] **Step 3:** Write `native-audio.ts`.
- [ ] **Step 4:** Tests pass; `npx tsc -p tsconfig.tvos.json --noEmit` clean.
- [ ] **Step 5: Failing Swift tests** in `AudioDecodersTests.swift` (they need Task 2's libraries; `XCTSkip` without `SEIKOU_NATIVE_AUDIO`), driving the natives through a `JSContext` as `NativesTests` does:
  - `testOpensEachCodecAndRefusesAnUnknownOne`: codecs 0 to 4 open with a handle above 0 and close; codec 99 answers 0.
  - `testRefusesOffsetsOutsideTheArena`: `audioDecode` with `input + length` or `output + maxFrames * 8 * 4` past the arena answers a negative number and writes nothing.
  - `testARefusedFrameIsANegativeCode`: 64 bytes of 0xFF to an AC-3 decoder answer below 0.
  - `testAClosedHandleIsRefused`: every call on a closed or never-given handle answers 0 or a negative number and does not crash.
- [ ] **Step 6:** Write `AudioDecoders.swift` and install the natives; add them to `fake-natives.ts` (arena null).
- [ ] **Step 7:** `xcodebuild test -project tvos/app/Seikou.xcodeproj -scheme Seikou -destination 'platform=tvOS Simulator,name=Apple TV 4K (4th generation) (at 1080p)' -derivedDataPath tvos/app/build/dd -only-testing:SeikouTests/AudioDecodersTests -only-testing:SeikouTests/NativesTests` passes; `npx vitest run --project tvos` passes.
- [ ] **Step 8:** Commit `feat(tvos): the sound decoders' shim offered to the script over one arena, as the module the engine already reads`.

### Task 4: The app decodes natively, whole, and says which decoders it has

**Files:**
- Create: `tvos/tools/make-audio-fixture.ts`, `tvos/app/Tests/audio-fixture.json` and `audio-fixture.bin` (its output), `tvos/app/Tests/AudioFixtureTests.swift`
- Modify: `tvos/js/engine-host.ts`, `tvos/js/main.ts`, `tvos/js/app.ts`, their tests, `package.json` (script `tvos:audio-fixture`), `CHANGELOG.md`

**Interfaces:**
- Consumes: `nativeAudio` (Task 3), `'constrained-lossless'` (Task 1).
- Produces: `createNativeEngine` gives `createAudioDecoder: createAudioDecoderFactory(() => Promise.resolve(nativeAudio(native)) ?? loadAudioWasm(native.readBin('audio.wasm')))` in effect: the native module when there is one, else the WASM one. `NativeEngine.nativeSound: boolean`. The profile the app's controller is given is `'constrained-lossless'` when `nativeSound`, else `'constrained'`. One log line at engine creation: `sound decoders: native` or `sound decoders: audio.wasm (cores)`.

- [ ] **Step 1: Failing script tests:**
  - `decodes with the app's own decoders when it has them`: with fake natives whose arena is real, the factory's AC-3 decoder calls `audioOpen`, and `readBin('audio.wasm')` is never called.
  - `falls back to audio.wasm and cores without them`: arena null → `readBin('audio.wasm')` is read on first use, and the controller is given `'constrained'`.
  - `asks for lossless sound with them`: the controller is given `'constrained-lossless'`.
  - `says once which decoders it has`: exactly one log line, each wording.
- [ ] **Step 2:** Run; they fail. Implement; they pass with `npx vitest run --project tvos`.
- [ ] **Step 3: The comparison fixture.** `make-audio-fixture.ts` decodes, with `audio.wasm` in Node through `AudioFramer` and `WasmFrameDecoder`, each of `fixtures/synthetic/audio/{tone-ac3-51.ac3 (out 6 and out 2), tone-eac3-51.eac3, tone-dts-51.dts (DTS and DTS_FULL), truehd-51.thd, truehd-51-96k.thd, truehd-stereo.thd, tone-mp2-48.mp2}`, the first 40 frames of each, and writes `audio-fixture.json` (per case: file, codec id, out channels, each frame's byte range in the file, and per frame the sample-frame count, rate, channel ids and the offset of its samples in the bin) and `audio-fixture.bin` (the float32 samples). `--check` regenerates in memory and exits 1 on a difference, as `tvos:states -- --check` does; a Vitest test in the `tvos` project runs it.
- [ ] **Step 4: Swift test** `AudioFixtureTests.testNativeDecodersMatchTheModule` (skips without `SEIKOU_NATIVE_AUDIO`): for every case and frame, the native decode gives the same sample-frame count, rate and channel ids, and every sample within 1e-4 of the fixture's. It fails before the natives are right and passes after.
- [ ] **Step 5:** Run the Swift tests of Task 3 plus this one, and `npx tsx tvos/tools/sim-e2e.ts` (a disc with sound plays; the log holds `sound decoders: native`). `npm run tvos:states -- --check` passes.
- [ ] **Step 6:** `CHANGELOG.md` under Unreleased, Added: "**Apple TV, lossless sound.** TrueHD and DTS-HD tracks are decoded whole in the Apple TV app, by decoders built into it; the core plays where the full track can't be decoded." Commit `feat(tvos): the app decodes sound with its own decoders, and TrueHD and DTS-HD whole`.

### Task 5: The route's channels, reported and logged (the probe)

**Files:**
- Create: `tvos/app/Sources/Player/AudioRoute.swift`, `tvos/app/Tests/AudioRouteTests.swift`
- Modify: `tvos/app/Sources/Player/PlayerNatives.swift`, `tvos/js/engine-host.ts`, `tvos/js/fake-natives.ts`, tests

**Interfaces:**
- Produces (Swift): `struct RouteReport { let maximum: Int; let given: Int; let tag: UInt32; let labels: [UInt32]; let port: String }` (`port` is the port's type, such as `HDMI`, never its name) and `AudioRoute.report() -> RouteReport`, which asks the session for `min(maximumOutputNumberOfChannels, 8)` channels and reads back `outputNumberOfChannels` and the current output port's channel layout. `AudioRoute.place(_ report: RouteReport) -> [Int]?`: for each ring channel in the engine's order (5.1: FL FR FC LFE SL SR; 7.1: FL FR FC LFE BL BR SL SR), the index of the route's channel with that position, from the labels when every channel has one, else from the tag when it is one whose order Apple documents for 6 or 8 channels; nil for anything else, for any count but 6 or 8, and when two ring channels would land on one route channel. With 6 channels, a route that labels its surrounds as rear (`LeftSurround`/`RightSurround` absent, back pair present) takes SL and SR on that pair.
- Produces (script): native `audioRoute(): { channels: 2 | 6 | 8; maximum: number; given: number; tag: number; labels: number[]; port: string }` (`channels` is 2 when `place` is nil), and one log line whenever it is read: `sound route: <port>, up to <maximum>, given <given>, layout <tag> [<labels>], playing <channels>`.
- This task changes nothing audible: the ring stays stereo. It ends with a build the owner can run as the probe.

- [ ] **Step 1: Failing Swift tests** of `place` (pure, no session): 5.1 by labels in the engine's order → `[0,1,2,3,4,5]`; 5.1 with labels in another order (L R Ls Rs C LFE) → the permutation; 7.1 by labels with back and side pairs; 6 channels all labelled `Unknown` → nil; 6 channels by a documented tag with no labels → that tag's order; 4 channels → nil; a duplicate position → nil; rear-labelled 5.1 surrounds → SL, SR on them.
- [ ] **Step 2:** Run; fail. Write `AudioRoute.swift`; pass.
- [ ] **Step 3: Script test** `logs the route once at start`: with a fake `audioRoute` the log holds the line above, with the numbers given.
- [ ] **Step 4:** Read the route at engine creation and log it. `npx vitest run --project tvos` and the Swift tests pass. Commit `feat(tvos): the sound route's channels and layout, read and logged`.

**Gate (the controller's, not the implementer's):** before Task 6 is dispatched, the owner is asked to install this build and the log's `sound route:` lines are read for the receiver, the television's loudspeakers and AirPods. If the receiver's route gives labels or a tag `place` does not place, Task 6's dispatch carries the reading and the fix to `place` is its first step.

### Task 6: A ring of the route's channels, played on the route

**Files:**
- Modify: `tvos/app/Sources/Player/Audio.swift`, `tvos/app/Sources/Player/PlayerNatives.swift`, `tvos/js/engine-host.ts`, `packages/engine/src/controller/player-controller.ts` and its test, `tvos/js/fake-natives.ts`, tests; `tvos/app/Tests/AudioOutTests.swift` (create)
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: `audioRoute()` and `AudioRoute.place` (Task 5); `createRing(sampleRate, seconds, channels)`, `outputLayout`, `mixMatrix` (engine).
- Produces:
  - Script: the ring is made when a disc is opened, with the route's `channels` at that moment, and `AudioOutputLike.outputChannels` reports it. A disc opened while the count is what the present ring has keeps the ring.
  - `PlayerController`: after `ensureStarted` resolves with a ring that is not the one attached, it posts `attachAudio` with the new ring (today it posts once). The worker's `attachAudio` replaces its ring only while no playlist plays; the app only changes rings between discs.
  - Natives: `audioPushRing(ring, at, available, capacity, frames)` reads frames of `audioOutputConfigure`'s ring channel count; `audioOutputConfigure(ringChannels: number, fold: Float64Array | null): void`, where `fold` is `mixMatrix(outputLayout(ringChannels), outputLayout(routeChannels))` when the route has fewer channels than the ring and null otherwise. The script calls it at each ring made and at each route change.
  - Swift `AudioOut`: its player format has the route's channels (the route's own layout); a pushed frame's ring channels go to route channels by `place`, through `fold` when given; a stereo ring on a wider route plays on the front pair. A route change (the session's notification) rebuilds the engine's connection for the new route, tells the script (which logs `sound route:` and calls `audioOutputConfigure`), and keeps `played()` continuous: the frames counted before the rebuild are added to the new node's time.

- [ ] **Step 1: Failing engine test** in `player-controller.test.ts`: `attaches a ring that replaces the first`: an output whose `ensureStarted` resolves ring A, then ring B → two `attachAudio` posts, A then B; the same ring twice → one post.
- [ ] **Step 2: Failing script tests:** `makes the ring with the route's channels when a disc opens` (route 6 → `ringViews(ring)` reports 6 channels, `outputChannels` 6, `audioOutputConfigure(6, null)`); `keeps the ring while the route keeps its count`; `a route with fewer channels mid-disc folds the ring down and the next disc gets a ring of the new count` (route 8 then a change to 2: `audioOutputConfigure(8, <mixMatrix of 7.1 to stereo>)`, a `sound route:` log line, and after a close and an open a 2-channel ring); `a route with more channels mid-disc plays on, and the next disc gets the wider ring`.
- [ ] **Step 3: Failing Swift tests** in `AudioOutTests.swift`, on the pure part (a function from interleaved ring frames, ring channel count, `place` and `fold` to the route's planar buffers; no audio session): 5.1 ring to an in-order 5.1 route is the identity; to a permuted route each channel lands where `place` says; a 7.1 ring with a 7.1→5.1 `fold` gives the matrix's sums; a stereo ring on a 5.1 route fills channels FL and FR and leaves the rest zero; `played()` after a simulated rebuild at 10 000 frames continues from 10 000.
- [ ] **Step 4:** Implement the three sides. The controller change is the smallest that passes Step 1; read the worker's `attachAudio` (`packages/engine/src/player.ts`) and make a replacement while nothing plays take effect, with a unit test beside the player's other `attachAudio` tests.
- [ ] **Step 5:** `npm run devsite:model && npm run typecheck && npx vitest run --project tvos packages/engine/src/controller packages/engine/src/player tests/documentation.test.ts tests/public-api.test.ts`, the Swift suite (`-scheme Seikou`, whole), and `npx tsx tvos/tools/sim-e2e.ts` pass. The simulator's route is stereo: the e2e shows nothing has changed there.
- [ ] **Step 6:** `CHANGELOG.md`, Added: "**Apple TV, surround sound.** On a receiver or soundbar that takes 5.1 or 7.1, the Apple TV app plays a disc's surround track with each channel from its own loudspeaker. Switching the sound system on while a disc plays takes effect at the next disc opened." Commit `feat(tvos): the ring takes the route's channels, and the app plays 5.1 and 7.1 on the route's own layout`.

### Task 7: The bench, the local samples, and the words

**Files:**
- Modify: `tvos-spike/js/audio-bench.ts` and whatever of the spike's Swift it needs to compile with Tasks 2, 3 and 6 (`tvos-spike/` builds from the app's player files), `tvos-spike/README.md`
- Create: `tests/local/lossless-audio-native.test.ts` only if a Node-side check is possible without the app; otherwise none (say so in the report)
- Modify: `tvos/README.md`, `docs/known-issues.md` (Apple TV section), `docs/roadmap.md`, `CLAUDE.md` (feature table row; Apple TV commands: `build-audio.sh`, `npm run tvos:audio-fixture`), `tvos/js/player-panel.test.ts`

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1:** The bench times each case twice, through `nativeAudio` and through `audio.wasm`, and reads any `*.thd`, `*.dtshd` and `*.dts` samples the owner has put in a `local/` folder of the bench's resources (git-ignored; documented in the spike's README) beside the committed tones, at out 6 and out 8, with `WasmCodec.DTS_FULL` for DTS. It prints, per case, both speeds in seconds of sound per second. `xcodebuild` of the spike for the simulator succeeds.
- [ ] **Step 2:** A test in `player-panel.test.ts`: `marks the playing track lossless or core as the engine reports it` (both words, from `audioChoices`); it passes without a code change, or the smallest change that makes it true.
- [ ] **Step 3:** The words. `tvos/README.md`: the "what it doesn't do" line on surround and lossless goes; a section says what plays (5.1 and 7.1 on a route that takes them, TrueHD and DTS-HD whole at 48 kHz output, the core as fallback, heights and passthrough not), the route change rule, and the owner's check list of the spec's section 8 under "what only a television can show". `docs/known-issues.md`: the calls of the spec marked "My call" (no assembly, ring kept across a route change, real DTS-HD and 7.1 tested only from local samples, speed not yet measured on a television) with a *Revisit if* each. `docs/roadmap.md`: the surround row becomes the owner's check, and the row on giving the app to others names FFmpeg's libraries. `CLAUDE.md`: the table row `Apple TV surround and lossless sound (FFmpeg's decoders compiled into the app; the ring in the route's channels) | 2026-12-27-apple-tv-surround-design.md`, and the commands.
- [ ] **Step 4:** `npm test` (after `npm run devsite:model`), `npm run licence-check`, `npm run tvos:states -- --check`, the whole Swift suite and `-scheme SeikouRemoteTests` pass. Commit `docs(tvos): surround and lossless sound where the app is described, and the bench times the native decoders`.

A Task 8 was added after the first run on a television: the sound's per-sample loops in C and the `sound time:` line ("The sound's loops in C" in section 6 of the spec).
