#!/bin/sh
# Bundles the benchmark for the app: the shims, then Seikou's demuxer and BD-J JVM, as one script.
set -e
cd "$(dirname "$0")"
mkdir -p build
../node_modules/.bin/esbuild js/bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/bench.bundle.js --log-level=warning
cat ../tvos/js/shims.js build/bench.bundle.js > build/bench.js
# the whole-player benchmark (js/engine-bench.ts) and the disc it plays, packed into one file:
#   node js/pack.mjs <disc folder> build/real.pack --streams=<clip>=<MB>,…   (megabytes kept of each clip named)
../node_modules/.bin/esbuild js/engine-bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/engine.bundle.js --log-level=warning
cat ../tvos/js/shims.js build/engine.bundle.js > build/engine.js
# the player with the app's hardware video decoder (js/play.ts)
../node_modules/.bin/esbuild js/play.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/play.bundle.js --log-level=warning
cat ../tvos/js/shims.js build/play.bundle.js > build/play.js
# Java's own script engine, for a thread of its own (the app's own, tvos/js/java.ts)
../node_modules/.bin/esbuild ../tvos/js/java.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/java.bundle.js --log-level=warning
cat ../tvos/js/shims.js build/java.bundle.js > build/java.js
# the sound decoders' speed (js/audio-bench.ts): FFmpeg compiled for the app, which this project links as the app does,
# and the folder of samples beside the committed tones, with FFmpeg's DTS-HD test streams where they have been fetched
# (scripts/fetch-dts-samples.sh)
sh ../tvos/build-audio.sh
mkdir -p local
cache="${SEIKOU_AUDIO_SAMPLES:-$HOME/.cache/bluray-web/audio-samples}"
for sample in "$cache"/xll_*.dts; do
  [ -f "$sample" ] && cp "$sample" local/
done
../node_modules/.bin/esbuild js/audio-bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/audio.bundle.js --log-level=warning
cat ../tvos/js/shims.js build/audio.bundle.js > build/audio.js
# the BD-J C module compiled into the app, its smoke (js/native-smoke.ts; launch argument --native-smoke)
../node_modules/.bin/esbuild js/native-smoke.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/native-smoke.bundle.js --log-level=warning
cat ../tvos/js/shims.js build/native-smoke.bundle.js > build/native-smoke.js
# the Mac native host's benchmark (tools/bdj-bench/interp-bench.ts, the conformance programs checked against HotSpot's
# output, cold and warm, exits by kind), bundled as the Mac host's run.sh bundles it and wrapped the same way, after the
# app's stand-ins for that host's functions (js/interp-host.js) and its timers (launch argument --script interp)
node ../tools/bdj-bench/native-host/bundle.mjs ../tools/bdj-bench/interp-bench.ts build/interp.bundle.mjs
if grep -qE '^(import|export) ' build/interp.bundle.mjs; then echo "the interp bundle imports or exports: it cannot be wrapped" >&2; exit 1; fi
{ cat ../tvos/js/shims.js js/interp-host.js ../tools/bdj-bench/native-host/timers.js; echo '(async () => { "use strict";'; cat build/interp.bundle.mjs; echo '})().catch((e) => say("bench FAILED " + ((e && e.stack) || e)));'; } > build/interp.js
