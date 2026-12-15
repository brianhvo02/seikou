#!/bin/sh
# Bundles the benchmark for the app: the shims, then Seikou's demuxer and BD-J JVM, as one script.
set -e
cd "$(dirname "$0")"
mkdir -p build
../node_modules/.bin/esbuild js/bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/bench.bundle.js --log-level=warning
cat js/shims.js build/bench.bundle.js > build/bench.js
# the whole-player benchmark (js/engine-bench.ts) and the disc it plays, packed into one file:
#   node js/pack.mjs <disc folder> build/real.pack --streams=<clip>=<MB>,…   (megabytes kept of each clip named)
../node_modules/.bin/esbuild js/engine-bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/engine.bundle.js --log-level=warning
cat js/shims.js build/engine.bundle.js > build/engine.js
# the player with the app's hardware video decoder (js/play.ts)
../node_modules/.bin/esbuild js/play.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/play.bundle.js --log-level=warning
cat js/shims.js build/play.bundle.js > build/play.js
# the WASM audio decoder's speed (js/audio-bench.ts)
../node_modules/.bin/esbuild js/audio-bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/audio.bundle.js --log-level=warning
cat js/shims.js build/audio.bundle.js > build/audio.js
# the BD-J C module compiled into the app, its smoke (js/native-smoke.ts; launch argument --native-smoke)
../node_modules/.bin/esbuild js/native-smoke.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/native-smoke.bundle.js --log-level=warning
cat js/shims.js build/native-smoke.bundle.js > build/native-smoke.js
