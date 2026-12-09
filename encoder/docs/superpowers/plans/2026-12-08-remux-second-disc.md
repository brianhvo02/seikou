# Remux second disc (English dub and PGS) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Japanese disc's remux also carries the English dub and English PGS of the same episode on a US disc, lined up by matching the two discs' pictures and copied as they are.

**Architecture:** Discs get a release label and saved episode ranges; an index over the saved episode info pairs an episode with the same AniList episode on a differently labelled disc that has English audio. A new `encoder/src/second/` area fingerprints both episodes through vspipe, finds the frame offset from their scene-change signals and checks it window by window. The US side is then planned with `planRanges` over exactly the stretch that overlaps the Japanese episode, so the existing copy, FLAC and PGS code cuts it; its tracks are shifted by the lead (the time the US episode starts after the Japanese one) and muxed into the remux in the owner's order.

**Tech Stack:** TypeScript (strict), Node, VapourSynth/BestSource through `vspipe`, `@seikou/bdmv`, `@seikou/matroska`, React (encoder web), Vitest, Playwright.

**Spec:** `encoder/docs/superpowers/specs/2026-12-08-remux-second-disc-design.md` (and `2026-12-07-remux-design.md`, which it follows).

## Global Constraints

- No ffmpeg or MKVToolNix at run time; discs read with `@seikou/bdmv`, Matroska written with `@seikou/matroska`, decoding through VapourSynth with BestSource (`vspipe`). (Fixture builders may use ffmpeg, as the other `scripts/make-*-disc.ts` do.)
- The US streams are copied as they are (TrueHD, DTS-HD, AC-3, E-AC-3, DTS), cut only on their own frame boundaries (TrueHD from a major sync); LPCM goes to FLAC as the first disc's does. Never a re-encode.
- Track order and default names (spec §4), with `[<label>] ` before each: `[JPBD] Video`; `[JPBD] Original Audio`; `[USBD] English Dub`; `[JPBD] Cast Commentary`, `[JPBD] Staff Commentary`, then `[JPBD] Commentary 3`…; fansub ASS tracks; `[USBD] Full Subtitles`, `[USBD] Signs & Songs`; `[JPBD] Subtitles`. A name typed in Details wins; a saved name equal to the old default (`Video`, the language's English name such as `Japanese`, `<Language> (disc)`) counts as untyped.
- A disc with no label is never paired and keeps today's names; remuxes without a second disc are byte-for-byte as before.
- Release label: `/^[A-Za-z0-9]{1,8}$/`, stored once per disc at `<data>/chapters/<discKey>/disc.json` as `{"label": "JPBD"}`.
- Pairing (spec §5.1): same AniList id and episode number; a different label; the candidate has English (`eng`) audio and the first disc's kept audio has none; extras never paired; one candidate per disc (the playlist with the most titled episodes wins); profile switch `second` default `true`.
- Dual-audio release name: `{audio}` becomes `Dual-Audio.<audio>` (`Lantern.Road.S02.1080p.BluRay.Remux.Dual-Audio.FLAC2.0.H.264-grp`) when a second disc's audio is added. A job whose episodes don't all have a second disc is refused at queue time, naming the episodes.
- Line-up constants: fingerprints 64×36 greyscale; windows of 60 s; the first and last 120 s, and chapters named `Opening`, `OP`, `Ending`, `ED` (any case), may disagree. Refusal copy: `The <second label> episode differs from the <first label> one around <m:ss>.`
- Never a remux without the dub it was paired with: a pairing that can't be lined up or opened fails that episode.
- Public repo: made-up names only (Lantern Road); real-disc checks only through `fixtures/local/`.
- Every new file starts `// SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment naming no plan, task or ruling.

## Review Focus

1. A US disc whose episode starts later than the Japanese one (no logo, a shorter cold open): its tracks must begin later than 0, not be pulled to 0 (Task 5 test `lead`).
2. A US PGS track whose first display set is cut away by the trim: the track must start at the next Epoch Start or Acquisition Point, never on a Normal Case set (Task 6 test `pgs after trim`).
3. A play-all playlist and a per-episode playlist on one US disc both titled: one candidate, the play-all (Task 4 test `one per disc`).
4. Line-up on a lower-bitrate US picture with text drawn over the opening: the offset is found and the opening's windows still agree (Task 3 fixture test).
5. An older episode-info file with no `groups`: each titled chapter runs to the next titled chapter or the playlist's end (Task 2 test `inferred groups`).

---

## File structure

- `scripts/make-remux-pair-discs.ts` → `fixtures/synthetic/disc-pair-jp`, `disc-pair-us`, `disc-pair-us-cut` (Task 1).
- `encoder/src/plan/episode-info.ts` (+`groups`), `encoder/src/plan/disc-label.ts` (new), `encoder/src/second/episode-index.ts` (new) (Task 2).
- `encoder/src/second/fingerprint.ts`, `lineup.ts`, `lineup-cache.ts` (new) (Task 3).
- `encoder/src/second/pairing.ts`, `second-plan.ts` (new) (Task 4).
- `encoder/src/remux/track-names.ts` (new), `encoder/src/subs/record.ts`, `encoder/src/plan/audio-streams.ts`, `encoder/src/remux/release.ts` (Task 5).
- `encoder/src/remux/second-tracks.ts` (new), `encoder/src/remux/remux.ts`, `encoder/src/encode.ts`, `encoder/src/cli.ts` (Task 6).
- `encoder/src/server/profiles.ts`, `jobs.ts`, `release-routes.ts`, `episode-info-routes.ts` (Task 7).
- `encoder/web/src/…` Episodes, Settings, QueueDialog, MetadataPanel, QueuePage (Task 8).
- e2e, READMEs, CHANGELOG, spec status (Task 9).

---

### Task 1: The pair fixtures

**Files:**
- Create: `scripts/make-remux-pair-discs.ts`, `fixtures/synthetic/disc-pair-jp/`, `disc-pair-us/`, `disc-pair-us-cut/` (generated, committed), `fixtures/synthetic/README` entry
- Modify: `package.json` `fixture:synthetic` to run the new script

**Interfaces:**
- Produces, for later tasks' tests:
  - `disc-pair-jp`: playlist `00000`, 1920×1080 H.264 23.976, 4 chapters (episode 1 = chapters 1–2, episode 2 = chapters 3–4; chapter 1 and 3 are each episode's "opening", 30 s), audio: LPCM 2.0 `jpn` (main), LPCM 2.0 `jpn` (commentary), PG `jpn` (one stream).
  - `disc-pair-us`: playlist `00000` (play-all, both episodes) and `00001` (episode 2 alone, same clips); the same footage at about a third of the bitrate; a 3 s logo card before episode 1 (episode 1 starts 3 s later than on the JP disc); episode 2 starting 0.5 s **later** in its US chapter than in the JP one; text drawn over each opening (first 30 s); audio: AC-3 2.0 `eng`, LPCM 2.0 `jpn`; PG: two `eng` streams, the first with one display set per 4 s (full), the second with 3 display sets in the episode (signs).
  - `disc-pair-us-cut`: as `disc-pair-us` playlist `00000`, but 4 s removed from the middle of episode 2.
- Source footage must have scene changes: a sequence of distinct still/test patterns cut every 0.5–3 s (seeded, deterministic), never a single continuous pattern.

- [ ] **Step 1:** Write `scripts/make-remux-pair-discs.ts` on `tests/helpers/synthetic-disc.ts` (as `make-remux-hd-disc.ts` and `make-subs-disc.ts` build theirs; PG streams as `make-subs-disc.ts` makes them). Header lists what each disc holds, as the other scripts' headers do. Each disc ≤ 6 MB total (short episodes: 2 × 90 s).
- [ ] **Step 2:** Run `npx tsx scripts/make-remux-pair-discs.ts` and check with `npm run seikou-encode -- plan fixtures/synthetic/disc-pair-us --playlist 00000`: 4 chapters, AC-3 `eng` and LPCM `jpn`, 2 PG `eng`.
- [ ] **Step 3:** Commit `feat(fixtures): a Japanese and a US disc of the same made-up episodes, for the remux's second disc`.

### Task 2: Labels, saved groups and the episode index

**Files:**
- Modify: `encoder/src/plan/episode-info.ts` (`EpisodeInfo.groups`, `parseEpisodeInfo`)
- Create: `encoder/src/plan/disc-label.ts`, `encoder/src/second/episode-index.ts`, `encoder/src/second/README.md`
- Test: `encoder/tests/plan/episode-info.test.ts`, `encoder/tests/plan/disc-label.test.ts`, `encoder/tests/second/episode-index.test.ts`

**Interfaces:**
- Produces:
  - `EpisodeInfo.groups?: string` — the Episodes page's grouping as `resolvedSpec` writes it (`"1-2,3-4"`).
  - `episodeGroupsOf(info: EpisodeInfo, chapterCount: number): EpisodeSpec[]` in `episode-info.ts`.
  - `RELEASE_LABEL = /^[A-Za-z0-9]{1,8}$/`; `class DiscLabelStore { constructor(dataDir: string); read(discKey: string): Promise<string | null>; save(discKey: string, label: string | null): Promise<void> }` (null removes the file; a bad label throws `EpisodeInfoError('bad-info', …)`).
  - `interface EpisodeLocation { discKey: string; playlistId: string; spec: EpisodeSpec; titledEpisodes: number }`
  - `findEpisodeLocations(o: { dataDir: string; anilistId: number; episode: number; excludeDiscKey: string; chapterCount(discKey: string, playlistId: string): Promise<number | null> }): Promise<EpisodeLocation[]>` — every non-extra group whose first chapter's title has that AniList id and number, on discs other than `excludeDiscKey`; `chapterCount` is asked only for files with no `groups` (null skips the file).

- [ ] **Step 1: Tests.** `parseEpisodeInfo` keeps a valid `groups` and refuses `"3-1"` with `bad-info`; `episodeGroupsOf({titles:{'1':…, '3':…}}, 5)` → `[{from:1,to:2},{from:3,to:5}]` (test name `inferred groups`), and with `groups: "1,2-5"` → `[{from:1,to:1},{from:2,to:5}]`; `DiscLabelStore` round-trips `USBD`, refuses `US BD` and `ABCDEFGHI`, `save(key, null)` makes `read` null; `findEpisodeLocations` over a temp data dir with two discs finds episode 5 on the other disc only, skips an extra with that title, and reports `titledEpisodes` per playlist.
- [ ] **Step 2:** Run `npx vitest run encoder/tests/plan encoder/tests/second` — FAIL.
- [ ] **Step 3:** Implement. `episodeGroupsOf` prefers `groups` (through `parseEpisodeSpec`), else infers from the titled and extra-labelled first chapters, each running to the next such chapter or `chapterCount`.
- [ ] **Step 4:** Run the tests — PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(encoder): discs get a release label and episode info keeps its groups`.

### Task 3: Fingerprints and the line-up

**Files:**
- Create: `encoder/src/second/fingerprint.ts`, `encoder/src/second/lineup.ts`, `encoder/src/second/lineup-cache.ts`
- Modify: `encoder/src/second/README.md`
- Test: `encoder/tests/second/lineup.test.ts` (pure, synthetic signals), `encoder/tests/second/fingerprint.test.ts` (fixture; skips without `vspipe`)

**Interfaces:**
- Consumes: `EpisodePlan`, `VpyOptions` (`pipeline/vpy.ts`), `findTools`.
- Produces:
  - `FINGERPRINT_WIDTH = 64`, `FINGERPRINT_HEIGHT = 36`
  - `interface Fingerprints { fpsNum: number; fpsDen: number; frames: Float32Array[] }` — each frame's 2304 luma values with its mean subtracted and divided by its standard deviation (a flat frame stays all zeros).
  - `buildFingerprintScript(plan: EpisodePlan, opts: VpyOptions): string` — the same source and frame slicing as `buildVideoScript`, resized to 64×36 `GRAY8`.
  - `fingerprintEpisode(plan: EpisodePlan, tools: { vspipe: string }, cacheDir: string, signal?: AbortSignal): Promise<Fingerprints>` — `vspipe` raw output read in 2304-byte frames; a count short of `plan.frameCount` rejects naming both.
  - `class LineUpError extends Error { code: 'frame-rate' | 'no-match' | 'differs'; atMs?: number }`
  - `interface LineUp { offsetFrames: number; windows: { fromFrame: number; toFrame: number; agrees: boolean; closeness: number }[] }` — `offsetFrames` is the second episode's frame index that shows the first episode's frame 0 (negative when the second starts later).
  - `lineUp(first: Fingerprints, second: Fingerprints, o: { excused: readonly { fromFrame: number; toFrame: number }[]; labels: { first: string; second: string } }): LineUp` — throws `LineUpError`. `excused` is the named opening/ending chapters' frames; the first and last 120 s are always excused.
  - `class LineUpCache { constructor(dataDir: string); get(key: string): Promise<LineUp | null>; put(key: string, l: LineUp): Promise<void> }` at `<data>/lineups/<key>.json`; `lineUpKey(first: {discKey, playlistId, spec}, second: {discKey, playlistId, spec}): string` (sha1 hex).

- [ ] **Step 1: Pure tests** (`lineup.test.ts`), built from random frames with scene cuts: second = first with 72 logo frames prepended → `offsetFrames` 72, all windows agree; second starting 12 frames later → `-12`; second with every frame's values scaled ×0.8 and noise added → same offset; text-like change (a block of values replaced) over frames 0–720 → still agrees (scene timing decides); 96 frames removed at the middle → throws `differs` with `atMs` within 60 s of the cut and the message `The USBD episode differs from the JPBD one around 1:23.` form; different `fpsDen` → `frame-rate`; unrelated second → `no-match`.
- [ ] **Step 2:** Run — FAIL.
- [ ] **Step 3: Implement `lineUp`.** Scene signal: per frame, mean absolute difference from the previous frame. Coarse offset: the lag in [−(30 s of frames), +(5 min of frames)] maximising the normalised cross-correlation of the two signals; `no-match` when the peak's correlation is under 0.5. Each 60 s window of the first episode is lined up again within ±2 s around the coarse offset; it agrees when its own peak lag equals the coarse one (±1 frame). Any non-excused window that disagrees throws `differs` with `atMs` = the window's start. `closeness` = mean absolute fingerprint difference at the coarse offset (recorded only). These thresholds are starting values; adjust them on the fixtures and the owner's real pair, and write the measured values into the README.
- [ ] **Step 4:** `fingerprint.test.ts` (skips without `vspipe`): fingerprints of `disc-pair-jp` episode 1 have `plan.frameCount` frames; `lineUp` of JP episode 1 against US playlist `00000` episode 1 gives `offsetFrames` 72 (3 s logo at 24000/1001, ±1); episode 2 gives −12 (±1); against `disc-pair-us-cut` episode 2 throws `differs`.
- [ ] **Step 5:** Run — PASS; commit `feat(encoder): the remux lines a second disc's episode up by its pictures`.

### Task 4: Pairing and the second plan

**Files:**
- Create: `encoder/src/second/pairing.ts`, `encoder/src/second/second-plan.ts`
- Test: `encoder/tests/second/pairing.test.ts`, `encoder/tests/second/second-plan.test.ts`

**Interfaces:**
- Consumes: Task 2's `findEpisodeLocations`, `DiscLabelStore`; Task 3's `LineUp`; `planRanges`, `TimeRange`.
- Produces:
  - `interface SecondSource { discKey: string; playlistId: string; episodeSpec: string /* one group, as "a-b" */; label: string }`
  - `findSecondSources(o: { dataDir: string; discKey: string; episodes: readonly { index: number; anilistId: number | null; episode: number | null; extra: boolean }[]; firstHasEnglish: boolean; hasEnglishAudio(discKey: string, playlistId: string): Promise<boolean>; chapterCount(discKey: string, playlistId: string): Promise<number | null> }): Promise<Map<number, SecondSource[]>>` — by episode index; empty list for no candidate; nothing at all when this disc has no label or `firstHasEnglish`.
  - `planSecond(o: { first: EpisodePlan; secondPlaylist: Playlist; secondProbes: Map<string, ClipProbe>; secondPmts: Map<string, PmtInfo>; secondEpisodeStartMs: number; secondFrameCount: number; offsetFrames: number; audio: readonly Pick<SelectedAudio, 'pid' | 'sampleRate'>[] }): { plan: EpisodePlan; leadMs: number }` — plans the second disc's stretch that overlaps the first episode: from second frame `max(0, offsetFrames)` to `min(secondFrameCount, offsetFrames + first.frameCount)`, by `planRanges`; `leadMs = max(0, -offsetFrames) × frame duration`, rounded to the millisecond.

- [ ] **Step 1: Tests.** Pairing over a temp data dir: labels `JPBD`/`USBD` pair; same label → none; first disc unlabelled → none; `firstHasEnglish` → none; candidate without English → none; extra → none; two playlists of one disc (`titledEpisodes` 2 and 1) → one source, the play-all (test name `one per disc`); two US discs → two sources. `planSecond` on `disc-pair-us`: offset 72 → plan starts 3 s into the US episode, `leadMs` 0; offset −12 → plan starts at the US episode's start, `leadMs` 501 (test name `lead`); the plan's `frameCount` never exceeds the first's.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** PASS + typecheck.
- [ ] **Step 5:** Commit `feat(encoder): an episode finds its second disc and is planned on the stretch it shares`.

### Task 5: Names, record rows and the dual-audio name

**Files:**
- Create: `encoder/src/remux/track-names.ts`
- Modify: `encoder/src/subs/record.ts` (`RecordMetadata.pgs?`, `RecordMetadata.second?`, parse/validate), `encoder/src/plan/audio-streams.ts` (`selectSecondAudio`), `encoder/src/disc/pgs.ts` (names and kept from the record), `encoder/src/remux/release.ts` (`dualAudio`)
- Test: `encoder/tests/remux/track-names.test.ts`, `encoder/tests/subs/record.test.ts`, `encoder/tests/plan/audio-streams.test.ts`, `encoder/tests/remux/release.test.ts`

**Interfaces:**
- Produces:
  - `RecordMetadata.pgs?: { pid: number; name: string; language: string; included: boolean }[]` (first disc's PGS, in order; absent = all kept, default names).
  - `interface SecondChoice { language: string; nth: number /* 1-based within that language */; name: string; included: boolean; forced?: boolean }`; `RecordMetadata.second?: { audio: SecondChoice[]; pgs: SecondChoice[] }`.
  - `labelledName(label: string, name: string): string` → `[USBD] English Dub`.
  - `defaultFirstAudioNames(label: string, audio: readonly { language: string }[]): string[]` → `[JPBD] Original Audio`, then `[JPBD] Cast Commentary`, `[JPBD] Staff Commentary`, `[JPBD] Commentary 3`… for the further streams.
  - `isOldDefaultName(name: string, language: string, kind: 'video' | 'audio' | 'pgs'): boolean`.
  - `selectSecondAudio(playlist: Playlist, choice: SecondChoice[] | undefined, label: string): SelectedAudio[]` — default: the first `eng` stream, named `[<label>] English Dub`, never default; with a choice, the kept ones by language and `nth`; refuses (`Error` naming the disc label) when none is found.
  - `signsStreamIndex(displaySetCounts: readonly number[]): number | null` — among two counts, the index of one under a quarter of the other, else null.
  - `releaseTokens(…, o?: { dualAudio?: boolean })` → `audio: 'Dual-Audio.FLAC2.0'` when set.

- [ ] **Step 1: Tests.** `defaultFirstAudioNames('JPBD', [jpn, jpn, jpn, jpn])` → the four names above; `isOldDefaultName('Japanese','jpn','audio')` true, `'Main'` false, `'Japanese (disc)'` for pgs true; record parse round-trips `pgs` and `second` and refuses `nth: 0`; `selectSecondAudio` on `disc-pair-us` → one AC-3 `eng` named `[USBD] English Dub`, `isDefault` false; `signsStreamIndex([22, 3])` → 1, `([10, 8])` → null; `releaseTokens` with `dualAudio` → `Dual-Audio.FLAC2.0`, without it unchanged.
- [ ] **Step 2–4:** FAIL, implement, PASS + typecheck + `npx vitest run tests/documentation.test.ts`.
- [ ] **Step 5:** Commit `feat(encoder): labelled track names, PGS and second-disc rows in the record, and the dual-audio name`.

### Task 6: Writing the second disc's tracks

**Files:**
- Create: `encoder/src/remux/second-tracks.ts`
- Modify: `encoder/src/remux/remux.ts` (`PlanRemuxOptions.second`, track order), `encoder/src/mux/plan-mux.ts` (extra audio and subtitle tracks in place), `encoder/src/encode.ts` (run wiring, events), `encoder/src/cli.ts` (`--second`, `--second-playlist`, `--no-second`), `encoder/README.md`, `encoder/src/remux/README.md`
- Test: `encoder/tests/remux/second-tracks.test.ts`, `encoder/tests/remux/remux-second.test.ts` (skips without `vspipe`/`flac`), `encoder/tests/cli.test.ts`

**Interfaces:**
- Consumes: Tasks 2–5.
- Produces:
  - `interface SecondTracks { plan: EpisodePlan; audio: readonly SelectedAudio[]; pgs: readonly MkvSubtitleTrack[]; leadMs: number; endMs: number; label: string }`
  - `shiftAudioPackets(packets: AsyncIterable<MkvAudioPacket>, leadMs: number, endMs: number): AsyncIterable<MkvAudioPacket>` — adds `leadMs` to each `timeMs` (48 kHz-sample packets: `leadMs × 48` samples), drops packets starting at or after `endMs`.
  - `shiftPgsTrack(track: MkvSubtitleTrack, leadMs: number, endMs: number): MkvSubtitleTrack`.
  - `PlanRemuxOptions.second?: SecondTracks`; tracks written in spec §4's order.
  - Encode events: `{ kind: 'second-lined-up', episode: number, offsetMs: number, trimmedStartMs: number, leadMs: number }`.
  - CLI: `encode … --remux [--second <disc> --second-playlist <id>] [--no-second]`; with neither, `nas:` and saved local pairings are found by `findSecondSources`; a local second disc must be named by `--second`.

- [ ] **Step 1: Tests.** `shiftAudioPackets` with lead 501 moves `timeMs` 0 → 501 and drops a packet at `endMs`; `shiftPgsTrack` drops sets past `endMs` (test `pgs after trim`: when the trim cut the first set, the track starts at the next Epoch Start or Acquisition Point). Fixture remux (`remux-second.test.ts`): `disc-pair-jp` episodes 1–2 labelled `JPBD`, `disc-pair-us` labelled `USBD`, titled alike in a temp data dir → each MKV's tracks in order: `[JPBD] Video`, `[JPBD] Original Audio` (FLAC), `[USBD] English Dub` (AC-3, its first block at 0 ms for episode 1 and 501 ms for episode 2, ±1), `[JPBD] Cast Commentary`, `[USBD] Full Subtitles`, `[USBD] Signs & Songs` (forced), `[JPBD] Subtitles`; the folder name holds `Dual-Audio.FLAC2.0`. Against `disc-pair-us-cut`, episode 2 fails with the `differs` message and episode 1's file is kept. CLI: `--no-second` gives today's track list.
- [ ] **Step 2–4:** FAIL, implement, PASS. LPCM on the US side goes through `buildAudioScript` on the second plan into `flacChain`, then `shiftAudioPackets`. The line-up runs after both discs' clips are held and before any tool of the remux starts; its result comes from `LineUpCache` when present.
- [ ] **Step 5:** Commit `feat(encoder): a remux writes a second disc's English dub and PGS beside the first disc's`.

### Task 7: The app's backend

**Files:**
- Modify: `encoder/src/server/profiles.ts` (`RemuxSettings.second: boolean`, default `true`), `encoder/src/server/jobs.ts` (`Job.remux.second`, queue-time pairing, mixed refusal, `jobCli`, NAS fetch of the second disc, runner events), `encoder/src/server/release-routes.ts` (preview lists sources), `encoder/src/server/episode-info-routes.ts` (label GET/PUT, `groups` saved), `encoder/src/nas/fetch.ts` (room check counts both discs), `encoder/src/server/README.md`
- Test: `encoder/tests/server/profiles.test.ts`, `jobs.test.ts`, `releases.test.ts`, `episode-info-routes.test.ts`

**Interfaces:**
- Produces (wire):
  - `GET/PUT /api/discs/<key>/label` → `{ label: string | null }`; bad label 400 `bad-info` field `label`.
  - Episode info PUT accepts `groups`.
  - Remux preview answer gains `sources: { episode: number; candidates: { discKey: string; playlistId: string; label: string; discLabel: string /* the library's name for it */; episodeSpec: string }[]; chosen: number | null }[]`.
  - `POST /api/jobs` with `second?: Record<string /* episode index */, { discKey: string; playlistId: string } | null>` for an episode with several candidates; 400 `second-choice` field `second` when one is missing; 409 `second-mixed` with `episodes` when some episodes have a second disc and some don't.
  - `Job.remux.second?: Record<string, SecondSource>`; `jobCli` adds `--second <disc|nas:KEY> --second-playlist <id>` (one job per second disc: a job whose episodes come from two US discs prints one line per disc with `--only`).
  - Job events: `second-lined-up` shown per episode; a `LineUpError` fails the episode with its message.

- [ ] **Step 1: Tests.** Profile `second` defaults to `true` and round-trips `false`; label route round-trip and 400; preview lists one candidate for `disc-pair-jp` episode 1 when `disc-pair-us` is labelled `USBD` and titled; a job with `second: false` profile has no pairing; the mixed case gives 409 `second-mixed` naming the unpaired episode; `jobCli` carries `--second` and `--second-playlist`; a second disc gone at run time fails the episode with `The USBD disc can't be opened` and never writes the file without the dub.
- [ ] **Step 2–4:** FAIL, implement, PASS + typecheck + documentation test.
- [ ] **Step 5:** Commit `feat(encoder): the app pairs a remux with its second disc when it is queued`.

### Task 8: The app's pages

**Files:**
- Modify: `encoder/web/src/api-types.ts`, `app/app-api.ts`, `app/EpisodesPage.tsx` (label field, saves `groups`), `app/SettingsPage.tsx` (switch), `app/QueueDialog.tsx` (sources line, picker), `metadata/MetadataPanel.tsx` + `metadata/metadata-model.ts` (PGS rows for both discs, second-disc audio rows, forced tick on PGS), `app/QueuePage.tsx` (line-up line), `encoder/web/README.md`, `styles.css`
- Test: matching `*.test.tsx` beside each

**Interfaces:**
- Consumes: Task 7's wire.
- Copy (exact):
  - Episodes page field label `Release label`, hint `Names this disc's tracks, such as JPBD or USBD. A disc with a label can take another release's English tracks.`; error `Letters and digits, up to 8`.
  - Settings switch `Add a second release's tracks`, hint `A Japanese disc's remux also takes the English dub and English subtitles of the same episode from a US disc.`
  - Queue dialog per episode: `English tracks from <discLabel> (<label>), episode <n>`; none: `No second release has this episode`; several: a select labelled `Second release for episode <n>`.
  - Job page per episode: `Lined up with <label>: <offset> s` and, when trimmed, `, <s> s cut at the start`; when it starts later, `, starts <s> s in`.

- [ ] **Step 1: Tests** for each piece of copy above and for the requests sent (`saveEpisodeInfo` carries `groups`; `createJob` carries `second` only when a select was used; Details saves `pgs` and `second` rows).
- [ ] **Step 2–4:** FAIL, implement, PASS; `npm run encoder:web:build`.
- [ ] **Step 5:** Commit `feat(encoder): the app's pages label discs and show where a remux's English tracks come from`.

### Task 9: End to end and docs

**Files:**
- Modify: `encoder/tests/e2e/app.spec.ts`, `playwright.encoder.config.ts` (library adds `disc-pair-jp`, `disc-pair-us`), `encoder/README.md`, `encoder/src/second/README.md`, `CHANGELOG.md` (one line under Unreleased › Added), the spec's status line, `CLAUDE.md`'s encoder command line if `--second` belongs there

- [ ] **Step 1:** App e2e (skips without `vspipe`/`flac`): label both discs, title their episodes, queue a remux of `disc-pair-jp` with a remux profile, see `English tracks from … (USBD), episode 1`, run it, and check the file names hold `Dual-Audio` and the job page shows the line-up line.
- [ ] **Step 2:** Docs: the encoder README's remux and app sections (labels, pairing, order and names, `--second`/`--no-second`, refusals); CHANGELOG `**A second disc in remuxes:** …`; spec status `built`.
- [ ] **Step 3:** Run `npx vitest run --project encoder`, `npm run typecheck`, `npx vitest run tests/documentation.test.ts`, `npm run licence-check`, the app e2e. Commit `test(encoder): a remux with a second disc, end to end` and `docs(encoder): a remux's second disc`.
- [ ] **Step 4:** Real-disc check (owner's, through `fixtures/local/`, never committed): one Japanese and one US disc of a show the owner holds; report the measured offsets, windows' agreement and whether the thresholds held.
