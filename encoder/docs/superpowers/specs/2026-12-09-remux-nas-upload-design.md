# Encoder remux: remuxes uploaded to the NAS — Design

Date: 2026-12-09. Status: built (2026-12-09); see Corrections at the end for where the build differs. Follows `2026-12-07-remux-design.md` §8.1. The owner was away and asked for the remux roadmap to be finished on Claude's judgment, so every decision below not quoted from §8.1 is marked "(my call)" for the owner to check.

## 1. Why

A season of remuxes is hundreds of gigabytes. Today a remux is written to `--out` (a local folder or the NAS's share mounted over SMB). The owner wants remuxes to go to the NAS the way encodes do: written here one episode at a time, sent through Seikou's server, and removed here, so this machine holds about one episode at a time (§8.1).

## 2. Goals, non-goals

Goals:
- A writable remux folder on the NAS server, beside the encodes folder; the library roots stay read-only.
- An owner-only, resumable upload that files each remux under its release folder, or its `Extras/`.
- The encoder (CLI and app) uploading each finished remux and deleting it locally.
- The release folder chosen on the NAS as it is chosen locally today (joining the one folder that differs only in `{audio}`), and the name preview marking files it would replace on the NAS.

Non-goals: the NAS lists, indexes, plays or titles nothing from the remux folder (§8.1: "The NAS lists nothing from it: the player does not play remuxes"); no deletion of remuxes from the NAS; no upload of remuxes written before this change.

Anti-goals: anything that writes outside the remux folder; anything that lets a non-owner device read or write it; a remux deleted locally before the NAS has checked and filed it.

## 3. Constraints

- The NAS server writes only `/data`, the encodes folder and now the remux folder. The library mounts stay read-only (CLAUDE.md's constraint gains this one folder).
- The remux folder is a bind from `REMUX_MOUNT` through `server/deploy/compose.remux.yaml`, with `create_host_path: false` as the encodes bind has, so an unmounted drive stays missing and uploads are refused while it is.
- No native dependencies on the server; no new npm dependencies.
- Deploying the server and setting `REMUX_MOUNT` on the NAS are the owner's.

## 4. Approaches

1. **A second upload route on the server, sharing the encodes upload's mechanics (chosen, my call).** The resumable upload (`server/src/encodes/uploads.ts`: open with size and SHA-256, `Content-Range` PUTs, range status, complete with a hash check, stale cleanup, room check) is split into a store that knows nothing about encodes, and two users of it: encodes (files by tags into the index, as today) and remuxes (files by the path the encoder gives, after validating it). The encoder's uploader (`encoder/src/nas/upload.ts`) is generalised the same way. One upload protocol, tested once.
2. A copy of the encodes upload for remuxes. Less refactoring, two copies of subtle code (ranges, resume, the completion that may land after a timeout).
3. Keep writing to an SMB mount. No server change, but no resume across a network drop, no room check, and the encoder can't delete the local copy only after a verified landing.

## 5. Design

### 5.1 Server

- `REMUX_DIR` (`/remux` in the container), from `REMUX_MOUNT` via `compose.remux.yaml`. Unset: every remux route answers 404 `not-configured`, as encodes do.
- Upload store: the encodes `UploadStore`'s mechanics become `ResumableUploads` (my call: `server/src/uploads/resumable.ts`), parameterised by the folder that holds the partial files (`<dir>/.uploads/`), a validator for the open request and a `finish(file, meta)` that files the bytes. Encodes keep their behaviour and answers byte for byte.
- Routes, owner devices only (403 `forbidden` otherwise), behind the same token checks:
  - `GET /api/remuxes/status` → `{ configured: boolean, available: boolean, freeBytes: number | null }` (`available` false while the folder is missing).
  - `GET /api/remuxes/folders` → `{ folders: { name: string; files: string[] }[] }`: the release folders at the top of the remux folder and the `.mkv` files in each, `Extras/<name>.mkv` included. It is how the encoder picks a release folder and marks replacements (my call).
  - `POST /api/remuxes/uploads { size, sha256, folder, file, replace? }` → `{ id, ranges }`; `PUT|GET|DELETE /api/remuxes/uploads/<id>`; `POST /api/remuxes/uploads/<id>/complete` → `{ path }`. Same limits as encodes (16 MiB a PUT, 8 open uploads a device, 1 GiB free margin, 24 h stale).
- Path rules (my call): `folder` is one path segment: 1–240 characters, no `/`, `\`, NUL or other control characters, not `.` or `..`, not starting with `.`; `file` is `<name>.mkv` or `Extras/<name>.mkv` with `<name>` under the same rules. The final path is resolved and checked to lie under the remux folder.
- Completion: the SHA-256 is checked, the file must start with an EBML header (`1A 45 DF A3`), then the folder (and `Extras/`) is made and the file renamed into place, on the same file system as `.uploads/`. A file already at that path is refused with 409 `exists` unless the upload was opened with `replace: true`, in which case the rename replaces it atomically (my call).
- Nothing indexes the folder and no other route reads it.

### 5.2 Encoder

- The uploader (`encoder/src/nas/upload.ts`) takes the route prefix and the open body, so encodes and remuxes share it; `UploadState` and resume are unchanged. A remux's `bad-tags` code is never produced; remuxes add `exists` (a file is there and replacing wasn't asked).
- `releasePaths` takes a folder lister instead of reading `outDir`, so the NAS's `GET /api/remuxes/folders` answers the same question; the local lister is today's `readdir`.
- A remux to the NAS writes each episode to a staging folder in the data directory (`<data>/remux-staging/<job or run id>/`), uploads it, and deletes the local file once the NAS answers `complete`. The next episode starts only after the upload (my call: one episode held at a time, as §8.1 asks; the remux of episode N+1 does not overlap the upload of N).
- CLI: `encode … --remux --release BASE … --nas` instead of `--out` (one of them is required with `--remux`). Replacing a file on the NAS needs `--replace`; without it a file that exists is refused before the remux of that episode starts (my call, matching the app's preview).
- App: a remux profile gains `destination: 'folder' | 'nas'` (default `folder`; `nas` needs a paired NAS whose remux folder is configured, checked at queue time with 409 `nas-remux-off`). The queue dialog's name preview lists the NAS's folders and marks files the job would replace; queueing such a job needs the "Replace" tick the preview already has. A job's episodes show the upload's progress as an encode's NAS upload does, and a failed upload resumes on retry.
- The release base and tail are remembered as today; the output folder setting is ignored for a NAS remux.

### 5.3 Failures

- NAS unreachable, no room, folder missing, `exists`: the episode fails with the upload's message, its staged file is kept for the retry (which resumes the upload), and later episodes wait; nothing is deleted locally before `complete`.
- A completion sent with no answer (timeout) is checked on retry by the upload's status, as encodes do.
- Cancel deletes the staged file and abandons the NAS upload.

## 6. Left to the builder

- How the encodes `UploadStore` splits (keep its public answers and tests unchanged).
- The staging folder's cleanup of runs that never come back (a job removed while failed).
- The exact progress fields on the job page (follow the encode upload's).

## 7. Testing

- Server: the store's path rules, `exists`/`replace`, the folder missing, owner-only, folders listing, a completed file landing at the path, encodes' tests unchanged.
- Encoder: the uploader with both prefixes; `releasePaths` with a lister; a CLI remux to an in-process NAS server (the server's routes started in the test, as the encoder's NAS tests do) that files episodes and an extra, removes the staged files, resumes after a dropped PUT, and refuses `exists` without `--replace`; the app's queue checks and job runner.
- The owner's check: one season remuxed to the real NAS after the server is deployed with `REMUX_MOUNT`.

## Corrections (2026-12-09)

Where the build differs from the design above:

- The status route answers 404 `not-configured` when the remux folder is not set up, not `configured: false`.
- A sentinel file `.seikou-remux` in the remux folder, with `<data>/remux-folder.json` on the server, guards against an emptied folder (a drive that is away and leaves its mount point empty): the folder counts as there only when the sentinel is.
- `exists` is checked when an upload is opened and again at completion, so a file that appeared meanwhile is not replaced without `replace`.
- For a `nas:` disc the command line checks the existing files per episode, as each one's turn comes, not all before the first.
- The command line does not resume uploads across runs: a failed run keeps its staged file and names it; a stop deletes it and drops the NAS's unfinished upload.
- The app's job runner has its own upload step, and refuses to queue unless the NAS answers.
- A NAS that goes away mid-run fails the episode with its staged file kept; Retry resumes the upload.
- A job replaces its own earlier file (from an earlier try of the same job) without the Replace tick.
- Staging folders (`remux-staging/`) are not pruned automatically.
- A replacing upload whose completion answer is lost is sent again.
