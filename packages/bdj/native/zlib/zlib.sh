#!/bin/sh
# Original code for Seikou: the copy of zlib 1.3.1's inflate side in this folder, unmodified.
#
#   sh zlib.sh fetch   downloads the release from zlib.net, checks the archive's SHA-256, extracts the files below and
#                      writes SHA256SUMS from them (run once, when the copy is made or the release changes)
#   sh zlib.sh check   compares the files here with SHA256SUMS, offline, and fails on any difference, a file missing
#                      or a file here that is not listed (build.sh and the native builds run it before compiling)
#
# The archive's SHA-256 below is the one zlib.net's fossils/zlib-1.3.1.tar.gz and the GitHub release v1.3.1's
# zlib-1.3.1.tar.gz both have (each downloaded and hashed on 2026-12-15).
#
# Copyright (C) 2026 Seikou contributors
#
# SPDX-License-Identifier: LGPL-3.0-or-later
set -eu

HERE="$(cd "$(dirname "$0")" && pwd)"
VERSION=1.3.1
URL="https://zlib.net/fossils/zlib-$VERSION.tar.gz"
ARCHIVE_SHA256=9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23
# the inflate side (with adler32.c, crc32.c and zutil.c, which it needs) and the licence
FILES="adler32.c crc32.c crc32.h inffast.c inffast.h inffixed.h inflate.c inflate.h inftrees.c inftrees.h zconf.h zlib.h zutil.c zutil.h LICENSE"

sha256() { # <file>: its SHA-256
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

case "${1:-}" in
  fetch)
    WORK="$(mktemp -d)"
    trap 'rm -rf "$WORK"' EXIT
    curl -fsSL -o "$WORK/zlib.tar.gz" "$URL"
    GOT="$(sha256 "$WORK/zlib.tar.gz")"
    if [ "$GOT" != "$ARCHIVE_SHA256" ]; then echo "zlib.sh: $URL has SHA-256 $GOT, not $ARCHIVE_SHA256" >&2; exit 1; fi
    mkdir "$WORK/x"
    tar -xzf "$WORK/zlib.tar.gz" -C "$WORK/x"
    : > "$WORK/SHA256SUMS"
    for f in $FILES; do
      cp "$WORK/x/zlib-$VERSION/$f" "$HERE/$f"
      echo "$(sha256 "$HERE/$f")  $f" >> "$WORK/SHA256SUMS"
    done
    cp "$WORK/SHA256SUMS" "$HERE/SHA256SUMS"
    echo "zlib.sh: zlib $VERSION's files written, with SHA256SUMS"
    ;;
  check)
    [ -f "$HERE/SHA256SUMS" ] || { echo "zlib.sh: no SHA256SUMS" >&2; exit 1; }
    BAD=0
    for f in $FILES; do
      WANT="$(awk -v f="$f" '$2 == f { print $1 }' "$HERE/SHA256SUMS")"
      if [ -z "$WANT" ]; then echo "zlib.sh: $f is not in SHA256SUMS" >&2; BAD=1; continue; fi
      if [ ! -f "$HERE/$f" ]; then echo "zlib.sh: $f is missing" >&2; BAD=1; continue; fi
      if [ "$(sha256 "$HERE/$f")" != "$WANT" ]; then echo "zlib.sh: $f differs from zlib $VERSION's" >&2; BAD=1; fi
    done
    for p in "$HERE"/*; do
      n="$(basename "$p")"
      case " $FILES SHA256SUMS zlib.sh " in *" $n "*) ;; *) echo "zlib.sh: $n is not zlib $VERSION's" >&2; BAD=1;; esac
    done
    [ "$(wc -l < "$HERE/SHA256SUMS" | tr -d ' ')" = "$(echo $FILES | wc -w | tr -d ' ')" ] || { echo "zlib.sh: SHA256SUMS lists other files" >&2; BAD=1; }
    [ "$BAD" = 0 ] || exit 1
    echo "zlib.sh: zlib $VERSION's files are unmodified"
    ;;
  *)
    echo "usage: sh zlib.sh fetch|check" >&2
    exit 2
    ;;
esac
