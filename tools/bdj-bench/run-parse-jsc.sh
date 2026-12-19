#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Runs parse-bench.ts in JavaScriptCore's shell with its JIT off (JIT=1 leaves it on): sh tools/bdj-bench/run-parse-jsc.sh [rounds]
set -e
cd "$(dirname "$0")/../.."
OUT=${TMPDIR:-/tmp}/seikou-parse-bench
mkdir -p "$OUT"
node_modules/.bin/esbuild tools/bdj-bench/parse-bench.ts --bundle --format=esm --platform=neutral --main-fields=module,main --outfile="$OUT/bundle.mjs" --log-level=warning
{ echo 'globalThis.say = (s) => print(s);'; cat tools/bdj-bench/jsc-shims.js; } > "$OUT/prelude.js"
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc
if [ -n "$JIT" ]; then FLAGS=""; else FLAGS="--useJIT=false"; fi
exec "$JSC" $FLAGS "$OUT/prelude.js" -m "$OUT/bundle.mjs" -- "$@"
