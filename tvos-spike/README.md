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
