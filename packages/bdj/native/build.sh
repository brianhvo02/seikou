#!/usr/bin/env bash
# Builds bdj.wasm (the BD-J virtual machine's C code: exports.c and the files it includes, and zlib 1.3.1's inflate side
# in zlib/, compiled as its own translation units) in Docker, reproducibly. zlib/zlib.sh check runs first: the zlib
# files must be the release's, unmodified.
# Pinned: the emsdk image the engine's modules use (by digest), linux/amd64 everywhere, so CI and Apple-silicon hosts
# produce the same bytes. Only the image's clang and wasm-ld are used, not emcc's link: emcc adds its runtime's exports,
# a table, its own stack and a fixed memory, and the module must have none of them.
#
# The memory is the host's (imported as env.memory) and the block of Java objects owns it from byte 0. The module's own
# static data and stack live in the block's NATIVE_AREA (offset and size read from layout.h, so they cannot drift):
# its data from the area's start (--global-base), then its stack, with the stack pointer starting at the area's end and
# growing down (--no-stack-first; this wasm-ld puts the stack first by default, which would put it at address 0, over
# the block's header). A stack that overflows runs down into the module's own data at the area's start, never into
# the bitmaps above the area. The stack takes all of the area the data leaves: a first link measures where the data
# ends, by the linker's own end-of-data symbol (__data_end, exported by that link only, so zero-initialised data with no
# data segment is counted too), and the second sizes the stack to end exactly at the area's end. A third link, the
# second again with __data_end and __heap_base exported, lets the checker read where the data and the stack end in the
# final layout, whether or not the stack pointer ends up a global: it fails unless all of the data lies in the area
# and the stack ends exactly at the area's end (see check-module.mjs).
#
# Flags:
#   --target=wasm32-unknown-unknown -ffreestanding -nostdlib   no libc, no compiler-rt, no runtime, no start files
#   -mcpu=mvp -mbulk-memory -msign-ext -mnontrapping-fptoint -mmutable-globals
#                                     the WebAssembly features the code may use, named rather than left to the
#                                     compiler's default ("generic" changes between LLVM versions): bulk memory (memset
#                                     and memcpy as instructions), sign extension, saturating float-to-int, mutable
#                                     globals (the stack pointer). Safari 26, Chrome and Firefox at stable−2 have all four.
#   -O2 -std=c11                      as the C is written
#   -fno-strict-aliasing              the block is read and written as words of several types
#   -fno-zero-initialized-in-bss      static data that starts at zero (loop.c's C call counters) given a data segment
#                                     of its zeros like any other, so that the link adds no start function to clear it
#   -Wall -Wextra -Werror             a warning fails the build
#   -Wframe-larger-than=1024          no function's stack frame over 1 KiB (an error, with -Werror): with no recursion,
#                                     the deepest call chain's frames stay far inside the stack the area leaves
#   -Wl,--no-entry                    a library: the host calls its exports
#   -Wl,--import-memory               the host makes the memory and sizes it
#   -Wl,--no-stack-first -Wl,--global-base=<area> -Wl,-z,stack-size=<n>   the data and stack in NATIVE_AREA, as above
#   -Wl,--strip-all                   no names or debug sections
#   -DZ_SOLO -DNO_GZIP                zlib with no library beneath it (no libc, no default allocator) and no gzip
#                                     wrapper, for zlib's files and for exports.c, which includes zlib.h
# zlib's files are compiled apart, each to an object, with the same target and feature flags and -O2 -std=c11, under
# -Wall without -Werror (its warnings are shown, and do not fail the build: the files are not ours to change), but
# with -Werror=frame-larger-than (a frame over 1 KiB does). The three links take those objects.
# After linking, check-module.mjs fails the build unless the module is as it must be (see that file).
set -euo pipefail

EMSDK_IMAGE=emscripten/emsdk@sha256:77638e6c215a65f25a704c0c831d5c2463a8c0468a58c6cb82489dbe621dfa05
HERE="$(cd "$(dirname "$0")" && pwd)"

if [[ "${1:-}" != "--inside" ]]; then
  sh "$HERE/zlib/zlib.sh" check
  exec docker run --rm --platform linux/amd64 -e SOURCE_DATE_EPOCH=0 -v "$HERE:/out" "$EMSDK_IMAGE" bash /out/build.sh --inside
fi

BIN="$EMSDK/upstream/bin"
define() { awk -v name="BDJ_$1" '$1 == "#define" && $2 == name { print $3 }' /out/layout.h; }
AREA="$(define NATIVE_AREA)"
AREA_BYTES="$(define NATIVE_AREA_BYTES)"
[[ -n "$AREA" && -n "$AREA_BYTES" ]] || { echo 'layout.h has no NATIVE_AREA' >&2; exit 1; }
AREA_END=$((AREA + AREA_BYTES))

mkdir -p /build/zlib && cd /build
TARGET=(--target=wasm32-unknown-unknown -ffreestanding -nostdlib -mcpu=mvp -mbulk-memory -msign-ext -mnontrapping-fptoint -mmutable-globals)
ZLIB_OBJECTS=()
for f in adler32 crc32 inffast inflate inftrees zutil; do
  "$BIN/clang" "${TARGET[@]}" -O2 -std=c11 -DZ_SOLO -DNO_GZIP -Wall -Wframe-larger-than=1024 -Werror=frame-larger-than \
    -c "/out/zlib/$f.c" -o "/build/zlib/$f.o"
  ZLIB_OBJECTS+=("/build/zlib/$f.o")
done
link() { # <stack bytes> <output> [extra linker flags]
  "$BIN/clang" "${TARGET[@]}" \
    -O2 -std=c11 -fno-strict-aliasing -fno-zero-initialized-in-bss -Wall -Wextra -Werror -Wframe-larger-than=1024 -DZ_SOLO -DNO_GZIP \
    -Wl,--no-entry -Wl,--import-memory -Wl,--no-stack-first "-Wl,--global-base=$AREA" "-Wl,-z,stack-size=$1" \
    -Wl,--strip-all ${3:-} \
    /out/exports.c "${ZLIB_OBJECTS[@]}" -o "$2"
}
link 16 /build/measure.wasm -Wl,--export=__data_end
DATA_END="$("$EMSDK_NODE" /out/check-module.mjs /build/measure.wasm "$AREA" "$AREA_BYTES" data-end)"
STACK=$((AREA_END - (DATA_END + 15) / 16 * 16))
(( STACK >= 4096 )) || { echo "the module's data leaves only $STACK bytes of NATIVE_AREA for its stack" >&2; exit 1; }
link "$STACK" /build/bdj.wasm
link "$STACK" /build/verify.wasm -Wl,--export=__data_end,--export=__heap_base
"$EMSDK_NODE" /out/check-module.mjs /build/bdj.wasm "$AREA" "$AREA_BYTES" check /build/verify.wasm

cp /build/bdj.wasm /out/bdj.wasm
cd /out && sha256sum bdj.wasm > bdj.wasm.sha256
