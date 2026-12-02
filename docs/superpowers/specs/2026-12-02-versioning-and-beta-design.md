# Versions, changelog and the beta channel

Status: design, 2026-12-02, approved by the owner in conversation.

## Why

Seikou is now used by people other than the owner: friends on the hosted site, and self-hosters running the NAS image. Until now everything pushed to `main` went straight to all of them, nothing had a version (every `package.json` says `0.1.0`, there are no tags), and nobody could tell which build a device or a NAS runs. The owner wants:

1. **A beta channel** to try changes on before they reach everyone, which self-hosters can also choose instead of stable.
2. **Versions**, so it is known what a NAS or a device runs when something breaks, and **releases cut by hand** when the owner judges the changelog big enough.
3. **A changelog**, so people know what changes.

## Goals

- Every push to `main` that passes CI reaches the beta channel (site and server image); stable moves only when the owner releases.
- One command cuts a release; the first is **1.0.0** (the owner's choice).
- The player, the NAS server and the encoder each say which version and channel they run.
- `CHANGELOG.md` collects user-facing changes as they land; a release turns them into its notes, on GitHub and in the help pages.

## Non-goals

- Automatic version bumps or bumps computed from commit messages (the owner decides the number).
- Publishing the packages to npm (they stay unpublished; `docs/known-issues.md` already lists that).
- A separate beta rendezvous Worker.
- Forcing self-hosters to update, or update checks that call out to GitHub from the app.

## Anti-goals

- Stable users getting a beta build by accident (a beta image under `latest`, the beta site at `bluray.pages.dev`).
- A release whose commit never passed CI.
- Losing data: browser storage, pairings and the NAS's data stay where they are on both channels.

## Approaches

- **A. `main` is beta; releases are tags (chosen by the owner).** Day-to-day work is unchanged; a tag cuts stable. A fix stable needs at once is made on a branch from the last tag and released as a patch.
- B. A `beta` branch for work and `main` as stable: two long-lived branches to keep in step, and `beta` has already drifted 257 commits behind once.
- C. A release branch per version: more process than a one-person project needs.

## Design

### Channels

| | Beta | Stable |
|---|---|---|
| Comes from | each push to `main` that passes CI | a tag `v<version>` cut by the release command |
| Site | `https://beta.bluray.pages.dev` (Pages branch alias `beta`) | `https://bluray.pages.dev` (Pages production, `--branch=main`) |
| Server image | `ghcr.io/brianhvo02/bluray-server:beta` and `:beta-<short sha>` | `:latest`, `:stable`, `:<x.y.z>`, `:<x.y>`, `:<x>` |
| Rendezvous Worker | — | deployed by the release workflow |

- The beta site's browser data is its own origin's (already true today), so the owner pairs the beta site once. CORS already allows `*.bluray.pages.dev`.
- The Worker is shared by both channels, so it only deploys on a release, and a Worker change must keep working with the stable site and server already out there (as it must today). *My call*: a Worker change is tried locally (the E2E stand-in), not on beta.
- The `beta` git branch is retired: the CI trigger on it is removed and the remote branch deleted (after the owner confirms) once `main` deploys the beta alias.
- A self-hoster chooses with the image tag: `BLURAY_IMAGE` in `.env` already overrides the image in `compose.yaml`; `.env.example` and `docs/self-hosting.md` gain `ghcr.io/brianhvo02/bluray-server:beta`, and say that a beta NAS should set `APP_URL=https://beta.bluray.pages.dev/` so its pairing links open the beta site.

### Version numbers

- One version for the whole repository: the root `package.json`, the eleven packages, `server/`, `encoder/` and `rendezvous/` (where they have a `package.json`) all carry the release's number. *My call*: the packages are unpublished and move together, so separate numbers would mean nothing.
- Semantic versioning, starting at **1.0.0**. The owner picks major, minor or patch at each release; the release command shows the Unreleased notes to decide by.
- A build knows: `version` (the last release's number), `channel` (`stable`, `beta`, or `dev` for a local or owner-deployed build), `commit` (short sha), and on beta `commitsSince` (commits since the last tag). From `git describe --tags --long` at build time (CI checks out full history for it); a tree with uncommitted changes adds `-dirty` to `commit`. Before the first tag exists, `version` is `0.0.0` (only until 1.0.0 is cut, which is part of this work).
- Shown as `1.0.0` (stable), `1.0.0 beta · 12 since · 62b33ff` (beta), `1.0.0 dev · 62b33ff` (dev).

### Where versions show

- **Player:** the help pages' footer and a new **About** section on `/help` (version, channel, commit, and a link to the changelog). *My call*: the app bar stays as it is.
- **Player → NAS:** NAS settings shows the server's version and channel beside the site's own. When they differ in channel or the NAS is on an older major, a one-line note says so (no update prompt).
- **NAS server:** `GET /api/me` (device token required) adds `server: { version, channel, commit }`, with `wire-compat.ts` treating its absence as an unknown, older server; the unauthenticated `GET /api/health` stays as it is. *My call*: a stranger who can reach a self-hoster's NAS shouldn't learn its exact build. The server logs its version at start; the image gets OCI labels `org.opencontainers.image.version` and `.revision`.
- **Encoder:** the app's Settings page and `seikou-encode --version`.
- **Telemetry:** `?telemetry=1` adds the site's version, so a bug report from a device names its build.

### The changelog

- `CHANGELOG.md` at the repository root, in the *Keep a Changelog* shape: an **Unreleased** section on top, then one section per release, newest first, with **Added**, **Changed**, **Fixed** and **Removed** groups, written for people who use Seikou (not internal refactors, tests or CI). Self-hosting notes (a new setting, a migration) go in a **For self-hosters** group.
- Each user-facing change adds its line under Unreleased in the same commit. `CLAUDE.md` gains this rule.
- **1.0.0's notes** summarise what Seikou does at 1.0.0, by area, in a dozen or so lines: it is the first version anyone can refer to, not a history of the 0.1.0 era.
- The help pages serve it at `/help/changelog` (through `vite/markdown.ts`, like the other pages), so the stable site shows stable's notes and the beta site shows Unreleased too.
- Each release creates a GitHub Release from its section.

### The release command

`npm run release -- <x.y.z>` (`scripts/release.ts`), run by the owner (or by Claude when asked):

1. Refuses unless the tree is clean, on `main` (or `release/<x.y>` for a patch), up to date with `origin`, and the version is greater than the newest `v*` tag in the repository; refuses when Unreleased is empty.
2. Refuses unless the CI run for `HEAD` concluded `success` (through `gh`).
3. Prints the Unreleased notes and the version, and asks for confirmation.
4. Moves Unreleased into `## <x.y.z> — <date>`, sets every version above (and the lockfile), and commits `release: <x.y.z>`.
5. Pushes that commit and waits for its CI run (a full one, since `package.json` changed). Only once it concludes `success` does it tag `v<x.y.z>` (annotated, the notes as its message) and push the tag; if CI fails it stops, the commit stays on the branch (harmless: a beta build), and the owner fixes and runs it again. *My call*: so the tagged commit itself has passed CI, strictly.
6. For a patch, it then brings the release back to `main` (below).

`--dry-run` shows what it would do and pushes nothing. Pushing is part of the command because a release is meant to go out; the owner runs it, or asks Claude to.

### The release workflow

`.github/workflows/release.yml`, on a pushed tag `v*`:

1. Checks the tag's version equals `package.json`'s and the commit had a successful CI run; stops otherwise.
2. Builds the site with `channel=stable` and deploys it as Pages production (`--branch=main`).
3. Builds and pushes the server image with the stable tags and labels.
4. Deploys the Worker.
5. Creates the GitHub Release from the changelog section.

It runs no tests (the commit's CI run already did). Each deploy is its own job, as in `ci.yml`, so one failing doesn't block the others. Step 1 also refuses a tag that isn't the newest `v*` tag, so stable never moves backwards.

### Changes to `ci.yml`

- A push to `main` deploys the site with `--branch=beta` and pushes the image as `beta` and `beta-<sha>`; it no longer deploys production, pushes `latest` or deploys the Worker.
- The trigger on `beta` goes.
- `scripts/ci-changes.sh` treats `CHANGELOG.md` as site input (it is a help page) and the release files as CI files.

### A patch to stable

Only the newest release line is patched (*my call*: one person can't keep two lines alive, and patching an older one would need the workflow to avoid moving stable backwards; the command refuses it). Land the fix on `main` first, as usual, with its changelog line under Unreleased. Then branch `release/<x.y>` from the tag, cherry-pick the fix and its changelog line, push (CI runs on `release/*` too, without deploying), and run `npm run release -- <x.y.z+1>` on that branch. After tagging, the command brings the release back to `main`: on `main` it adds the patch's section below Unreleased, removes from Unreleased the lines that section holds, sets the versions to the patch's number, commits `release: <x.y.z+1> back to main`, merges the tag into that commit's history so `git describe` on `main` sees it (a merge with `-s ours` of the release commit, after the edits above), and pushes.

### Owner's own NAS

`server/deploy/deploy.sh` keeps building from the working tree; its build is `dev` (or the tag's version, when deploying exactly a tag), and the script prints which. Moving the owner's NAS to the published images is left to the owner.

## Cutting 1.0.0

Part of this work, as the last step: once `ci.yml` and `release.yml` have landed, 1.0.0's notes are written and `npm run release -- 1.0.0` is run, which deploys stable to everyone (the same build `bluray.pages.dev` would have got from `main` anyway). Between the two, `main` deploys only beta, so they land together and the release follows at once. The remote `beta` branch is deleted after 1.0.0 is out, once the owner confirms.

## Left to the builder

- How the build gets the version (a Vite `define`, an esbuild `define` in `server/build.mjs`, a Docker build arg), as long as each place above shows the same values.
- The wording of the About section and the NAS settings note.
- How `scripts/release.ts` talks to `gh` and how it is tested (its pure parts, such as moving Unreleased and comparing versions, get unit tests).
- Whether `gh release create` or an action creates the GitHub Release.
