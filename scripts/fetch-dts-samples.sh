#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-or-later
# Fetches three DTS-HD Master Audio test streams from FFmpeg's own test suite (FATE, its dts/dcadec-suite folder) into a
# cache outside the repository: 5.1 at 48 kHz, 7.1 at 48 kHz and 7.1 at 96 kHz. No free encoder makes these, so they are
# what runs the lossless DTS decoder in the tests and in the Apple TV's bench, which skip without them. They are never
# committed. Each download is checked against its SHA-256 here; what is kept is its stream alone, without the DTS-HD
# file's chunks around it. SEIKOU_AUDIO_SAMPLES moves the cache.
set -euo pipefail
BASE="https://fate-suite.ffmpeg.org/dts/dcadec-suite"
OUT="${SEIKOU_AUDIO_SAMPLES:-$HOME/.cache/bluray-web/audio-samples}"
SAMPLES="
xll_51_24_48_768 c0830af121ec78a8271d008999cc54b99843f17b9b33203bb9adbcbc3271d0a9
xll_71_24_48_768_0 8d380d1323a6fff90a8885d65697217b1bbc4f2c027e30af870fa0dfa50f8eb3
xll_71_24_96_768 d2911b34183f7379359cf914ee93228796894e0b0f0055e6ee5baefa4fd6a923
"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$OUT"
echo "$SAMPLES" | while read -r name sum; do
  [ -n "$name" ] || continue
  [ -f "$OUT/$name.dts" ] && continue
  curl -sSfL -o "$TMP/$name.dtshd" "$BASE/$name.dtshd"
  echo "$sum  $TMP/$name.dtshd" | shasum -a 256 -c - >/dev/null
  # the stream is the STRMDATA chunk: its name, its length in eight bytes, then that many bytes
  at="$(LC_ALL=C grep -abo STRMDATA "$TMP/$name.dtshd" | head -n 1 | cut -d : -f 1)"
  # through files: a pipe whose reader stops early fails the script (pipefail)
  tail -c "+$((at + 9))" "$TMP/$name.dtshd" > "$TMP/$name.tail"
  size="$((16#$(head -c 8 "$TMP/$name.tail" | xxd -p)))"
  tail -c "+$((at + 17))" "$TMP/$name.dtshd" > "$TMP/$name.tail"
  head -c "$size" "$TMP/$name.tail" > "$TMP/$name.dts"
  mv "$TMP/$name.dts" "$OUT/$name.dts"
done
echo "fetch-dts-samples: the samples are in $OUT"
