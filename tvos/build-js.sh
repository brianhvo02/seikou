#!/bin/sh
# SPDX-License-Identifier: LGPL-3.0-or-later
# Bundles the app's two scripts, each after the shims: main.js for the player's thread, java.js for Java's. They go to
# app/build, or to the folder given.
#
# VITE_RENDEZVOUS_URL is where pairing codes are looked up, as in the site's own build; without it, the address the
# site at bluray.pages.dev is built with.
set -e
out="${1:-$(dirname "$0")/app/build}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
cd "$(dirname "$0")/js"
rendezvous="${VITE_RENDEZVOUS_URL:-https://bluray-rendezvous.brianhvo02.workers.dev}"
for name in main java; do
  ../../node_modules/.bin/esbuild "$name.ts" --bundle --format=iife --platform=neutral --main-fields=module,main --log-level=warning \
    --log-override:empty-import-meta=silent \
    --define:RENDEZVOUS_URL="\"$rendezvous\"" --outfile="$out/$name.bundle.js"
  cat shims.js "$out/$name.bundle.js" > "$out/$name.js"
  rm "$out/$name.bundle.js"
done
