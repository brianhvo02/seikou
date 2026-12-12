# Apple TV spike

A throwaway measurement, not part of the player: Seikou's M2TS demuxer and BD-J JVM run inside JavaScriptCore on an
Apple TV, where JavaScript has no JIT, and the app prints how fast they go.

1. `./build-js.sh` bundles the benchmark (`js/bench.ts`, with `js/shims.js` for the browser APIs a bare context lacks).
2. `xcodegen generate` writes `SeikouSpike.xcodeproj` from `project.yml` (`brew install xcodegen`).
3. Open the project in Xcode, pick your team under Signing & Capabilities, choose the Apple TV and run.

The app bundles a synthetic clip and the BD-J class library from the repo for the run. It is for a developer's own
device only and is never distributed.
