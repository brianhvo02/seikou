# Remuxes uploaded to the NAS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A remux (CLI or app) can go to the NAS's remux folder through a resumable, owner-only upload, one episode held locally at a time.

**Architecture:** The server's encodes upload is split into a resumable core and two users (encodes, unchanged; remuxes, filed by a validated relative path into `REMUX_DIR`). The encoder's uploader takes a target (encodes or remuxes); release naming takes a folder lister so the NAS's folders answer the same questions as a local `readdir`; remuxes to the NAS are written to a staging folder, uploaded, and deleted.

**Tech Stack:** TypeScript (strict), Node, Vitest, React (encoder web).

**Spec:** `encoder/docs/superpowers/specs/2026-12-09-remux-nas-upload-design.md` (read it whole; it is the authority). Background: `encoder/docs/superpowers/specs/2026-12-07-remux-design.md` §8.1, `docs/superpowers/specs/2026-11-08-encodes-library-design.md` (the encodes upload).

## Global Constraints

- The server writes only `/data`, the encodes folder and the remux folder; the library roots stay read-only. No native or new npm dependencies.
- `REMUX_DIR` unset → every `/api/remuxes/*` route answers 404 `{ error: 'not-configured' }`. Non-owner device → 403 `{ error: 'forbidden' }`.
- Limits as encodes: 16 MiB a PUT, 8 open uploads a device, 1 GiB free margin, 24 h stale.
- Path rules: `folder` one segment, 1–240 chars, no `/`, `\`, NUL or control characters, not `.`/`..`, not starting with `.`; `file` is `<name>.mkv` or `Extras/<name>.mkv`, `<name>` under the same rules (including the `.mkv`, the whole name ≤ 240). The resolved path must lie under the remux folder.
- Completion checks the SHA-256 and the EBML magic `1A 45 DF A3`; a file already at the path → 409 `{ error: 'exists' }` unless opened with `replace: true`.
- Encodes' routes, answers and tests stay byte for byte as they are.
- Nothing is deleted locally before the NAS answers `complete`.
- Remuxes without `--nas` / with destination `folder` behave exactly as before.
- Doc standard (`npx vitest run tests/documentation.test.ts`): every export documented, no comment names a plan, task or ruling. New files start `// SPDX-License-Identifier: LGPL-3.0-or-later`. `import type` for types. Made-up names only (Lantern Road, `grp`); the repo is public.
- Commit trailers: `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01GBZfox4WZdyxgNYF78poS2`.

## Review Focus

1. A path that tries to leave the folder (`..`, `/`, absolute, a symlinked `Extras`) → refused 400 `bad-path`, nothing written outside. (Task 1 tests.)
2. The NAS's remux drive unmounted mid-season → `folder-unavailable`, the staged episode kept, the retry resumes. (Tasks 1, 4, 5.)
3. A completion whose answer is lost → the retry finds the file filed (status says complete / upload gone and file present) and doesn't upload again or delete before it is sure. (Tasks 2, 4.)
4. A release folder on the NAS differing only in `{audio}` → joined, as locally. (Task 3.)
5. An encode job to the NAS and a remux job to the NAS in the same queue → each uses its own route. (Task 5.)

---

### Task 1: Server — resumable core, remux store and routes

**Files:**
- Create: `server/src/uploads/resumable.ts` (the core moved out of `server/src/encodes/uploads.ts`), `server/src/remuxes/store.ts`, `server/src/remuxes/store.test.ts`, `server/src/routes/remuxes.ts`, `server/src/routes/remuxes.test.ts`, `server/deploy/compose.remux.yaml`
- Modify: `server/src/encodes/uploads.ts` (becomes a user of the core; exports unchanged), `server/src/config.ts` (`remuxDir` from `REMUX_DIR`), `server/src/main.ts`, `server/src/app.ts` (route wiring), `server/deploy/.env.example` (`REMUX_MOUNT`), `server/README.md`, `docs/self-hosting.md`, `CLAUDE.md` (the "NAS library mounts are read-only" constraint and the NAS server section gain the remux folder)

**Interfaces:**
- Produces (wire, also typed in `packages/nas/src/` beside the encodes types if they live there — follow where encodes' wire types live):
  - `GET /api/remuxes/status` → `{ configured: true, available: boolean, freeBytes: number | null }`
  - `GET /api/remuxes/folders` → `{ folders: { name: string; files: string[] }[] }` (`files` relative to the folder: `X.mkv`, `Extras/Y.mkv`; dot-entries and `.uploads` skipped)
  - `POST /api/remuxes/uploads { size, sha256, folder, file, replace? }` → `{ id, ranges }`; `PUT|GET|DELETE /api/remuxes/uploads/<id>`; `POST /api/remuxes/uploads/<id>/complete` → `{ path: '<folder>/<file>' }`
  - Refusals: 400 `bad-path`, 409 `exists`, 503 `folder-unavailable`, 507 `no-room`, 429 too many open, 404 `not-configured` — same status codes and body shapes as the encodes routes for the shared ones.
- `RemuxStore` exposes the same method names as `UploadStore` (`create`, `status`, `put`, `complete`, `abort`, `sweep`) plus `folders()` and `state()`.

- [ ] Step 1: Move the encodes store's resumable mechanics into `ResumableUploads` (partial files, metadata, locks, ranges, room, folder check, sweep), parameterised by folder, an open validator and a `finish(partialPath, meta)`; `UploadStore` keeps its exports and behaviour. Run `npx vitest run server/src/encodes` → all pass unchanged.
- [ ] Step 2: Write `store.test.ts`: path rules (each bad form → `bad-path`; `Extras/` symlink pointing out → refused), `exists` without replace, replace succeeds atomically, EBML check (`bad-file` 422 for a non-MKV), folder missing → `folder-unavailable`, completed file lands at `<dir>/<folder>/<file>` and the partial is gone, `folders()` listing. Run → fail.
- [ ] Step 3: Implement `RemuxStore`; tests pass.
- [ ] Step 4: Routes with owner-only and `not-configured` tests (follow `server/src/routes/encodes.ts` and its tests); wire config, main, compose file (copy `compose.encodes.yaml`'s shape and comments, `create_host_path: false`), `.env.example`, docs.
- [ ] Step 5: `npm run server:build`, `npx vitest run server`, the documentation test, `npm run licence-check`. Commit `feat(server): an owner's remuxes uploaded into the remux folder`.

### Task 2: Encoder — the uploader takes a target

**Files:**
- Modify: `encoder/src/nas/upload.ts` and its tests (`encoder/src/nas/upload.test.ts` or where they live), `encoder/src/nas/README.md`
- Create: `encoder/src/nas/remux-folder.ts` (+ test)

**Interfaces:**
- Produces:
  - `type UploadTarget = { kind: 'encode'; name: string } | { kind: 'remux'; folder: string; file: string; replace: boolean }`
  - `uploadFile(client: NasClient, path: string, target: UploadTarget, state: UploadState, o?: UploadOptions): Promise<string>` — resolves with the encode id for `encode`, the filed `path` for `remux`. `uploadEpisode(client, path, name, state, o)` stays, calling `uploadFile` with `{ kind: 'encode', name }`.
  - `UploadErrorCode` gains `'exists'`.
  - `remuxFolderStatus(client): Promise<{ configured: boolean; available: boolean; freeBytes: number | null }>` (404 `not-configured` → `configured: false`); `remuxFolders(client): Promise<{ name: string; files: string[] }[]>`.

- [ ] Step 1: Tests: the existing encode upload tests unchanged; a remux upload against the same fake NAS posts to `remuxes/uploads` with `{ size, sha256, folder, file, replace }` and resolves with the path; `exists` maps to `UploadError('exists')`; a lost completion answer is resumed as for encodes.
- [ ] Step 2: Implement; run `npx vitest run encoder/src/nas` → pass. Commit `feat(encoder): the NAS uploader sends remuxes as well as encodes`.

### Task 3: Release naming through a folder lister

**Files:**
- Modify: `encoder/src/remux/release.ts` (`releasePaths`, `releaseFiles`, `checkReleaseNames`) and tests; their callers (`encoder/src/encode.ts`, `encoder/src/server/release-routes.ts`) pass the local lister for now.

**Interfaces:**
- Produces: `interface ReleaseFolders { list(): Promise<{ name: string; files: string[] }[]> }`, `localReleaseFolders(outDir: string): ReleaseFolders` (today's `readdir`, files read only for the folders asked about), `nasReleaseFolders(client: NasClient): ReleaseFolders` (one `remuxFolders` call, cached for the instance). The functions take `folders: ReleaseFolders` instead of reading `outDir`, and return paths relative to the release root (`<folder>/<file>`), with callers joining `outDir` for local writes. "Would replace" marks come from `files`.
- [ ] Step 1: Tests: today's local cases through `localReleaseFolders` give the same answers; a NAS lister with a folder differing only in `{audio}` is joined; a file listed on the NAS is marked as replaced.
- [ ] Step 2: Implement; `npx vitest run --project encoder` → pass. Commit `refactor(encoder): release names read their folders through a lister`.

### Task 4: CLI — `--nas` for a remux

**Files:**
- Modify: `encoder/src/cli.ts`, `encoder/src/encode.ts`, tests beside them; `encoder/README.md`

**Interfaces:**
- Consumes: Tasks 2 and 3.
- Produces: `EncodeOptions.remux.nas?: { client: NasClient; replace: boolean }`. With it, `outDir` is the staging folder `<data>/remux-staging/<run id>/`; each finished episode is uploaded with `uploadFile(…, { kind: 'remux', folder, file, replace })`, then deleted; the next episode starts after. Before the run, `remuxFolderStatus` must be `configured && available` (else exit 2 with the message), and without `replace` any file the NAS lists at a target path refuses the run before anything is written (exit 2, naming the file).
- CLI: `--nas` with `--remux` replaces `--out` (exactly one of them); `--replace` goes only with `--remux --nas`. The usage text gains both.
- [ ] Step 1: Tests: argument checks; an in-process NAS server (start the server's real routes with a temp `REMUX_DIR`, as the encoder's NAS tests start their stand-in — follow `encoder/src/nas/*.test.ts`) receives two episodes and an extra from `fixtures/synthetic` (skip without `vspipe`/`flac` as the remux tests do), the staging folder is empty after; a dropped PUT resumes; an existing file refuses without `--replace` and is replaced with it.
- [ ] Step 2: Implement; run the encoder project. Commit `feat(encoder): a remux can go to the NAS's remux folder`.

### Task 5: App — remux jobs to the NAS

**Files:**
- Modify: `encoder/src/server/profiles.ts` (remux settings gain `destination: 'folder' | 'nas'`, default `folder`, old profiles read as `folder`), `encoder/src/server/jobs.ts` (queue check 409 `nas-remux-off` when not paired, not configured or unavailable; remux episodes to the NAS go through the existing `upload` step with a remux target, staged under `<data>/remux-staging/<job id>/`; Cancel deletes staged files and abandons uploads; replace from the job's Replace tick), `encoder/src/server/release-routes.ts` (preview with `nasReleaseFolders` when the destination is the NAS), web: `SettingsPage`/remux profile editor (destination switch), `QueueDialog` (preview marks NAS files; refusal message for `nas-remux-off`), `api-types.ts`, job page progress (reuse the encode upload's rendering); `encoder/src/server/README.md`, `encoder/web/README.md`.
- Tests: jobs (a remux job to a fake NAS uploads each episode in order, deletes it, keeps it on a failed upload, resumes on retry, refuses at queue time when the NAS is off), release-routes (NAS folders in the preview), web component tests for the destination switch and preview marks.
- [ ] Steps: failing tests → implement → `npx vitest run --project encoder`, `npm run encoder:web:build`, both tsc projects. Commit `feat(encoder): the app sends remuxes to the NAS`.

### Task 6: Documentation and changelog

**Files:** `encoder/README.md` (remux section: `--nas`, `--replace`, the app's destination; drop "a later addition" and the SMB advice except as an alternative), `CHANGELOG.md` (one Unreleased line in people's terms), `encoder/docs/superpowers/specs/2026-12-07-remux-design.md` §8.1 (points to the new spec as built), `encoder/docs/superpowers/specs/2026-12-09-remux-nas-upload-design.md` (status: built; corrections), `CLAUDE.md` encoder commands line.
- [ ] Run the documentation test and `npm run licence-check`. Commit `docs(encoder): remuxes uploaded to the NAS`.
