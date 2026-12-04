# Contributing

`CLAUDE.md` at the repository root is the full developer reference: the architecture, every command, the constraints (licensing, supported browsers, test fixtures) and the specs under `docs/superpowers/specs/`. Read it first. This page keeps the everyday commands and notes.

Seikō's own code is licensed LGPL-3.0-or-later (see the top-level `LICENSE` and `COPYING`). Files ported from libbluray, libudfread, FFmpeg and libass keep LGPL-2.1-or-later (the libass ports `AND ISC`), as their headers say; that text is `LICENSES/LGPL-2.1.txt`. Some directories have their own licences: see the License section of the README. `npm run licence-check` checks the headers against the NOTICE files and every `package.json`.

## Where code lives

The app is in `src/`: the React UI in `src/ui/` and the engine worker's entry in `src/engine-worker.ts`, which hands BD-J to the engine. The code that is not specific to the app lives in fifteen npm workspace packages under `packages/`, imported as `@seikou/<name>`: `bdmv` (the disc format's parsers and the M2TS demuxer), `dvd` (the DVD-Video format: IFO parsers, program stream reader, virtual machine and subpictures), `hddvd` (the HD DVD format: the playlist parser), `vcd` (the Video CD formats: the cue sheet of a disc image), `sacd` (the Super Audio CD format: the tables of a disc image), `pg` (PG subtitles), `ass` (the ASS renderer), `engine` (the player engine and its page-side controller), `bdj` (BD-J: the JVM and the provider that gives it to the engine), `bdj-classlib` (the Java class library BD-J boots, under its own licences), `nas` (the NAS wire contract), `titles` (naming the library and looking up metadata), `fansubs` (finding and timing fansub subtitles) and `matroska` (Matroska and WebM reading and writing). Each has a one-paragraph README and its own NOTICE. The NAS server is in `server/` and the pairing Worker in `rendezvous/`. The commands below cover the packages along with the app; `npm run package-smoke` installs the packages into a temporary project, as a project outside this repo would, typechecks every barrel with a strict `tsc`, and builds a page with them.

## Run and build

- `npm run dev`: dev server (cross-origin isolated).
- `npm run devsite:install`: installs the developer site's own tools (`tools/devsite/`); run it once before the first build.
- `npm run build`: typecheck, then production build.
- `npm run typecheck`: `tsc -b`.

## Tests

- `npm test`: unit tests. It fails with `stale model` after changes under `packages/*/src`, `README.md` or `examples` until `npm run devsite:model` runs.
- `npm run test:e2e`: Playwright. The `chromium` and `mobile-chromium` projects require Google Chrome, and all projects need a working audio output. `--project=firefox|webkit|mobile-chromium` runs the others.
- The A/V sync checks allow 20 ms mean and 50 ms max offset. `SYNC_TOLERANCE_SCALE=2` doubles both on slower machines.
- Put your own decrypted discs under `fixtures/local/<name>/BDMV/...` to enable `tests/local`. `LOCAL_DISCS=1 npx playwright test local-discs` also plays each one in Chrome, seeks around it, switches audio tracks and checks every PG subtitle track. It decodes the PG streams in Node first to know where subtitles are due, and caches that in `fixtures/local/.pgscan-<name>.json`.
- Nightly sync test:

      npx tsx scripts/make-fixture-disc.ts fixtures/local/long-disc --seconds-per-clip 300
      NIGHTLY=1 npx playwright test -g "ten minutes"

## Fixtures and generated files

- `npm run fixture:synthetic` regenerates `fixtures/synthetic/`. It needs `ffmpeg` on PATH with libx264 (the video fixtures), its mpeg2video encoder (`disc-mpeg2-menu`) and its ac3, eac3, dca and truehd encoders (the audio fixtures and `disc3`), and Docker for `disc1.iso`. Their bytes depend on the host ffmpeg version (currently 9.0.2). `fixtures/synthetic/disc3` is the four-codec audio disc (LPCM, AC-3 5.1, TrueHD with an AC-3 core, DTS).
- `npm run wasm:build` rebuilds `packages/engine/wasm/audio/audio.wasm` (FFmpeg n9.0.2 AC-3, E-AC-3, DTS, TrueHD and MPEG Layer II decoders with the upstream commits in `packages/engine/wasm/audio/patches/`, plus `shim.c`), `packages/engine/wasm/video/video.wasm` (FFmpeg n9.0.2 MPEG-1, MPEG-2 and VC-1 decoders plus `shim.c`) and `packages/engine/wasm/freetype/freetype.wasm` (FreeType 2.13.2 with Ubuntu's patches, for BD-J text) in Docker (`wasm:build:audio` / `wasm:build:video` / `wasm:build:freetype` build one). It needs Docker. The builds are reproducible, and `.github/workflows/wasm.yml` checks that the committed `.wasm` files match. `npm run bdj-trace:freetype-golden` regenerates `tests/bdj/fonts/freetype-golden.json` from the BD-J harness image's system FreeType.
- `scripts/fetch-libbluray.sh` clones libbluray at the commit the engine is ported from into `.cache/libbluray` (gitignored), the reference for every ported function.
- The libbluray trace harness (`tools/vm-trace/`, Docker): `npm run vm-trace:build` builds patched libbluray and the harness, `npm run vm-trace:golden` regenerates `tests/vm-trace/golden/` from it (never edit those by hand), and `npm run vm-trace -- <disc> <script> [--dump-pages]` runs libbluray and our replay live and prints the first divergence. `npm test` replays the golden traces without Docker.

## CI

`.github/workflows/ci.yml` runs on pushes to `main` and `release/**` and on pull requests: typecheck and unit tests, then the Playwright suite on `ubuntu-latest`, one runner per browser project (`chromium`, `firefox`, `webkit`, `mobile-chromium`). `scripts/ci-audio.sh` gives the runner a PulseAudio null sink, because the sync tests need a running audio output. CI uses `SYNC_TOLERANCE_SCALE=1.5`; local runs keep the default bounds.

To try the Linux setup locally in Docker, install Chrome from `dl.google.com/linux/direct/google-chrome-stable_current_<arch>.deb`. Google ships arm64 builds, but `npx playwright install chrome` (Playwright 1.64) still refuses to run on Linux arm64.

## Releases and channels

- A change people will notice adds its line under `## Unreleased` in `CHANGELOG.md`, in the same commit, in the right group (**Added**, **Changed**, **Fixed**, **Removed**, **For self-hosters**), written for people who use Seikō. Refactors, tests and CI get none.
- Every push to `main` that passes CI reaches the beta channel: `https://beta.bluray.pages.dev` and the server image's `beta` tag.
- The server image's ffmpeg layer comes from CI's layer cache (`ghcr.io/brianhvo02/bluray-server:buildcache`), so it keeps its digest from one publish to the next and self-hosters' updates download only the server. It takes Debian's security updates with each release: `npm run release` sets `PACKAGES_REFRESHED` in `server/Dockerfile` to the release's day, so a release's image downloads ffmpeg again and the beta images after it reuse that layer. For an update that cannot wait, bump the date by hand, with a **For self-hosters** changelog line saying the update downloads ffmpeg again.
- The owner releases when Unreleased is big enough: `npm run release -- <x.y.z>` on a clean `main` that CI passed. It shows the notes and asks, moves them into the version's section, sets every `package.json` version, commits `release: <x.y.z>`, pushes, waits for that commit's CI run, then tags `v<x.y.z>`. The tag runs `.github/workflows/release.yml`, which deploys `bluray.pages.dev`, the stable image tags and the rendezvous Worker, and creates the GitHub Release. `--dry-run` shows what it would do. Avoid pushing to `main` while it waits: a push cancels the release commit's CI run. If that run fails or is cancelled, the release isn't lost: pull, push a fix if it needs one, and run `npm run release -- <x.y.z> --finish`, which re-runs a failed run's jobs, waits for the branch's tip to pass CI and tags it (the tip still holds the release's notes and version). On a patch, `--finish` also completes a way back to `main` that failed after tagging.
- A fix stable needs before the next release: land it on `main` first, then branch `release/<x.y>` from the last tag, cherry-pick the fix and its changelog line, push, and run `npm run release -- <x.y.z+1>` there. Only the newest release line gets patches; the command brings the patch's section and version back to `main` afterwards.

## Deployment

The player needs `SharedArrayBuffer` (audio ring buffer), which browsers only expose to cross-origin isolated pages. A static deploy of `dist/` must therefore send these response headers on every file:

    Cross-Origin-Opener-Policy: same-origin
    Cross-Origin-Embedder-Policy: require-corp

`public/_headers` (copied into `dist/` by `npm run build`) does this on Netlify and Cloudflare Pages:

    /*
      Cross-Origin-Opener-Policy: same-origin
      Cross-Origin-Embedder-Policy: require-corp

Hosts must serve `.wasm` as `application/wasm`. Other hosts need the equivalent in their own configuration. Without the headers the app shows an error and cannot play.

To run the NAS server, see [Self-hosting](self-hosting.md).
