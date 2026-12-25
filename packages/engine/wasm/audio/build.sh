#!/usr/bin/env bash
# Builds audio.wasm (FFmpeg's eac3, dca, truehd, mp2, dst and dsd_msbf decoders and shim.c) in Docker, reproducibly.
# Pinned: emscripten/emsdk 6.0.12 by digest, FFmpeg by tag, with the upstream commits in patches/. linux/amd64 everywhere, so CI and
# Apple-silicon hosts produce the same bytes.
set -euo pipefail

FFMPEG_TAG=n9.0.2
EMSDK_IMAGE=emscripten/emsdk@sha256:77638e6c215a65f25a704c0c831d5c2463a8c0468a58c6cb82489dbe621dfa05
HERE="$(cd "$(dirname "$0")" && pwd)"

if [[ "${1:-}" != "--inside" ]]; then
  exec docker run --rm --platform linux/amd64 -e SOURCE_DATE_EPOCH=0 -v "$HERE:/out" "$EMSDK_IMAGE" bash /out/build.sh --inside
fi

git clone --quiet --depth 1 --branch "$FFMPEG_TAG" https://git.ffmpeg.org/ffmpeg.git /build/ffmpeg
cd /build/ffmpeg
# FFmpeg commits no 9.0 release carries yet, as upstream published them (patches/, applied in name order): the float
# AC-3 decoder kept only the whole part of each coefficient, which raised the noise floor of quiet passages
# (2312ae4d10), and the two ac3_fixed commits that one is written on top of (5ba2a2c841, 564f92cce2; they change the
# fixed-point decoder, which this module does not build). Their hunks under tests/ are FFmpeg's own test suite, left out.
# Drop a patch here once FFMPEG_TAG includes it; git apply stops the build when one no longer applies.
for p in /out/patches/*.patch; do git apply --exclude='tests/*' "$p"; done
emconfigure ./configure \
  --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
  --target-os=none --arch=x86_32 --enable-cross-compile \
  --disable-asm --disable-inline-asm --disable-x86asm --disable-runtime-cpudetect \
  --disable-autodetect --disable-everything --disable-programs --disable-doc --disable-debug --disable-stripping \
  --disable-avdevice --disable-avformat --disable-avfilter --disable-swresample --disable-swscale --disable-network \
  --disable-pthreads --disable-w32threads --disable-os2threads \
  --enable-decoder=ac3,eac3,dca,truehd,mp2,dst,dsd_msbf \
  --extra-cflags=-Oz
emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a
emcc -Oz -I/build/ffmpeg /out/shim.c libavcodec/libavcodec.a libavutil/libavutil.a \
  -sSTANDALONE_WASM --no-entry -sALLOW_MEMORY_GROWTH=1 -sFILESYSTEM=0 -sSTACK_SIZE=1MB \
  -sEXPORTED_FUNCTIONS=_audio_open,_audio_open_raw,_audio_decode,_audio_channels,_audio_channel,_audio_sample_rate,_audio_profile,_audio_reset,_audio_close,_malloc,_free \
  -o /build/audio.wasm
cp /build/audio.wasm /out/audio.wasm
cd /out && sha256sum audio.wasm > audio.wasm.sha256
