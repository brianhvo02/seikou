# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

青光 (Seikou, "blue light", a pun on Blu-ray; the repo was `bluray-web` before 2026-10-27) is a client-side Blu-ray (BDMV), DVD-Video, HD DVD and Video CD player for desktop and mobile browsers (Safari, Chrome, Firefox; touch, installable, offline): a TypeScript port of libbluray (not WASM), its own M2TS demuxer, and WebCodecs decoding. Nothing is uploaded. Beside the player live a NAS disc server (`server/`), a rendezvous Worker (`rendezvous/`) and an AV1 encoder app (`encoder/`).

Every feature has a design spec in `docs/superpowers/specs/` (the encoder's in `encoder/docs/superpowers/specs/`); this file says where things are, the spec says how they work and why. Read the spec, and `docs/known-issues.md` (decisions left open on purpose, resolved items), before changing a feature. `docs/roadmap.md` is what comes next. All of these are built:

| Feature | Spec (`docs/superpowers/specs/…`) |
|---|---|
| Parsers, demux, H.264/HEVC, clock, seek, chapters, UI | `2026-10-12-bluray-web-player-design.md` |
| Audio: LPCM, AC-3/E-AC-3, DTS, TrueHD and DTS-HD whole (cores on phones), track switching, stereo/5.1/7.1 | `2026-10-13-m2-audio-coverage-design.md`, `2026-11-24-lossless-audio-design.md` |
| HDMV menus (VM, IG, UO masks, input, menu sounds) | `2026-10-14-m3-hdmv-menus-design.md` |
| PGS (forced too) and SRT | `2026-10-15-m4a-pgs-srt-design.md` |
| ASS renderer, fonts, episode subtitle sets | `2026-10-15-m4b-ass-renderer-design.md`, `2026-11-24-ass-fidelity-design.md` |
| TextST, PG on sub-paths | `2026-11-24-textst-design.md` |
| Video shaders (mpv user shaders, Anime4K, WebGL2) | `2026-10-15-video-shaders-design.md` |
| BD-J: JVM, playback, menus, library coverage | `2026-10-15-m5b-bdj-jvm-core-design.md`, `2026-10-16-m5c-bdj-playback-design.md`, `2026-10-17-m5d-bdj-menus-design.md`, `2026-10-18-m5e-bdj-library-coverage-design.md` |
| Cross-browser and mobile (§3), NAS remote (§4) | `2026-10-16-cross-browser-and-remote-design.md` |
| NAS server, title library | `2026-10-17-nas-server-design.md`, `2026-10-17-nas-library-titles-design.md` |
| People, invites, BD-J saved data on the NAS, WebRTC route | `2026-10-18-webrtc-people-design.md`, `2026-11-19-signalling-hardening-design.md` |
| Quality levels (GPU re-encode) | `2026-10-19-lower-quality-design.md` |
| Play links, resume, subtitle store | `2026-10-20-permalinks-resume-design.md` |
| Music shelf | `2026-10-22-music-shelf-design.md` |
| Self-hosting | `2026-10-22-self-hosting-design.md` |
| Fansubs | `2026-10-23-fansubs-design.md` |
| Light/dark mode | `2026-10-27-light-dark-mode-design.md` |
| Packages, developer site | `2026-11-07-packages-design.md`, `2026-11-07-developer-site-design.md`, `2026-11-10-developer-site-look.md` |
| Encodes library | `2026-11-08-encodes-library-design.md` |
| HDR element path, HDR labels, HDR overlays, HDR to SDR on the canvas | `2026-11-15-hdr-video-element-design.md`, `2026-11-16-hdr-labels-design.md`, `2026-11-24-hdr-overlays-design.md`, `2026-12-03-hdr-to-sdr-design.md` |
| Disc preferences | `2026-11-16-disc-preferences-design.md` |
| MPEG-1/2 and VC-1 (WASM FFmpeg) | `2026-11-17-mpeg2-vc1-decoder-design.md` |
| Deinterlacing | `2026-11-17-deinterlacing-design.md` |
| MKV subtitles (release uploads, viewer picks) | `2026-11-24-mkv-subtitles-design.md` |
| Picture in Picture, video fullscreen | `2026-11-24-iphone-fullscreen-pip-design.md` |
| Season parts, spin-offs, series joins and re-filing, editions, volume labels | `2026-11-30-season-parts-design.md`, `2026-11-29-spin-off-titles-design.md`, `2026-11-30-series-joins-and-refiling-design.md`, `2026-11-30-editions-design.md`, `2026-12-02-volume-labels-design.md` |
| DVD-Video (own VM, never libdvdread/libdvdnav) | `2026-12-01-dvd-video-design.md` |
| Capability registers (what a disc is told the player can do) | `2026-12-03-honest-capabilities-design.md` |
| Stream selection (the audio and subtitle streams a playlist starts with) | `2026-12-03-stream-selection-design.md` |
| The navigation timer, Still Off, masks under BD-J, `random_access_flag` | `2026-12-03-nav-timer-still-off-masks-design.md` |
| Menu timing (selection and composition timeouts, the activated state, compositions at their PTS) | `2026-12-03-menu-timing-design.md` |
| Menus across updates (repeated display sets, invalid moves, SD planes) | `2026-12-03-menu-updates-design.md` |
| Fast forward, fast reverse and frame step | `2026-12-04-trick-play-design.md` |
| BD-J keys (press and release, colour keys), rates and a stop | `2026-12-04-bdj-keys-rate-stop-design.md` |
| BD-J presentation (the video's place, media-time events, `HSound`, JPEG images) | `2026-12-04-bdj-presentation-design.md` |
| Playback keys for BD-J titles (the key interest table) | `2026-12-03-bdj-playback-keys-design.md` |
| BD-J shutdown (`destroyXlet` before the save) | `2026-12-03-bdj-shutdown-design.md` |
| Blu-ray multi-angle | `2026-12-03-multi-angle-design.md` |
| Night mode | `2026-12-03-night-mode-design.md` |
| Secondary video and audio (picture-in-picture) | `2026-12-03-secondary-video-design.md` |
| HD DVD, first stage (the titles play; no HDi menus) | `2026-12-03-hd-dvd-design.md` |
| Video CD and Super Video CD, first stage (the tracks play; no playback control) | `2026-12-03-vcd-svcd-design.md` |
| Directional navigation (arrow keys and a remote on every page, on-screen back and forward) | `2026-12-10-directional-navigation-design.md` |
| Video attributes per play item (a playlist opens again where its video changes) | `2026-12-11-video-per-play-item-design.md` |
| Sub-path streams placed by their SubPlayItem (sync times, clip entries) | `2026-12-11-sub-path-places-design.md` |
| Audio on a synchronous sub-path (a second reader) | `2026-12-11-sub-path-audio-design.md` |
| A disc listed under more than one movie (films on a disc) | `2026-12-11-films-on-a-disc-design.md` |
| Episodes inside a play-all (a season of discs with no playlist per episode) | `2026-12-11-play-all-episodes-design.md` |
| Filing patterns (matcher rules measured against a library filed by hand) | `2026-12-12-filing-patterns-design.md` |

Documentation: `docs/integrating.md` is for people embedding the packages (not a help page). The player documentation (`getting-started.md`, `playing-discs.md`, `nas.md`, `troubleshooting.md`, `self-hosting.md`) is served at `/help` (`src/ui/help/`; `vite/markdown.ts` builds `virtual:help-pages` from `docs/*.md` and rewrites links with `helpHref`; help navigation goes through `NasHistory.pushPath`); `contributing.md` stays on GitHub. Change a page's statements when the behaviour they describe changes. The developer reference is the static site at `/developers/<package>/<export>`.

## Commands

### Build and unit tests

- `npm run dev`: Vite dev server with COOP/COEP. `npm run typecheck` (`tsc -b`); `npm run build` (typecheck, then `vite build`).
- `npm test`: Vitest (`src/**/*.test.ts` and `tests/local/**`). One file: `npx vitest run <path>`; by name: `-t "<name>"`. Component tests use jsdom with `// @vitest-environment jsdom` at the top of the file.
- `npm test` fails with `stale model` after any change under `packages/*/src`, `packages/*/README.md` or `packages/*/examples`: run `npm run devsite:model` first (`devsite:install` once; `tools/devsite/` has its own lockfile on TypeScript 5.9, because the repo is on TypeScript 7).
- `npx vitest run tests/documentation.test.ts`: the documentation standard over `packages/*/src`, `src/`, `server/src`, `rendezvous/src`, `encoder/src`, `encoder/web/src`: every export has a doc comment, no comment names planning history (ruling, task or milestone numbers) or the old name, no stacked doc blocks, and `docs/integrating.md`'s example equals `docs/integrating/minimal-player.ts` byte for byte. `npx tsx scripts/doc-check.ts check [file…]` lists the findings; `… unchanged <base> [file…]` lists files whose code (not comments) changed since `<base>`.
- `npx vitest run tests/examples.test.ts`: every public function has an example, examples import only package roots, Node examples run. `tests/public-api.test.ts` keeps each barrel equal to its `public-api.txt`.
- `npm run licence-check` (CI runs it) and `npm run package-smoke` (installs the packages as `file:` deps in a temp project).

### End-to-end (Playwright)

- `npm run test:e2e` runs against a production build on port 4173 (`npm run build && npm run preview`). Playwright reuses a preview already on :4173, so stop a stale one after changing source; `E2E_PORT=<port>` moves it. Ports 4191/4192 and UDP 47990 (the NAS stand-in) are fixed and shared across checkouts: run one checkout's NAS E2E at a time.
- Projects: `chromium`, `firefox`, `webkit`, `mobile-chromium` (runs `tests/e2e/mobile-*.spec.ts`; `bdj-menu.spec.ts` runs on every project). `chromium` and `mobile-chromium` need installed Google Chrome (`channel: 'chrome'`) and a working audio output, because the A/V sync tests measure the real AudioWorklet clock. One test: `npx playwright test playback -g "<title>"`; one project: `--project=webkit` (install with `npx playwright install firefox webkit`).
- Pick a disc folder with `setFolder` (`tests/e2e/support.ts`), never `setInputFiles(folder)` or `FileChooser.setFiles(folder)`: in Playwright 1.64 those can miss the event in Firefox and hang. `skipWithoutH264` skips H.264 playback where the browser can't decode it and real-time tests in WebKit on Linux.
- Run specs whose name is a common word by full path, because a pattern also matches the worktree path: `npx playwright test tests/e2e/nas.spec.ts`, `tests/e2e/encodes.spec.ts`, `tests/e2e/textst.spec.ts`.
- Tolerances: `SYNC_TOLERANCE_SCALE=2` widens the 20 ms mean / 50 ms max A/V bounds (CI 1.5); `ASS_BUDGET_SCALE=8` widens the animated-ASS over-budget share (CI 8). Keep local runs at the defaults.
- Optional suites: `npx playwright test shaders.spec` (`SHADERS_GPU=1` adds Anime4K and sync); `LOCAL_DISCS=1 npx playwright test local-discs` and `local-bdj-menus` (the developer's discs in `fixtures/local/`); nightly drift: `npx tsx scripts/make-fixture-disc.ts fixtures/local/long-disc --seconds-per-clip 300`, then `NIGHTLY=1 npx playwright test -g "ten minutes"`.
- NAS E2E (`tests/e2e/nas.spec.ts`): `tests/e2e/nas-server.ts` starts the Worker stand-in (4191, with `signalling-standin.ts`), the NAS server (4192) over a temp copy of `fixtures/synthetic`, and the WebRTC route (UDP 47990), with made-up AniList/TMDB answers in `tests/e2e/fixtures/nas-metadata.json` and music in `nas-music.json`. The stand-in runs `LEVELS_BACKEND=x264` and `LEVELS_GPU_SCALE=8`; desktop projects set a 1920×1080 `screen` because the auto level rule treats a screen under 600 px on its short side as a phone. A test that needs Original picks it in the level list.
- Encodes E2E (`tests/e2e/encodes.spec.ts`) uses the same stand-in over `fixtures/encodes`; the upload tests (Chrome only) hold the `encodes-library` lock and write only under `test-results/`. Playing tests skip without WebCodecs AV1.
- DVD E2E: `tests/e2e/dvd.spec.ts` on `fixtures/synthetic/disc-dvd`. HD DVD E2E: `tests/e2e/hddvd.spec.ts` on `fixtures/synthetic/disc-hddvd` (`scripts/make-hddvd-disc.ts`, muxed by `tests/helpers/ps-muxer.ts`; needs only ffmpeg). Video CD E2E: `tests/e2e/vcd.spec.ts` on `fixtures/synthetic/disc-vcd` and `disc-svcd` (`scripts/make-vcd-disc.ts`, muxed by `tests/helpers/mpeg1-muxer.ts`; needs only ffmpeg). Developer site: `tests/e2e/developers.spec.ts` (every project) and `examples.spec.ts` (Chromium, runs every `*.browser.ts` example).

### Fixtures

- `npm run fixture:synthetic` regenerates `fixtures/synthetic/` from `scripts/` (built on `tests/helpers/`); rerun after changing the builders or muxer and commit the output. Tools it needs: `ffmpeg` with libx264, libx265, mpeg2video and ac3; the standalone `x264` CLI (soft pulldown); `dvdauthor` and `spumux` 0.7.2 (disc-dvd); Docker (`disc1.iso`, `scripts/make-iso-fixture.sh`). Each disc's script is `scripts/make-<name>-disc.ts`; what each disc holds is in its script header and README.
- `npm run fixture:encodes` rebuilds `fixtures/encodes/` (README there; needs VapourSynth with BestSource, SvtAv1EncApp, opusenc).
- `npx tsx scripts/make-mpeg2-es.ts` regenerates the video decoder's test streams in `packages/engine/src/decode/fixtures/`.
- `npx tsx scripts/make-icons.ts` renders `public/favicon.svg` to `public/icons/` (commit the output).
- `npm run discdb:index` rebuilds `server/data/discdb-index.json` from TheDiscDb/data (MIT; clone in `.cache/thediscdb`, treated as untrusted).

### WASM and golden harnesses (Docker)

Golden files are never edited by hand; CI regenerates each and fails on any diff. A divergence from libbluray or libass is a porting bug to fix in the port.

- `npm run wasm:build` (or `wasm:build:audio|video|freetype`): the three committed WASM modules (`packages/engine/wasm/{audio,video,freetype}/`), pinned emsdk. CI `wasm.yml`.
- `npm run vm-trace:build` / `vm-trace:golden` / `vm-trace -- <disc> <script.keys> [--dump-pages]`: libbluray HDMV VM, navigator and TextST goldens (`tools/vm-trace/`, `tests/vm-trace/`). `npx tsx scripts/make-textst-goldens.ts` writes `tests/textst/golden/additions.json` (only after a deliberate change).
- `npm run test:ass`: ASS renderer against libass goldens for every `fixtures/ass/<name>/` (`ASS_PIXEL_LOG=1` prints per-frame deltas; an optional `pixels.json` `{"over2": n}` tightens a fixture). `npm run ass-trace:build` / `ass-trace:golden` / `ass-trace -- <file.ass> <fonts dir> <times file>` (`tools/ass-trace/`, libass 0.17.5). `ASS_LOCAL=1 npx playwright test -c playwright.ass.config.ts local` runs the developer's scripts against live libass.
- `npm run bdj-trace:build` / `bdj-trace:golden` / `bdj-trace -- <disc> [--until <call>[#n]] [--keys <script>]` (`tools/bdj-trace/`, `tests/bdj/`; `tests/bdj/replay-player.ts` replays through the real `Player`). `bdj-trace:golden` also writes `tests/bdj/golden/local/` from local BD-J discs when present. `bdj-trace:freetype-golden` and `bdj-trace:text-golden` regenerate the font goldens (no CI job does). The harness runs with `--network none`.
- `BDJ_GC_STRESS=1 npx vitest run packages/bdj tests/bdj`: every BD-J suite with a collection at every slice boundary, freed memory poisoned and every object access and stored reference checked. Run it after any change to natives, the runtime or the scheduler (about three minutes; add `--testTimeout=120000`). `sh tools/bdj-bench/run-jsc.sh [rounds [micro|each|count]]` (JavaScriptCore, JIT off; `JIT=1` leaves it on) and `npx tsx tools/bdj-bench/interp-bench.ts` time the interpreter; `node --expose-gc --import tsx tests/bdj/heap-census.ts <disc>` counts a disc's heap.
- `npm run bdj-classlib:build` / `bdj-classlib:collect`: the committed class library in `packages/bdj-classlib/`.
- `npm run bdj-library:sync` / `bdj-library:check`: the BD-J library check over the NAS's discs (`tools/bdj-library/README.md`). Copies go to `$BDJ_LIBRARY_DIR` (default `~/.cache/bluray-web/bdj-library`, outside the repo; disc names are private, its `map.tsv` never enters the repo). A full run takes about 80 minutes: run it under `caffeinate -i`.

### NAS server, Worker and dev tools

- `npm run server:build` bundles `server/` into `server/dist/server.mjs`; `npm run server:dev` serves `fixtures/synthetic` as root `syn` on port 4192 (data in `.cache/server-data`; `LEVELS_BACKEND=x264` for levels).
- `npm run server:deploy` (`server/deploy/deploy.sh`) is the owner's deploy: builds linux/amd64, ships over ssh, restarts, adds the `/bluray/*` Caddy route. Host and Caddy site come from `BLURAY_NAS_HOST`/`BLURAY_CADDY_SITE` (env or gitignored `.env.local`); it never writes the NAS's `.env` or `compose.override.yaml`, and refuses while that `.env` has no `PUBLIC_BASE`. `--owner-code [--person <name>]` prints a pairing code; `--nas-id` prints the rendezvous id (for the Worker's `NAS_IDS`/`TURN_NAS_IDS`). Self-hosters use `ghcr.io/brianhvo02/bluray-server` with `server/deploy/compose.yaml` (`docs/self-hosting.md`).
- `npx tsx scripts/verify-level.ts --base <API base> --code <owner code> --level <level> (--disc <id>… | --pick h264|mpeg2|vc1|uhd) [--audio n] [--parallel n] [--max-mb n]` checks a quality level against a running NAS (EP entries on IDRs, clean decode, sizes, throughput) and removes its person after. It prints ids and codecs, never names.
- `npm run disc-server -- --root <dir> […] [--cert --key] [--port 8443]` (`tools/disc-server/README.md`): serves disc folders and `dist/` (build first) with the NAS disc API; loopback/LAN only, a new token per run.
- `tools/devices/` (README there): WebDriver device automation (`run.ts`, `probe.ts`, `gate.ts` the BD-J device gate, `live-check.ts` against the live NAS). Targets `sim:<name>`, `ios:<udid>`, `safari`, `chrome` (`--touch`), `firefox`.
- `probe.html` (`src/probe/`): device go/no-go page (codecs, decode rates, isolation, WebGL, fullscreen and more); excluded from the service worker. `tools/tizen/make-wgt.sh` wraps a page as a Samsung TV app (`tools/tizen/README.md`).
- Preview deploys: `gh workflow run preview.yml --ref <branch>`.
- `npm run release -- <x.y.z> [--dry-run] [--finish] [--yes]` cuts a release (`scripts/release.ts`, `docs/contributing.md`): from a clean `main` CI passed, or `release/<x.y>` for a patch; pushes, waits for the release commit's CI, then tags `v<x.y.z>`. Only when the owner asks.

### Encoder (`encoder/`, see `encoder/README.md`)

- `npm run seikou-encode -- plan <disc> [--playlist ID]`; `… encode <disc> --playlist ID --episodes SPEC (--out DIR | --nas) [--web DIR] [--no-subtitles] [--no-pgs] [--cache DIR]`; `… encode <disc> --playlist ID --episodes SPEC --remux --release BASE [--tail TAIL] [--extras N=LABEL,…] [--second DISC [--second-playlist ID] | --no-second] (--out DIR | --nas [--replace])` (copies the disc's streams, LPCM to FLAC, with a second release's English dub and PGS lined up by picture; needs `vspipe` and `flac`); `… package <episode.mkv> --out DIR`; `… serve <disc> --playlist ID --episodes SPEC` (the subtitle helper); `… app [--root DIR]… [--port N] [--no-open]` (the encoder app); `… nas pair|status|unpair`. `<disc>` may be `nas:<disc key>`. `encode` refuses (exit 2) when the saved subtitle record doesn't match the playlist and episodes.
- Data directory: Application Support on macOS, `$XDG_DATA_HOME` elsewhere, `SEIKOU_ENCODE_DATA` overrides. One process runs a data directory's queue under `<data>/jobs.lock`. `SEIKOU_ENCODE_FIXTURE=<dir>` replays recorded SeaDex/Anime Tosho/AniList answers (tests only).
- Needs VapourSynth with BestSource, SvtAv1EncApp and opusenc (no ffmpeg); tests skip what a missing tool needs. `npx vitest run --project encoder`.
- `npm run encoder:web:build` builds the page `serve` and `app` need (`SEIKOU_ENCODE_WEB_DIR` overrides); `encoder:web:dev` hot-reloads against a running `serve` named by `SEIKOU_ENCODE_API`.
- `npx playwright test -c playwright.encoder.config.ts`: projects `helper` (port 4195), `app` (4197) and `nas` (NAS stand-in on 4198 with made-up titles from `encoder/tests/fixtures/nas-titles.json`, app on 4199). Line-up and encode steps skip without the encoding tools.

### CI

`.github/workflows/ci.yml`, Node 24, npm ≥ 11.19 (`allowScripts`). ffmpeg comes from a pinned static build (`.github/actions/setup-ffmpeg`), browsers through `.github/actions/setup-playwright`; `scripts/ci-audio.sh` sets up a PulseAudio null sink. The `changes` job (`scripts/ci-changes.sh`) runs only the jobs a change needs; change its path groups when a test starts reading files outside its group (`tools/devsite/` counts as site and E2E input). A passing push to `main` deploys the beta channel only (`https://beta.bluray.pages.dev`, image tags `beta` and `beta-<sha>`); `release/**` is tested, never deployed. A `v*` tag runs `release.yml`: `bluray.pages.dev`, the image's `latest`/`stable`/version tags and the rendezvous Worker, which deploys only there. `gh workflow run ci.yml` runs everything.

**Channels and the changelog.** A user-facing change adds its line under `## Unreleased` in `CHANGELOG.md` in the same commit (people's terms; no refactors, tests or CI). Pushing `main` reaches only the beta site, which is its own origin with its own pairing, device settings and local places; stable changes only on a release, so a fix people need now needs a release (a patch is fine). Builds know their version from `git describe` (`scripts/build-info.ts`, `SEIKOU_CHANNEL`).

## Architecture

### Packages and public API

Everything not specific to the app is in thirteen npm workspace packages under `packages/`, imported as `@seikou/<name>`: TypeScript sources, no build step, unpublished, each with a README and NOTICE.

- `bdmv`: disc format parsers (index, MPLS, CLPI, movie object, BDJO, sound, id), the UDF reader (from libudfread), the M2TS demuxer (`demux/`), H.264/HEVC parameter sets and HDR SEI (`codecs/`).
- `dvd`: IFO parsers, synthetic playlists (`dvdPlaylists`), the MPEG-PS reader with NAV packs, the DVD VM (`vm/`), the subpicture decoder (from FFmpeg). Original code otherwise, never libdvdread/libdvdnav (GPL).
- `hddvd`: the HD DVD format, written from measurements of discs (`packages/hddvd/FORMAT.md` records each structure and how it is known; `scripts/hddvd-probe.ts` measures a disc): the XML playlist, the time map, the EVO pack reader, the `8bitRLC` subtitle decoder (from FFmpeg), titles as synthetic playlists (`hddvdPlaylists`). It never runs a disc's applications.
- `vcd`: the Video CD and Super Video CD formats, written from measurements of disc images (`packages/vcd/FORMAT.md`; `scripts/vcd-probe.ts` measures one): the cue sheet, the image as tracks of raw sectors, the ISO 9660 file system of track 1, the info and entry tables, the MPEG system stream of a track, tracks as synthetic playlists (`vcdPlaylists`), and the track table a NAS sends (`table.ts`). It never copies VCDImager, libvcdinfo or libcdio (GPL).
- `pg`: PG and TextST decoders and renderers, `OverlayPlane` (from libbluray).
- `ass`: the ASS renderer (from libass 0.17.5) with the DejaVu fallback font.
- `engine`: worker, `Player`, navigation, HDMV VM, IG, decode, render, shaders, SRT, element path, deinterlacing, DVD navigation, and the page-side `PlayerController`. Entry points: `openDisc`, `createController({ worker, profile, exposeTelemetry? })`, `createEngineWorker(name)`.
- `nas`: the wire contract shared by server, app and Worker (API types, disc keys, place rules, pairing codes, CORS policy, WebRTC framing, encode ids).
- `titles`: library naming and metadata (name parsing, AniList, TMDB, Discogs, MusicBrainz, TheDiscDB, matching, catalogue, owner choices, season parts, spin-offs, joins, editions, encode catalogue, Up next).
- `fansubs`: finding, fetching and timing fansub subtitles; takes an injected `AudioDecoder`.
- `matroska`: Matroska/WebM writing and reading for any host (no `node:`, no `Buffer`).
- `bdj`: BD-J (JVM, runtime, worker, session, host, store, fonts). Root exports `seikouBdjProvider` and `bdjMissing`; the rest is `@seikou/bdj/<module>`.
- `bdj-classlib`: the Java class library jars and the OpenJDK-derived intrinsics (`@seikou/bdj-classlib/intrinsics`, imported only by bdj's worker entry). Root exports `CLASS_LIBRARY_URLS`. Separate licence (Constraints).

Packages never import React or `src/`. They leave three things to the host: BD-J is an optional `BdjProvider` (`PlayerDeps.bdj`; `src/engine-worker.ts` passes `seikouBdjProvider`), the PG renderer takes `PgRendererDeps`, and fansubs takes an `AudioDecoder` (the server's `ffmpegAudioDecoder`). The engine never imports `@seikou/bdj` or `@seikou/bdj-classlib` (`packages/engine/src/no-bdj.test.ts`).

Public API: a package's root barrel equals its `public-api.txt` (`scripts/public-api.ts`, `tests/public-api.test.ts`): what its README names, their types, what `docs/integrating.md` uses and what code outside the package imports from the root (tests don't count). Every other export is `@internal`, importable as `@seikou/<pkg>/<module>`. Every public function, constructor and method needs an example in `packages/<pkg>/examples/` (`*.ts` run in Node, `*.browser.ts` in Chrome on the built site), tied by `@example <path>[#region]` and importing only package roots. The site is built by `vite/devsite/` from the TypeDoc model; its examples page is a separate Vite build (`buildExamples`), never another entry of the player build (sharing chunks broke the help screen's Reload in WebKit; `developers.spec.ts` checks). The developer entry imports nothing from `src/ui` but the tokens stylesheet; the service worker doesn't precache `developers/**`.

### Execution contexts

Contexts communicate only through typed messages and shared buffers. `packages/engine/src/protocol.ts` (`EngineCommand`, `EngineEvent`, `Telemetry`) is the contract between UI and engine: change it first when a feature crosses the boundary.

1. **Main thread** (`src/ui/`, controller in `packages/engine/src/controller/`): React. `PlayerController` is an external store read with `useSyncExternalStore`; no state library. `reduceEvent` is a pure, unit-tested reducer from `EngineEvent` to `PlayerSnapshot`.
2. **Engine worker** (`packages/engine/src/`, framework-free; the app's entry is `src/engine-worker.ts`, calling `startEngineWorker`): `Player` owns one disc and at most one playing playlist (a `Session`). The canvas is transferred as an `OffscreenCanvas`, so presentation timing doesn't depend on React.
3. **AudioWorklet** (`controller/pcm-worklet.ts`): plays PCM from a `SharedArrayBuffer` ring (`audio/ring.ts`, 2, 6 or 8 channels) and publishes frames played. `MasterClock` derives playback time from it (wall clock when nothing is audible); video is presented against this clock.
4. **BD-J worker** (`packages/bdj/src/bdj-worker.ts`), while a BD-J title runs: shares the register file and a status block with the engine through `SharedArrayBuffer`s.
5. Decoder worker for WASM MPEG-1/2 and VC-1 (`decode/video-worker.ts`).

Testability: `Player` takes side effects through `PlayerDeps` (`emit`, `videoCodecApi`, `nowMs`, `requestFrame`, `createCompositor`, …); `PlayerController` takes a `WorkerLike` and an `AudioOutputLike`. Keep new browser APIs behind injectable interfaces like these, so unit tests can use fakes.

### Engine data flow (paths under `packages/engine/src/`)

- `disc/`: `ByteSource` (`FileSource` is a `path → Blob` map; `RemoteSource` reads NAS ranges with read-ahead, `peek` reads with none). `open-disc.ts` loads the disc and maps failures to `DiscError` codes; a `VIDEO_TS` with no `BDMV` opens as `format: 'dvd'`, an `HVDVD_TS` with neither as `format: 'hddvd'` (its titles listed with the `hddvd-menu` notice; a standard content disc is refused with `hddvd-standard`). With none of the three, a cue sheet (or a copied `MPEGAV` or `MPEG2` folder) opens as `format: 'vcd'` or `'svcd'`: its tracks listed, with the `vcd-menu` notice when the disc has playback control. A `VCD/TRACKS.JSON` beside the cue (what a NAS manifest carries) saves reading the image, once it fits the cue.
- `nav/timeline.ts`: play items onto one playlist time (33-bit PTS wrap, discontinuities); seeks go EP map → SPN → aligned byte offset.
- Picture-in-picture (`pip/`): the playlist's windows (`pipWindows`, from the type 7 sub-path and `Mpls.pipMetadata`), `SecondaryVideo` (a second decoder that keeps the stream's units and decodes only while the window is on), the luma key; PSR14 switches it and `Compositor.drawSecondaryVideo` draws it. Secondary audio (DTS Express, Dolby Digital Plus) is decoded beside the primary and added to it in `AudioWriter` before the ring, also under PSR14; a change re-reads at the current time.
- Capabilities: `disc/capabilities.ts` sets the registers a disc reads the player's abilities from (PSR15, PSR25 to PSR27, no 3D) to what the output, the display and the decoders really do, and again when they change; `disc/disc-profile.ts` keeps libbluray's answers for the comparisons.
- Stream selection: `nav/stream-procedures.ts` sets PSR1 and PSR2 as a player does (playable, language, surround) at a playlist's start and each play item, through `StreamRules`; without rules (`PlayerDeps.navigation: 'libbluray'`, every libbluray comparison) the port's language match runs. The same switch turns off PSR8 following the picture (`NavigatorDeps.liveTime`) and the navigation timer (`NavigatorDeps.navTimer`).
- Video spans: a session plays the run of play items whose video has one coding type, format and rate (`videoSpan` in `playback/stream-selection.ts`); the pipeline stops at the span's end and the player opens the playlist again at the next item (`openVideoSpan`), as it does for a seek outside the span.
- Audio on a sub-path: a stream on a synchronous out-of-mux sub-path (type 5, `onSyncSubPath`) is read by a second `M2tsReader` in `PlaybackPipeline` (`openSubAudio`, `pumpSubAudio`), handed on ahead of each main read's units.
- Angles: a multi-angle play item is read from the selected angle's clip (`angleClip`); PSR3 selects, and `PlaybackPipeline.setAngle` changes seamlessly at an angle change point or asks the player for a re-read.
- `playback/pipeline.ts`: read-ahead, backpressure, cancelling abandoned reads on seek. `dvd-pipeline.ts`, `vcd-pipeline.ts` (a track's sectors at 75 a second: a time is a sector, and a seek starts at the sequence header at or before it), `hddvd-pipeline.ts` (EVO packs through the time map; H.264 access units are timed by `H264Timer` in `@seikou/bdmv`, because an EVO stamps only one picture of each unit) and the encode pipeline (`encode/`) implement the same `SessionPipeline`.
- `decode/`: `WebCodecsVideoDecoder` (codec string from the SPS); audio goes PES → `AudioFramer` → `WasmFrameDecoder` (FFmpeg in `audio.wasm`, or LPCM) → `PcmChunk` → `AudioWriter`, which mixes to the ring's channels (`audio/channel-map.ts`). Lossless decoding falls back to the core on trouble (`LosslessDecoder`); the constrained profile decodes cores only. MPEG-1/2 and VC-1 go through `WasmVideoDecoder`; a playlist the player can't decode plays without a picture, with the `no-picture` notice.
- `render/`: `VideoPresenter` picks frames against the clock; `Compositor` draws video, PG, text, then IG or the BD-J plane.
- `deinterlace/`: cadence detection, WebGL2 field matching and bwdif-style interpolation, step-downs under load, a CPU bob where WebGL is software; `Telemetry.deinterlace`.
- `element/` and `controller/element-*.ts`: the element path. H.264/HEVC remuxed to fMP4 and played in the page's `<video>` through MSE, kept on the engine clock by `ElementSync`. Taken for HDR streams and for SDR streams WebCodecs can't configure (`choosePath` in `player.ts`); a failure falls back to the canvas with the `element-failed` notice. HDR overlays draw subtitles and menus at HDR white through WebGPU (`render/hdr-presenter.ts`, `hdr-overlay.ts`). PQ video that stays on the canvas is converted to SDR by a WebGL2 pass before shaders (`render/tone-map.ts`, `tone-mapper.ts`). Picture in Picture and video fullscreen present this element (`src/ui/video-presentation.ts`, `preferElement`).
- `nav/navigator.ts`: owns the HDMV VM (`hdmv/`), the registers and the graphics controller (`graphics/`), ported function by function from libbluray at commit `448f896` (`scripts/fetch-libbluray.sh`). `nav/dvd-navigator.ts` implements the same `DiscNavigator` for DVDs, falling back to the title picker with the `dvd-menu` notice when the menus can't run.
- Subtitles: `nav/subtitles.ts` (`PgStreamControl`, follows PSR2), `nav/textst-control.ts`, `nav/subpath-pg.ts`, `nav/sub-path.ts` (`subPathPlace`: the SubPlayItem playing, its clip entry and time), `nav/dvd-spu-control.ts`, `nav/hddvd-spu-control.ts`, `subs/` (SRT), `subs/text-set.ts` (episode subtitle sets). Seikou's TextST behaviour beyond libbluray is behind `additions` (on in the player, off in every libbluray comparison, so the port stays pixel-exact).
- `shaders/`: mpv user shader parser, planner and WebGL2 backend (`ShaderStage`). UI side in `src/ui/shader-*.ts`; Anime4K ships in `src/ui/anime4k/shaders/`, fetched on first use and cached at runtime by `src/sw.ts`.
- `memory-profile.ts`: desktop or constrained (chosen in `src/ui/memory-profile.ts`), sets cache sizes, lossless audio, preload limits and BD-J limits.

### BD-J (`packages/bdj/src/`)

A JVM in TypeScript running libbluray's Java stack: `jvm/` (class files, zip, loader, heap, interpreter, green threads, VFS, natives), `runtime.ts` (from libbluray's `bdj.c`), `session.ts`/`player-host.ts` (Java's calls driving the `Player`), `graphics-plane.ts` (shared ARGB plane), `input.ts`, `background.ts` (stills, which libbluray doesn't draw), FreeType natives (`jvm/natives/fonts.ts`, FreeType WASM from the engine), and `store/` (saved data under `/persistent/` and `/buda/`, in IndexedDB locally or per person on the NAS with a write-ahead copy). A stop runs Java's shutdown (the applications' `destroyXlet`, at most 2 s) before the saved data is written. A failed boot falls back to the title picker; a hang waits for a 20 s start-up timeout of visible, active time. `?bdjfail=1` and `?nonestedworkers=1` test the fallbacks. Specs m5b to m5e hold the rulings (R-numbers) the code refers to. `tests/bdj/conformance` compares Java programs' output with HotSpot.

Java's objects live in one block of memory for the process (`jvm/store.ts`, `block.ts`, `collector.ts`; a reference is a byte offset, null is 0), with their own collector that runs only from the scheduler between time slices. Every access goes through `jvm/object.ts`: besides `block.ts` and `collector.ts`, only `object.ts`, `heap.ts`, `store.ts`, `interpreter.ts` and `jvm/native/` know the storage, the only files that may import the block's typed views, the raw allocators, the header's words and side tables, or any value of `block.ts`, `collector.ts` and `jvm/native/layout.ts` (`tests/bdj/object-access.test.ts` checks the imports and lists what of `store.ts` is storage). The allocator's state (bump pointer, free lists, bytes in use, collection accounting) and the start and mark bitmaps live in the block itself, where `packages/bdj/native/layout.json` puts them; `npm run bdj-native:layout` writes `packages/bdj/native/layout.h` and `jvm/native/layout.ts` from it, and `tests/bdj/native-layout.test.ts` fails when either is stale. A `Jvm` must be disposed (`Jvm.dispose`, `BdjRuntime.close`), or its objects stay roots. What a native allocates is held by its thread until the native's call completes; a thread's start chain that keeps running wraps each unit of work in `inScope`. A test that keeps a Java object in a JS variable across a scheduler run uses `keepAlive` (`tests/helpers/jvm-asm.ts`). The JVM's memory figures (`Jvm.memoryStats`) include the heap's use, size, collections and collecting time.

### App UI (`src/ui/`)

- `capabilities.ts` gates features per browser, with no user-agent sniffing (exceptions in Constraints). `fullscreen.ts`, `touch.ts`, `controller/platform-session.ts` (Wake Lock, Media Session). Service worker `src/sw.ts`: production only, re-adds COOP/COEP to cached responses, excludes `probe.html`.
- Device settings in `localStorage` (keys keep the `bluray-web:` prefix): video output (`video-output.ts`), deinterlacing, audio channels (`audio-channels.ts`), night mode (`night-mode.ts`; `audio/night-mode.ts` in the engine), theme (`theme.ts`; `index.html`'s `#theme-boot` repeats it before first paint, kept in step by `theme-boot.test.ts`). Disc preferences (`disc-preferences-store.ts`) are kept per pairing and on the NAS.
- Look: `src/ui/styles.css` and `tokens.css` (navy, one accent `--laser`; light values under `:root[data-theme='light']`, contrast checked by `theme-contrast.test.ts`; the page is dark whenever a disc is open). Instrument Sans plus system Japanese fonts; Japanese names tagged `lang="ja"` (`name-lang.ts`). Where the name stands alone it is "Seikou"; 青光 appears only beside it.
- Places (resume): `place-saver.ts`, `place-store.ts` (IndexedDB), `place-apply.ts`, `local-resume.ts`. A NAS disc's place never goes into the local `places` store (a local copy shares its key and would offer another person's place); it goes through an outbox scoped to its pairing.
- NAS client: `src/ui/nas/` (`NasClient`, `NasStore`, pairing, pre-flight with quality levels and buffer-first, title screens and their pure model files, owner screens, `rtc/` for the WebRTC route, `wire-compat.ts` for older NAS servers). NAS screens live in the address bar under `/nas/…` (`nas-route.ts`); `NasHistory` is the one place that pushes and listens for popstate.

URL flags (read in `src/ui/App.tsx`, `src/engine-worker.ts`, `src/ui/video-caps.ts` and beside the feature). Test-only:
- `?telemetry=1`: telemetry to `window.__blurayTelemetry` (what E2E tests read) and `window.__blurayCaptureVideo(atUs)`.
- `?bdjfail=1` unreadable class library (BD-J fallback); `?nonestedworkers=1` the engine can't start workers.
- `?novideowasm=1` no MPEG-1/2/VC-1 decoder; `?nodecoder=1` no WebCodecs config (pair with `?videopath=canvas`); `?elementfail=1` every element append fails; `?noav1=1` AV1 check says no; `?wasmfast=1` the WASM speed probe answers `fast`.
- `?rtcrelayed=1` shows the Relayed badge; `?bufferask=1` the pre-flight always asks before buffering; `?touchlog=1` on-page touch event log.
- `?placemin=<s>` shorter minimum for saving a place; `?audiochannels=2|6|8`; `?fullscreen=video`; `?memory=desktop|constrained`.

Not saved, for the page's life: `?capabilities=all` (discs are told the player and display can do everything, as libbluray tells them; `PlayerDeps.capabilities`), `?videopath=element|canvas|auto`, `?hdrgain=<n>` (white gain of overlays on HDR, 1 to 10, default 2.03; help pages leave it out).

### NAS server (`server/`)

A Node server with no native dependencies, bundled by `server/build.mjs`, run in Docker (`server/deploy/`). Settings come from the environment (`config.ts`, listed in `server/deploy/.env.example`); `PUBLIC_BASE` is required. Every route needs the device token except health and pairing.

- `library.ts` scans the read-only roots (`LIBRARY_ROOTS`) slowly and nightly; ISOs through `iso.ts`. An HD DVD is listed, and named in any answer, only to a client that says it opens them (`formats=hddvd` on its reads, `packages/nas/src/disc-formats.ts`; `server/src/hidden-formats.ts` filters every other answer), so a site on an older build is never handed one; it is served at Original only. Video CD images are the same (`formats=…,vcd,svcd`): a cue sheet with its files is a disc of kind `cue` (`cue-disc.ts`), listed as its folder when it is the folder's only image, and its manifest carries the cue and the track table inline. Evidence per disc (`titles/evidence.ts`), matching and the catalogue in `@seikou/titles`, cached in `metadata.json` so a restart serves the last catalogue offline. Owner choices in `owner.json` (`packages/titles/src/owner-store.ts`).
- `routes/`: pairing, discs (manifests, range reads, levels), library, titles, admin (owner screens), BD-J store, playback (places), subtitles, fansubs, encodes, remuxes. `TITLE_LIBRARY` gates title routes for guests.
- People (`auth.json`): every device and pairing code belongs to a person; an action that would leave no owner device answers 409 `last-owner`.
- WebRTC route: `server/src/rtc/` (werift 0.25.1 pinned, every peer on one UDP port), wire in `packages/nas/src/rtc-wire.ts`, signalling through the Worker (`rendezvous/src/signalling.ts`). The Worker only lets a NAS on its `NAS_IDS` allowlist register when that is set, and mints TURN credentials only for `TURN_NAS_IDS`; secrets go in through `wrangler secret put`, never the repo.
- Quality levels: `server/src/levels/` re-encodes on the GPU (QSV; `LEVELS_BACKEND=x264` for dev and CI) with byte plans fixed from the CLPI, so a level reads like any disc.
- Encodes: `server/src/encodes/` indexes `ENCODES_DIR` by Matroska tags and takes resumable uploads from owner devices.
- Remuxes: `server/src/remuxes/` files owner devices' uploads into `REMUX_DIR` at a checked `<folder>/<file>` (`compose.remux.yaml`); nothing indexes it. Both uploads share `server/src/uploads/resumable.ts`.
- Fansubs: `server/src/fansubs/` (nightly pass, release line-ups), on top of `@seikou/fansubs`.
- Subtitle store, places, player settings and per-person BD-J saved data live under `/data`.

### Encoder (`encoder/`)

An application like `server/`: reads discs with `@seikou/bdmv`, runs VapourSynth (BestSource), SvtAv1EncApp and opusenc as child processes joined by pipes, and writes Matroska itself through `@seikou/matroska` (no ffmpeg). `encoder/src/server/` is the app's local backend (token and Host checks, library, queue, helper sessions, NAS client); `encoder/web/` is its React page (own wire types in `api-types.ts`). Typecheck projects `tsconfig.encoder.json` and `tsconfig.encoder-web.json`. The encoder writes the NAS's library in one place only: **Mark checked** filing a disc under the episodes' title.

## Constraints

- **Licensing:** Seikou's own code is LGPL-3.0-or-later (`LICENSE`, with the GPL it supplements in `COPYING`); each package carries both and its own `NOTICE`. A new file's header carries `SPDX-License-Identifier: LGPL-3.0-or-later`. A file ported or derived from libbluray, libudfread or FFmpeg keeps `LGPL-2.1-or-later` and names that upstream in its first 15 lines (a "Ported from" or "Derived from" line and the upstream's copyright lines); libass ports add `AND ISC`. Original code stays LGPL-2.1 only with a stated reason in its header ("LGPL-2.1-or-later because"): the three WASM shims (`packages/engine/wasm/{audio,video,freetype}/shim.c`) and `tools/bdj-trace/freetype_golden.c`. Record every ported or derived file under its upstream's "Derived files" list in the `NOTICE` of the package holding it; those lists are the one record. The LGPL-2.1 text is `LICENSES/LGPL-2.1.txt`, copied into each package with 2.1 files and listed in its `files`. `npm run licence-check` fails on a 2.1 header with no porting line, upstream copyright line or stated reason (naming libbluray or libass in running text is not enough), on a NOTICE-listed file that is missing or not 2.1, on a package with 2.1 files that doesn't ship the text, and on any `package.json` licence other than `LGPL-3.0-or-later`, except `packages/bdj-classlib/package.json`, which must state exactly `GPL-2.0-only WITH Classpath-exception-2.0 AND LGPL-2.1-or-later AND Apache-2.0 AND ICU AND SAX-PD` (no other package gets an exception). Packages must not import React or anything from `src/`.
- **The WASM modules:** `packages/engine/wasm/audio/` and `video/` (FFmpeg's decoders and shims) are LGPL-2.1-or-later; `freetype/` is under the FreeType License (`FTL.TXT`, `NOTICE`) with its LGPL shim. The committed `audio.wasm`, `video.wasm` and `freetype.wasm` are only ever rebuilt with `npm run wasm:build`, never by hand. `packages/bdj/native/` holds zlib 1.3.1's inflate side unmodified under its licence (`zlib/LICENSE`), checked by `zlib/zlib.sh check`, and `bdj.wasm` is rebuilt only with `npm run wasm:build:bdj`.
- **`@seikou/bdj-classlib` is GPLv2 with the Classpath Exception** (OpenJDK-derived classes) plus the LGPL libbluray jars (text in its `LICENSES/LGPL-2.1.txt`); its `src/index.ts` carries GPLv2 with the Classpath Exception. Inside `rt-bdj.jar`, the Xerces/JAXP classes (`com/sun/org/apache/xerces/internal/**`, `com/sun/xml/internal/stream/Entity*`) are Apache-2.0 (`THIRD_PARTY_APACHE`), `org/xml/sax/**` carries the SAX public-domain notice (`SAX_NOTICE`), and `sun/text/normalizer/**` derives from ICU4J (`THIRD_PARTY_ICU`); `packages/bdj-classlib/NOTICE` lists them and `pack.sh` writes all four files. It is only rebuilt with `npm run bdj-classlib:build`. DoppioJVM (MIT) and fdlibm attributions are in `packages/bdj/NOTICE`. Never copy HotSpot, GNU Classpath or JamVM code into the JVM. `packages/bdj-classlib/intrinsics/` (same licence) is injected through `JvmOptions.extraIntrinsics` and imported only by `packages/bdj/src/bdj-worker-entry.ts`.
- **Supported browsers:** Safari 26 (macOS, iOS, iPadOS), Chrome and Firefox desktop at stable and stable−2, Chrome Android. Firefox Android is unsupported. No user-agent sniffing, except the iPadOS check (`navigator.platform === 'MacIntel'` with touch points) in `src/ui/memory-profile.ts`, and `defaultDeviceName` in `src/ui/nas/nas-client.ts`, which only suggests an editable device name.
- **Cross-origin isolation is required** for `SharedArrayBuffer`. Vite dev and preview set COOP/COEP in `vite.config.ts`; static deploys rely on `public/_headers`. Don't add resources that would break `require-corp`.
- **Test fixtures:** `fixtures/synthetic/` (generated by the scripts), `fixtures/shaders/`, `fixtures/ass/` (goldens from `ass-trace:golden`), `fixtures/encodes/` and `fixtures/bdj-fonts/` (SIL OFL, `scripts/fetch-bdj-fonts.sh`) are committed. `fixtures/local/` holds the developer's own discs, scripts and IFO samples and is gitignored; tests that need it skip without it. Blu-ray clips often exceed 4 GiB, so `tests/local` reads through its own Blob stand-in (Node's `openAsBlob` reports sizes modulo 2^32).
- **TypeScript** is strict, with `noUnusedLocals`/`noUnusedParameters` and `verbatimModuleSyntax` (use `import type` for type-only imports). `tsconfig.app.json` also typechecks `tests/helpers`.
- **The name is 青光 Seikou; some identifiers keep the old one on purpose.** The site is `https://bluray.pages.dev` (Pages project `bluray`; `bluray-web.pages.dev` was deleted on 2026-10-27 and is no longer allowed by CORS in `packages/nas/src/cors-policy.ts`). Renaming these would lose data or break deployed pieces, so they stay: the IndexedDB database and storage keys (`bluray-web`, `bluray-web:…`), the image `ghcr.io/brianhvo02/bluray-server` with its container and `bluray-data` volume, the Worker `bluray-rendezvous` (its URL is in pairings), the `/bluray` route on the NAS, `~/.cache/bluray-web`, and the harness Docker images (`bluray-web-*-trace` and others; the library check's stamps key on them).
- **The repo is public:** real titles, series, films, artists or catalogue numbers from the user's library never go into commits, tests, fixtures, docs or commit messages. Use made-up names (the fixtures use Starfall Wanderer, Lantern Road and similar). `fixtures/local/library-paths.txt` stays gitignored.
- **The NAS server has no native dependencies**: a bundled `.mjs` on plain Node; art is served at the sources' own sizes, with no resizing. ffmpeg (Debian 13's build with Intel's media driver and oneVPL, no non-free codecs, so the image can be published) is a bundled binary spawned as a child process (`FFMPEG_PATH`, `FFPROBE_PATH`), never a Node addon.
- **The TMDB key and the Discogs token live only in the NAS's `~/bluray-server/.env`** (`TMDB_API_KEY`, `DISCOGS_TOKEN`). Never put either in the repo, the compose file's literal values, logs or error messages.
- **The NAS library mounts are read-only, and the server never writes under `/mnt`.** It writes only `/data`, the encodes folder (`/encodes`, `ENCODES_DIR`, a writable bind from `ENCODES_MOUNT` via `server/deploy/compose.encodes.yaml`; its scan never moves or deletes anything, and an owner's Delete removes only that episode's file) and the remux folder (`/remux`, `REMUX_DIR`, from `REMUX_MOUNT` via `server/deploy/compose.remux.yaml`; only an owner's upload writes there, replacing a file only when it asks to; nothing there is deleted but its own unfinished uploads). The one exception is the 5e live check (`tools/devices/live-check.ts`, user-approved): over ssh it puts its test disc in a fresh `<root>/zz-live-check-<run id>/` (`mkdir` without `-p`) and removes only that folder, after checking its path against the run id and the roots. Nothing else writes there. Caddy is only ever reloaded, never restarted, because every other site behind it would go down.
