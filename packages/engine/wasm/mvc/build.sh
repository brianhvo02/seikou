#!/usr/bin/env bash
# Builds mvc.wasm (the edge264 H.264 decoder, High and MVC stereo, with shim.c) in Docker, reproducibly. Pinned:
# emscripten/emsdk 6.0.12 by digest (the image video.wasm is built with), edge264 by commit. linux/amd64 everywhere,
# so CI and Apple-silicon hosts produce the same bytes. One thread: the module is a standalone one, like the others.
set -euo pipefail

EDGE264_COMMIT=c2b1eb8798091a8ab13b26d9fe24ffc490f7a36d
EMSDK_IMAGE=emscripten/emsdk@sha256:77638e6c215a65f25a704c0c831d5c2463a8c0468a58c6cb82489dbe621dfa05
HERE="$(cd "$(dirname "$0")" && pwd)"

if [[ "${1:-}" != "--inside" ]]; then
  exec docker run --rm --platform linux/amd64 -e SOURCE_DATE_EPOCH=0 -v "$HERE:/out" "$EMSDK_IMAGE" bash /out/build.sh --inside
fi

git clone --quiet https://github.com/tvlabs/edge264.git /build/edge264
git -C /build/edge264 checkout --quiet "$EDGE264_COMMIT"
emcc -O3 -msimd128 -std=gnu11 -flax-vector-conversions -Wno-override-init -I/build/edge264 /out/shim.c /build/edge264/src/edge264.c \
  -sSTANDALONE_WASM --no-entry -sALLOW_MEMORY_GROWTH=1 -sFILESYSTEM=0 -sSTACK_SIZE=1MB \
  -sEXPORTED_FUNCTIONS=_mvc_open,_mvc_push,_mvc_flush,_mvc_receive,_mvc_reset,_mvc_close,_mvc_picture_data,_mvc_picture_size,_mvc_picture_width,_mvc_picture_height,_mvc_picture_stereo,_malloc,_free \
  -o /build/mvc.wasm
cp /build/mvc.wasm /out/mvc.wasm
cd /out && sha256sum mvc.wasm > mvc.wasm.sha256
