#!/usr/bin/env bash
# Consumes the packages as an outside project would: a clean temp project installs them as file: dependencies (copied,
# not linked, so only what each package's "files" lists arrives), typechecks a file importing every barrel and the
# integration guide's example player (docs/integrating/) with a strict tsc, parses a disc and an ASS script with tsx,
# and builds the example's page with Vite, whose output must carry the engine worker's wasm and font assets, and an
# engine worker entry with BD-J (@seikou/bdj and @seikou/bdj-classlib), whose output must carry the jars and FreeType.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="$repo/node_modules/.bin"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
fail() { echo "package-smoke: $*" >&2; exit 1; }

npm init -y >/dev/null
# The engine's own @seikou dependencies are unpublished, so they are installed from the repo as well.
npm install --no-audit --no-fund --install-links \
  "file:$repo/packages/bdmv" "file:$repo/packages/dvd" "file:$repo/packages/hddvd" "file:$repo/packages/vcd" "file:$repo/packages/sacd" "file:$repo/packages/ass" "file:$repo/packages/nas" "file:$repo/packages/pg" "file:$repo/packages/matroska" "file:$repo/packages/lineup" \
  "file:$repo/packages/engine" "file:$repo/packages/titles" "file:$repo/packages/fansubs" \
  "file:$repo/packages/bdj" "file:$repo/packages/bdj-classlib" >/dev/null

# Every barrel under a strict tsc, as a TypeScript consumer compiles them. The packages ship sources, so their own
# type gaps (an ambient module declaration the program never sees) surface here and not in the repo's own tsconfigs,
# which include every source file. The consumer's toolchain types come from the repo: Node's (titles and fansubs run
# in Node) and Vite's client types (the engine imports its worker and wasm with ?url and ?worker&url).
mkdir -p node_modules/@types
ln -s "$repo/node_modules/@types/node" node_modules/@types/node
ln -s "$repo/node_modules/vite" node_modules/vite
cat > barrels.ts <<'TS'
import * as ass from '@seikou/ass';
import * as bdj from '@seikou/bdj';
import * as bdjClasslib from '@seikou/bdj-classlib';
import * as bdmv from '@seikou/bdmv';
import * as dvd from '@seikou/dvd';
import * as engine from '@seikou/engine';
import * as fansubs from '@seikou/fansubs';
import * as hddvd from '@seikou/hddvd';
import * as vcd from '@seikou/vcd';
import * as lineup from '@seikou/lineup';
import * as sacd from '@seikou/sacd';
import * as matroska from '@seikou/matroska';
import * as nas from '@seikou/nas';
import * as pg from '@seikou/pg';
import * as titles from '@seikou/titles';
export const barrels = [ass, bdj, bdjClasslib, bdmv, dvd, engine, fansubs, hddvd, lineup, matroska, nas, pg, sacd, titles, vcd];
// What the integration guide names beyond the barrels: the folder walk, the NAS source and the worker entry for a host's own worker.
import { RemoteSource, walkEntries } from '@seikou/engine';
import { startEngineWorker } from '@seikou/engine/worker-main';
export const guide = [RemoteSource, walkEntries, startEngineWorker];
TS
# The integration guide's example player, which the guide shows verbatim (tests/documentation.test.ts).
cp "$repo/docs/integrating/minimal-player.ts" "$repo/docs/integrating/index.html" .
# An engine worker entry with BD-J, as the guide's BD-J section writes one, and a page that starts it.
cat > bdj-engine-worker.ts <<'TS'
import audioWasmUrl from '@seikou/engine/audio.wasm?url';
import defaultFontUrl from '@seikou/ass/default-font.ttf?url';
import { startEngineWorker } from '@seikou/engine/worker-main';
import { bdjMissing, seikouBdjProvider } from '@seikou/bdj';
import { CLASS_LIBRARY_URLS } from '@seikou/bdj-classlib';

const bytes = async (url: string): Promise<Uint8Array> => new Uint8Array(await (await fetch(url)).arrayBuffer());
startEngineWorker({
  audioWasmUrl,
  defaultFontUrl,
  bdj: seikouBdjProvider({
    missing: bdjMissing(self as unknown as Record<string, unknown>, { inWorker: true }),
    loadClassLibrary: async () => ({
      rt: await bytes(CLASS_LIBRARY_URLS.rt),
      libbluray: await bytes(CLASS_LIBRARY_URLS.libbluray),
      libblurayAwt: await bytes(CLASS_LIBRARY_URLS.libblurayAwt),
    }),
  }),
});
TS
cat > bdj-page.ts <<'TS'
export const worker = new Worker(new URL('./bdj-engine-worker.ts', import.meta.url), { type: 'module' });
TS
printf '<!doctype html>\n<script type="module" src="./bdj-page.ts"></script>\n' > bdj.html
cat > vite.config.mjs <<'JS'
export default { worker: { format: 'es' }, build: { rollupOptions: { input: { index: 'index.html', bdj: 'bdj.html' } } } };
JS
cat > tsconfig.json <<'JSON'
{
  "compilerOptions": {
    "target": "ES2023",
    "lib": ["ES2023", "DOM", "DOM.Iterable", "DOM.AsyncIterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "moduleDetection": "force",
    "skipLibCheck": true,
    "noEmit": true,
    "strict": true,
    "types": ["node", "vite/client"]
  },
  "files": ["barrels.ts", "minimal-player.ts", "bdj-engine-worker.ts", "bdj-page.ts"]
}
JSON
"$bin/tsc" --noEmit --strict -p tsconfig.json || fail 'a strict tsc over every package barrel and the guide example failed'

# Parsing through the barrels: disc1's index and first playlist, and a two-line ASS script.
cat > parse.ts <<'TS'
import { readFileSync } from 'node:fs';
import { parseIndex, parseMpls } from '@seikou/bdmv';
import { parseAss } from '@seikou/ass';
const disc = process.argv[2] + '/BDMV';
const index = parseIndex(readFileSync(disc + '/index.bdmv'));
const mpls = parseMpls(readFileSync(disc + '/PLAYLIST/00000.mpls'));
const ass = parseAss('[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,Hello\n');
console.log(typeof index, mpls.playItems.length > 0, ass.events.length, ass.events[0]?.text);
TS
parsed="$("$bin/tsx" parse.ts "$repo/fixtures/synthetic/disc1")"
echo "$parsed"
[ "$parsed" = 'object true 1 Hello' ] || fail "expected 'object true 1 Hello', got '$parsed'"

# The example's page (index.html loads minimal-player.ts, which starts the engine's worker), built by Vite.
"$bin/vite" build --logLevel warn >/dev/null || fail 'vite build of the integration guide example failed'
for asset in audio.wasm default-font.ttf rt-bdj.jar libbluray-j2se.jar libbluray-awt-j2se.jar freetype.wasm; do
  ls dist/assets | grep -Eq "^${asset%.*}-.*\.${asset##*.}$" || fail "dist/assets has no $asset: $(ls dist/assets | tr '\n' ' ')"
done
echo 'package-smoke: ok'
