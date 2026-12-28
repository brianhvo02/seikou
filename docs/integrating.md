# Integrating Seikō

This guide is for someone who wants Seikō's player, or parts of it, in their own page or tool. It covers the packages, how to host a page that plays discs, a minimal player, discs from a server, subtitles, BD-J, the licences, and the parsers on their own.

Everything named here is exported by a package under `packages/` in the Seikō repository. Each export has a doc comment in the source, which is the reference for its units, failure behaviour and the thread it runs on. The same comments are published as a reference site, with a runnable example for every function, at [/developers](https://bluray.pages.dev/developers); each package has its own page at `/developers/<package>`, such as `/developers/bdmv`.

## 1. The packages

Seikō's reusable code is fifteen npm workspace packages, imported as `@seikou/<name>`. They ship TypeScript sources with no build step.

| Package | What it holds | Use it for |
| --- | --- | --- |
| `@seikou/engine` | The player engine (its worker) and `PlayerController`, the page-side store that drives it. | A player. |
| `@seikou/bdmv` | Parsers for `index.bdmv`, playlists, clips, movie objects, BDJO, `sound.bdmv` and `id.bdmv`, the UDF reader for ISO images, the M2TS demuxer and the H.264 and HEVC parameter-set readers. | Reading a disc without playing it, in Node or a browser. |
| `@seikou/dvd` | Parsers for a DVD-Video disc's IFO files (`VIDEO_TS.IFO` and `VTS_nn_0.IFO`): titles, chapters, program chains, menus, stream attributes and address tables, and its titles as Blu-ray-shaped playlists. The engine plays DVDs with it. | Reading a DVD without playing it. |
| `@seikou/hddvd` | The parser for an HD DVD's XML playlist (`ADV_OBJ/VPLST<nnn>.XPL`): titles, clips, streams, chapters and tracks. | Reading an HD DVD without playing it. |
| `@seikou/vcd` | The parser for the cue sheet of a Video CD image: tracks, files, modes and indexes. | Reading a Video CD image without playing it. |
| `@seikou/sacd` | The reader for a Super Audio CD image: its tables, tracks and titles, and the album as a playlist. It does not decode the sound. | Reading a Super Audio CD image without playing it. |
| `@seikou/pg` | The PG subtitle decoder and renderer. | Drawing disc subtitles yourself. |
| `@seikou/ass` | The ASS renderer, ported from libass, with the DejaVu Sans fallback font. | Drawing ASS subtitles on a canvas. |
| `@seikou/matroska` | Matroska and WebM writing and reading. | Reading or writing MKV files. |
| `@seikou/bdj` | BD-J: a JVM written in TypeScript that runs libbluray's Java stack, as a provider for the engine. | Disc menus written in Java. |
| `@seikou/bdj-classlib` | The Java class library BD-J boots (OpenJDK 8 classes and libbluray's jars), under its own licences. | With `@seikou/bdj`. |
| `@seikou/nas` | The wire types shared by Seikō's NAS server, the app and the rendezvous Worker. | Talking to a Seikō server. |
| `@seikou/titles` | Library naming and metadata: folder names, AniList, TMDB, MusicBrainz, Discogs, TheDiscDB. | A server that files discs under titles. |
| `@seikou/fansubs` | Finding fansub releases and lining their subtitles up with a disc's audio. | A server or tool that fetches fansubs. |
| `@seikou/lineup` | Lining two releases of one episode up by their pictures. | A tool that joins tracks from two releases. |

A player needs `@seikou/engine`, which brings `@seikou/bdmv`, `@seikou/dvd`, `@seikou/hddvd`, `@seikou/pg`, `@seikou/ass`, `@seikou/matroska` and `@seikou/nas` as its own dependencies. Parsing alone needs `@seikou/bdmv` (`@seikou/dvd` for a DVD, `@seikou/hddvd` for an HD DVD, and `@seikou/matroska` for MKV). Subtitles alone need `@seikou/pg` or `@seikou/ass`. A server uses `@seikou/nas`, `@seikou/titles` and `@seikou/fansubs`, as Seikō's own `server/` does. BD-J menus need `@seikou/bdj` and `@seikou/bdj-classlib` besides the engine; section 6 shows how.

## 2. Hosting

### Cross-origin isolation

The engine moves audio from its worker to an AudioWorklet through a `SharedArrayBuffer`, and BD-J shares its registers and graphics plane the same way. A browser gives a page `SharedArrayBuffer` only when the page is cross-origin isolated, so every response of the page, its scripts and its workers must carry these two headers:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

With `require-corp`, everything the page loads from another origin must allow it (`Cross-Origin-Resource-Policy`, or CORS). A static host usually takes the headers from a file such as `_headers`; Seikō's is `public/_headers`. For Vite's dev and preview servers, set them on every response, 304 answers included, because WebKit refuses a worker whose revalidated script comes back without COEP. Seikō's `vite.config.ts` does it with a small plugin:

```ts
import { defineConfig, type Plugin } from 'vite';

const isolation = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
const isolateEveryResponse: Plugin = {
  name: 'isolate-every-response',
  configureServer(server) {
    server.middlewares.use((_req, res, next) => {
      for (const [name, value] of Object.entries(isolation)) res.setHeader(name, value);
      next();
    });
  },
  configurePreviewServer(server) {
    server.middlewares.use((_req, res, next) => {
      for (const [name, value] of Object.entries(isolation)) res.setHeader(name, value);
      next();
    });
  },
};

export default defineConfig({ plugins: [isolateEveryResponse] });
```

### Vite

The engine imports its worker, its AudioWorklet, `audio.wasm` and the default font with Vite's `?url` and `?worker&url` suffixes, so a page that uses it is built with Vite. A TypeScript project also needs Vite's client types, `"types": ["vite/client"]` in its tsconfig, or tsc reports those imports as unknown modules. Seikō's own build sets `worker: { format: 'es' }`; the example below builds without it.

Vite's dev server pre-bundles the dependencies it finds in `node_modules`, and that step cannot follow the `?url` and `?worker&url` imports inside the packages' TypeScript sources: `vite` stops with "Could not load …/pcm-worklet.ts?worker&url". Exclude the packages from it, so the dev server serves them as source as it does your own code:

```ts
export default defineConfig({
  plugins: [isolateEveryResponse],
  optimizeDeps: { exclude: ['@seikou/engine', '@seikou/bdmv', '@seikou/dvd', '@seikou/hddvd', '@seikou/ass', '@seikou/pg', '@seikou/nas', '@seikou/matroska'] },
});
```

A production build (`vite build`) has no such step and needs nothing. Seikō's own app does not set it either, because Vite never pre-bundles workspace packages linked into the repository.

### Installing the packages

The packages are not published to npm. Install them from a checkout of the repository as `file:` dependencies, with `--install-links` so npm copies each package, with only what its `files` lists. The engine's own `@seikou` dependencies are unpublished too, so install them alongside:

```sh
npm install --install-links \
  file:../seikou/packages/engine file:../seikou/packages/bdmv file:../seikou/packages/dvd file:../seikou/packages/hddvd \
  file:../seikou/packages/pg file:../seikou/packages/ass file:../seikou/packages/matroska \
  file:../seikou/packages/nas
```

For BD-J, add `file:../seikou/packages/bdj file:../seikou/packages/bdj-classlib` (section 6).

`npm run package-smoke` in the repository (`scripts/package-smoke.sh`) does exactly this in a temporary project, then typechecks and builds the example of the next section there.

## 3. A minimal player

This is `docs/integrating/minimal-player.ts` from the repository, with `docs/integrating/index.html` as its page (a canvas, a button that opens a folder picker, a play and pause button, a back button and a status line). The package smoke test typechecks it with a strict tsc and builds it with Vite, and a test checks that the code below is the file as it stands.

<!-- example:minimal-player -->
```ts
// A minimal Blu-ray player page built on @seikou/engine. index.html beside this file loads it.
import { createController, createEngineWorker, type PlayerSnapshot } from '@seikou/engine';

const canvas = document.querySelector<HTMLCanvasElement>('#video')!;
const pick = document.querySelector<HTMLButtonElement>('#pick')!;
const folder = document.querySelector<HTMLInputElement>('#folder')!;
const playPause = document.querySelector<HTMLButtonElement>('#play-pause')!;
const back = document.querySelector<HTMLButtonElement>('#back')!;
const status = document.querySelector<HTMLParagraphElement>('#status')!;

// One controller per page. It starts the engine worker and owns the audio output.
const controller = createController({ worker: () => createEngineWorker('engine'), profile: 'desktop' });
// The canvas moves to the worker as an OffscreenCanvas. From here on only the engine draws on it.
controller.attachCanvas(canvas);
controller.resize(canvas.width, canvas.height);

let audioReady: Promise<void> = Promise.resolve();
let picked = false;

pick.addEventListener('click', () => {
  // The browser lets audio start only inside a user gesture, so start it on this click.
  audioReady = controller.startAudio();
  folder.click();
});

folder.addEventListener('change', async () => {
  const files = [...(folder.files ?? [])];
  if (!files.length) return;
  // A playlist that starts before the audio ring reaches the engine plays without sound.
  await audioReady;
  picked = false;
  controller.open(files.map((file) => [file.webkitRelativePath || file.name, file] as const));
});

playPause.addEventListener('click', () => controller.togglePlay());
back.addEventListener('click', () => controller.seek(Math.max(0, controller.getSnapshot().timeUs - 10_000_000)));

/** The longest playlist the engine can play, for a disc without a menu program to choose one. */
function mainPlaylist(s: PlayerSnapshot): string | null {
  const candidates = s.playlists.filter((p) => p.playable && !p.looped);
  candidates.sort((a, b) => b.durationUs - a.durationUs);
  return candidates[0]?.id ?? null;
}

const seconds = (us: number): string => (us / 1_000_000).toFixed(1);

function render(s: PlayerSnapshot): void {
  // An HDMV disc with menus runs its own First Play (indexTitles is set), and so does a BD-J disc when the engine
  // has a provider (bdjActive). Any other disc waits idle with its playlists listed: play the main one.
  if (!picked && s.engineState === 'idle' && s.currentPlaylistId === null && s.indexTitles === null && !s.bdjActive) {
    const id = mainPlaylist(s);
    if (id) {
      picked = true;
      controller.playPlaylist(id);
    }
  }
  playPause.textContent = s.engineState === 'playing' || s.engineState === 'buffering' ? 'Pause' : 'Play';
  const where = s.currentPlaylistId ? `playlist ${s.currentPlaylistId}, ${seconds(s.timeUs)} / ${seconds(s.durationUs)} s` : 'no playlist';
  const problem = s.error ? `: ${s.error.message}` : '';
  const notices = s.notices.map((n) => n.message).join(' ');
  status.textContent = `${s.engineState}, ${where}${problem} ${notices}`.trim();
}

// The snapshot is replaced on every change, so render reads one consistent state.
controller.subscribe(() => render(controller.getSnapshot()));
render(controller.getSnapshot());
```
<!-- /example -->

What each step does:

- `createEngineWorker(name)` starts the package's engine worker, which has no BD-J. `createController({ worker, profile })` calls that factory, creates the audio output, sends the memory profile and listens for `pagehide` and `visibilitychange`. Create one controller per player, on the main thread.
- The profile is `'desktop'`, `'constrained'` or `'constrained-lossless'` (`MEMORY_PROFILES` holds the limits of each). The constrained profile keeps smaller caches, decodes TrueHD and DTS-HD from their cores and skips IG sub-paths over 64 MB; Seikō uses it on touch devices. `'constrained-lossless'` has the same limits with TrueHD and DTS-HD decoded whole, for a host that decodes them fast enough (the Apple TV app, with native decoders).
- `attachCanvas(canvas)` transfers the canvas to the worker as an `OffscreenCanvas`. After that only the engine draws on it, and `resize(width, height)` sets its drawing size in pixels.
- Video is drawn on the canvas by default, and HDR shows there without its HDR. A host with a `<video>` element under the canvas attaches it with `attachVideoElement(video)` and sends `setVideoPath('auto')` before opening a disc, so HDR streams play through the browser's video player with their HDR (`'element'` sends every H.264 and HEVC stream there). A second canvas stacked over the first, handed over with `attachHdrCanvas(canvas)`, lets the engine draw subtitles and menus over HDR video at HDR graphics white through WebGPU on a display that reports HDR; without it they stay SDR.
- `startAudio()` must run inside a user gesture, or the browser keeps the AudioContext suspended. It resolves once the audio ring has reached the engine, and never rejects; open the disc after it, or the first playlist plays without sound.
- `open(entries)` takes `[path, File]` pairs. The paths can start anywhere above `BDMV/` (a picked folder's `webkitRelativePath`, such as `disc1/BDMV/index.bdmv`); the engine finds the folder that holds `BDMV`, or `VIDEO_TS` for a DVD (a folder holding both opens as the Blu-ray). For files dropped on the page, `walkEntries(entries, maxDepth)` turns `webkitGetAsEntry()` entries into the same pairs.
- The snapshot (`getSnapshot()`, a `PlayerSnapshot`) is replaced on every change, and `subscribe(listener)` calls the listener after each one, so it fits React's `useSyncExternalStore` as well as plain code. Its `engineState` goes `loading`, then `idle` with `playlists` listed, then `playing`, `paused`, `buffering` or `ended`, or `error` with `error.message`. `notices` holds messages for the viewer, such as the BD-J notice.
- A disc with an HDMV menu program runs its First Play by itself (the snapshot's `indexTitles` is set). Other discs wait in `idle`, and the host picks a playlist with `playPlaylist(id)`; Seikō shows a picker. The example plays the longest playable one.
- Commands: `play()`, `pause()`, `togglePlay()`, `seek(timeUs)` (microseconds from the playlist's start), `seekBy(deltaUs)`, `nextChapter()`, `prevChapter()`, `selectAudio(index)` with an index from `snapshot.audioTracks`, `selectAngle(angle)` from 1 to `snapshot.angleCount`, `setSecondaryVideo(on)` for a Blu-ray's picture-in-picture window while `snapshot.secondaryVideoAvailable`, `setSecondaryAudio(on)` to mix in its secondary audio while `snapshot.secondaryAudioAvailable`, `selectSubtitle(choice)`, `setVolume(volume)` and `toggleMute()`. Disc menus take `menuKey(key)` and `pointer(kind, x, y)` in the 1920 by 1080 menu space, and `menuCall()` opens the top menu. `closeDisc()` closes the disc and resets the snapshot.

## 4. Discs from elsewhere

### A server that speaks the disc API

Seikō's NAS server and its development disc server (`tools/disc-server/`) serve a disc as a manifest plus range reads. `GET <base>manifest`, with the token in `Authorization: Bearer <token>`, answers a `DiscManifest` (`@seikou/nas`): the file list with sizes, and the small metadata files inlined as base64. `<base>files/<path>?t=<token>` serves a file's bytes by `Range` header. `tools/disc-server/README.md` describes the routes, and `docs/self-hosting.md` how to run the NAS server.

To play such a disc, pass the manifest to the controller:

```ts
import type { DiscManifest } from '@seikou/nas';

const base = 'https://nas.example/bluray/api/discs/<id>/'; // ends with '/'
const manifest = (await (await fetch(`${base}manifest`, { headers: { Authorization: `Bearer ${token}` } })).json()) as DiscManifest;
await audioReady; // startAudio() from the click that chose the disc
controller.openRemote({ kind: 'remote', base, token, manifest });
```

The engine builds the reader itself: a `RemoteSource` (read-ahead in chunks, a byte budget) over an `HttpTransport` (one `Range` request per chunk, a 503 waited out for its `Retry-After`, a 401 retried once with a fresh token from `openRemote`'s `refreshToken`). Both are exported from `@seikou/engine` for a host that wants to read a server's disc with its own code, for example to parse it with `@seikou/bdmv`, since `RemoteSource` is a `ByteSource`. The server must allow the page's origin through CORS, and the page must be cross-origin isolated as in section 2.

### ISO images

The NAS server reads an image with `readUdf` from `@seikou/bdmv` (`server/src/iso.ts`) and serves its files through the same disc API, so the player sees an ordinary disc. The app opens a local image the same way without a server: `src/ui/iso-input.ts` reads the UDF tree through `Blob.slice` and turns each file into a `File` of slices of the image, which `controller.open` takes like a picked folder's files. `readUdf` itself is a parser like the others (section 8).

## 5. Subtitles

PG subtitles come from the disc. `snapshot.subtitles.pg` lists the current playlist's PG tracks, and `selectSubtitle({ kind: 'pg', stream: track.index })` shows one. `{ kind: 'off' }` hides them. The engine follows the disc's own subtitle register (PSR2) as libbluray does, so a disc program can change the track too.

SRT and ASS files come from the viewer. `loadSubtitleFiles(files)` takes `File`s, such as a pick or a drop: its subtitle files become the text subtitle set, and font files in the same pick go to the set's ASS files. `addSubtitleFonts(files)` adds fonts later, and `snapshot.subtitles.text.missingFonts` names the families the scripts ask for that nothing supplied. Show the set with `selectSubtitle({ kind: 'text' })`. A file that is neither UTF-8 nor marked with a BOM sets `snapshot.encodingPrompt`; answer it with `answerEncoding(label)`, a `TextDecoder` label, or `null` to cancel. `shiftSubtitleFile(file, deltaMs)` moves one file's cues, and `removeSubtitleFile()` removes the set.

The engine draws subtitles in its worker with the browser's fonts: an ASS family that nothing supplied falls back to the device's installed font of that name, then to the bundled DejaVu Sans. To draw subtitles outside the engine, use `@seikou/pg` and `@seikou/ass` directly; their READMEs show how.

## 6. BD-J

BD-J discs run Java programs for their menus. Seikō runs them in a JVM written in TypeScript, in the `@seikou/bdj` package, which boots the Java class library in `@seikou/bdj-classlib`.

### Without a provider

The engine reaches BD-J only through a `BdjProvider` passed to its worker. `createEngineWorker` starts the package's own worker, which passes none. A BD-J disc then opens to the playlist list: `snapshot.usesBdj` is true, `snapshot.bdjSupported` is false, `snapshot.bdjMissing` names `BD-J runtime` (`BDJ_RUNTIME`), and a notice with code `bdj` tells the viewer to choose a playlist (`bdjUnsupportedMessage`). Playlists play as they do on any disc; the disc's menus are missing.

### Seikō's BD-J

A `BdjProvider` (`packages/engine/src/bdj-provider.ts`) is a set of factories: the BD-J worker, the class library, the host that drives the player, the session, the graphics plane, the status block and the input helpers. The engine calls them from its worker and never imports BD-J code. `@seikou/bdj` builds one with `seikouBdjProvider`, as Seikō's app does.

Install both packages beside the engine's:

```sh
npm install --install-links file:../seikou/packages/bdj file:../seikou/packages/bdj-classlib
```

`@seikou/bdj` holds the JVM, the BD-J runtime, the provider, and the BD-J worker. `@seikou/bdj-classlib` holds the Java class library (`rt-bdj.jar`, `libbluray-j2se.jar`, `libbluray-awt-j2se.jar`) and its TypeScript intrinsics. The BD-J worker's entry inside `@seikou/bdj` imports the intrinsics, FreeType (which `@seikou/engine` carries, as `freetype.wasm`) and the fallback font itself, so the host only loads the jars, whose URLs `CLASS_LIBRARY_URLS` gives. The two packages are under different licences (section 7): `@seikou/bdj-classlib` is GPLv2 with the Classpath Exception, with libbluray's jars under LGPL-2.1-or-later and a few classes under Apache-2.0, ICU's licence and SAX's public-domain notice.

Then write an engine worker entry like Seikō's `src/engine-worker.ts`. It calls `startEngineWorker` from `@seikou/engine/worker-main` with the package's assets and the provider:

```ts
import audioWasmUrl from '@seikou/engine/audio.wasm?url';
import videoWasmUrl from '@seikou/engine/video.wasm?url';
import mpeg2BenchUrl from '@seikou/engine/bench/mpeg2-1080i.m2v?url';
import vc1BenchUrl from '@seikou/engine/bench/vc1-1080i.vc1?url';
import defaultFontUrl from '@seikou/ass/default-font.ttf?url';
import { ASSET_FETCH_TIMEOUT_MS, startEngineWorker } from '@seikou/engine/worker-main';
import { bdjMissing, seikouBdjProvider } from '@seikou/bdj';
import { CLASS_LIBRARY_URLS } from '@seikou/bdj-classlib';

const g = self as unknown as Record<string, unknown>;
const fetchBytes = async (url: string): Promise<Uint8Array> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

startEngineWorker({
  audioWasmUrl,
  defaultFontUrl,
  videoWasmUrl,
  videoBenchUrls: { mpeg2: mpeg2BenchUrl, vc1: vc1BenchUrl },
  bdj: seikouBdjProvider({
    missing: bdjMissing(
      { SharedArrayBuffer: g.SharedArrayBuffer, crossOriginIsolated: g.crossOriginIsolated, Atomics: g.Atomics, Worker: g.Worker, WebAssembly: g.WebAssembly, OffscreenCanvas: g.OffscreenCanvas },
      { inWorker: true },
    ),
    loadClassLibrary: async () => {
      const urls = CLASS_LIBRARY_URLS;
      const [rt, libbluray, libblurayAwt] = await Promise.all([fetchBytes(urls.rt), fetchBytes(urls.libbluray), fetchBytes(urls.libblurayAwt)]);
      return { rt, libbluray, libblurayAwt };
    },
    decodeImage: (bytes) => createImageBitmap(new Blob([new Uint8Array(bytes)])),
  }),
});
```

`videoWasmUrl` is the decoder for MPEG-1, MPEG-2 and VC-1 video, which the browsers don't decode; without it those discs play without a picture. `videoBenchUrls` are the two short clips the decode speed probe (`probeVideoDecoder`) times; without them it answers null. All three are fetched only when needed: the decoder when such a playlist starts, the clips when the probe runs. `missing` is what this browser lacks to run BD-J, seen from the engine worker; when it is not empty, BD-J discs open to the playlist list with a notice naming it. `loadClassLibrary` fetches the three jars, which Vite serves as assets at `CLASS_LIBRARY_URLS` (`rt-bdj.jar` is about 4 MB). `decodeImage` decodes the background stills BD-J menus show under the video; without it they are not drawn. FreeType and the fallback font are not options: the BD-J worker's entry (`bdj-worker-entry.ts` in `@seikou/bdj`) imports their URLs itself, and the BD-J worker fetches each the first time a menu draws text.

Start the controller with that worker as its factory:

```ts
const controller = createController({
  worker: () => new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module', name: 'engine' }),
  profile: 'desktop',
});
```

Keep the `new Worker(new URL(...), { type: 'module' })` literal as it is: Vite recognises that form and bundles the worker. The provider starts the BD-J worker the same way from the engine worker, so BD-J needs a browser that can start a worker from a worker. What a BD-J disc saves is kept in the browser's IndexedDB, which belongs to the page's origin; a disc opened from Seikō's NAS server keeps it in the viewer's store on the server instead, with a copy in IndexedDB.

`@seikou/bdj` reaches into the other packages through internal subpaths (`@seikou/engine/bdj-types`, `@seikou/bdmv/bdjo-parser` and others), so install all of them from the same checkout.

## 7. Licences

Each piece carries its own licence. The files named here are the record; this section only lists them.

| Piece | Licence | Where it is stated |
| --- | --- | --- |
| Seikō's own code, in the app and in every package but `@seikou/bdj-classlib` | LGPL-3.0-or-later | `LICENSE` and `COPYING` (the GNU GPL it supplements), at the root and in each package |
| Files ported from or derived from libbluray, libudfread and FFmpeg | LGPL-2.1-or-later, as their upstreams released them | Each file's header, the "Derived files" lists in `packages/*/NOTICE` and `packages/bdj/NOTICE`, and `LICENSES/LGPL-2.1.txt` in each package that holds such files |
| Files ported from libass (`@seikou/ass`) | LGPL-2.1-or-later AND ISC | Each file's header and `packages/ass/NOTICE` |
| DejaVu Sans (`packages/ass/src/default-font.ttf`) | The DejaVu fonts licence | `packages/ass/src/LICENSE-DejaVu.txt` |
| `audio.wasm` (FFmpeg's AC-3, E-AC-3, DTS, TrueHD and MPEG Layer II decoders with `shim.c`) | LGPL-2.1-or-later | `packages/engine/wasm/audio/NOTICE` |
| `video.wasm` (FFmpeg's MPEG-1, MPEG-2 and VC-1 decoders and parsers with `shim.c`) | LGPL-2.1-or-later | `packages/engine/wasm/video/NOTICE` |
| `freetype.wasm` (FreeType 2.13.2 with `shim.c`) | FreeType: the FreeType License (FTL); `shim.c`: LGPL-2.1-or-later | `packages/engine/wasm/freetype/NOTICE` and `packages/engine/wasm/freetype/FTL.TXT` |
| `@seikou/bdj-classlib` as a whole | `GPL-2.0-only WITH Classpath-exception-2.0 AND LGPL-2.1-or-later AND Apache-2.0 AND ICU AND SAX-PD` (its `package.json`) | `packages/bdj-classlib/README.md` and the files below |
| `packages/bdj-classlib/rt-bdj.jar` (OpenJDK 8 classes) | GPLv2 with the Classpath Exception | `packages/bdj-classlib/LICENSE`, `ASSEMBLY_EXCEPTION` and `NOTICE` |
| The Apache Xerces classes in `rt-bdj.jar` (`com/sun/org/apache/xerces/internal/**`, `com/sun/xml/internal/stream/Entity*`) | Apache-2.0 | `packages/bdj-classlib/THIRD_PARTY_APACHE` |
| The SAX classes in `rt-bdj.jar` (`org/xml/sax/**`) | GPLv2 with the Classpath Exception, plus the SAX project's public-domain notice | `packages/bdj-classlib/SAX_NOTICE` |
| `sun/text/normalizer/**` in `rt-bdj.jar`, derived from ICU4J | GPLv2 with the Classpath Exception, with ICU's notice | `packages/bdj-classlib/THIRD_PARTY_ICU` |
| `libbluray-j2se.jar` and `libbluray-awt-j2se.jar` | LGPL-2.1-or-later | `packages/bdj-classlib/NOTICE` and `packages/bdj-classlib/LICENSES/LGPL-2.1.txt` |
| `packages/bdj-classlib/intrinsics/` (TypeScript derived from OpenJDK) and `src/index.ts` | GPLv2 with the Classpath Exception | `packages/bdj-classlib/intrinsics/NOTICE` |
| Other attributions of `@seikou/bdj` (DoppioJVM, fdlibm) | As each notice states | `packages/bdj/NOTICE` |

## 8. The parsers on their own

The parsers take bytes and need no player, so they run in Node, a page or a worker.

### `@seikou/bdmv` on a folder

```ts
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseClpi, parseIndex, parseMpls } from '@seikou/bdmv';

const disc = process.argv[2]!; // a folder that holds BDMV/
const bytes = async (path: string) => new Uint8Array(await readFile(join(disc, path)));

const index = parseIndex(await bytes('BDMV/index.bdmv'));
console.log('first play runs', index.firstPlay.kind, 'and the disc has', index.titles.length, 'titles');

const playlist = parseMpls(await bytes('BDMV/PLAYLIST/00000.mpls'));
for (const item of playlist.playItems) {
  const clip = parseClpi(await bytes(`BDMV/CLIPINF/${item.clipId}.clpi`));
  const seconds = (item.outTime - item.inTime) / 45_000; // play item times are on a 45 kHz clock
  console.log(item.clipId, seconds.toFixed(1), 's,', clip.programs[0]?.streams.length, 'streams,', clip.epMaps[0]?.entries.length, 'entry points');
}
```

Each parser throws a `ParseError` for a file it cannot read. `parseMovieObjects`, `parseBdjo`, `parseSoundBdmv` and `parseBdid` read the other metadata files. For the streams, `M2tsReader` demuxes a clip's source packets into PES packets, and `avcCodecString` and `hevcCodecString` name the WebCodecs codec of a video stream from its parameter sets.

An ISO image is read with `readUdf(read)`, where `read(offset, length)` returns that range of the image. It resolves with every regular file, each with its path (`BDMV/STREAM/00001.M2TS`), its size and the extents of the image that hold it; `udfPieces(file, start, end)` maps a byte range of a file onto the image. `UdfImage.open(read)` opens the image once and finds single files with `find(path)`.

### `@seikou/matroska` with a `RangeReader`

```ts
import { open } from 'node:fs/promises';
import { openMatroska, type RangeReader } from '@seikou/matroska';

const path = process.argv[2]!;
const handle = await open(path);
const reader: RangeReader = {
  name: path,
  size: (await handle.stat()).size,
  async read(offset, length) {
    const buffer = new Uint8Array(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  },
};

const mkv = await openMatroska(reader);
console.log(mkv.durationMs, 'ms,', mkv.tracks.map((t) => t.codecId), mkv.chapters.map((c) => c.name), mkv.tags);
await handle.close();
```

A `RangeReader` returns fewer bytes than asked only at the end of the data. In a page or a worker, `blobRangeReader(file)` makes one from a `Blob` or `File`. `mkv.blocksFrom(timeMs)` iterates the blocks from a time on, `mkv.frameTimes(track)` lists a track's frame times and key frames without reading the frames, and `writeMatroska` writes a file through an `MkvSink`; `packages/matroska/README.md` shows both.
