#!/usr/bin/env bash
# Regenerates tests/vm-trace/golden/*.jsonl from libbluray for every script of a disc in fixtures/synthetic, and the
# TextST goldens (below).
# Scripts for local discs (fixtures/local, not committed) have no golden file: run them with npm run vm-trace.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
mkdir -p "$ROOT/tests/vm-trace/golden"
for keys in "$ROOT"/tests/vm-trace/scripts/*.keys; do
  name="$(basename "$keys" .keys)"
  disc="${name%%.*}"
  [ -d "$ROOT/fixtures/synthetic/$disc" ] || continue
  "$ROOT/tools/vm-trace/run.sh" "$disc" "${name#*.}" > "$ROOT/tests/vm-trace/golden/$name.jsonl"
  echo "wrote tests/vm-trace/golden/$name.jsonl"
done

# TextST: tests/vm-trace/golden/textst/<disc>-<clip>.json for every UTF-8 TextST clip of a synthetic disc (libbluray
# draws no other character code), and tests/vm-trace/golden/local/textst_disc_a-<clip>.json from the developer's
# TEXTST_DISC_A when it is present (kept otherwise; hashes and rectangles only, no disc content).
textst_golden() { # <disc dir> <output prefix>
  local disc="$1" prefix="$2" clip code
  disc="$(cd "$disc" && pwd -P)"
  while read -r clip code; do
    [ "$code" = 1 ] || continue
    docker run --rm --platform linux/amd64 \
      -v "$ROOT/tools/vm-trace/out:/vm-trace:ro" -v "$disc:/disc:ro" \
      ubuntu@sha256:534baea6a22c03a63003dbc8dbe78fe34bc0d7e595d9a9dc9834884ff530eb55 \
      /vm-trace/textst_golden "/disc/BDMV/STREAM/$clip.m2ts" "/disc/BDMV/CLIPINF/$clip.clpi" /disc/BDMV/AUXDATA "$code" \
      > "$prefix-$clip.json"
    echo "wrote ${prefix#"$ROOT/"}-$clip.json"
  done < <(docker run --rm --platform linux/amd64 \
      -v "$ROOT/tools/vm-trace/out:/vm-trace:ro" -v "$disc:/disc:ro" \
      ubuntu@sha256:534baea6a22c03a63003dbc8dbe78fe34bc0d7e595d9a9dc9834884ff530eb55 \
      /vm-trace/textst_golden --list /disc/BDMV/PLAYLIST)
}

mkdir -p "$ROOT/tests/vm-trace/golden/textst" "$ROOT/tests/vm-trace/golden/local"
textst_golden "$ROOT/fixtures/synthetic/disc-textst" "$ROOT/tests/vm-trace/golden/textst/disc-textst"
local_textst=""
for d in "$ROOT/fixtures/local/TEXTST_DISC_A" "$ROOT/fixtures/local/partial/TEXTST_DISC_A"; do
  if [ -d "$d/BDMV" ]; then local_textst="$d"; break; fi
done
if [ -n "$local_textst" ]; then
  textst_golden "$local_textst" "$ROOT/tests/vm-trace/golden/local/textst_disc_a"
else
  echo "kept tests/vm-trace/golden/local/textst_disc_a-*.json (no fixtures/local/TEXTST_DISC_A)"
fi
