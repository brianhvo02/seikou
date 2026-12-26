#!/usr/bin/env bash
# Seikou's own code is LGPL-3.0-or-later. A source file keeps LGPL-2.1-or-later only when it ports or derives from an
# upstream released under that licence, and its header says so. The headers of the TypeScript, C, Metal and Swift files
# are read, and the NOTICEs of the packages and of the Apple TV app (tvos/NOTICE). packages/bdj-classlib/ (the BD-J class
# library, GPLv2 with the Classpath Exception and the licences its NOTICE names) is not checked, except its
# package.json. This fails
# when:
# - a file carries LGPL-2.1 but its leading comment block (within its first 15 lines) has no porting line ("Ported
#   from", "Derived from", "Port of", "Based on", "Adapted from"), no upstream's copyright line, and no stated reason
#   ("LGPL-2.1-or-later because"); naming an upstream in running text is not enough;
# - a file a NOTICE lists as derived from libbluray, libudfread, FFmpeg or libass is missing or does not carry
#   LGPL-2.1-or-later in its header (the NOTICE lists are the one record of derived files; the check reads them);
# - a package holding LGPL-2.1 files does not ship the LGPL-2.1 text (LICENSES/LGPL-2.1.txt, listed in "files");
# - a package.json states a licence other than LGPL-3.0-or-later; the one exception is packages/bdj-classlib/package.json,
#   which must state exactly the class library's expression (CLASSLIB_LICENCE).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# A porting line: one that says so at the start of a comment line. A file that only mentions libbluray or libass in its
# explanation is not ported from it. Original code that stays LGPL-2.1 says why ("LGPL-2.1-or-later because").
upstream='^[[:space:]]*(\*|//)?[[:space:]]*(ported( to typescript)? from|derived from|port of|based on|adapted from)\b|lgpl-2\.1-or-later because'
own_holder='seikou (authors|contributors)'
lgpl21='SPDX-License-Identifier: LGPL-2\.1'
# @seikou/bdj-classlib: OpenJDK 8's classes and the intrinsics derived from them (GPLv2 with the Classpath Exception),
# libbluray's jars (LGPL-2.1-or-later), and in rt-bdj.jar Apache Xerces (Apache-2.0), ICU4J's normalizer (ICU) and SAX
# (public domain, SAX-PD); see packages/bdj-classlib/NOTICE.
CLASSLIB_LICENCE='GPL-2.0-only WITH Classpath-exception-2.0 AND LGPL-2.1-or-later AND Apache-2.0 AND ICU AND SAX-PD'

status=0
problem() { echo "licence-check: $*" >&2; status=1; }

# The file's leading comment block, within its first 15 lines: the comments before the first line of code. Only the
# header counts, so a code line that merely names an upstream (an import of libbluray-j2se.jar) is no upstream line.
leading_comments() {
  awk '
    NR > 15 { exit }
    incomment { print; if ($0 ~ /\*\//) incomment = 0; next }
    /^[ \t]*$/ { next }
    /^[ \t]*\/\// { print; next }
    /^[ \t]*\/\*/ { print; rest = substr($0, index($0, "/*") + 2); if (rest !~ /\*\//) incomment = 1; next }
    { exit }' "$1"
}

while IFS= read -r file; do
  header="$(leading_comments "$file")"
  grep -q "$lgpl21" <<<"$header" || continue
  grep -qiE "$upstream" <<<"$header" && continue
  grep -i 'copyright' <<<"$header" | grep -qviE "$own_holder" && continue
  problem "$file is LGPL-2.1 but has no porting line, upstream copyright or stated reason; Seikou's own code is LGPL-3.0-or-later"
done < <(git ls-files -- '*.ts' '*.tsx' '*.c' '*.metal' '*.swift' ':!packages/bdj-classlib/**')

# Derived files, as each NOTICE lists them: under a libbluray, libudfread, FFmpeg or libass heading, the lines after
# "Derived file(s)" up to a blank line whose first word is a .ts, .metal or .swift path, or a .c path under native/,
# followed (perhaps after a note) by "from". (A .c path elsewhere is an upstream's file, named in a note's continuation
# line.)
derived() {
  awk '
    /^[^ \t]/ { upstream = ($0 ~ /^(libbluray|libudfread|FFmpeg|libass) /); inlist = 0; next }
    /^[ \t]*$/ { inlist = 0; next }
    upstream && /^[ \t]+Derived files?[ :(]/ { inlist = 1; next }
    inlist && match($0, /^[ \t]+([A-Za-z0-9_.\/-]+\.(ts|metal|swift)|native\/[A-Za-z0-9_.\/-]+\.c)[ \t]+(.*[ \t])?from[ \t]/) {
      split(substr($0, RSTART, RLENGTH), f, /[ \t]+/); print f[2]
    }' "$1" | sort -u
}
# Each NOTICE with its paths' base: a package's are relative to its src/, but for a path starting native/, which is
# relative to the package's root (the base's parent: packages/bdj/native's C files). The Apple TV app's are relative to
# its Sources/, but for a path starting js/, which is relative to tvos/ (its scripts).
count=0
for pair in packages/ass/NOTICE:packages/ass/src packages/bdmv/NOTICE:packages/bdmv/src \
  packages/engine/NOTICE:packages/engine/src packages/pg/NOTICE:packages/pg/src packages/bdj/NOTICE:packages/bdj/src \
  packages/dvd/NOTICE:packages/dvd/src packages/hddvd/NOTICE:packages/hddvd/src \
  tvos/NOTICE:tvos/app/Sources; do
  notice="${pair%%:*}" base="${pair#*:}"
  while IFS= read -r path; do
    count=$((count + 1))
    case "$path" in
      native/*) file="${base%/src}/$path" ;;
      js/*) file="${base%/app/Sources}/$path" ;;
      *) file="$base/$path" ;;
    esac
    if [ ! -f "$file" ]; then problem "$notice lists $path as derived, but $file does not exist"; continue; fi
    # libass ports carry their SPDX line just past the 15-line window, after the ported-function list.
    head -n 30 "$file" | grep -q 'SPDX-License-Identifier: LGPL-2\.1-or-later' ||
      problem "$file is listed as derived in $notice but does not carry LGPL-2.1-or-later"
  done < <(derived "$notice")
done
[ "$count" -gt 0 ] || problem 'no derived files found in the NOTICE files; has their format changed?'

[ -f LICENSES/LGPL-2.1.txt ] || problem 'LICENSES/LGPL-2.1.txt is missing'
for dir in packages/*/; do
  dir="${dir%/}"
  git grep -q "$lgpl21" -- "$dir/src" || continue
  cmp -s LICENSES/LGPL-2.1.txt "$dir/LICENSES/LGPL-2.1.txt" ||
    problem "$dir holds LGPL-2.1 files but $dir/LICENSES/LGPL-2.1.txt is missing or differs from the root copy"
  node -e 'process.exit(require(`./${process.argv[1]}/package.json`).files.includes("LICENSES") ? 0 : 1)' "$dir" ||
    problem "$dir holds LGPL-2.1 files but its package.json \"files\" does not list LICENSES"
done

while IFS= read -r manifest; do
  licence="$(node -p "require('./$manifest').license")"
  expected='LGPL-3.0-or-later'
  [ "$manifest" = 'packages/bdj-classlib/package.json' ] && expected="$CLASSLIB_LICENCE"
  [ "$licence" = "$expected" ] || problem "$manifest states \"$licence\"; expected $expected"
done < <(git ls-files -- 'package.json' '**/package.json' ':!**/node_modules/**')

[ "$status" -eq 0 ] && echo "licence-check: ok ($count derived files checked against the NOTICEs)"
exit "$status"
