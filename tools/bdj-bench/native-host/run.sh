#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Runs interp-bench.ts in the native host (main.swift): a JSContext with JavaScriptCore's JIT off, the BD-J C module
# compiled for this machine running its loop: sh tools/bdj-bench/native-host/run.sh [rounds [micro|each|count]]
# (JIT=1 leaves the JIT on, for comparison)
set -e
cd "$(dirname "$0")/../../.."
OUT=${TMPDIR:-/tmp}/seikou-native-host
HERE=tools/bdj-bench/native-host
NATIVE=packages/bdj/native
mkdir -p "$OUT"
# the C module as tools/bdj-native/native-check.sh compiles it, but without its address tracing
CFLAGS="-std=c11 -O2 -Wall -Wextra -Werror -Wframe-larger-than=1024 -fno-strict-aliasing -I$NATIVE"
clang $CFLAGS -c "$NATIVE/exports.c" -o "$OUT/exports.o"
clang $CFLAGS -c "$HERE/host.c" -o "$OUT/host.o"
swiftc -O -module-name NativeHost -import-objc-header "$HERE/host.h" -Xcc "-I$NATIVE" "$HERE/main.swift" "$OUT/exports.o" "$OUT/host.o" -framework JavaScriptCore -o "$OUT/native-host"
# signed with the right to JIT, so that the environment's JSC_useJIT=0 is what turns the JIT off (main.swift checks)
codesign -f -s - -o runtime --entitlements "$HERE/jit.entitlements" "$OUT/native-host" 2>/dev/null
# the bundle as for run-jsc.sh, then wrapped in an async function (JSContext evaluates scripts, not modules); nothing
# in it imports or exports, and import.meta.url is read only to find bdj.wasm, which this host does not load
node_modules/.bin/esbuild tools/bdj-bench/interp-bench.ts --bundle --format=esm --platform=neutral --main-fields=module,main --define:import.meta.url='"file:///bundle.js"' --outfile="$OUT/bundle.mjs" --log-level=warning
if grep -qE '^(import|export) ' "$OUT/bundle.mjs"; then echo "the bundle imports or exports: it cannot be wrapped" >&2; exit 1; fi
{ echo '(async () => { "use strict";'; cat "$OUT/bundle.mjs"; echo '})()'; } > "$OUT/bundle.js"
{ echo 'globalThis.say = (s) => print(s);'; cat tools/bdj-bench/jsc-shims.js "$HERE/timers.js"; } > "$OUT/prelude.js"
if [ -n "$JIT" ]; then USE_JIT=1; else USE_JIT=0; fi
JSC_useJIT=$USE_JIT exec "$OUT/native-host" "$OUT/bundle.js" "$OUT/prelude.js" "$@"
