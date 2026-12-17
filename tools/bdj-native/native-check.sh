#!/bin/sh
# Compiles the BD-J C module natively (as a native host, such as the Apple TV app, would) and runs native-check.c over
# it. Nothing it builds is committed: the products go to tools/bdj-native/build/, which git ignores.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/tools/bdj-native/build"
mkdir -p "$OUT"
# BDJ_TRACE_ADDR: bdj_addr records the largest offset it is given (bdj.h), for the check of the 32-bit offsets
CFLAGS="-std=c11 -O2 -Wall -Wextra -Werror -Wframe-larger-than=1024 -fno-strict-aliasing -DZ_SOLO -DNO_GZIP -DBDJ_TRACE_ADDR -I$ROOT/packages/bdj/native"
# zlib's files (unmodified, checked first) as build.sh compiles them: their warnings shown, not failing the build
NATIVE="$ROOT/packages/bdj/native"
sh "$NATIVE/zlib/zlib.sh" check
ZLIB_OBJECTS=""
for f in adler32 crc32 inffast inflate inftrees zutil; do
  clang -std=c11 -O2 -DZ_SOLO -DNO_GZIP -Wall -Wframe-larger-than=1024 -Werror=frame-larger-than -c "$NATIVE/zlib/$f.c" -o "$OUT/zlib-$f.o"
  ZLIB_OBJECTS="$ZLIB_OBJECTS $OUT/zlib-$f.o"
done
# the module's own sources on their own, as an object for this machine
clang $CFLAGS -c "$NATIVE/exports.c" -o "$OUT/exports.o"
clang $CFLAGS "$ROOT/tools/bdj-native/native-check.c" "$OUT/exports.o" $ZLIB_OBJECTS -o "$OUT/native-check"
"$OUT/native-check"
