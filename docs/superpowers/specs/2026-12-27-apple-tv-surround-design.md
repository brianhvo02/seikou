# Apple TV surround and lossless sound

Date: 2026-12-27. Status: built; heard in 7.1 over HDMI to a receiver on 2026-12-27, without the video lag of the first
run; the speed of goal 4 not yet measured, and a 5.1 route, AirPods, a route change mid-disc, the switch to HDR and
TrueHD not yet tried on the television.

## 1. Intent

The Apple TV app plays every sound stream in stereo, and plays TrueHD and DTS-HD from their lossy cores. The owner
listens through a receiver with 5.1 or 7.1 speakers, and sometimes through AirPods. A disc's surround track should
come out of the receiver as surround, and a lossless track should be decoded whole, as the site already does on a
computer with a surround output. The core stays as what plays when the lossless decoder can't.

tvOS gives an app no way to pass a DTS or TrueHD bitstream to a receiver, and has no decoder of its own for either
(it has them for Dolby Digital and Dolby Digital Plus). The app therefore decodes, and sends multichannel PCM. The
Apple TV then sends that PCM on, or re-encodes it to Dolby Digital 5.1 when its "Change Format" setting is on; that
setting is the owner's and the app does not read or change it.

## 2. Goals

1. With a route that takes six or eight channels, the app plays 5.1 and 7.1 streams discretely, each channel from
   its own loudspeaker.
2. TrueHD and DTS-HD (Master Audio and High Resolution) are decoded whole on every route, as the site's desktop
   profile decodes them whatever the output (`2026-11-24-lossless-audio-design.md` chose that over a rule tied to
   the output's channels). On AirPods or the television's own loudspeakers the engine folds the whole decode to
   stereo. *(My call: one rule for the television and the desktop, and with native decoders the cost is nothing.)*
3. A lossless stream the decoder refuses, or stumbles on, plays from its core: the engine's `LosslessDecoder`
   fallback, unchanged.
4. Whole decoding costs the engine's thread little: the hardest stream the formats allow at the app's rate (TrueHD
   or DTS-HD Master Audio, 7.1, 96 kHz) decodes at 20 times real time or better on the owner's Apple TV 4K.
5. The disc is told the truth: the capability registers and the stream choice follow the output's channels and the
   lossless decoders, through the engine's existing paths (`outputChannels`, `losslessAudio`).
6. The panel's Sound tab says of the playing track whether it plays lossless or from its core, in the site's words.
7. The site is unchanged in behaviour: desktop and phone profiles decide as they do today.

## 3. Non-goals

- Passing any bitstream through, and Dolby Atmos or DTS:X height channels (the decoders give the 5.1 or 7.1 bed).
- Handing Dolby Digital or Dolby Digital Plus to tvOS's own decoders, and spatial audio on AirPods. Both need
  Apple's sample buffer renderer in place of the app's output and its clock; a later item.
- Output above 48 kHz. The app's ring and output stay at 48 kHz; a 96 or 192 kHz stream is decoded whole and
  resampled by the engine, as on the site.
- A Sound setting in the app (the site's "Surround where the device has it / Always stereo"). The app follows the
  route.
- Night mode in the app.
- Lossless sound at a re-encoded quality level: a level carries cores (`server/src/levels/audio-core.ts`). Lossless
  is at Original only.
- The other formats' decoders in native code beyond what comes for free: the native module holds the same decoders
  as `audio.wasm`, so Dolby Digital, DTS cores and the rest are decoded natively too, but nothing is tuned for them.

## 4. Anti-goals

- No rule of the player in Swift. Which stream, which decoder, when to fall back, how to mix: the engine decides.
  Swift decodes what it is handed, reports the route's channels and plays the ring.
- No second copy of the decoder shim. The app compiles `packages/engine/wasm/audio/shim.c` itself.
- Never a wrong loudspeaker. A layout the app cannot name with certainty plays in stereo.

## 5. Approaches

**Output.** (A) The app's present output (`AVAudioEngine` with a player node), opened with the route's channels:
chosen. The clock, which counts frames played by this output, and everything timed by it stay as they are. (B)
Apple's sample buffer renderer: it would bring AirPods spatial audio and system decoding of Dolby Digital Plus, but
the output and the clock would both be rebuilt; left for later. (C) Passthrough: not possible on tvOS.

**Decoding.** (1) The present decoders, `audio.wasm` interpreted by JavaScriptCore, with lossless where it keeps
up. Measured on the owner's Apple TV: TrueHD 5.1 at 48 kHz decodes at 3.3 times real time and at 96 kHz at 1.9, a
DTS core at 3.8; DTS-HD Master Audio and 7.1 were not measured and are slower. Most DTS-HD discs would fall back to
cores. (2) The same FFmpeg decoders compiled into the app as native code, as the app already compiles the BD-J C
module: chosen. On the Mac the same decoders ran 30 to 200 times faster compiled than interpreted. This is also how
other players on tvOS decode these formats.

## 6. Design

### 6.1 The native decoders

- A script, `tvos/build-audio.sh`, builds FFmpeg's `libavcodec` and `libavutil` as static libraries for tvOS
  (arm64) and for the tvOS simulator, from the same FFmpeg tag, the same patches and the same decoder list as
  `packages/engine/wasm/audio/build.sh`. It reads the tag and the list from that script, or both read them from one
  file, so the two cannot drift. The libraries go under `tvos/app/build/` (not committed), and the script does
  nothing when they are there and were built from the present tag, patches and list.
- Built with `--disable-asm` and without threads, as the WASM module is. *(My call: plain C is far past goal 4, and
  the same C gives output the tests can hold against the WASM module's. Costs a little speed if wrong; assembly can
  be turned on later.)*
- The Xcode project compiles `shim.c` with the app (`EMSCRIPTEN_KEEPALIVE` defined empty) and links the two
  libraries. Every Xcode build runs the script before compiling, as it runs `build-js.sh`.
- Swift installs the shim's functions for the script, one for one with what `WasmFrameDecoder` uses: open (by codec
  and output channels), open raw, decode a packet into interleaved float samples, the decoded channel count, each
  channel's position, the sample rate, the profile, reset, close. A decoder is a number the script holds; Swift keeps
  the pointer. Both sides see one block of 16 MB, the arena, and the script names memory by its offset into it.
- In the script, `tvos/js/native-audio.ts` puts those natives in the shape of `audio.wasm`'s module, and the app gives
  that module to the engine's decoder factory. `WasmFrameDecoder`, `LosslessDecoder`, `AudioFramer`, the mixing and
  the resampling are the engine's, untouched.
- `audio.wasm` stays in the app as what decodes when the native functions are missing (a build made without the
  libraries); the app logs which one is in use, once. *(My call: keeps the simulator and a broken build playing.)*
- Decoding stays on the engine's thread, called synchronously.

### 6.2 Lossless on the television

The engine has a third memory profile, `constrained-lossless`: the `constrained` limits with lossless decoding on.
The app asks for it when the native decoders are in use, whatever the route, and for `constrained` when `audio.wasm` is,
which leaves it on cores. The site's two profiles are unchanged, and the capability registers and `StreamRules` see the
value through the paths they already read.

### 6.3 The output

- At start, as each disc opens and at each route change, Swift asks the audio session for as many channels as the route
  offers, up to eight, waits up to half a second for the route to show them, and reads what it was given. It does not ask
  while the app's sound or another app's is playing. A route it cannot place is asked for stereo again.
- A channel is placed by the label the route's ports give it, when every channel has one; else by the documented order of
  a standard layout tag that no label contradicts; else by the labels the channel descriptions of the app's own engine
  output carry, where no label or tag says otherwise. Channels with no position play in stereo (the anti-goal). A
  console line, `sound route:`, says all that the system reported.
- The count the script is told is 8, 6 or 2. It is 6 or 8 only when the channels are all placed: the engine's 5.1 order
  is FL FR FC LFE SL SR and its 7.1 order is FL FR FC LFE BL BR SL SR (`SURROUND_51`, `SURROUND_71` in
  `audio/channel-map.ts`). Swift maps the ring's channels to the route's by position label, not by index, and plays
  them in a format that describes them in the route's order. Anything else is 2.
- The ring is made with that count, and `AudioOutputLike.outputChannels` reports it.
- A route change while a disc is open: Swift puts its output away, with what it had queued (about 0.35 s), and makes
  another that plays the ring it has. From more channels to fewer (8 to 6, 8 to 2, 6 to 2), and for a 5.1 ring on a 7.1
  route (whose surrounds belong on the sides), the ring is folded to the route with a matrix worked out by the engine's
  `channel-map.ts` and handed over by the script (no mixing rule in Swift). A stereo ring on a wider route plays on the
  front pair. The new count takes effect at the next disc opened. *(My call: a new ring mid-play means re-reading the
  stream and a new clock base; not worth it for a receiver switched off mid-film. Costs: surround only after reopening
  the disc when a receiver is switched on mid-film.)* For that, `PlayerController` attaches a ring whenever the output
  hands out another, and the player keeps the one it has while a disc is open.
- An output that fails to start in more than two channels gives way to stereo; one the system stops is made again, three
  times at most before it goes to stereo. A stereo one that does not start, or is stopped a fourth time, is tried again
  every second, without the route being asked or waited for. The stops are forgotten after 30 s played without one, and
  all of that when the route changes, a disc opens or the app comes back to an output that is not running.
- The frames-played count the clock reads stays continuous across a rebuild of the output.

### 6.4 What the viewer sees

- The panel's Sound tab already marks the playing track "lossless" or "core" from the engine's report
  (`player-panel.ts`); a test holds it. Nothing else on screen changes.
- `tvos/README.md`, `docs/known-issues.md`, `docs/roadmap.md`, `CHANGELOG.md` and CLAUDE.md's feature table and
  Apple TV commands say what is now true.

### 6.5 Licence

FFmpeg's decoders are LGPL-2.1-or-later and are now linked into the app itself. `tvos/NOTICE` records it, with the
tag and the patches. The roadmap's item on giving the app to anyone else already lists the LGPL 2.1's text, the
source and a way to relink; it gains these libraries by name. Nothing changes for the owner's own device.

### The sound's loops in C

On the first run on an Apple TV surround played and sounded right, and the video lagged where it had not with stereo.
The route was 7.1 over HDMI, and it named its eight loudspeakers (left, right, LFE, centre, side left, side right,
rear left, rear right). The script runs without a JIT on the one thread the video shares, and after the native decode
it still looped over every sample. Measured with `tvos/tools/sound-loops-bench.sh` on the Mac, in ms per second of
sound: 5.1 into a 7.1 ring 45, 7.1 into 5.1 44, 7.1 at 96 kHz into a 7.1 ring 685. The television is slower than the
Mac. With the changes below the lag was gone on the same disc and route.

Two changes, neither of which moves a rule of the player. In the engine, for every host, the ring is written in whole
runs (`set`, `fill`) and a matrix that only places channels copies them. And the loops are an interface,
`AudioKernels` (the mix, the rate converters' filter, interleaving both ways, adding with a gain), given to the player
as `PlayerDeps.audioKernels`: the site brings none and gets the script's; the app brings C
(`audio-kernels.c`, wrapped by `js/native-kernels.ts`). The script still builds the matrix, chooses the rates and
decides what is mixed. Every array is checked against its length before C is called, and a refused call is done by the
script. The C loops give the script's bytes exactly: the same order of sums, floats in and out with sums in doubles,
and no fusing of a product with a sum (`tools/make-kernel-fixture.ts`, `AudioKernelTests.swift`). Night mode's
compressor and lift easing, LPCM's reading and the DSD filter stay script.

The output's own loop in Swift (`AudioOut.fill`: the peak, the placing and the fold as the ring is handed over) was
the largest cost the `sound time:` line showed, since a Debug build compiles Swift unoptimised: in the simulator, 15 ms
a second for a stereo ring, 42 for 7.1 and 148 for 7.1 folded to 5.1. It is in the same C file (`seikou_fill`), which
every build optimises, and costs 0.3, 0.5 and 1.1.

So that the television can say what is left, the app logs `sound time:` (decode, mix, write, push, per second of
sound) 10 s into a disc's sound and when the disc stops. In 7.1 over HDMI (2026-12-27) the first line said 137.9 ms
(decode 21.6, mix 4.4, write 1.8, push 110.1) and the second, for the rest of the disc, 23.5 (decode 16.8, mix 3.5,
write 1.1, push 2.1). The output is started inside the first push, so the first line has that start in it: about 1.1 s
of its 10, worked out from the two lines, not timed by itself. In the simulator (stereo) the first push takes 20 to 30 ms and the rest 3 to 4 ms per second of sound.

## 7. Tests

- Script (Vitest, `--project tvos`): the native decoder class against fake natives; the route's count to ring
  channels; the app asking for lossless only with native decoders; the panel's mark; a route change logged and
  applied at the next open.
- Swift (simulator): the sample streams of `fixtures/synthetic/audio` decoded natively equal the same frames decoded by
  `audio.wasm` (recorded by `tvos/tools/make-audio-fixture.ts`), sample for sample within a small tolerance, with the
  same channel positions and profile; the channel map for 5.1 and 7.1 layouts and for a layout it must refuse; the
  fold-down on a route change.
- Engine: the new profile, and that the two site profiles' values are unchanged.
- Real DTS-HD Master Audio: no free encoder exists, so three of FFmpeg's own test streams (FATE's `dts/dcadec-suite`:
  5.1 and 7.1 at 48 kHz, 7.1 at 96 kHz) are fetched by `scripts/fetch-dts-samples.sh` to a cache outside the repository
  and checked against pinned SHA-256s. A test decodes their lossless part through `audio.wasm`, the Swift comparison
  covers them too, and the bench times them; all skip without them. The committed comparison covers TrueHD 5.1 at 48 and
  96 kHz, DTS through the whole decoder (core only) and the lossy formats.
- Not built: an end-to-end run that plays a lossless disc with the native decoders (`sim-e2e` plays none), and any
  stream of TrueHD 7.1.
- The speed of goal 4 is measured on the Apple TV with the bench (`tvos-spike/js/audio-bench.ts`, `--script audio`,
  which times the native decoders beside `audio.wasm`, with any samples of the owner's in `tvos-spike/local/`) and
  written into `tvos/README.md`. Not yet done.

## 8. The owner's check (needs the receiver)

- Each loudspeaker plays its own channel on a 5.1 and a 7.1 disc, the subwoofer included.
- A TrueHD and a DTS-HD Master Audio disc show "lossless" in the panel and sound clean, in step with the picture.
- Receiver switched off mid-film: sound carries on from the television. Switched on: surround after reopening.
- AirPods: stereo, in step, the panel still saying "lossless".
- With "Change Format" on in the Apple TV's settings: still plays.

## 9. Left to the builder

- The shape of the natives and of the script's decoder class; whether the tag and decoder list move to a shared
  file.
- How the engine expresses "constrained, with lossless".
- How Swift names the route's layout and rebuilds the output, within 6.3.
- How the comparison fixture is recorded and how tight its tolerance is.
