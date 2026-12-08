# Encoder Remux, Stage 3 (the App) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The encoder app makes remuxes. This covers:
- Remux profiles;
- a queue dialog that asks for the release base and shows the names it will write;
- extra marking on the Episodes page;
- remux jobs in the queue, beside encodes.

**Architecture:**
- The CLI already remuxes (`encodeEpisodes` with `remux`, `checkRemuxRun`, `releasePaths`).
- This stage carries a remux through the app's layers:
  - a profile kind;
  - a job's `remux` part and its runner path;
  - a release store and a preview route on the backend;
  - the Settings, Episodes, queue dialog and Queue pages on the web.
- The web declares its own copies of the wire types (`encoder/web/src/api-types.ts`), as it does today.

**Tech Stack:** TypeScript, Node (`encoder/src/server`), React (`encoder/web`), Vitest with jsdom and @testing-library/react, Playwright (`playwright.encoder.config.ts`).

**Spec:** `encoder/docs/superpowers/specs/2026-12-07-remux-design.md`, §6.2–6.4. Stages 1 and 2 are on main (849c2b47). Their plans are `2026-12-07-remux-stage-1.md` and `2026-12-08-remux-stage-2.md`.

## Global Constraints

- New files start with `// SPDX-License-Identifier: LGPL-3.0-or-later`.
- Every export has a doc comment, and no comment names plans, tasks, stages or rulings (`tests/documentation.test.ts`).
- Public repo: tests and fixtures use made-up names (Lantern Road, Starfall Wanderer, group `grp`), never a real show or group.
- Seikou's server, player and NAS wire do not change (§7). `packages/` is not touched.
- A Remux profile's destination is a folder only. A remux never goes to the NAS in this stage (§2, §6.4).
- **Remux profile settings:** only a release tail, plus whether PGS go in (`pgs`). The default tail is `{res}.BluRay.Remux.{audio}.{video}` (the CLI's `DEFAULT_TAIL`, `encoder/src/cli.ts:103`). The tail and base are checked by `checkReleasePart` (`encoder/src/remux/release.ts:115`).
- **Extra labels** match `EXTRA_LABEL` (`encoder/src/plan/episode-info.ts:72`, `/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/`). They are keyed by the group's first playlist chapter, as stored today.
- Old `profiles.json` and `jobs.json` files keep loading. A stored profile or job with no kind is an encode.
- **Remux jobs:**
  - They share the one queue with encodes, one job at a time.
  - `jobCli` prints a remux job as the `seikou-encode encode … --remux --release BASE --tail TAIL --out DIR` command, with no encode-only flags.
  - A remux needs `vspipe` and `flac` (`findTools(env, { remux: true })`), as the CLI does.
- **Server errors** are `{error, message, field?}`. The web shows a field's error beside its input and anything else in the dialog's `role="alert"` paragraph (`encoder/web` conventions).
- **Docs:**
  - `encoder/README.md` (the app section) and `encoder/src/server/README.md` (routes) describe what changed.
  - `CHANGELOG.md` gets one line under Unreleased, in people's terms.
  - The spec's status says the app stage is built.

## Review Focus

1. **A saved profile from before this change** (no kind) must load as an Encode profile, unchanged. So must a queued or finished job in `jobs.json`. Test: Task 1 `loads a stored profile with no kind as an encode`; Task 4 `loads a stored job with no remux part`.
2. **Two remux jobs for the same release folder.** A second job must add to the folder the first writes, never be refused as "in use" because it shares a folder. It is refused only when it would write a file of the same name while the first job is queued or running. Test: Task 4 `a second remux job into the same release folder is accepted when its files differ`.
3. **An extra on the Episodes page has no episode number.** Neither the queue dialog nor the NAS-title gate may count it as missing a title, and the remux names it `<base>.<label>.<tail>`. Test: Task 3 `an extra row needs no title`; Task 5 `lists an extra under Extras/`.
4. **Saving names on the Episodes page after marking an extra** must keep the label. A label must also survive on a chapter that starts no row after the grouping changes. Test: Task 3 `keeps extras through a name save` and `keeps a label whose chapter no longer starts a group`.
5. **The preview on a NAS disc** must not fetch whole clips. It reads only what probing already fetched (the clips' heads). A token it can't fill from them is shown as written (`{audio}`), with a note that the run fills it. Test: Task 2 `fills from clip heads only` and `leaves a token it can't read`.

---

### Task 1: Profile kind (backend)

**Files:**
- Modify: `encoder/src/server/profiles.ts` (types, `DEFAULT_SETTINGS`, `parseSettings`, `ProfileStore`)
- Modify: `encoder/src/server/profile-routes.ts` (the doc comment's field list)
- Modify: every reader of `EncodeSettings` that needs narrowing: `encoder/src/server/jobs.ts` (`parseStoredJob`, `add`, `runEncode`, `jobCli`) and `encoder/src/server/test-encode.ts`
- Test: `encoder/tests/server/profiles.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** What a profile makes. */
  export type OutputKind = 'encode' | 'remux';
  export interface EncodeSettings { readonly kind: 'encode'; /* today's fields */ }
  export interface RemuxSettings { readonly kind: 'remux'; readonly tail: string; readonly pgs: boolean }
  export type ProfileSettings = EncodeSettings | RemuxSettings;
  export interface Profile { id: string; name: string; builtIn: boolean; settings: ProfileSettings }
  export function parseSettings(value: unknown): ProfileSettings;
  export const DEFAULT_REMUX_TAIL = '{res}.BluRay.Remux.{audio}.{video}';
  ```
  - `parseSettings` reads `kind` (missing means `'encode'`; anything else is `ProfileError(400, 'bad-setting', …, 'kind')`).
  - For a remux, `tail` is checked with `checkReleasePart(tail, 'tail')`; on failure that is `ProfileError(400,'bad-setting',message,'tail')`. A missing `tail` takes `DEFAULT_REMUX_TAIL`.
  - Encode-only fields beside `kind: 'remux'` are ignored and not stored.
  - The CLI's `DEFAULT_TAIL` imports `DEFAULT_REMUX_TAIL` (one copy).
- **Test profiles** (`test-encode.ts`) are encode-only: a remux profile among `profiles` of a test job is `ProfileError(400,'bad-setting','A test encode needs encode profiles','profiles')`.

- [ ] **Step 1: Write the failing tests.** In `profiles.test.ts`:
  - `loads a stored profile with no kind as an encode`: write a `profiles.json` holding a pre-kind profile; `load()` gives `settings.kind === 'encode'`, every other field unchanged.
  - `creates a remux profile with only a tail and pgs`: POST settings `{kind:'remux', tail:'{res}.BluRay.Remux.{audio}.{video}-grp', pgs:true, crf:20}` stores `{kind:'remux', tail:'…-grp', pgs:true}`, with no `crf`.
  - `refuses a tail no file name can have`: tail `'a/b'` is 400 with field `tail`.
  - `takes the default tail when none is given`.
  - `refuses an unknown kind`, with field `kind`.
- [ ] **Step 2:** `npx vitest run encoder/tests/server/profiles.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the types and parsing above.** Then make every reader compile by narrowing on `settings.kind`:
  - In `add`, a remux profile is accepted only through Task 4's path. Until then it is refused with `ProfileError(400,'bad-setting','Remux jobs are not supported yet','settings')`. Task 4 removes that refusal.
- [ ] **Step 4:** run the profiles, jobs and test-jobs tests, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(encoder): a profile makes encodes or remuxes`.

### Task 2: Release store and preview (backend)

**Files:**
- Create: `encoder/src/server/releases.ts` (store), `encoder/src/remux/preview.ts` (the preview), `encoder/src/server/release-routes.ts`
- Modify: `encoder/src/server/server.ts` (route table), `encoder/src/server/README.md`
- Test: `encoder/tests/server/releases.test.ts`, `encoder/tests/remux/preview.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // encoder/src/server/releases.ts — <dataDir>/releases.json, atomic writes like ProfileStore
  export interface ReleaseStore { baseFor(show: string): Promise<string | null>; remember(show: string, base: string): Promise<void> }
  export function releasesOf(app: AppContext): ReleaseStore;
  /** A show's key: `anilist:<id>` from the Episodes page's titles, else `disc:<discKey>`. */
  export function showKeyOf(discKey: string, info: EpisodeInfo | null): string;

  // encoder/src/remux/preview.ts
  export interface RemuxPreviewFile { readonly episode: number; readonly path: string; readonly extra: string | null }
  export interface RemuxPreview {
    readonly folder: string;          // absolute
    readonly folderExists: boolean;   // releasePaths adopted or found it
    readonly files: readonly RemuxPreviewFile[];
    readonly unfilled: readonly string[]; // tokens left as written, e.g. ['{audio}']
  }
  export async function previewRemux(o: { discDir: string; playlistId: string; episodes: string; outDir: string;
    base: string; tail: string; dataDir: string; headsOnly: boolean }): Promise<RemuxPreview>;
  ```
- **Route:** `GET /api/discs/<key>/playlists/<id>/remux-preview?episodes=SPEC&base=B&tail=T&out=DIR`. It answers `RemuxPreview & { rememberedBase: string | null }`.
  - With `base` empty, `files` and `folder` are computed with the remembered base, or with `'<base>'` as written when there is none.
  - Errors:
    - `RemuxNameError` is 400 `bad-release` (field `base` or `tail`, as `checkReleasePart` names it, else no field).
    - `RemuxUnsupportedError` is 400 `remux-unsupported`.
    - A bad spec is 400 `bad-episodes`.
- **`previewRemux`:**
  - It runs `checkRemuxRun`'s inputs (playlist, CLPIs, record, Episodes page) for the episode numbers, extras and `{res}`.
  - It reads each episode's first clip only from the bytes at hand: a local disc reads at most 16 MiB from the first play item's in-point; a NAS mirror (`headsOnly: true`) reads only what the mirror's fetch state already holds, never fetching.
  - From those bytes it fills `{audio}` and `{video}` through the same readers the run uses (`releaseTokens`' inputs). A token it can't fill stays as written and is listed in `unfilled`.
  - Folder and file names come from `releasePaths`, so an existing folder that differs only in `{audio}` is adopted, as the run does.

- [ ] **Step 1: Write the failing tests.**
  - `releases.test.ts`:
    - `remembers a base per show`;
    - `keys a show by its AniList id, else by the disc`, with info whose titles carry an AniList id versus none;
    - `survives a restart`.
  - `preview.test.ts`, on `fixtures/synthetic/disc-remux-hd` copied to a temp folder:
    - `names the files the run writes`: playlist 00000, episodes `1-2,3-4`, base `Lantern.Road.S01`, tail `{res}.BluRay.Remux.{audio}.{video}-grp`. Give the Episodes page titles numbering the groups 1 and 2. Expected folder `Lantern.Road.S01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp` and files `…S01E01…mkv`, `…S01E02…mkv`, equal to what `encodeEpisodes` writes for the same options (run it and compare).
    - `lists an extra under Extras/`: Episodes-page `extras` labels the second group `NCOP1`. Expected `Extras/Lantern.Road.S01.NCOP1.….mkv`, with `extra: 'NCOP1'`.
    - `says when the folder exists`: create the folder first, giving `folderExists: true`.
    - `fills from clip heads only`: `headsOnly: true` over a mirror holding the clips' first 4 MiB. Tokens are filled, and no fetch is made (the fetcher stub records none).
    - `leaves a token it can't read`: `headsOnly: true` with no clip bytes. Expected `unfilled` `['{audio}','{video}']`, and names containing `{audio}`.
  - A route test through `route-fixture.ts`: `answers the preview with the remembered base`.
- [ ] **Step 2:** run them. Expected: FAIL.
- [ ] **Step 3: Implement the store, `showKeyOf`, `previewRemux` and the route.** Reuse `runInputs`/`remuxShapes` from `encode.ts`: export them, or export a function there that `previewRemux` calls. Never write a second copy of the episode or extras logic.
- [ ] **Step 4:** run them, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(encoder): the app previews a remux's names and remembers release bases`.

### Task 3: Extras on the Episodes page (web)

**Files:**
- Modify: `encoder/web/src/api-types.ts` (`EpisodeInfo.extras?: Readonly<Record<string, string>>`), `encoder/web/src/app/use-info-draft.ts` (`InfoDraft.extras`), `encoder/web/src/app/episode-info-model.ts` (`toInfo`, `EpisodeRow.extra: string | null`, and the title gate), `encoder/web/src/app/ChapterList.tsx` or `EpisodesPage.tsx` (the control), `encoder/web/src/styles.css`
- Check: the helper's `use-episode-info.ts` keeps `extras` on save.
- Test: `encoder/web/src/app/EpisodesPage.test.tsx`, `encoder/web/src/app/episode-info-model.test.ts`

**Interfaces:**
- **The control.** Each episode row has an "Extra" checkbox. Checked, it shows a label input (`aria-label="Extra label for episode N"`) prefilled `NCOP1` for the first extra in the playlist and empty otherwise.
  - A label failing `EXTRA_LABEL` shows "Letters, digits, - and _, up to 32, starting with a letter or digit" beside the input and is not saved.
  - An extra row's title field is disabled with the hint "An extra needs no episode number".
- **Saving.** The page sends the whole `extras` map on every save, keyed by first chapter. It keeps entries for chapters that start no row now, so a regrouping doesn't lose a label. Unchecking removes the entry.
- **The title gate.** `missingTitles` (and anything that counts rows lacking a title) skips extra rows.

- [ ] **Step 1: Write the failing tests.**
  - `marks a group as an extra`: check row 2's Extra and type `NCED1`. After the save delay, `saveEpisodeInfo` is called with `extras: {'<first chapter of row 2>': 'NCED1'}`.
  - `keeps extras through a name save`: load info with extras, edit a chapter name, and the save carries the same extras.
  - `keeps a label whose chapter no longer starts a group`: loaded extras for chapter 3, grouping now makes chapter 3 a middle chapter. A save still carries the chapter 3 entry.
  - `refuses a label with a dot`: `NC.OP` shows the error, and no save carries it.
  - `an extra row needs no title`: `missingTitles` over rows where the only untitled row is an extra is empty.
- [ ] **Step 2:** `npx vitest run encoder/web/src/app/EpisodesPage.test.tsx encoder/web/src/app/episode-info-model.test.ts`. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** the same tests, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(encoder): the Episodes page marks extras`.

### Task 4: Remux jobs (backend)

**Files:**
- Modify: `encoder/src/server/jobs.ts` (`Job`, `JobInput`, `parseStoredJob`, `add`, `jobCli`, the runner), `encoder/src/server/job-routes.ts` (body passthrough, doc comment), `encoder/src/server/http.ts` and `encoder/src/cli.ts` (the app's `AppContext.remuxTools`)
- Test: `encoder/tests/server/jobs.test.ts`

**Interfaces:**
- Consumes: `ProfileSettings`/`RemuxSettings` (Task 1), `releasesOf`/`showKeyOf` (Task 2), and `checkRemuxRun` and `EncodeOptions.remux` (`encoder/src/encode.ts`).
- Produces:
  ```ts
  export interface Job { /* … */ readonly settings: ProfileSettings; readonly remux?: { readonly base: string; readonly tail: string } }
  // JobInput gains: release?: unknown  (the base)
  export function jobCli(o: { discDir: string; nasKey?: string; playlistId: string; episodeSpec: string; outDir: string;
    noSubtitles: boolean; settings: ProfileSettings; only?: readonly number[]; release?: string }): string;
  // AppContext gains: readonly remuxTools: RemuxToolPaths | null
  ```
- **`add` with a remux profile:**
  - It needs `release` (else 400 `bad-release`, field `release`), checked by `checkReleasePart(release,'release')`.
  - A NAS destination is refused (400 `bad-setting`, field `destination`), and `noSubtitles` is ignored.
  - `outDir` goes through `checkOutputFolder`.
  - Before queueing it runs `checkRemuxRun` (no clip read, so a NAS disc fetches nothing). `RemuxNameError` and `RemuxUnsupportedError` become 400 `bad-release` and `remux-unsupported`.
  - **In use:** `checkOutputInUse` for a remux compares file paths: the job's `releaseFiles` paths (computed as `previewRemux` does, heads only) against those of queued or running remux jobs. Only a shared path is `output-in-use`. A shared folder alone never is.
  - The job stores `remux: {base: release, tail: settings.tail}`.
  - The store remembers `release` under `showKeyOf(disc key, info)`.
- **The runner.**
  - A remux job runs each episode through `deps.encode` with `remux: {base, tail, extras: {}}` (the run reads labels from the Episodes page), `tools: app.remuxTools`, `noPgs: !settings.pgs` and no encode settings.
  - The episode's file is the `path` of its `episode-start` event, stored on the `JobEpisode` and used wherever `mkvPath(job, ep)` is used.
  - With `remuxTools` null, the job fails with "A remux needs vspipe and flac".
- **`jobCli` for a remux:** `seikou-encode encode <disc | nas:KEY> --playlist ID --episodes SPEC --remux --release BASE --tail TAIL --out DIR [--only …] [--no-pgs]`, each word shell-quoted as today.

- [ ] **Step 1: Write the failing tests** (in `jobs.test.ts`, with a fake `encode` dep recording its options):
  - `queues a remux job and runs it with remux options`. Expected:
    - the recorded options carry `remux.base === 'Lantern.Road.S01'`, `remux.tail` from the profile, and no `crf`;
    - `job.cli` is `seikou-encode encode <dir> --playlist 00000 --episodes '1-2' --remux --release Lantern.Road.S01 --tail '{res}.BluRay.Remux.{audio}.{video}-grp' --out <out>`.
  - `refuses a remux job without a release`: 400, field `release`.
  - `refuses a remux job to the NAS`: field `destination`.
  - `refuses a remux job the disc can't give`: disc-mpeg2 gives 400 `remux-unsupported`, and nothing is queued.
  - `a second remux job into the same release folder is accepted when its files differ`: episodes `1-2` then an extras-only job of another playlist into the same out.
  - `refuses a second remux job that would write the same file`: `output-in-use`.
  - `remembers the release base for the show`.
  - `loads a stored job with no remux part`: an old `jobs.json` entry loads as an encode.
  - `stores the remux file path from the run's events`: the fake emits `episode-start` with a path, and `job.episodes[0].path` equals it.
  - `fails a remux job when vspipe or flac is missing`.
- [ ] **Step 2:** `npx vitest run encoder/tests/server/jobs.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**, removing Task 1's temporary refusal.
- [ ] **Step 4:** run `encoder/tests/server`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(encoder): the app queues remux jobs`.

### Task 5: Settings, queue dialog and queue page (web)

**Files:**
- Modify: `encoder/web/src/api-types.ts` (`ProfileSettings`, `RemuxSettings`, `Job.remux`, `NewJob.release?`, `RemuxPreview`), `encoder/web/src/app/app-api.ts` (`remuxPreview(discKey, playlistId, q)`), `encoder/web/src/app/SettingsPage.tsx`, `encoder/web/src/app/QueueDialog.tsx`, `encoder/web/src/app/QueuePage.tsx`, `encoder/web/src/app/job-model.ts`, `encoder/web/src/styles.css`
- Test: `SettingsPage.test.tsx`, `QueueDialog.test.tsx`, `QueuePage.test.tsx`

**Interfaces:**
- **Settings page.**
  - A "Makes" radio offers "Encodes (AV1)" or "Remuxes (the disc's streams)".
  - A Remux profile shows Name, Release tail (hint: "Tokens: {res}, {audio}, {video}. The folder and files start with the release base you give when queueing.") and "Include the disc's PGS subtitles". It hides the encode fields and the destination.
  - `profileSummary` for a remux reads "Remux · <tail>".
- **Queue dialog with a Remux profile.**
  - The destination radio is hidden; the destination is a folder.
  - "Encode without subtitles" is hidden.
  - A "Release" input (`queue-release`) is prefilled from `rememberedBase`.
  - A preview list is fetched as the base, tail, folder or episodes change (debounced 300 ms). It shows the folder, each file name, and the extras under "Extras/".
  - With `folderExists`, a note reads "This folder exists; the remux adds to it."
  - With `unfilled` not empty, a note reads "{audio} and {video} are filled in when the remux reads the streams." (naming the unfilled tokens).
  - The submit button reads "Queue remux".
  - `bad-release` shows beside the Release input, and `remux-unsupported` in the alert.
  - The batch (NAS) dialog leaves Remux profiles out of its profile list.
- **Queue page.** A remux job's line reads `Remux · Playlist N, X episodes`. The job view's subtitle says "Remux to <folder>". `CliBox` shows `job.cli` unchanged.

- [ ] **Step 1: Write the failing tests.**
  - `SettingsPage`:
    - `creates a remux profile`: choose Remuxes, type a tail, save. `createProfile` gets `{kind:'remux', tail, pgs:true}`.
    - `shows a tail error beside the field`.
  - `QueueDialog`:
    - `queues a remux with the remembered release`: the stub preview answers `rememberedBase: 'Lantern.Road.S01'`, and the input holds it. Submit calls `createJob` with `release: 'Lantern.Road.S01'` and the remux settings.
    - `lists the files the remux will write`.
    - `says the folder exists`.
    - `names unfilled tokens`.
    - `hides the NAS destination for a remux profile`.
    - `shows bad-release beside the release`.
    - `leaves remux profiles out of the batch dialog`.
  - `QueuePage`: `says Remux on a remux job's line`.
- [ ] **Step 2:** run them. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** run `npx vitest run --project encoder`, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(encoder): the app's pages make remux profiles and queue remuxes`.

### Task 6: End to end and docs

**Files:**
- Modify: `encoder/tests/e2e/app.spec.ts`, `playwright.encoder.config.ts` (only if the library needs another disc)
- Modify: `encoder/README.md`, `encoder/web/README.md`, `encoder/src/server/README.md`, `CHANGELOG.md`, the spec's status line, `CLAUDE.md`'s encoder line if its description of `app` needs it.

- [ ] **Step 1: Write the e2e test** `remuxes a disc from the app`, on the app library's `disc1`. It skips without `vspipe` and `flac`, as the line-up steps skip without tools.
  - Create a Remux profile through the Settings page UI, with tail `{res}.BluRay.Remux.{audio}.{video}-grp`.
  - On the Episodes page, give the groups episode titles 1 and 2, then mark a third group (or the second playlist's group) as extra `NCOP1`.
  - Open the queue dialog, pick the profile, type release `Lantern.Road.S01`, and check that the preview lists both episodes and `Extras/`.
  - Queue, wait for Done, and check that the files exist under the output folder with the previewed names.
- [ ] **Step 2:** `npx playwright test -c playwright.encoder.config.ts --project app`. Expected: PASS, or skipped without tools; the other app tests still pass.
- [ ] **Step 3: Docs.**
  - The README app section covers Remux profiles, the queue dialog's Release and preview, extras marking, and remux jobs in the queue.
  - The server README covers the preview route, the `release` body field, `remuxTools` and `releases.json`.
  - CHANGELOG: one sentence under Unreleased (for example, "The encoder app makes remuxes: a Remux profile, the release name when queueing with a preview of the files, and extras marked on the Episodes page.").
  - The spec status says the app stage is built.
- [ ] **Step 4:** `npx vitest run tests/documentation.test.ts tests/public-api.test.ts`, `npm run licence-check`, `npx vitest run --project encoder`. Expected: PASS.
- [ ] **Step 5: Commit** `test(encoder): the app remuxes a disc end to end` (docs in the same commit, or a separate `docs(encoder): …`).
