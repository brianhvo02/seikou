# Subtitle downloads Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Progress bars and queued downloads when picking Anime Tosho subtitles: a season batch in the player, release
downloads the encoder's helper can use episode by episode, Select all / Deselect all on the helper's step 2, a typed nudge and the next episode fetched ahead on its step 3, and Copy to all episodes in Details.

**Architecture:** The NAS gains a batch runner beside `FansubPicks` (each item is an ordinary pick, so Up next reuses
it) and a pick status; the player's Anime Tosho search shows a stepped bar, the "Also get the other N episodes"
button and a batch row. The encoder's `ReleaseCache.fetchTosho` becomes a queued, progressive download whose partial
release the routes serve; the helper page pools a release while it downloads.

**Tech Stack:** TypeScript (strict), Node server, React 19 pages, Vitest (jsdom for components).

**Spec:** `docs/superpowers/specs/2026-12-09-subtitle-downloads-design.md`

## Global Constraints

- No change to any `Pacer` or its window: Anime Tosho starts stay ≥ 2.5 s apart (`Pacer(1, 2_500)` in `server/src/main.ts` and `encoder/src/server/sources.ts`).
- At most 3 downloads in flight (NAS batch items; helper release files). Line-ups on the NAS keep the existing limit of 2 (`ALIGN_FFMPEG`).
- A batch counts as one pick against `PICKS_PER_HOUR` (20); its items don't count. One running batch per person; at most 60 items.
- A batch starts no new paced request while an interactive pick is building on the NAS.
- Batch routes for a guest behind a closed gate (`seesCatalogue` false): preview answers `{ count: 0 }`, POST answers `409 nothing-to-get`.
- Finished batches are forgotten 1 h after they end; batches are in memory only.
- Polling: player batch every 2 s while the Subtitles menu is open, 10 s otherwise; a pick's status every 1 s while its bar shows; the helper's downloads every 1 s while one runs.
- The helper's cache stays complete-or-absent: `release.json` is written last.
- One helper download queue per backend (`AppContext`), releases one at a time in the order asked.
- Public repo: made-up names only in tests and docs (Lantern Road, grp).
- Every new or changed export has a doc comment (`tests/documentation.test.ts`); new files carry `SPDX-License-Identifier: LGPL-3.0-or-later`.
- User-facing changes add a line under `## Unreleased` in `CHANGELOG.md` in the same commit.

## Review Focus

1. The next episode is opened (Up next, or the viewer picks the same track again) while its batch item is still building: the same work is joined, nothing is fetched twice and nothing counts against the limit. Test in Task 2.
2. A viewer makes an interactive pick while a batch runs: the batch starts no new request until the pick is done. Test in Task 2.
3. Anime Tosho answers 429 or is down mid-batch: the affected items end `failed` with `reason: 'unavailable'`, the batch carries on and ends `done`. Test in Task 2.
4. A helper release is removed, or the app stops, mid-download: no `release.json` is written, and a later fetch of the same release downloads it whole. Test in Task 5.
5. A second session (or an offset change) asks for a release already downloading: it attaches, no file is downloaded twice. Test in Task 5.

---

### Task 1: Select all and Deselect all on the helper's step 2

**Files:**
- Modify: `encoder/web/src/helper-model.ts` (actions and `reduce`)
- Modify: `encoder/web/src/steps/MatchStep.tsx`
- Test: `encoder/web/src/helper-model.test.ts`, `encoder/web/src/steps/MatchStep.test.tsx`
- Modify: `encoder/web/README.md` (MatchStep line), `CHANGELOG.md`

**Interfaces:**
- Produces: actions `{ type: 'selectAllTracks' }` and `{ type: 'deselectAllTracks' }`; pure `canSelectAll(state, episodes: readonly number[]): boolean` and `canDeselectAll(state, episodes: readonly number[]): boolean` in `helper-model.ts`.

- [ ] **Step 1: Write failing model tests** in `helper-model.test.ts`:
  - `selectAllTracks ticks every track of each episode's chosen file`: two episodes with a file of two tracks, one track ticked each → after the action every choice's `trackIds` equals the file's track ids, and `dirty` is true.
  - `selectAllTracks keeps No subtitles`: an episode marked `none` stays `'none'`.
  - `deselectAllTracks clears ticks and keeps files`: choices keep `releaseKey` and `fileId`, `trackIds` empty, no episode becomes `'none'`.
  - `canSelectAll is false when every track is ticked`; `canDeselectAll is false when no track is ticked`.
- [ ] **Step 2: Run** `npx vitest run encoder/web/src/helper-model.test.ts` — expect FAIL (unknown action).
- [ ] **Step 3: Implement** the two actions in `reduce` and the two predicates. An episode with no chosen file, or `'none'`, is untouched by both.
- [ ] **Step 4: Write failing component test** in `MatchStep.test.tsx`: buttons named `Select all` and `Deselect all` above the rows; clicking `Deselect all` unticks every `Full dialogue` and `Signs and songs` box in every row; `Select all` is disabled while all are ticked.
- [ ] **Step 5: Implement** the two buttons in `MatchStep` (a `div.match-bulk` between the intro paragraph and the rows), disabled by the predicates over `episodes.episodes`' indexes.
- [ ] **Step 6: Run** `npx vitest run encoder/web/src/helper-model.test.ts encoder/web/src/steps/MatchStep.test.tsx` — PASS.
- [ ] **Step 7: Commit** `feat(encoder): select and deselect every episode's tracks on the helper's match step` (README line and CHANGELOG line "The encoder's subtitle helper can tick or untick every episode's tracks at once.").

### Task 1b: A typed nudge on the helper's step 3

**Files:**
- Modify: `encoder/web/src/steps/lineup-model.ts` (`parseNudge`, `nudgeFieldText`), `encoder/web/src/steps/LineUpStep.tsx`
- Test: `encoder/web/src/steps/lineup-model.test.ts`, `encoder/web/src/steps/LineUpStep.test.tsx`
- Modify: `encoder/web/README.md` (LineUpStep line), `CHANGELOG.md`

**Interfaces:**
- Produces: `parseNudge(text: string): number | null` (milliseconds, clamped to ±`MAX_NUDGE_MS`; null when unreadable) and `nudgeFieldText(ms: number): string` (`formatNudge` without ` s`).

- [ ] **Step 1: Write failing model tests**: `parseNudge('1.25') === 1250`, `parseNudge('+1.250') === 1250`, `parseNudge('-0.5') === -500`, `parseNudge('−0.042') === -42`, `parseNudge('1250ms') === 1250`, `parseNudge(' 2 ') === 2000`, `parseNudge('1.2345') === null`, `parseNudge('abc') === null`, `parseNudge('') === null`, `parseNudge('9999') === 600000`; `nudgeFieldText(1250) === '+1.250'`, `nudgeFieldText(0) === '0.000'`, `nudgeFieldText(-42) === '−0.042'`.
- [ ] **Step 2: Run** `npx vitest run encoder/web/src/steps/lineup-model.test.ts` — FAIL; **implement**; PASS.
- [ ] **Step 3: Write failing component tests** in `LineUpStep.test.tsx`: a text field named `Nudge in seconds` shows `0.000`; typing `1.25` then Enter dispatches `{ type: 'nudge', deltaMs: 1250 }` and the field shows `+1.250`; typing `abc` then blurring shows `Seconds, like 1.25 or -0.5` and puts back the value; Escape puts back the value; pressing `]` while the field has focus dispatches nothing; the `+42` button updates the field.
- [ ] **Step 4: Implement** the field in place of the `<output>` (keep an `aria-live` text of the value for screen readers), local draft text while focused, commit on Enter and blur.
- [ ] **Step 5: Run** `npx vitest run encoder/web/src/steps/LineUpStep.test.tsx` — PASS. **Commit** `feat(encoder): type the nudge on the helper's line-up step` (README; CHANGELOG line "The encoder's subtitle helper takes a typed nudge, in seconds or milliseconds.").

### Task 1c: Copy one episode's track settings to every episode in Details

**Files:**
- Modify: `encoder/web/src/metadata/metadata-model.ts` (`copyTracksToAll`), `encoder/web/src/metadata/MetadataPanel.tsx`
- Test: `encoder/web/src/metadata/metadata-model.test.ts`, `encoder/web/src/metadata/MetadataPanel.test.tsx`
- Modify: `encoder/web/README.md` (MetadataPanel line), `CHANGELOG.md`

**Interfaces:**
- Produces: `copyTracksToAll(draft: MetadataDraft, from: number): MetadataDraft` (pure), the matching rules of the spec's "Copy one episode's track settings" section.

- [ ] **Step 1: Write failing model tests**: audio rows copied by PID (name, language, tick) and a PID the target lacks skipped; PGS the same; `second` rows by language and place; subtitle tracks by original name, then by place within kind, with order following the source; a target's extra track keeps its values; `title`, `episodeTitle` and `chapters` unchanged; every copied field's path added to `edited`.
- [ ] **Step 2: Run** `npx vitest run encoder/web/src/metadata/metadata-model.test.ts` — FAIL; **implement**; PASS.
- [ ] **Step 3: Write failing component tests**: a `Copy to all episodes` button beside the episode picker; clicking shows `Copy episode 3's track settings to the other 11 episodes? Their titles and chapter names stay.` with `Copy` and `Cancel`; Copy dispatches the new draft; Cancel changes nothing; the button is absent with one episode.
- [ ] **Step 4: Implement**; **run** `npx vitest run encoder/web/src/metadata/MetadataPanel.test.tsx` — PASS. **Commit** `feat(encoder): copy one episode's track settings to every episode in Details` (README; CHANGELOG line "The encoder's Details can copy one episode's track settings to every episode.").

### Task 1d: Fetch the next episode's clips ahead on the helper's step 3

**Files:**
- Modify: `encoder/src/server/align-routes.ts` (`fetchEpisodeClips`, `KEEP_EPISODES`)
- Test: `encoder/tests/server/align-routes.test.ts` (NAS stand-in as the existing NAS tests use, `encoder/tests/nas/nas-test-server.ts`)
- Modify: `encoder/src/server/README.md` (align routes line), `CHANGELOG.md`

**Interfaces:**
- Produces: `prefetchNextEpisode(app: AppContext, session: HelperSession, episode: number): void` (fire and forget; the progress key is the next episode's `episodeAudioKey`).

- [ ] **Step 1: Write failing tests**: after `align` for episode 1 of a three-episode NAS session, the stand-in receives range reads for episode 2's clips with no request for episode 2; `GET /episodes/2/fetch` reports progress during that prefetch; after episodes 1, 2, 3 the clips of episode 1 are let go once episode 3's line-up starts only if neither 2 nor 3 uses them (three held); a failing prefetch (stand-in answers 503) leaves no error and episode 2's own `align` fetches again; the last episode prefetches nothing; a local disc never prefetches.
- [ ] **Step 2: Run** `npx vitest run --project encoder encoder/tests/server/align-routes.test.ts` — FAIL.
- [ ] **Step 3: Implement**: after the hold resolves in `fetchEpisodeClips`, call `prefetchNextEpisode` (same holder `session:<id>`, its own `AbortController` dropped when the session's next line-up starts for another episode); `keepLastEpisodes` keeps 3; failures logged once and swallowed.
- [ ] **Step 4: Run** the test — PASS. **Commit** `feat(encoder): fetch the next episode's clips while lining one up` (README; CHANGELOG line "On a NAS disc, the encoder's subtitle helper fetches the next episode while you line one up.").

### Task 2: NAS batch runner and pick status

**Files:**
- Create: `server/src/fansubs/batches.ts`, `server/src/fansubs/batches.test.ts`
- Modify: `server/src/fansubs/picks.ts` (stage reporting, options, interactive count, status)
- Test: `server/src/fansubs/picks.test.ts` (create; picks has no direct test yet)

**Interfaces:**
- Produces in `picks.ts`:
  - `type PickStage = 'downloading' | 'lining-up'`.
  - `interface PickOptions { readonly count?: boolean; readonly urgent?: boolean; readonly release?: ToshoRelease; readonly signal?: AbortSignal }` (defaults: `count: true`, `urgent: true`).
  - `FansubPicks.pick(personId: string, req: FansubPickRequest, opts?: PickOptions): Promise<FansubPick>` — a joined build never counts again; `opts.release` skips `tosho.byId`.
  - `FansubPicks.status(req: FansubPickRequest): PickStage | 'ready' | 'none'` (ready = kept in the store).
  - `FansubPicks.interactiveBuilding(): number` and `FansubPicks.whenNoInteractive(): Promise<void>` (resolves at once when 0).
  - `FansubPicks.countPick(personId: string): void` — public form of the hourly count (throws `TooManyPicks`).
- Produces in `batches.ts`:
  - `interface BatchTarget { readonly episode: number; readonly discKey: string; readonly playlistId: string; readonly fileId: number; readonly track: number }`.
  - `type BatchItemStatus = 'queued' | 'downloading' | 'lining-up' | 'ready' | 'failed'`.
  - `class FansubBatches` with `constructor(opts: { picks: FansubPicks; tosho: Tosho; targets: (req: FansubBatchRequest, release: ToshoRelease) => BatchTarget[]; now?: () => number; log?: (m: string) => void })`,
    `preview(personId, req): Promise<number>`, `start(personId, req): Promise<FansubBatch>`, `get(personId, id): FansubBatch | null`, `stop(personId, id): FansubBatch | null`.
  - Errors: `NothingToGet`, `BatchRunning` (with `id`), reuse `TooManyPicks` and `PickNotFound`.
  - `FansubBatchRequest`, `FansubBatch`, `FansubBatchItem` come from `@seikou/nas/nas-api` (Task 3 adds them; this task defines them there first, see Step 1).

- [ ] **Step 1: Add wire types** to `packages/nas/src/nas-api.ts` (doc comments; `@internal` not needed, the app imports them):
  - `FansubBatchRequest { releaseId: number; trackName: string; discKey: string; playlistId: string }`
  - `FansubBatchItem { episode: number; discKey: string; playlistId: string; status: 'queued'|'downloading'|'lining-up'|'ready'|'failed'; pickId?: string; reason?: 'stopped'|'unavailable'|'not-found'|'empty' }`
  - `FansubBatch { id: string; state: 'running'|'done'|'stopped'; items: readonly FansubBatchItem[] }`
  - `FansubPickStatus { stage: 'downloading'|'lining-up'|'ready'|'none' }`
  Run `npm run devsite:model` after (packages changed).
- [ ] **Step 2: Write failing pick tests** (`picks.test.ts`, fake `tosho` and `cache`, a stand-in aligner through `discs`/`lookup` returning UNSURE):
  - `a pick with count false does not count`: 21 picks with `{ count: false }` for one person all resolve.
  - `a joined build counts once`: two concurrent `pick` calls for one request → `byId` called once, one count.
  - `status steps downloading, lining-up, ready` observed while a gated fake download and aligner hold.
  - `whenNoInteractive waits for an urgent build and not for a non-urgent one`.
- [ ] **Step 3: Run** `npx vitest run server/src/fansubs/picks.test.ts` — FAIL.
- [ ] **Step 4: Implement** in `picks.ts`: a `stages` map keyed by pick id updated by `build` (downloading before the first `fetchTrack`, lining-up before `alignOn`); `paced = { urgent: opts.urgent ?? true, signal }`; interactive builds tracked in a set with waiters; `count` only when `opts.count !== false` and the build is new.
- [ ] **Step 5: Write failing batch tests** (`batches.test.ts`, a fake `picks` with gated picks):
  - `start counts one pick and lists later episodes first`: playing episode 3 of 6 → items in order 4, 5, 6, 1, 2; `countPick` called once; each item's `pick` called with `{ count: false, urgent: false }` and the release.
  - `at most three items build at once`.
  - `holds back while an interactive pick builds` (Review Focus 2): `whenNoInteractive` pending → no new item starts until it resolves.
  - `an unavailable source fails the item and the batch goes on` (Review Focus 3): one item's pick rejects `SourceUnavailable` → `failed`/`unavailable`, others `ready`, state `done`.
  - `stop fails what isn't ready with stopped`.
  - `one running batch per person` → second `start` rejects `BatchRunning`; `another person's batch is not found` → `get` returns null.
  - `more than 60 targets keeps the first 60`; `no target rejects NothingToGet`; `a finished batch is forgotten after an hour` (injected clock).
  - `Up next joins a building item` (Review Focus 1): while item 4 builds, a direct `picks.pick` for its request resolves with the same pick and `byId`/count are not called again (use the real `FansubPicks` with fakes for this one).
- [ ] **Step 6: Run** `npx vitest run server/src/fansubs/batches.test.ts` — FAIL.
- [ ] **Step 7: Implement** `FansubBatches`: `byId` once per batch (non-urgent), `targets` from the injected function, order later-then-earlier relative to the playing episode, a `Semaphore(3)` from `@seikou/fansubs/semaphore`, `await picks.whenNoInteractive()` before each item starts, item status from `picks.status` on read, ids `crypto.randomUUID()`, an `AbortController` per batch for stop.
- [ ] **Step 8: Run** both test files — PASS. **Commit** `feat(server): season batches of viewer picks and a pick's progress`.

### Task 3: NAS batch routes, wiring and client calls

**Files:**
- Modify: `server/src/routes/fansubs.ts`, `server/src/main.ts`, `server/README.md`
- Test: `server/src/routes/fansubs.test.ts`
- Modify: `src/ui/nas/nas-client.ts`, `src/ui/nas/wire-compat.ts`; Test: `src/ui/nas/nas-client.test.ts` (or the file that tests `pickFansub` today)

**Interfaces:**
- Consumes: Task 2's `FansubBatches`, `FansubPicks.status`.
- Produces: routes `GET fansubs/batches/preview?releaseId&trackName&discKey&playlistId` → `{ count }`; `POST fansubs/batches` → 201 `FansubBatch`; `GET fansubs/batches/<id>`; `DELETE fansubs/batches/<id>` → 200 `FansubBatch`; `GET fansubs/picks/status?fileId&track&discKey&playlistId` → `FansubPickStatus`. `NasClient.batchPreview(req): Promise<number>` (0 on 404), `startBatch(req): Promise<FansubBatch>`, `batch(id): Promise<FansubBatch>`, `stopBatch(id): Promise<FansubBatch>`, `pickStatus(req: FansubPickRequest): Promise<FansubPickStatus['stage']>` ('none' on 404).

- [ ] **Step 1: Write failing route tests**: preview count for an owner over a two-episode made-up season (`Lantern Road`); a guest behind a closed gate gets `{ count: 0 }` and POST 409 `nothing-to-get`; POST 429 `too-many` past the limit; 409 `batch-running` with `id`; GET by another person 404; DELETE stops; `picks/status` answers `none` then `ready`; malformed bodies 400; wrong methods 405.
- [ ] **Step 2: Run** `npx vitest run server/src/routes/fansubs.test.ts` — FAIL.
- [ ] **Step 3: Implement** the routes in `viewer` (`what === 'batches'`, and `picks/status` before the `picks/<id>/…` shapes). The `targets` function in `main.ts` (or a helper in `routes/fansubs.ts` beside `matchedFile`): find the unit holding `(discKey, playlistId)` with `titleUnits`, then for each other episode of that unit the release file whose `episodeOfFile`/`seasonEpisode` matches and its ASS track with `sameTrack(track, trackName)`; target the unit episode's disc (`lookup.discKey(e.discId)`) and playlist. Update the doc comment's route list and `server/README.md`. A disc playing that is not the unit's own copy (another edition than the catalogue's preferred one) finds no unit episode and so no targets: the button doesn't show there; add that to `docs/known-issues.md` as a known limit.
- [ ] **Step 4: Run** route tests — PASS.
- [ ] **Step 5: Write failing client tests** for the five calls, including 404 → `0` / `'none'` for an older NAS.
- [ ] **Step 6: Implement** them in `NasClient` (no change to `wire-compat.ts` unless an answer needs reshaping).
- [ ] **Step 7: Run** `npx vitest run src/ui/nas/nas-client.test.ts server/src/routes/fansubs.test.ts` — PASS. **Commit** `feat(server): routes for season batches and pick progress`.

### Task 4: Player: stepped bar, season button and batch row

**Files:**
- Create: `src/ui/nas/fansub-batch-model.ts` (pure), `src/ui/nas/fansub-batch-model.test.ts`
- Create: `src/ui/nas/use-fansub-batch.ts` (polling hook)
- Modify: `src/ui/ToshoSearch.tsx` (`ToshoSearch` interface and tracks step), `src/ui/SubtitleMenu.tsx` (the row), `src/ui/PlayerScreen.tsx` (wiring), `src/ui/styles.css`
- Test: `src/ui/ToshoSearch.test.tsx`, `src/ui/SubtitleMenu.test.tsx`
- Modify: `docs/nas.md` (Search Anime Tosho… section), `CHANGELOG.md`

**Interfaces:**
- Consumes: Task 3's `NasClient` calls.
- Produces: `ToshoSearch` gains `pickStage(fileId: number, track: number): Promise<'downloading'|'lining-up'|'ready'|'none'>`, `otherEpisodes(releaseId: number, trackName: string): Promise<number>`, `startBatch(releaseId: number, trackName: string): Promise<void>`. Pure model: `batchSummary(b: FansubBatch): { ready: number; failed: number; total: number; fraction: number; text: string }` (text `Subtitles for 11 episodes` and `5 ready · 1 failed`), `pollMs(menuOpen: boolean): number` (2000 / 10000), `PICK_STEPS = ['Downloading', 'Lining up']`.

- [ ] **Step 1: Write failing model tests**: `batchSummary` for 11 items with 5 ready and 1 failed → `fraction` 5/11 and the texts above; `pollMs(true) === 2000`, `pollMs(false) === 10000`.
- [ ] **Step 2: Run** `npx vitest run src/ui/nas/fansub-batch-model.test.ts` — FAIL; **implement**; PASS.
- [ ] **Step 3: Write failing component tests**:
  - `ToshoSearch.test.tsx`: while `pick` is pending and `pickStage` answers `downloading` then `lining-up`, a `progressbar` named `Subtitle pick` shows step 1 then 2 of 2 (polled every 1 s, fake timers); after the pick is placed and `otherEpisodes` answers 11, a button `Also get the other 11 episodes` shows; with 0 there is none; clicking it calls `startBatch` once.
  - `SubtitleMenu.test.tsx`: a running batch shows a row with a `progressbar` (value 5, max 11), the text `5 ready · 1 failed` and a `Stop` button that calls `stopBatch`; a finished batch keeps the row until `Dismiss`.
- [ ] **Step 4: Implement**: the stepped bar replaces the `LINING_UP` text; the button below the tracks; `useFansubBatch(nas, batchId, menuOpen)` polls `nas.batch` at `pollMs`, stops when the state isn't `running`; `PlayerScreen` keeps the current batch id per disc open and passes `toshoSearch` the three new functions (for an encode, the encode's source disc and playlist, as `release` already does). Use existing tokens for the bar (`--laser` fill).
- [ ] **Step 5: Run** `npx vitest run src/ui/ToshoSearch.test.tsx src/ui/SubtitleMenu.test.tsx src/ui/nas/fansub-batch-model.test.ts` — PASS; `npm run typecheck` — clean.
- [ ] **Step 6: Commit** `feat(player): get a season's subtitles from one Anime Tosho pick, with progress` with the `docs/nas.md` paragraph and the CHANGELOG line "After picking an Anime Tosho track, the Subtitles menu can get the same track for the season's other episodes, with progress."

### Task 5: Encoder: queued, progressive release downloads

**Files:**
- Create: `encoder/src/subs/release-downloads.ts`, `encoder/tests/subs/release-downloads.test.ts`
- Modify: `encoder/src/subs/release-cache.ts` (`fetchTosho` takes progress and order; `get` sees partials)

**Interfaces:**
- Produces:
  - `type FileState = 'queued' | 'running' | 'done' | 'failed'`.
  - `interface ReleaseDownload { readonly key: string; readonly state: 'queued' | 'running' | 'done' | 'failed'; readonly files: readonly { id: string; state: FileState; tracks: number; tracksDone: number }[]; readonly reason?: string }`.
  - `class ReleaseDownloads { constructor(cache: ReleaseCache); request(toshoId: number, fileOrder: (files: readonly ToshoFile[]) => readonly number[], holder: string): ReleaseDownload; state(key: string): ReleaseDownload | null; release(key: string, holder: string): void; partial(key: string): CachedRelease | null }` — `request` attaches to a queued or running download (adding the holder and reordering the files still to come by the newest `fileOrder`); `release` drops a holder and cancels once none is left; one release runs at a time.
  - `ReleaseCache.fetchTosho(toshoId, signal?, hooks?: { order?: (files) => readonly number[]; onFile?: (partial: CachedRelease, fileId: string) => void; onTrack?: (fileId: string) => void })`, downloads at most 3 files' tracks at once through a `Semaphore(3)`; `ReleaseCache.get(key)` unchanged (committed only); `ReleaseDownloads.partial` serves in-progress files.

- [ ] **Step 1: Write failing tests** (fake `tosho` with gated downloads, made-up release `[grp] Lantern Road`):
  - `downloads files in the asked order and publishes each when done`: `partial(key).files` grows one file at a time with its tracks.
  - `at most three files download at once`.
  - `a second request attaches and reorders what is left` (Review Focus 5): each track downloaded once; the remaining files follow the newer order.
  - `releases queue one at a time`: the second release's state is `queued` until the first is done.
  - `the last holder's release cancels and writes no release.json` (Review Focus 4); a later `request` downloads it whole.
  - `a failed download keeps the files done so far and reports the reason`.
- [ ] **Step 2: Run** `npx vitest run --project encoder encoder/tests/subs/release-downloads.test.ts` — FAIL.
- [ ] **Step 3: Implement** `ReleaseDownloads` and the `fetchTosho` hooks; `release.json` still written by `commit` at the end; tracks and fonts written under the release folder as they arrive.
- [ ] **Step 4: Run** the new test and `encoder/tests/subs/release-cache.test.ts` — PASS. **Commit** `feat(encoder): download a release file by file, queued, with progress`.

### Task 6: Encoder routes for downloads

**Files:**
- Modify: `encoder/src/server/fansub-routes.ts` (fetch answers at once; new `GET /fansubs/downloads/<key>`, `DELETE /fansubs/downloads/<key>`; `GET /releases/<key>` and font route serve partials), `encoder/src/server/align-routes.ts` (track lookup through partials), `encoder/src/server/http.ts` or the app context holder for one `ReleaseDownloads` per app
- Modify: `encoder/src/server/README.md`
- Test: `encoder/tests/server/fansub-routes.test.ts` (or the existing file for these routes)

**Interfaces:**
- Consumes: Task 5's `ReleaseDownloads`.
- Produces: `POST /fansubs/fetch?offset=` answers `200` with `ReleaseAnswer & { download: ReleaseDownload | null }` at once (files listed with no tracks until done; `download: null` for a complete release); `GET /fansubs/downloads/<key>?offset=` the same shape, latest; `DELETE /fansubs/downloads/<key>` 204 (drops the session as holder). The session id is the holder. File order: `matchRelease` rows of the session at `offset`, matched files first by episode, the rest after.

- [ ] **Step 1: Write failing route tests**: fetch answers before the downloads finish, with `download.state` `running`; polling the downloads route shows files turning `done` and their tracks appearing in `files`; `align` on an episode whose file is done works while others still run; DELETE by the only session cancels; a complete release answers `download: null` with no request.
- [ ] **Step 2: Run** the test file — FAIL; **implement**; PASS.
- [ ] **Step 3: Commit** `feat(encoder): the helper's fetch answers at once and reports the download`.

### Task 7: Helper page: download state, early line-up and the queue

**Files:**
- Modify: `encoder/web/src/api-types.ts`, `encoder/web/src/api.ts` (`download(key, offset)`, `cancelDownload(key)`), `encoder/web/src/helper-model.ts` (`PooledRelease.download`, action `{ type: 'updateDownload'; answer: ReleaseAnswer & { download } }`, `canEnter`, `episodeReady(state, episode): boolean`), `encoder/web/src/steps/ReleaseStep.tsx`, `encoder/web/src/steps/MatchStep.tsx`, `encoder/web/src/steps/LineUpStep.tsx`, `encoder/web/src/SaveBar.tsx`, `encoder/web/src/styles.css`
- Create: `encoder/web/src/use-downloads.ts` (polls every 1 s while any pooled release has a running or queued download)
- Test: `encoder/web/src/helper-model.test.ts`, `steps/ReleaseStep.test.tsx`, `steps/MatchStep.test.tsx`, `steps/LineUpStep.test.tsx`, `SaveBar.test.tsx`
- Modify: `encoder/web/README.md`, `encoder/README.md` (helper section), `CHANGELOG.md`

**Interfaces:**
- Consumes: Task 6's answers.
- Produces: `episodeReady` true when the episode's chosen file is `done` in its release's download (or the release has no download); `canEnter(state, 3)` true once one episode has a ready chosen file with tracks, or `none`.

- [ ] **Step 1: Write failing model tests**: `updateDownload` fills in tracks of newly done files and episodes still without a file take their matched file once its tracks arrive (as `addRelease` does); `canEnter(state, 3)` true with one ready episode while others download; `episodeReady` false for a running file.
- [ ] **Step 2: Write failing component tests**:
  - ReleaseStep: a downloading release shows a `progressbar` named after the release (`7 of 24 tracks`), a second one shows `Queued`, a failed one its reason and `Try again`; removing a downloading release calls `cancelDownload`.
  - MatchStep/LineUpStep: an episode whose file downloads shows `Downloading subtitles…` with a bar; with the session's choice `Line up`, the step calls `align` for the episode on screen once its file turns done.
  - SaveBar: Save is disabled with `Waiting for subtitles to download` while a chosen track downloads.
- [ ] **Step 3: Run** the five test files — FAIL; **implement**; PASS. `npm run typecheck` clean.
- [ ] **Step 4: Commit** `feat(encoder): line up an episode as soon as its subtitles arrive, with progress` (READMEs; CHANGELOG line "The encoder's subtitle helper downloads a release episode by episode, shows its progress, and lets you line up an episode as soon as its subtitles arrive.").

### Task 8: Whole-branch checks

- [ ] **Step 1: Run** `npm run devsite:model && npm test` and `npx vitest run --project encoder` — PASS (note any timing-only flakes that pass alone).
- [ ] **Step 2: Run** `npx vitest run tests/documentation.test.ts tests/public-api.test.ts tests/examples.test.ts` and `npm run licence-check` — PASS.
- [ ] **Step 3: Run** `npx playwright test -c playwright.encoder.config.ts --project helper` and `npx playwright test tests/e2e/nas.spec.ts --project chromium` — PASS or skipped for missing tools; fix what this branch broke.
- [ ] **Step 4: Commit** any fixes `test: …` with what broke.
