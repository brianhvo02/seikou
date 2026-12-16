#!/usr/bin/env bash
# HotSpot's verdicts for the BD-J verifier (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, section 8),
# HotSpot used only as a black box that answers accept or an error class.
#   oracle.sh           the corpus: every case of tests/bdj/verify/cases.json under java -Xverify:all (Oracle.java),
#                       run twice; the two outputs must be equal. Writes tests/bdj/verify/hotspot.json, sorted by id.
#   oracle.sh library   every class of the three class-library jars, linked under java -Xverify:all against the full
#                       JDK (rt-bdj.jar's classes resolve to the JDK's rt.jar, jsse.jar and jce.jar, whose classes they
#                       are), with libbluray's jars on the boot class path, where libbluray's own java.* and sun.* classes
#                       must be (no other loader may define them): libbluray-awt-j2se.jar before the JDK, as libbluray
#                       runs, and libbluray-j2se.jar after it, because its java.io.FileInputStream and DefaultFileSystem
#                       need libbluray's natives and the JVM cannot start with them. Those (rt-bdj.jar holds classes of
#                       the same names) are shadowed by the JDK's and cannot be linked. Writes
#                       tests/bdj/verify/hotspot-library.json: { accepted, refused, shadowed } (class names, sorted).
# Run from the host (npm run bdj-verify:oracle) it builds the class library's image and runs itself there with no
# network; pack.sh, already inside the image, runs it with ORACLE_IN_IMAGE=1.
set -euo pipefail

MODE="${1:-corpus}"
case "$MODE" in corpus|library) ;; *) echo "usage: oracle.sh [library]" >&2; exit 2 ;; esac

if [ -z "${ORACLE_IN_IMAGE:-}" ]; then
  HERE="$(cd "$(dirname "$0")" && pwd)"
  ROOT="$(cd "$HERE/../.." && pwd)"
  IMAGE=bluray-web-bdj-classlib
  PLATFORM="${BDJ_TRACE_PLATFORM:-linux/amd64}"
  docker build -q --platform "$PLATFORM" -t "$IMAGE" "$HERE" > /dev/null
  exec docker run --rm --network none --platform "$PLATFORM" --user "$(id -u):$(id -g)" -e ORACLE_IN_IMAGE=1 \
    -v "$ROOT:/work" -w /work "$IMAGE" bash tools/bdj-classlib/oracle.sh "$MODE"
fi

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir "$T/classes"
javac -nowarn -source 1.8 -target 1.8 -d "$T/classes" tools/bdj-classlib/Oracle.java
JOPTS="-Xverify:all -Duser.language=en -Duser.country=US -Dfile.encoding=UTF-8"
V=tests/bdj/verify
LIB=packages/bdj-classlib

run_twice() { # <out> <java arguments>...
  local out="$1"; shift
  timeout 900 java $JOPTS "$@" > "$out"
  timeout 900 java $JOPTS "$@" > "$T/again"
  cmp "$out" "$T/again" || { echo "oracle: the two runs differ" >&2; exit 1; }
}

if [ "$MODE" = corpus ]; then
  run_twice "$T/verdicts" -cp "$T/classes" Oracle "$V/corpus"
  python3 -I - "$V/cases.json" "$T/verdicts" "$V/hotspot.json" <<'PY'
import json, sys
cases, verdicts, out = sys.argv[1:4]
ids = [c['id'] for c in json.load(open(cases))]
allowed = {'accept', 'java.lang.VerifyError', 'java.lang.NoClassDefFoundError', 'java.lang.ClassFormatError',
           'java.lang.IllegalAccessError', 'java.lang.IncompatibleClassChangeError', 'java.lang.LinkageError'}
got = {}
for line in open(verdicts).read().splitlines():
    k, v = line.split('\t')
    if k in got: sys.exit(f'oracle: {k} twice')
    if v not in allowed: sys.exit(f'oracle: {k}: {v} is not a verdict the corpus may have; the case needs changing')
    got[k] = v
if sorted(got) != sorted(ids): sys.exit('oracle: the verdicts do not cover the cases exactly')
with open(out, 'w') as f:
    f.write(json.dumps({k: got[k] for k in sorted(got)}, indent=2) + '\n')
print(f'oracle: {len(got)} cases, {sum(v == "accept" for v in got.values())} accepted', file=sys.stderr)
PY
else
  run_twice "$T/library" -Xbootclasspath/p:"$LIB/libbluray-awt-j2se.jar" -Xbootclasspath/a:"$LIB/libbluray-j2se.jar" -cp "$T/classes" \
    Oracle --library "$LIB/rt-bdj.jar" "$LIB/libbluray-j2se.jar" "$LIB/libbluray-awt-j2se.jar"
  python3 -I - "$T/library" "$V/hotspot-library.json" <<'PY'
import json, sys
lines = open(sys.argv[1]).read().splitlines()
refused = sorted(l.split('\t')[1] for l in lines if l.startswith('refused\t'))
shadowed = sorted(l.split('\t')[1] for l in lines if l.startswith('shadowed\t'))
accepted = [int(l.split('\t')[1]) for l in lines if l.startswith('accepted\t')]
if len(accepted) != 1: sys.exit('oracle: no count of accepted classes')
with open(sys.argv[2], 'w') as f:
    f.write(json.dumps({'accepted': accepted[0], 'refused': refused, 'shadowed': shadowed}, indent=2) + '\n')
for l in lines:
    if l.startswith('refused\t'): print('oracle: ' + l, file=sys.stderr)
print(f'oracle: {accepted[0]} library classes accepted, {len(refused)} refused, {len(shadowed)} shadowed', file=sys.stderr)
PY
fi
