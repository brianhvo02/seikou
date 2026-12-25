#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Runs interp-bench.ts in the native host (main.swift): a JSContext with JavaScriptCore's JIT off, the BD-J C module
# compiled for this machine running its loop: sh tools/bdj-bench/native-host/run.sh [rounds [micro|each|count|handoff|trip]]
# (JIT=1 leaves the JIT on, for comparison).
# sh tools/bdj-bench/native-host/run.sh disc <alias> runs a local BD-J disc's Java start-up instead (disc-bench.ts):
# the disc is fixtures/local/<alias> of this checkout, or of the main checkout when this is a worktree; ENGINE=c runs
# Java on the C loop (the TypeScript interpreter by default), KEY=<menu key> also times one menu change and
# KEY=<key>,<key>,... a sequence of them, each once the plane has been still for 1.5 s (STILL=<ms> changes that wait),
# and PROFILE=natives, count, link or verify (the bytecode verifier over the methods a start-up runs) measures what
# disc-bench.ts says; PROFILE=sample samples the start-up and each change with JavaScriptCore's own profiler and prints
# each sum as a SAMPLED line (samples.mjs); BDJ_VERIFY=off|count|on chooses the JVM's verification (on when unset). Without the disc it says so and stops
# (exit 0). PROFILE=classes prints the class library's classes the run loaded, in order, as a CLASSES line;
# PRELOAD=<file of that line's JSON> loads those classes before the BD-J library's init (PRELOAD_MODE=code also writes
# their methods' code, PRELOAD_MODE=resolve also resolves that code's references ahead), to measure what a start-up costs once the classes are there.
set -e
cd "$(dirname "$0")/../../.."
ENTRY=tools/bdj-bench/interp-bench.ts
if [ "$1" = disc ]; then
  ALIAS=$2
  if [ -z "$ALIAS" ]; then echo "usage: run.sh disc <alias>" >&2; exit 2; fi
  DISC=fixtures/local/$ALIAS
  if [ ! -d "$DISC" ]; then DISC="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)/fixtures/local/$ALIAS"; fi
  if [ ! -d "$DISC/BDMV" ]; then echo "no disc for $ALIAS in fixtures/local: skipped"; exit 0; fi
  case "${ENGINE:-ts}" in ts|c) ;; *) echo "ENGINE is ts or c" >&2; exit 2;; esac
  ENTRY=tools/bdj-bench/native-host/disc-bench.ts
  set -- "$(cd "$DISC" && pwd -P)" "${ENGINE:-ts}" "${KEY:-}" "${PROFILE:-}" "${STILL:-}" "${PRELOAD:-}" "${PRELOAD_MODE:-load}"
fi
OUT=${TMPDIR:-/tmp}/seikou-native-host
HERE=tools/bdj-bench/native-host
NATIVE=packages/bdj/native
mkdir -p "$OUT"
# the C module as tools/bdj-native/native-check.sh compiles it (zlib's files apart, checked first), but without its
# address tracing
CFLAGS="-std=c11 -O2 -Wall -Wextra -Werror -Wframe-larger-than=1024 -fno-strict-aliasing -DZ_SOLO -DNO_GZIP -I$NATIVE"
sh "$NATIVE/zlib/zlib.sh" check
ZLIB_OBJECTS=""
for f in adler32 crc32 inffast inflate inftrees zutil; do
  clang -std=c11 -O2 -DZ_SOLO -DNO_GZIP -Wall -Wframe-larger-than=1024 -Werror=frame-larger-than -c "$NATIVE/zlib/$f.c" -o "$OUT/zlib-$f.o"
  ZLIB_OBJECTS="$ZLIB_OBJECTS $OUT/zlib-$f.o"
done
clang $CFLAGS -c "$NATIVE/exports.c" -o "$OUT/exports.o"
clang $CFLAGS -c "$HERE/host.c" -o "$OUT/host.o"
swiftc -O -module-name NativeHost -import-objc-header "$HERE/host.h" -Xcc "-I$NATIVE" "$HERE/main.swift" "$OUT/exports.o" $ZLIB_OBJECTS "$OUT/host.o" -framework JavaScriptCore -o "$OUT/native-host"
# signed with the right to JIT, so that the environment's JSC_useJIT=0 is what turns the JIT off (main.swift checks)
codesign -f -s - -o runtime --entitlements "$HERE/jit.entitlements" "$OUT/native-host" 2>/dev/null
# the bundle as for run-jsc.sh, then wrapped in an async function (JSContext evaluates scripts, not modules); nothing
# in it imports or exports, and import.meta.url is read only to find bdj.wasm, which this host does not load
node tools/bdj-bench/native-host/bundle.mjs "$ENTRY" "$OUT/bundle.mjs" "${PROFILE:-}"
if grep -qE '^(import|export) ' "$OUT/bundle.mjs"; then echo "the bundle imports or exports: it cannot be wrapped" >&2; exit 1; fi
{ echo '(async () => { "use strict";'; cat "$OUT/bundle.mjs"; echo '})()'; } > "$OUT/bundle.js"
# BDJ_VERIFY=off|count|on reaches the JVM as Node's environment would (jvm.ts verifyRequested)
case "${BDJ_VERIFY:-}" in ''|off|count|on) ;; *) echo "BDJ_VERIFY is off, count or on" >&2; exit 2;; esac
{ echo 'globalThis.say = (s) => print(s);'; [ -n "${BDJ_VERIFY:-}" ] && echo "globalThis.process = { env: { BDJ_VERIFY: '$BDJ_VERIFY' } };"; cat tools/bdj-bench/jsc-shims.js "$HERE/timers.js"; } > "$OUT/prelude.js"
if [ -n "$JIT" ]; then USE_JIT=1; else USE_JIT=0; fi
if [ "${PROFILE:-}" = sample ]; then
  echo 'globalThis.__enableSamplingProfiler?.();' >> "$OUT/prelude.js"
  JSC_useSamplingProfiler=1 JSC_exposeProfilersOnGlobalObject=1 JSC_sampleInterval=500 JSC_useJIT=$USE_JIT \
    "$OUT/native-host" "$OUT/bundle.js" "$OUT/prelude.js" "$@" 2>&1 | node "$HERE/samples.mjs"
  exit 0
fi
JSC_useJIT=$USE_JIT exec "$OUT/native-host" "$OUT/bundle.js" "$OUT/prelude.js" "$@"
