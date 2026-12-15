#!/bin/sh
# Compiles the BD-J C module natively (as a native host, such as the Apple TV app, would) and runs native-check.c over
# it. Nothing it builds is committed: the products go to tools/bdj-native/build/, which git ignores.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/tools/bdj-native/build"
mkdir -p "$OUT"
# BDJ_TRACE_ADDR: bdj_addr records the largest offset it is given (bdj.h), for the check of the 32-bit offsets
CFLAGS="-std=c11 -O2 -Wall -Wextra -Werror -Wframe-larger-than=1024 -fno-strict-aliasing -DBDJ_TRACE_ADDR -I$ROOT/packages/bdj/native"
# the module's own sources on their own, as an object for this machine
clang $CFLAGS -c "$ROOT/packages/bdj/native/exports.c" -o "$OUT/exports.o"
clang $CFLAGS "$ROOT/tools/bdj-native/native-check.c" "$OUT/exports.o" -o "$OUT/native-check"
"$OUT/native-check"
