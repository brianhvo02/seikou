#!/usr/bin/env bash
# Builds bdj.wasm (the BD-J virtual machine's C code: exports.c and the files it includes) in Docker, reproducibly.
# Pinned: the emsdk image the engine's modules use (by digest), linux/amd64 everywhere, so CI and Apple-silicon hosts
# produce the same bytes. Only the image's clang and wasm-ld are used, not emcc's link: emcc adds its runtime's exports,
# a table, a stack and a fixed memory, and the module must have none of them. It imports its memory (env.memory) and
# puts nothing in it: no data, no stack, no globals, since the block of Java objects owns that memory from byte 0.
#
# Flags:
#   --target=wasm32-unknown-unknown -ffreestanding -nostdlib   no libc, no runtime, no start files
#   -O2 -std=c11                                                as the C is written
#   -fno-strict-aliasing                                        the block is read and written as words of several types
#   -Wall -Wextra -Werror                                       a warning fails the build
#   -Wl,--no-entry                                              a library: the host calls its exports
#   -Wl,--import-memory                                         the host makes the memory and sizes it
#   -Wl,-z,stack-size=0                                         no stack in the memory (the code needs none)
#   -Wl,--strip-all                                             no names or debug sections
# After linking, the build fails unless the module has exactly the sections such a module has (see SECTIONS below).
set -euo pipefail

EMSDK_IMAGE=emscripten/emsdk@sha256:77638e6c215a65f25a704c0c831d5c2463a8c0468a58c6cb82489dbe621dfa05
HERE="$(cd "$(dirname "$0")" && pwd)"

if [[ "${1:-}" != "--inside" ]]; then
  exec docker run --rm --platform linux/amd64 -e SOURCE_DATE_EPOCH=0 -v "$HERE:/out" "$EMSDK_IMAGE" bash /out/build.sh --inside
fi

BIN="$EMSDK/upstream/bin"
mkdir -p /build && cd /build
"$BIN/clang" --target=wasm32-unknown-unknown -ffreestanding -nostdlib -O2 -std=c11 -fno-strict-aliasing \
  -Wall -Wextra -Werror \
  -Wl,--no-entry -Wl,--import-memory -Wl,-z,stack-size=0 -Wl,--strip-all \
  /out/exports.c -o /build/bdj.wasm

# A function's code, its types, the memory import and the exports, and nothing else: a data, global, table, start or
# element section would mean something of the module's own in the memory, or a runtime linked in.
SECTIONS="TYPE IMPORT FUNCTION EXPORT CODE target_features"
found="$("$BIN/llvm-objdump" -h /build/bdj.wasm | awk '$1 ~ /^[0-9]+$/ { printf "%s%s", sep, $2; sep = " " }')"
if [[ "$found" != "$SECTIONS" ]]; then
  echo "bdj.wasm has the sections '$found'; expected '$SECTIONS'" >&2
  exit 1
fi

cp /build/bdj.wasm /out/bdj.wasm
cd /out && sha256sum bdj.wasm > bdj.wasm.sha256
