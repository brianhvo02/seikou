#!/bin/sh
# Bundles the benchmark for the app: the shims, then Seikou's demuxer and BD-J JVM, as one script.
set -e
cd "$(dirname "$0")"
mkdir -p build
../node_modules/.bin/esbuild js/bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile=build/bench.bundle.js --log-level=warning
cat js/shims.js build/bench.bundle.js > build/bench.js
