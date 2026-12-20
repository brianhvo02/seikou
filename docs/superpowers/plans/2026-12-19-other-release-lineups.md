# Other-release tracks, stage 1: pairs and line-ups on the NAS — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The NAS pairs each episode of a season's edition with the same episode of another edition, lines the two up by picture when a viewer asks in the player, and answers the state and offset for a playing playlist.

**Architecture:** The encoder's matcher moves unchanged into a new package `@seikou/lineup` that both applications import. The server fingerprints frames with ffmpeg (`server/src/lineups/`), runs asked pairs one at a time in its own queue (nothing starts on its own: no nightly pass), keeps answers under `<data>/lineups/`, and serves them on `GET discs/<id>/other-release`. Pairing is a pure function in `@seikou/titles`.

**Tech Stack:** TypeScript (strict), Vitest, Node child processes (ffmpeg), the existing `LevelDiscSource`, `Catalogue.seasonEdition`.

**Spec:** `docs/superpowers/specs/2026-12-19-other-release-tracks-design.md` (§4.1, §4.2, the route and owner count of §4.4, stage 1 of §5). Stages 2 to 4 get their own plans.

## Global Constraints

- The repo is public: made-up names only (Starfall Wanderer, Lantern Road); nothing from `fixtures/local` or the owner's library in commits, tests, logs or docs. Logs name disc ids, never titles.
- The server never writes under the library roots; it writes only under `config.dataDir`. No native dependencies: ffmpeg is spawned (`config.levels.ffmpegPath`), at nice 10.
- Every new file starts `// SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment; no comment names tasks, stages or this plan.
- A package never imports React, `src/`, `server/` or `encoder/`. `@seikou/lineup` uses no `node:` module.
- Fingerprints are 64 by 36, `GRAY8`, 2,304 bytes a frame, normalised by `normaliseFingerprint`.
- The matcher's defaults stay as they are: `LINE_UP_VERSION` 2, `EXCUSED_EDGE_MS` 120,000, `MAX_LINE_UP_MS` 3 h, coarse search −30 s to +300 s, peak ≥ 0.3, windows ≥ 0.7 within 1 frame.
- Pair guards: equal episode counts in both editions; episode lengths within 300 s.
- An older app or NAS must keep working: the new route is additive, and a client treats 404 as "nothing offered".
- After a change under `packages/*/src`, run `npm run devsite:model` before `npm test`.

## Review Focus

- A disc replaced on the NAS after its line-up was kept: the key must change (clip `stamp()` sizes and mtimes are in it), so a stale offset is never answered.
- An episode that is a part of a play-all on either side (`startS`/`endS`), crossing play items: the fingerprinted frames must be exactly the stretch's.
- A job interrupted by a restart: nothing half-written is read as an answer; the pair is `none` again (asked pairs are not kept across a restart), and the player's question returns.
- An edition whose episodes are null, or a season of one edition: no pair, no job, the route answers an empty list.
- ffmpeg failing or printing a short last frame: a `refused` record with code `failed`, tried again when asked again, never a crash of the queue.

---

### Task 1: `@seikou/lineup`

**Files:**
- Create: `packages/lineup/{package.json,README.md,NOTICE,LICENSE,COPYING,public-api.txt}`, `packages/lineup/src/{index.ts,fingerprint.ts,lineup.ts}`, `packages/lineup/src/{fingerprint.test.ts,lineup.test.ts}`, `packages/lineup/examples/line-up.ts`
- Modify: `encoder/src/second/fingerprint.ts`, `encoder/src/second/lineup.ts` (deleted; its importers changed), `encoder/src/second/lineup-cache.ts`, `encoder/src/remux/second-tracks.ts`, `encoder/tests/second/*.test.ts`, root `package.json` workspaces if listed by name, `tsconfig` path lists that name packages, `CLAUDE.md` (fourteen packages; a `lineup` bullet), `scripts/ci-changes.sh` path groups if packages are listed
- Test: `packages/lineup/src/*.test.ts`, `tests/public-api.test.ts`, `tests/examples.test.ts`, `tests/documentation.test.ts`

**Interfaces:**
- Produces, from `@seikou/lineup`: `FINGERPRINT_WIDTH`, `FINGERPRINT_HEIGHT`, `FINGERPRINT_SCALE`, `interface Fingerprints`, `normaliseFingerprint(values: ArrayLike<number>): Int8Array`, `LINE_UP_VERSION`, `EXCUSED_EDGE_MS`, `MAX_LINE_UP_MS`, `class LineUpError`, `checkLineUpLength`, `interface LineUp`, `interface LineUpWindow`, `interface FrameRange`, `sceneSignal`, `coarseOffset`, and
  `lineUp(first: Fingerprints, second: Fingerprints, o: { excused: readonly FrameRange[]; labels: { first: string; second: string }; thresholds?: Partial<LineUpThresholds> }): Promise<LineUp>` with `interface LineUpThresholds { minPeakCorrelation: number; minWindowCorrelation: number; windowLagTolerance: number; sceneEvidence: number }` and `DEFAULT_LINE_UP_THRESHOLDS` holding 0.3, 0.7, 1, 0.3.

- [ ] **Step 1:** Copy `encoder/tests/second/lineup.test.ts` and the `normaliseFingerprint` cases of `fingerprint.test.ts` to `packages/lineup/src/`, importing from `./lineup` and `./fingerprint`; add one test: `lineUp` with `thresholds: { minPeakCorrelation: 0.99 }` on the existing matching pair throws `LineUpError` code `no-match`. Run `npx vitest run packages/lineup`. Expected: FAIL, modules not found.
- [ ] **Step 2:** Move the code: `packages/lineup/src/fingerprint.ts` takes the constants, `Fingerprints` and `normaliseFingerprint`; `lineup.ts` moves whole, its four threshold constants read through `thresholds` merged over the defaults. `encoder/src/second/fingerprint.ts` keeps `buildFingerprintScript` and `fingerprintEpisode` and re-imports the rest from `@seikou/lineup`; delete `encoder/src/second/lineup.ts` and point its importers at the package. Package scaffolding copies `packages/matroska`'s shape (version as the other packages', licence `LGPL-3.0-or-later`).
- [ ] **Step 3:** README names the public functions; `examples/line-up.ts` builds two short synthetic fingerprint lists offset by 5 frames and prints `offsetFrames`; run `npx tsx scripts/public-api.ts` (or the script's write mode) for `public-api.txt`; `npm run devsite:model`.
- [ ] **Step 4:** Run `npx vitest run packages/lineup tests/public-api.test.ts tests/examples.test.ts tests/documentation.test.ts && npx vitest run --project encoder encoder/tests/second encoder/tests/remux && npm run typecheck && npm run licence-check && npm run package-smoke`. Expected: all pass.
- [ ] **Step 5:** Commit `refactor(lineup): the picture matcher in a package of its own`.

### Task 2: Fingerprints with ffmpeg on the server

**Files:**
- Create: `server/src/lineups/stretch.ts`, `server/src/lineups/ffmpeg-fingerprint.ts`, tests beside them, `scripts/lineup-speed.ts`
- Test: `server/src/lineups/stretch.test.ts`, `server/src/lineups/ffmpeg-fingerprint.test.ts` (skips without ffmpeg)

**Interfaces:**
- Produces:
  - `interface EpisodeSide { discId: string; playlistId: string; startS?: number; endS?: number }`
  - `interface StretchPiece { clipPath: string; fromByte: number; toByte: number; inPts90: number; outPts90: number }` and `stretchPieces(mpls: Mpls, clips: ReadonlyMap<string, Clpi>, side: EpisodeSide): { pieces: StretchPiece[]; fpsNum: number; fpsDen: number; durationS: number }`: the play items overlapping the stretch (the whole playlist without `startS`), each from the EP entry at or before its in-time to the EP entry after its out-time (clip end when none), times as 90 kHz clip PTS.
  - `type VideoDecode = 'software' | 'qsv'`
  - `fingerprintSide(o: { source: LevelDiscSource; side: EpisodeSide; ffmpegPath: string; decode: VideoDecode; signal: AbortSignal }): Promise<Fingerprints & { stamp: string }>`; `stamp` is a sha1 of each piece's clip path, size and mtime.

- [ ] **Step 1:** `stretch.test.ts` on `fixtures/synthetic/disc1` (parse its MPLS and CLPI with `@seikou/bdmv`): a whole playlist gives one piece per play item, `fromByte` 0 for a clip played from its start and aligned to 192; a stretch `startS: 1, endS: 2` inside the second play item gives one piece whose `inPts90`/`outPts90` are that item's in-time plus the remainder; frame rate 24000/1001 or what the fixture's README states. Run: FAIL.
- [ ] **Step 2:** Implement `stretchPieces` with `Timeline` and the CLPI EP map as `nav/timeline.ts` does its seeks (import from `@seikou/engine/nav/timeline` if the server already imports the engine's modules; otherwise from `@seikou/bdmv` alone). Run: PASS.
- [ ] **Step 3:** `ffmpeg-fingerprint.test.ts`: fingerprints of disc1's first playlist have `frames.length` equal to the playlist's frame count from its duration and rate (±0), each 2,304 long; the same call with `startS`/`endS` of one second gives exactly `round(fps)` or `round(fps) ± 0` frames as the stretch's PTS dictate (state the count from the fixture); an aborted signal rejects and leaves no child (the child's `exitCode` is set). Run: FAIL.
- [ ] **Step 4:** Implement. Per piece spawn `ffmpeg -nostdin -loglevel error -copyts [decode flags] -f mpegts -i <path with subfile> | pipe:0 -map 0:v:0 -vf "select='gte(pts,IN)*lt(pts,OUT)',scale=64:36:flags=bilinear,format=gray" -fps_mode passthrough -f rawvideo pipe:1` (IN and OUT in the stream's time base, 90 kHz; subtract half a frame from IN's comparison so a frame stamped a tick early is kept); folder clips as `subfile,,start,<fromByte>,end,<toByte>,,:<path>`, ISO clips piped from `clip.input.read(fromByte, toByte)`, exactly as `server/src/levels/encoder.ts` builds its inputs. `software` adds nothing; `qsv` adds `-hwaccel qsv -c:v h264_qsv|hevc_qsv|mpeg2_qsv` by the stream's coding type and `hwdownload,format=nv12` before `scale` (VC-1 always software). Each 2,304 bytes becomes `normaliseFingerprint`. A trailing partial frame or a non-zero exit rejects with the last 4 KiB of stderr. `nice` as the levels' spawn does.
- [ ] **Step 5:** `scripts/lineup-speed.ts <disc folder> <playlist id> [--decode qsv]` prints frames, seconds and frames a second for one playlist, and nothing else. Run it on `fixtures/synthetic/disc1`. Expected: a line of numbers.
- [ ] **Step 6:** Run `npx vitest run server/src/lineups && npm run typecheck`. Expected: pass. Commit `feat(server): an episode's picture fingerprints through ffmpeg`.

### Task 3: Pairs

**Files:**
- Create: `packages/titles/src/release-pairs.ts`, `packages/titles/src/release-pairs.test.ts`
- Modify: `packages/nas/src/nas-api.ts` (types below, `@internal`)

**Interfaces:**
- Produces in `@seikou/nas/nas-api`:
  - `interface ReleaseSide { discId: string; playlistId: string; startS?: number; endS?: number }`
  - `interface ReleasePair { titleId: string; seasonId: string; number: number; own: ReleaseSide; other: ReleaseSide; ownEdition: string; otherEdition: string; otherLabel: string }`
- Produces in `@seikou/titles/release-pairs`:
  - `releasePairs(catalogue: Pick<Catalogue, 'detail' | 'seasonEdition'>, titleId: string, languagesOf: (discId: string) => { audio: readonly string[]; subtitles: readonly string[] } | null, durationS: (side: ReleaseSide) => number | null): { pairs: ReleasePair[]; refused: (ReleasePair & { code: 'no-match' })[] }`: for every season with two or more editions and every ordered pair (own, other) of them, the pairs by episode number.
  - `releaseLabel(edition: Pick<EditionSummary, 'region' | 'label'>, format: 'bd' | 'uhd' | 'dvd'): string`: `USBD`, `JPBD`, `USUHD`, `JPDVD`; the edition's `label` upper-cased with spaces removed when it has no region.

- [ ] **Step 1:** Tests with a hand-built fake catalogue (two editions `jp` and `us` of season "Starfall Wanderer", 3 episodes each): `us` adds `eng` audio → 3 pairs with own `jp`, other `us`, and none the other way (jp adds nothing to us when us also has `jpn`); unequal episode counts → no pairs and no refusals; one episode 400 s longer on the other side → that pair in `refused`; an edition with `episodes: null` → nothing; three editions where two add a language → the preferred one, else the lower key; a season with one edition → nothing; a play-all part keeps `startS`/`endS`. Run: FAIL.
- [ ] **Step 2:** Implement. "Adds a language" compares the union of the other edition's discs' languages (over the discs its episodes are on) with the own edition's. Run: PASS.
- [ ] **Step 3:** `npm run devsite:model && npx vitest run packages/titles tests/documentation.test.ts tests/public-api.test.ts`. Commit `feat(titles): an episode's pair in another edition of its season`.

### Task 4: The store and the queue

**Files:**
- Create: `server/src/lineups/store.ts`, `server/src/lineups/service.ts`, tests beside them
- Modify: `server/src/config.ts` (`LINEUP_DECODE=software|qsv`, default `software`; `LINEUP_FINGERPRINT_BYTES`, default 2 GiB; `LINEUPS=off` turns the service off), `server/deploy/.env.example`

**Interfaces:**
- Consumes: `fingerprintSide`, `lineUp`, `LINE_UP_VERSION`, `releasePairs`.
- Produces:
  - `type LineUpState = { state: 'none' } | { state: 'ready'; offsetFrames: number; fpsNum: number; fpsDen: number } | { state: 'pending'; progress?: number } | { state: 'refused'; code: 'frame-rate' | 'no-match' | 'differs' | 'too-long' | 'failed'; atMs?: number }` (also exported from `@seikou/nas/nas-api` as `OtherReleaseLineUp`)
  - `class LineUpStore { constructor(dir: string, maxFingerprintBytes: number); get(key: string): LineUpState | null; put(key: string, value: LineUpState, at: number): void; fingerprints(stamp: string, side: ReleaseSide): Fingerprints | null; keepFingerprints(stamp: string, side: ReleaseSide, f: Fingerprints): void }`: answers as `<dir>/<key>.json` written to a temp name and renamed; fingerprints as one binary file each under `<dir>/fingerprints/`, oldest removed past the bound.
  - `pairKey(own: { side: ReleaseSide; stamp: string }, other: { side: ReleaseSide; stamp: string }): string` (sha1 over both and `LINE_UP_VERSION`).
  - `class OtherReleaseService { constructor(o: { store: LineUpStore; titles: { catalogue(): Catalogue }; discs: (discId: string) => Promise<LevelDiscSource | null>; languagesOf; durationS; ffmpegPath: string; decode: VideoDecode; now?; log?; fingerprint?: typeof fingerprintSide }); pairsFor(discId: string, playlistId: string): ReleasePair[]; state(pair: ReleasePair): LineUpState; ask(pair: ReleasePair, opts?: { season?: boolean }): void; counts(titleId: string, seasonId: string): { ready: number; pending: number; refused: number }; close(): void }`. Nothing runs unless `ask` is called. `ask` puts the pair at the head of the queue and, with `season`, the season's other pairs behind it in episode order from that episode on, then the earlier ones; a pair already `ready`, queued or running is left as it is; asking a `refused` pair with code `failed` tries it again, other refusals stand until the key changes. `progress` is the share of both sides' frames fingerprinted so far, 0 to 1.

- [ ] **Step 1:** `store.test.ts`: put then get round-trips each state; a file cut short (truncate the JSON) reads as null; fingerprints round-trip bit for bit; past the byte bound the oldest file goes. Run: FAIL. Implement. PASS.
- [ ] **Step 2:** `service.test.ts` with a fake `fingerprint` (synthetic fingerprints offset by 7 frames), a fake catalogue from Task 3's tests and a manual clock: `state` is `none` before any ask and no job ever starts unasked (advance the clock a day: the fake was not called); `pending` right after `ask`, `ready` with `offsetFrames: 7` when it ends; a second `ask` starts no second job; `ask` with `season` queues the season's other pairs in the order above; a fake that throws gives `refused`/`failed` and the queue runs the next pair; `LineUpError('differs', …, 61000)` gives `refused` with `atMs: 61000`; `close()` aborts the running job and nothing is written; `counts` adds up. Run: FAIL.
- [ ] **Step 3:** Implement: a plain first-in queue with a head insert, one job at a time, no window and no idle wait. Excused ranges passed to `lineUp` are empty (only the edges are excused). Run: PASS.
- [ ] **Step 4:** `npx vitest run server/src/lineups && npm run typecheck`. Commit `feat(server): line-ups of paired episodes, kept and queued`.

### Task 5: The route, the wiring, the owner's count

**Files:**
- Modify: `packages/nas/src/nas-api.ts`, `server/src/routes/discs.ts`, `server/src/routes/admin.ts`, `server/src/main.ts`, `server/src/app.ts` (or wherever `discRoutes` is given its services), `src/ui/nas/nas-client.ts`, `src/ui/nas/wire-compat.ts`, `src/ui/nas/other-release-model.ts` (new), `src/ui/PlayerScreen.tsx`, `src/ui/SubtitleMenu.tsx` and the audio menu's component, the edition owner screen under `src/ui/nas/` that lists a season's editions, `CHANGELOG.md`, `docs/nas.md`
- Test: `server/src/routes/discs.test.ts` (or the file that tests `discRoutes`), `server/src/routes/admin.test.ts`, the owner screen's test

**Interfaces:**
- Produces on the wire:
  - `GET /api/discs/<id>/other-release?playlist=<id>` → 200 `OtherReleaseAnswer { episodes: OtherReleaseEpisode[] }`, `OtherReleaseEpisode { number: number; startS?: number; endS?: number; other: { discKey: string; discId: string; playlistId: string; startS?: number; endS?: number; label: string }; lineUp: OtherReleaseLineUp }`; an unknown playlist or a disc with no pair answers `{ episodes: [] }`; with the service off, 404. Reading starts nothing. Hidden formats are filtered as every disc answer is.
  - `POST /api/discs/<id>/other-release/line-up` with `{ playlist: string; number: number; season?: boolean }` → 202 with the same `OtherReleaseAnswer`; 400 `bad request` for a bad body, 404 `no-pair` when that episode has no pair. Any paired device.
  - `GET admin/editions/<titleId>` seasons gain `lineUps?: { ready: number; pending: number; refused: number }` (absent for a season with no pairs).
  - `NasClient.otherRelease(discId: string, playlistId: string): Promise<OtherReleaseAnswer>`, answering `{ episodes: [] }` on 404; `NasClient.lineUpOtherRelease(discId: string, playlistId: string, number: number, season: boolean): Promise<OtherReleaseAnswer>`.

- [ ] **Step 1:** Route tests with a fake service: the four states serialise as above; a GET never calls `ask`; the POST calls `ask` once with the pair and the `season` flag and answers `pending`; 404 `no-pair`; 404 without the service; a guest device is allowed as for a manifest. Admin test: counts appear. Run: FAIL. Implement. PASS.
- [ ] **Step 2:** Wire in `main.ts` beside the fansub service: constructed when `LINEUPS` is not `off`, `close` on shutdown. Nothing is started from `library.onScanned`.
- [ ] **Step 2b:** The player's question. `src/ui/nas/other-release-model.ts` (pure): `otherReleaseGroup(answer: OtherReleaseAnswer, playlistId: string, timeS: number): { label: string; state: 'none' | 'pending' | 'ready' | 'refused'; progress?: number; reason?: string } | null` picks the playing episode as `player-title.ts` does (the last whose `startS <= timeS`). `PlayerScreen` fetches the answer once per playlist for a NAS disc and polls every 5 s while `pending`; `SubtitleMenu` and the audio menu show a group headed by the label: for `none`, the line "Line these up with the picture?" with buttons **This episode** and **The whole season**; for `pending`, "Lining up…" with the percentage; for `ready`, "Lined up. The tracks arrive in a later version."; for `refused`, the reason in words per code (`differs` names the time). Model tests for each state and for the play-all pick; a component test that **The whole season** calls `lineUpOtherRelease(…, true)` and that nothing is posted by opening the menu.
- [ ] **Step 3:** Owner screen: under a season's editions, one quiet line "Other-release tracks: 9 lined up, 2 running, 1 can't be lined up" (parts with zero left out; the whole line absent without `lineUps`). Component test for the three wordings. CHANGELOG line under Unreleased → Added, in people's terms, saying the tracks themselves come later. `docs/nas.md`: two sentences in the owner section.
- [ ] **Step 4:** `npm run devsite:model && npm run typecheck && npx vitest run server packages/nas src/ui/nas tests/documentation.test.ts`. Commit `feat(nas): what a playing episode can borrow from another release, and whether it is lined up`.

### Task 6: A second release in the fixtures, end to end

**Files:**
- Create: `scripts/make-other-release-disc.ts`, `fixtures/synthetic/disc-other-release/` (generated, with README), `server/src/lineups/end-to-end.test.ts`
- Modify: `package.json` (`fixture:synthetic` runs the script), `tests/e2e/fixtures/nas-metadata.json` only if the test needs the pair filed there, `CLAUDE.md` (feature row for this spec; `LINEUP_*` settings), `docs/known-issues.md` (what stage 1 leaves: no tracks offered yet; thresholds unchecked on a real season until the owner's comparison; NAS speed unmeasured)

**Interfaces:**
- Consumes everything above.

- [ ] **Step 1:** The script builds a disc from the same picture as an existing synthetic episode disc with 48 frames of a flat logo card in front, re-encoded at a lower bitrate, and an English AC-3 stream; README says so. The source must be long enough for the matcher (over four minutes plus scene changes): if no synthetic disc is, the script generates both sides (a `testsrc2`-style picture with a hard cut every few seconds, 300 s) into `disc-other-release/jp` and `/us`. State the choice in the README.
- [ ] **Step 2:** `end-to-end.test.ts` (skips without ffmpeg): real `fingerprintSide` on both, real `lineUp`: `offsetFrames` is 48. Then with the pictures of one side cut by 5 s in the middle (a third folder, or a stretch argument): `LineUpError` `differs`. Run: FAIL until the fixture exists, then PASS.
- [ ] **Step 3:** `npm run fixture:synthetic` output committed; `npm run typecheck && npm test && npm run licence-check`. Expected: all pass. Commit `test(lineups): two releases of one episode, lined up through ffmpeg`.
- [ ] **Step 4 (with the owner, not part of the automated run):** on the NAS, `scripts/lineup-speed.ts` on one episode with `software` and with `qsv`; set `LINEUP_DECODE` from the result; line a season up from the player, then compare a few `ready` offsets with the encoder's kept line-ups for the same pairs. Record the figures in the spec.
