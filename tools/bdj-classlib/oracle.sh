#!/usr/bin/env bash
# HotSpot's verdicts for the BD-J verifier (docs/superpowers/specs/2026-12-16-bdj-typed-verifier-design.md, section 8),
# HotSpot used only as a black box that answers accept or an error class.
#   oracle.sh           the corpus: every case of tests/bdj/verify/cases.json under java -Xverify:all (Oracle.java),
#                       run twice; the two outputs must be equal. Writes tests/bdj/verify/hotspot.json, sorted by id,
#                       and tests/bdj/verify/hotspot-hashes.json: each class file judged, by file name, with its
#                       FNV-1a 64 hash (tools/bdj-library/classes.ts classHash), so a test can tell that the verdicts
#                       are for the committed bytes.
#   oracle.sh library   every class of the three class-library jars, linked under java -Xverify:all against the full
#                       JDK (rt-bdj.jar's classes resolve to the JDK's rt.jar, jsse.jar and jce.jar, whose classes they
#                       are), with libbluray's jars on the boot class path, where libbluray's own java.* and sun.* classes
#                       must be (no other loader may define them): libbluray-awt-j2se.jar before the JDK, as libbluray
#                       runs, and libbluray-j2se.jar after it, because its java.io.FileInputStream and DefaultFileSystem
#                       need libbluray's natives and the JVM cannot start with them. Those (rt-bdj.jar holds classes of
#                       the same names) are shadowed by the JDK's and cannot be linked. Writes
#                       tests/bdj/verify/hotspot-library.json: { accepted, refused, shadowed } (class names, sorted).
#                       A control rides along: the corpus's int-as-reference class, in a jar of its own on the boot
#                       class path, must come back refused with VerifyError (so the run did verify boot classes and
#                       did link them), or the script fails; it is left out of what is written.
#   oracle.sh discs     the classes the verifier refused in the library copies: each line of
#                       $BDJ_LIBRARY_DIR/verify-refused.tsv (written by npm run bdj-library:verify: disc id, class hash,
#                       reasons; one line per context a class was judged in) judged under java -Xverify:all with that
#                       disc's jars on its loader's path, in the verifier's order (Oracle.java
#                       --disc), the class library's java.* from the JDK and libbluray's jars on the boot class path as
#                       for `library`. The copies are mounted read-only; it prints only `hash<TAB>verdict<TAB>our
#                       reasons` lines and counts, never a name, and writes nothing. A control rides along: the corpus's
#                       int-as-reference class in a jar of its own must come back VerifyError through the same path.
#                       A HotSpot run that fails twice for a disc, or a class left with no verdict of its own, fails it.
# Run from the host (npm run bdj-verify:oracle) it builds the class library's image and runs itself there with no
# network; pack.sh, already inside the image, runs it with ORACLE_IN_IMAGE=1.
set -euo pipefail

MODE="${1:-corpus}"
case "$MODE" in corpus|library|discs) ;; *) echo "usage: oracle.sh [library|discs]" >&2; exit 2 ;; esac

if [ -z "${ORACLE_IN_IMAGE:-}" ]; then
  HERE="$(cd "$(dirname "$0")" && pwd)"
  ROOT="$(cd "$HERE/../.." && pwd)"
  IMAGE=bluray-web-bdj-classlib
  PLATFORM="${BDJ_TRACE_PLATFORM:-linux/amd64}"
  docker build -q --platform "$PLATFORM" -t "$IMAGE" "$HERE" > /dev/null
  if [ "$MODE" = discs ]; then
    LIBRARY_DIR="${BDJ_LIBRARY_DIR:-$HOME/.cache/bluray-web/bdj-library}"
    if [ ! -f "$LIBRARY_DIR/verify-refused.tsv" ]; then echo "oracle: no verify-refused.tsv: run npm run bdj-library:verify first" >&2; exit 2; fi
    exec docker run --rm --network none --platform "$PLATFORM" --user "$(id -u):$(id -g)" -e ORACLE_IN_IMAGE=1 \
      -v "$ROOT:/work:ro" -v "$LIBRARY_DIR:/library:ro" -w /work "$IMAGE" bash tools/bdj-classlib/oracle.sh discs
  fi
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

# FNV-1a 64 of every class file of the corpus folder, as JSON by file name (the same hash as classHash)
corpus_hashes() {
  python3 -I - "$V/corpus" <<'PY'
import json, os, sys
d = sys.argv[1]
def fnv(b):
    h = 0xcbf29ce484222325
    for x in b:
        h = ((h ^ x) * 0x100000001b3) & 0xffffffffffffffff
    return f'{h:016x}'
print(json.dumps({f: fnv(open(os.path.join(d, f), 'rb').read()) for f in sorted(os.listdir(d)) if f.endswith('.class')}, indent=2))
PY
}

if [ "$MODE" = discs ]; then
  # the control: int-as-reference alone in a jar, judged as a disc's class is
  mkdir -p "$T/control/corpus"
  cp "$V/corpus/int-as-reference.class" "$T/control/corpus/IntAsReference.class"
  (cd "$T/control" && zip -q -X ../control.jar corpus/IntAsReference.class)
  python3 -I -c 'import sys
h = 0xcbf29ce484222325
for x in open(sys.argv[1], "rb").read(): h = ((h ^ x) * 0x100000001b3) & 0xffffffffffffffff
print(f"{h:016x}")' "$V/corpus/int-as-reference.class" > "$T/control.hash"
  BOOT="-Xbootclasspath/p:$LIB/libbluray-awt-j2se.jar -Xbootclasspath/a:$LIB/libbluray-j2se.jar"
  timeout 300 java $JOPTS $BOOT -cp "$T/classes" Oracle --disc "$T/control.hash" "$T/control.jar" > "$T/control.out"
  grep -q "	java.lang.VerifyError$" "$T/control.out" || { echo "oracle: the control class was not refused with VerifyError" >&2; exit 1; }
  : > "$T/verdicts"
  export LC_ALL=C
  for disc in $(cut -f1 /library/verify-refused.tsv | sort -u); do
    case "$disc" in *[!0-9a-f]*|'') echo "oracle: a disc id that is not hex" >&2; exit 1 ;; esac
    awk -F'\t' -v d="$disc" '$1 == d { print $2 }' /library/verify-refused.tsv > "$T/hashes"
    # the disc's jars in the order npm run bdj-library:verify takes them (verify-all.ts jarsUnder): each folder's
    # entries sorted by name, a folder's jars where the folder comes, BACKUP included
    python3 -I - "/library/discs/$disc" > "$T/jars" <<'PY'
import os, sys
def under(d):
    for e in sorted(os.listdir(d)):
        p = os.path.join(d, e)
        if os.path.isdir(p): yield from under(p)
        elif e.lower().endswith('.jar'): yield p
sys.stdout.write(''.join(p + '\0' for p in under(sys.argv[1])))
PY
    # a run that dies (HotSpot under emulation sometimes crashes in libzip on mapped memory) is run once more without
    # mapped zip directories; a second failure stops the oracle. Its stderr is never shown: it may name the disc's classes
    ok=""
    for extra in "" "-Dsun.zip.disableMemoryMapping=true"; do
      if xargs -0 timeout 900 java $JOPTS $extra $BOOT -cp "$T/classes" Oracle --disc "$T/hashes" < "$T/jars" > "$T/one" 2> "$T/err"; then ok=1; break; fi
    done
    [ -n "$ok" ] || { echo "oracle: HotSpot failed twice on disc $disc" >&2; exit 1; }
    awk -v d="$disc" '{ print d "\t" $0 }' "$T/one" >> "$T/verdicts"
  done
  python3 -I - /library/verify-refused.tsv "$T/verdicts" <<'PY'
import sys, collections
ours = []
for line in open(sys.argv[1]):
    disc, h, reasons = line.rstrip('\n').split('\t')
    ours.append((disc, h, reasons))
got = {}
for line in open(sys.argv[2]):
    disc, h, v = line.rstrip('\n').split('\t')
    if len(h) == 16 and all(c in '0123456789abcdef' for c in h): got.setdefault((disc, h), v)
pairs = collections.Counter()
for disc, h, reasons in ours:
    v = got.get((disc, h), 'no-answer')
    print(f'{h}\t{v}\t{reasons}')
    pairs[(reasons, v)] += 1
for (reasons, v), n in sorted(pairs.items()):
    print(f'oracle: ours {reasons}, HotSpot {v}: {n} classes', file=sys.stderr)
bad = sum(n for (r, v), n in pairs.items() if v in ('no-answer', 'not-on-disc', 'not-found', 'other-bytes'))
if bad: sys.exit(f'oracle: {bad} classes got no verdict of their own')
PY
  exit 0
fi

if [ "$MODE" = corpus ]; then
  corpus_hashes > "$T/hashes-before"
  run_twice "$T/verdicts" -cp "$T/classes" Oracle "$V/corpus"
  corpus_hashes > "$T/hashes-after"
  cmp "$T/hashes-before" "$T/hashes-after" || { echo "oracle: the corpus changed while it was judged" >&2; exit 1; }
  python3 -I - "$V/cases.json" "$T/verdicts" "$V/hotspot.json" "$T/hashes-before" "$V/hotspot-hashes.json" <<'PY'
import json, sys
cases, verdicts, out, hashes, hashes_out = sys.argv[1:6]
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
judged = json.load(open(hashes))
needed = set()
for c in json.load(open(cases)):
    needed.add(c['file'])
    needed.update(c.get('needs', []))
if set(judged) != needed: sys.exit('oracle: the corpus folder holds other class files than the cases name')
with open(hashes_out, 'w') as f:
    f.write(json.dumps(judged, indent=2) + '\n')
print(f'oracle: {len(got)} cases, {sum(v == "accept" for v in got.values())} accepted', file=sys.stderr)
PY
else
  # the control: a class HotSpot refuses (int-as-reference), alone in a jar on the boot class path
  mkdir -p "$T/control/corpus"
  cp "$V/corpus/int-as-reference.class" "$T/control/corpus/IntAsReference.class"
  (cd "$T/control" && zip -q -X ../control.jar corpus/IntAsReference.class)
  run_twice "$T/library" -Xbootclasspath/p:"$LIB/libbluray-awt-j2se.jar" \
    -Xbootclasspath/a:"$LIB/libbluray-j2se.jar:$T/control.jar" -cp "$T/classes" \
    Oracle --library "$LIB/rt-bdj.jar" "$LIB/libbluray-j2se.jar" "$LIB/libbluray-awt-j2se.jar" "$T/control.jar"
  python3 -I - "$T/library" "$V/hotspot-library.json" <<'PY'
import json, sys
lines = open(sys.argv[1]).read().splitlines()
control = 'refused\tcorpus.IntAsReference\tjava.lang.VerifyError'
if control not in lines: sys.exit('oracle: the control class was not refused with VerifyError: boot classes were not verified or not linked')
lines.remove(control)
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
