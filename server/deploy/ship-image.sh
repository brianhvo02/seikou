#!/usr/bin/env bash
# SPDX-License-Identifier: LGPL-3.0-or-later
# Ships images to the NAS over ssh, sending only the layers it doesn't already hold (deploy.sh runs it).
#
#   ship-image.sh <ssh host> <image> [<image>…]
#
# `docker save` writes an OCI layout: small index files and content-addressed blobs (blobs/sha256/<digest>: layers,
# configs, manifests). The NAS keeps the blobs of the last image it was sent in ~/bluray-server/image-blobs. Each ship
# asks which blobs are there, sends the missing ones (gzipped, in one tar over ssh), checks every received blob's
# SHA-256 against its name, then puts the same layout back together on the NAS and pipes it to `docker load`. The NAS
# loads exactly the tar the whole-image path would send, so the image IDs are the same. Afterwards the store keeps only
# this image's blobs.
#
# A transfer that breaks keeps the blobs that arrived whole (each is checked), so running the deploy again sends only
# the rest. It falls back to sending the whole image, and says so, when the saved image isn't an OCI layout, when the
# NAS lacks sha256sum, tar or base64, or when `docker load` refuses the reassembled layout.
#
# Nothing runs on the NAS but sh, tar, sha256sum, base64 and docker, and nothing is left running there.
set -euo pipefail

if [ $# -lt 2 ]; then
  echo "usage: $0 <ssh host> <image> [<image>…]" >&2
  exit 2
fi
HOST="$1"
shift

# The NAS's half, run there with `sh -c` (POSIX sh; passed as base64 so no shell quoting can bend it).
#   probe            exits 3 unless the tools are there; prints the digests the store holds
#   receive          reads a gzipped tar of blobs and index files from stdin into the store, checking each blob
#   load <digest>…   reassembles the layout from the store, `docker load`s it, then drops every other blob
# shellcheck disable=SC2016
REMOTE='set -eu
store="$HOME/bluray-server/image-blobs"
cmd="$1"; shift
case "$cmd" in
  probe)
    for t in docker tar sha256sum gzip base64; do
      command -v "$t" >/dev/null 2>&1 || { echo "the NAS has no $t" >&2; exit 3; }
    done
    mkdir -p "$store"
    for f in "$store"/*; do
      [ -f "$f" ] || continue
      d="${f##*/}"
      if [ "$(sha256sum "$f" | cut -d " " -f 1)" = "$d" ]; then echo "$d"; else rm -f "$f"; fi
    done
    ;;
  receive)
    in="$store/.incoming"
    rm -rf "$in" "$store/.index"
    mkdir -p "$in"
    status=0
    gzip -dc | tar -xf - -C "$in" || status=$?
    bad=0
    if [ -d "$in/blobs/sha256" ]; then
      for f in "$in"/blobs/sha256/*; do
        [ -e "$f" ] || continue
        d="${f##*/}"
        if [ "$(sha256sum "$f" | cut -d " " -f 1)" = "$d" ]; then mv -f "$f" "$store/$d"; else rm -f "$f"; bad=$((bad + 1)); fi
      done
    fi
    rm -rf "$in/blobs"
    mv "$in" "$store/.index"
    if [ "$status" -ne 0 ]; then echo "the transfer broke off (tar exit $status); the whole blobs that arrived are kept" >&2; exit 4; fi
    if [ "$bad" -ne 0 ]; then echo "$bad blob(s) arrived damaged and were dropped" >&2; exit 4; fi
    ;;
  load)
    asm="$store/.load"
    rm -rf "$asm"
    mkdir -p "$asm/blobs/sha256"
    cp -R "$store/.index/." "$asm/"
    for d in "$@"; do
      [ -f "$store/$d" ] || { echo "blob $d is missing from the store" >&2; rm -rf "$asm"; exit 5; }
      ln "$store/$d" "$asm/blobs/sha256/$d" 2>/dev/null || cp "$store/$d" "$asm/blobs/sha256/$d"
    done
    status=0
    tar -cf - -C "$asm" . | docker load || status=$?
    rm -rf "$asm"
    [ "$status" -eq 0 ] || { echo "docker load refused the layout (exit $status)" >&2; exit 6; }
    keep=" $* "
    for f in "$store"/*; do
      [ -f "$f" ] || continue
      case "$keep" in *" ${f##*/} "*) ;; *) rm -f "$f" ;; esac
    done
    ;;
  *) echo "unknown command $cmd" >&2; exit 2 ;;
esac'
REMOTE_B64="$(printf '%s' "$REMOTE" | base64 | tr -d '\n')"
remote() {
  local args
  args="$(printf ' %q' "$@")"
  ssh -- "$HOST" "sh -c \"\$(echo $REMOTE_B64 | base64 -d)\" ship-image$args"
}

mb() { awk -v b="$1" 'BEGIN { printf "%.1f MB", b / 1000000 }'; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ship-image.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

whole() {
  echo "    sending the whole image: $1"
  docker save "${IMAGES[@]}" | gzip > "$WORK/whole.tar.gz"
  echo "    $(mb "$(wc -c < "$WORK/whole.tar.gz" | tr -d ' ')") to send"
  ssh -- "$HOST" 'gunzip | docker load' < "$WORK/whole.tar.gz"
}

IMAGES=("$@")
docker save "${IMAGES[@]}" -o "$WORK/image.tar"
mkdir "$WORK/layout"
tar -xf "$WORK/image.tar" -C "$WORK/layout"
rm "$WORK/image.tar"

if [ ! -d "$WORK/layout/blobs/sha256" ] || [ ! -f "$WORK/layout/index.json" ]; then
  whole "this Docker's \`docker save\` doesn't write an OCI layout"
  exit 0
fi

NEEDED=()
while IFS= read -r d; do NEEDED+=("$d"); done < <(ls -1 "$WORK/layout/blobs/sha256")

status=0
HELD="$(remote probe)" || status=$?
if [ "$status" -eq 3 ]; then
  whole "the NAS can't take layers on their own (above)"
  exit 0
elif [ "$status" -ne 0 ]; then
  echo "Could not ask $HOST which layers it holds (exit $status)." >&2
  exit 1
fi

# The blobs to send, and the index files (always: they are small and name this image's tags).
LIST="$WORK/send.txt"
SENT_BYTES=0
for d in "${NEEDED[@]}"; do
  if ! printf '%s\n' "$HELD" | grep -qx "$d"; then
    printf 'blobs/sha256/%s\n' "$d" >> "$LIST"
    SENT_BYTES=$((SENT_BYTES + $(wc -c < "$WORK/layout/blobs/sha256/$d")))
  fi
done
(cd "$WORK/layout" && find . -path ./blobs -prune -o -type f -print | sed 's|^\./||') >> "$LIST"
MISSING=$(grep -c '^blobs/' "$LIST" || true)
echo "    the NAS holds $((${#NEEDED[@]} - MISSING)) of the image's ${#NEEDED[@]} blobs; sending $MISSING ($(mb "$SENT_BYTES") before gzip)"

COPYFILE_DISABLE=1 tar -cf - -C "$WORK/layout" -T "$LIST" | gzip > "$WORK/send.tar.gz"
echo "    $(mb "$(wc -c < "$WORK/send.tar.gz" | tr -d ' ')") to send"
if ! remote receive < "$WORK/send.tar.gz"; then
  echo "The layers didn't all arrive. Run the deploy again: it sends only what is still missing." >&2
  exit 1
fi
if ! remote load "${NEEDED[@]}"; then
  whole "the NAS didn't load the reassembled image (above)"
fi
