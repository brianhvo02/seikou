#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Builds FFmpeg's sound decoders for the Apple TV and its simulator (arm64), as static libraries the app links with the
# engine's shim: app/build/ffmpeg/<appletvos|appletvsimulator>/{libavcodec.a,libavutil.a}, their headers in
# app/build/ffmpeg/include, and app/build/ffmpeg/stamp, which says what was built and, being read by Build.xcconfig,
# has the app take it in. The tag, the decoders and the patches are audio.wasm's (packages/engine/wasm/audio). With
# nothing changed it does nothing and needs no network. What was built before stays until a new build has succeeded.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
wasm="$here/../packages/engine/wasm/audio"
out="$here/app/build/ffmpeg"
sdks="appletvos appletvsimulator"

fail() { echo "build-audio: $*" >&2; exit 1; }

tag="$(sed -n 's/^FFMPEG_TAG=//p' "$wasm/build.sh")"
[ -n "$tag" ] || fail "no FFMPEG_TAG= line in $wasm/build.sh"
decoders="$(sed -n 's/.*--enable-decoder=\([a-z0-9_,]*\).*/\1/p' "$wasm/build.sh")"
[ -n "$decoders" ] || fail "no --enable-decoder= list in $wasm/build.sh"
tvos="$(sed -n 's/^ *tvOS: *"\([0-9.]*\)".*/\1/p' "$here/app/project.yml")"
[ -n "$tvos" ] || fail "no tvOS deployment target in $here/app/project.yml"

sha() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
built="// FFmpeg $tag
// decoders $decoders
// tvOS $tvos
// script $(sha "$here/build-audio.sh")"
for patch in "$wasm"/patches/*.patch; do
  built="$built
// patch $(sha "$patch") $(basename "$patch")"
done
# What Build.xcconfig reads; SEIKOU_AUDIO_STAMP tells the app's build step whether the build it is part of read this one.
stamp="$built
SEIKOU_AUDIO_STAMP = $(printf '%s' "$built" | shasum -a 256 | cut -d ' ' -f 1)
SEIKOU_AUDIO_EXCLUDED =
SEIKOU_AUDIO_CONDITION = SEIKOU_NATIVE_AUDIO
SEIKOU_AUDIO_LDFLAGS = \"\$(SRCROOT)/build/ffmpeg/\$(PLATFORM_NAME)/libavcodec.a\" \"\$(SRCROOT)/build/ffmpeg/\$(PLATFORM_NAME)/libavutil.a\"
// the libraries have no Intel half
EXCLUDED_ARCHS[sdk=appletvsimulator*] = x86_64"

up_to_date() {
  [ -f "$out/stamp" ] && [ "$(cat "$out/stamp")" = "$stamp" ] && [ -f "$out/include/libavcodec/avcodec.h" ] || return 1
  for sdk in $sdks; do
    [ -f "$out/$sdk/libavcodec.a" ] && [ -f "$out/$sdk/libavutil.a" ] || return 1
  done
}
done_already() {
  echo "build-audio: FFmpeg $tag's sound decoders are up to date"
  exit 0
}
if up_to_date; then done_already; fi

# One build at a time: a terminal's and Xcode's step share the folders. The lock names its process, so that one left by
# a build that was killed is taken over.
mkdir -p "$out"
lock="$out/lock"
waited=0
until mkdir "$lock" 2>/dev/null; do
  holder="$(cat "$lock/pid" 2>/dev/null || true)"
  if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
    rm -rf "$lock"
    continue
  fi
  [ "$waited" -gt 0 ] || echo "build-audio: waiting for another build of the decoders (process ${holder:-unknown}; $lock)"
  waited=$((waited + 2))
  [ "$waited" -lt 1800 ] || fail "another build has held $lock for half an hour: remove it if none is running"
  sleep 2
done
trap 'rm -rf "$lock"' EXIT
trap 'exit 130' INT TERM HUP
echo "$$" > "$lock/pid"
# the other build may have made what this one came for
if up_to_date; then done_already; fi

# Xcode's build step hands down the app's own SDK and deployment target, which the tools FFmpeg builds for this Mac
# must not get. The proxy settings go through, for the clone.
clean() {
  env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" ${DEVELOPER_DIR:+DEVELOPER_DIR="$DEVELOPER_DIR"} \
    ${http_proxy:+http_proxy="$http_proxy"} ${https_proxy:+https_proxy="$https_proxy"} \
    ${HTTP_PROXY:+HTTP_PROXY="$HTTP_PROXY"} ${HTTPS_PROXY:+HTTPS_PROXY="$HTTPS_PROXY"} \
    ${no_proxy:+no_proxy="$no_proxy"} ${NO_PROXY:+NO_PROXY="$NO_PROXY"} "$@"
}

rm -rf "$out/src" "$out/new"
mkdir -p "$out/new"
log="$out/build.log"
: > "$log"
# Runs a command into the log, whose end is shown when it fails.
logged() { "$@" >> "$log" 2>&1 || { tail -n 30 "$log" >&2; fail "failed: see $log"; }; }

echo "build-audio: building FFmpeg $tag's sound decoders, which takes a few minutes"
logged clean git clone --quiet --depth 1 --branch "$tag" https://git.ffmpeg.org/ffmpeg.git "$out/src"
for patch in "$wasm"/patches/*.patch; do
  logged clean git -C "$out/src" apply --exclude='tests/*' "$patch"
done

for sdk in $sdks; do
  min="-mtvos-version-min=$tvos"
  [ "$sdk" = appletvsimulator ] && min="-mtvos-simulator-version-min=$tvos"
  rm -rf "$out/obj-$sdk"
  mkdir -p "$out/obj-$sdk" "$out/new/$sdk"
  (
    cd "$out/obj-$sdk"
    logged clean ../src/configure --incdir=/include \
      --enable-cross-compile --target-os=darwin --arch=arm64 --cc="xcrun -sdk $sdk clang -arch arm64" \
      --disable-asm --disable-inline-asm --disable-runtime-cpudetect \
      --disable-autodetect --disable-everything --disable-programs --disable-doc --disable-debug \
      --disable-avdevice --disable-avformat --disable-avfilter --disable-swresample --disable-swscale --disable-network \
      --disable-pthreads --enable-decoder="$decoders" --extra-cflags="-O2 $min" --extra-ldflags="$min"
    logged clean make -j"$(sysctl -n hw.ncpu)" libavcodec/libavcodec.a libavutil/libavutil.a
    cp libavcodec/libavcodec.a libavutil/libavutil.a "$out/new/$sdk/"
  )
done
# the public headers, the generated libavutil/avconfig.h among them; they are the same for both SDKs
(cd "$out/obj-appletvos" && logged clean make install-headers DESTDIR="$out/new")

rm -rf "$out/stamp" "$out/include" "$out/appletvos" "$out/appletvsimulator"
mv "$out/new/include" "$out/new/appletvos" "$out/new/appletvsimulator" "$out/"
printf '%s\n' "$stamp" > "$out/stamp"
rm -rf "$out/new" "$out/obj-appletvos" "$out/obj-appletvsimulator"
echo "build-audio: built $out"
