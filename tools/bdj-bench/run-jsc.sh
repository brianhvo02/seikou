#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Runs interp-bench.ts in JavaScriptCore's shell with its JIT off (JIT=1 leaves it on): sh tools/bdj-bench/run-jsc.sh [rounds [micro|each|count|handoff|trip]]
# (BDJ_VERIFY=off|count|on chooses the JVM's verification, on when unset)
set -e
cd "$(dirname "$0")/../.."
OUT=${TMPDIR:-/tmp}/seikou-interp-bench
mkdir -p "$OUT"
node_modules/.bin/esbuild tools/bdj-bench/interp-bench.ts --bundle --format=esm --platform=neutral --main-fields=module,main --outfile="$OUT/bundle.mjs" --log-level=warning
# BDJ_VERIFY=off|count|on reaches the JVM as Node's environment would (jvm.ts verifyRequested)
case "${BDJ_VERIFY:-}" in ''|off|count|on) ;; *) echo "BDJ_VERIFY is off, count or on" >&2; exit 2;; esac
{ echo 'globalThis.say = (s) => print(s);'; [ -n "${BDJ_VERIFY:-}" ] && echo "globalThis.process = { env: { BDJ_VERIFY: '$BDJ_VERIFY' } };"; cat tools/bdj-bench/jsc-shims.js; } > "$OUT/prelude.js"
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc
if [ -n "$JIT" ]; then FLAGS=""; else FLAGS="--useJIT=false"; fi
exec "$JSC" $FLAGS "$OUT/prelude.js" -m "$OUT/bundle.mjs" -- "$@"
