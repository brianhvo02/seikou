#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Times the script's part of the sound in JavaScriptCore's shell with its JIT off, as the app's script runs (JIT=1
# leaves it on): sh tvos/tools/sound-loops-bench.sh
set -e
cd "$(dirname "$0")/../.."
OUT=${TMPDIR:-/tmp}/seikou-sound-bench
mkdir -p "$OUT"
node_modules/.bin/esbuild tvos/tools/sound-loops-bench.ts --bundle --format=iife --platform=neutral --main-fields=module,main --outfile="$OUT/bundle.js" --log-level=warning
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc
if [ -n "$JIT" ]; then FLAGS=""; else FLAGS="--useJIT=false"; fi
exec "$JSC" $FLAGS --useSharedArrayBuffer=true "$OUT/bundle.js"
