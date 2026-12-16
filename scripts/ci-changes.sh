#!/usr/bin/env bash
# Decides which CI jobs a change needs (ci.yml's `changes` job). Usage: ci-changes.sh <base commit or empty> [head]
# Prints key=true|false lines for $GITHUB_OUTPUT: unit, e2e, ass (the test jobs) and site, image (the beta deploys).
# With no base, or a base this clone doesn't have (a force push), everything is true. The groups are coarse on purpose:
# the server bundles packages/engine/src/{decode,disc,util} (with packages/dvd, which they import) and the ASS page packages/ass and memory-profile.ts
# (checked with esbuild's metafile); a dependency that slips past them is caught by the weekly full run.
set -euo pipefail
base="${1:-}"
head="${2:-HEAD}"

keys=(unit e2e ass site image)
all() { for k in "${keys[@]}"; do echo "$k=true"; done; }

if [ -z "$base" ] || ! git cat-file -e "$base^{commit}" 2>/dev/null; then
  echo "No base commit to compare with: every job runs." >&2
  all
  exit 0
fi

files="$(git diff --name-only "$base" "$head")"
echo "Changed since ${base:0:7}:" >&2
printf '%s\n' "$files" | sed 's/^/  /' >&2

# Shared ground: dependencies, compiler settings, test helpers, this CI, the release workflow and command, and the build
# info every build reads run every test job.
FORCE='^(package\.json|packages/[^/]+/package\.json|package-lock\.json|tsconfig[^/]*\.json|tests/helpers/|\.github/workflows/(ci|release)\.yml|\.github/actions/|scripts/ci-|scripts/release|scripts/build-info\.ts)'
PKG='package\.json|package-lock\.json'
# Everything but Markdown (except docs/*.md and CHANGELOG.md, the /help pages), the owner's deploy files and the other
# workflows. Among those: tests/bdj/verify-corpus.test.ts reads tests/bdj/verify/ and scripts/make-verify-corpus.ts
# (with tests/helpers/jvm-asm.ts), and tools/bdj-library/classes.test.ts the class-library jars, none of them Markdown.
UNIT_SKIP='(\.md$|^server/deploy/|^\.github/workflows/)'
UNIT_KEEP='^(docs/[^/]+\.md|CHANGELOG\.md)$'
E2E='^(src/|tools/devsite/|server/|rendezvous/|fixtures/synthetic/|fixtures/shaders/|fixtures/encodes/|encoder/fixtures/disc-speech/|tests/e2e/|tests/ass-trace/png\.ts|public/|vite/|vite\.config\.ts|playwright\.config\.ts|index\.html|probe\.html|docs/[^/]+\.md$|CHANGELOG\.md$|packages/)'
ASS='^(packages/ass/|packages/engine/src/subs/|packages/engine/src/memory-profile\.ts|fixtures/ass/|tests/ass-trace/|playwright\.ass\.config\.ts|vite/|vite\.config\.ts)'
SITE="^(src/|tools/devsite/|public/|vite/|vite\.config\.ts|index\.html|probe\.html|docs/[^/]+\.md$|CHANGELOG\.md$|tsconfig[^/]*\.json|$PKG|packages/)"
IMAGE="^(server/|tsconfig\.server\.json|$PKG|packages/)"
# BD-J (packages/bdj, packages/bdj-classlib) runs only in the browser: the server bundle never holds it.
# packages/bdj/native/ (the C module, bdj.wasm) is part of packages/bdj and runs the same jobs; wasm.yml rebuilds the
# module and checks it against its source, as it does packages/engine/wasm/.
NOT_IMAGE='^packages/bdj(-classlib)?/'

has() { printf '%s\n' "$files" | grep -Eq "$1"; }
# server/deploy/ is the owner's deploy (compose files, scripts): no test or image reads it.
files="$(printf '%s\n' "$files" | grep -Ev '^server/deploy/' || true)"
force=false; has "$FORCE" && force=true

unit=false
if $force || printf '%s\n' "$files" | grep -Ev "$UNIT_SKIP" | grep -q . || has "$UNIT_KEEP"; then unit=true; fi
e2e=false; { $force || has "$E2E"; } && e2e=true
ass=false; { $force || has "$ASS"; } && ass=true
site=false; has "$SITE" && site=true
image=false; printf '%s\n' "$files" | grep -Ev "$NOT_IMAGE" | grep -Eq "$IMAGE" && image=true

for k in "${keys[@]}"; do echo "$k=${!k}"; done
