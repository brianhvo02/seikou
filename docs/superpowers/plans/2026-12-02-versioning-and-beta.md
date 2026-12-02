# Versions, changelog and the beta channel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `main` deploys a beta channel, a hand-cut tag deploys stable, every piece reports its version, and `CHANGELOG.md` carries the notes; the work ends with 1.0.0 released.

**Architecture:** A pure `BuildInfo` type and formatter in `@seikou/nas` is shared by the site, the server and the encoder; a Node reader (`scripts/build-info.ts`) fills it from `git describe` and `SEIKOU_CHANNEL` at build time (Vite and esbuild `define`) or at start (the encoder under tsx). `scripts/release.ts` cuts a release around pure helpers in `scripts/release-lib.ts`; `ci.yml` deploys beta from `main`, and a new `release.yml` deploys stable from a `v*` tag.

**Tech Stack:** TypeScript, Vite `define`, esbuild `define`, Node 24 (type stripping for `server/build.mjs`), GitHub Actions, `gh`, wrangler (Pages), Docker buildx.

**Spec:** `docs/superpowers/specs/2026-12-02-versioning-and-beta-design.md`

## Global Constraints

- One version for the repository; first release **1.0.0**; tags are `v<x.y.z>`; semantic versioning chosen by the owner.
- Channels: `stable`, `beta`, `dev`. Before any tag, `version` is `0.0.0`.
- Display: `1.0.0` (stable), `1.0.0 beta · 12 since · 62b33ff` (beta), `1.0.0 dev · 62b33ff` (dev); a dirty tree appends `-dirty` to the commit.
- Beta site: Pages `--branch=beta` (`https://beta.bluray.pages.dev`); stable: `--branch=main` (`https://bluray.pages.dev`).
- Image tags: beta `beta`, `beta-<short sha>`; stable `latest`, `stable`, `<x.y.z>`, `<x.y>`, `<x>`; OCI labels `org.opencontainers.image.version` and `.revision`.
- The Worker deploys only from `release.yml`.
- The server's version goes in `GET /api/me` as `server`, never in `GET /api/health`.
- A release tags only a commit whose own CI run concluded `success`; stable never moves backwards (only the newest `v*` tag deploys).
- Every new file: `SPDX-License-Identifier: LGPL-3.0-or-later`; every export a doc comment (`tests/documentation.test.ts`); no milestone or task numbers in comments.
- The repo is public: no real titles in the changelog or tests.

## Review Focus

1. **A shallow checkout** (`actions/checkout` default depth 1, no tags): `git describe` fails; the build must still produce `0.0.0`/commit rather than crash, and CI must use `fetch-depth: 0` so real builds see tags. Test in Task 1.
2. **A release run twice, or after a CI failure on the release commit:** the second run must not create a second `## x.y.z` section or a duplicate tag. Test in Task 6 (`cutChangelog` refuses a version already present).
3. **Changelog without an Unreleased section, or Unreleased empty:** the release refuses with a message, not a broken file. Test in Task 6.
4. **A NAS from before this change** (no `server` in `me`): NAS settings shows "unknown" and no mismatch note, never an error. Test in Task 4.
5. **A patch on `release/x.y` whose fix line is already under Unreleased on `main`:** the back-merge removes exactly those lines and keeps the others. Test in Task 6.

---

### Task 1: Build info core

**Files:**
- Create: `packages/nas/src/build-info.ts`, `packages/nas/src/build-info.test.ts`
- Create: `scripts/build-info.ts`, `tests/build-info.test.ts`

**Interfaces:**
- Produces (`@seikou/nas/build-info`, `@internal`):
  - `type BuildChannel = 'stable' | 'beta' | 'dev'`
  - `interface BuildInfo { readonly version: string; readonly channel: BuildChannel; readonly commit: string; readonly commitsSince: number }`
  - `formatBuild(b: BuildInfo): string`
  - `parseDescribe(describe: string | null, shortSha: string): { version: string; commit: string; commitsSince: number }` — input like `v1.0.0-12-g62b33ff` or `v1.0.0-12-g62b33ff-dirty`; null (no tag) gives `{ version: '0.0.0', commit: shortSha, commitsSince: 0 }`.
  - `isBuildInfo(x: unknown): x is BuildInfo` (for wire input).
- Produces (`scripts/build-info.ts`): `readBuildInfo(opts?: { cwd?: string; env?: NodeJS.ProcessEnv }): BuildInfo` — runs `git describe --tags --long --match 'v*' --dirty` and `git rev-parse --short=7 HEAD`; channel from `env.SEIKOU_CHANNEL` (`stable`|`beta`, anything else `dev`); no git at all gives `{ version: '0.0.0', channel, commit: 'unknown', commitsSince: 0 }`.

- [ ] **Step 1: Write the failing tests**

```ts
// packages/nas/src/build-info.test.ts
it('formats each channel', () => {
  expect(formatBuild({ version: '1.0.0', channel: 'stable', commit: '62b33ff', commitsSince: 0 })).toBe('1.0.0');
  expect(formatBuild({ version: '1.0.0', channel: 'beta', commit: '62b33ff', commitsSince: 12 })).toBe('1.0.0 beta · 12 since · 62b33ff');
  expect(formatBuild({ version: '1.0.0', channel: 'dev', commit: '62b33ff-dirty', commitsSince: 3 })).toBe('1.0.0 dev · 62b33ff-dirty');
});
it('parses git describe, dirty or not, and no tag', () => {
  expect(parseDescribe('v1.0.0-12-g62b33ff', '62b33ff')).toEqual({ version: '1.0.0', commit: '62b33ff', commitsSince: 12 });
  expect(parseDescribe('v1.2.3-0-gabcdef1-dirty', 'abcdef1')).toEqual({ version: '1.2.3', commit: 'abcdef1-dirty', commitsSince: 0 });
  expect(parseDescribe(null, 'abcdef1')).toEqual({ version: '0.0.0', commit: 'abcdef1', commitsSince: 0 });
});
it('checks wire input', () => {
  expect(isBuildInfo({ version: '1.0.0', channel: 'beta', commit: 'a', commitsSince: 1 })).toBe(true);
  expect(isBuildInfo({ version: '1.0.0', channel: 'nightly', commit: 'a', commitsSince: 1 })).toBe(false);
  expect(isBuildInfo(null)).toBe(false);
});
```

```ts
// tests/build-info.test.ts: a temp git repo (git init, commit, tag v1.0.0, two more commits)
it('reads version, commits since and channel from git', () => { /* readBuildInfo({ cwd, env: { SEIKOU_CHANNEL: 'beta' } }) → { version: '1.0.0', channel: 'beta', commitsSince: 2, commit: <7 hex> } */ });
it('is 0.0.0 with no tag (a shallow or fresh checkout)', () => { /* repo with one commit, no tag → version '0.0.0', commitsSince 0 */ });
it('is dev for an unknown channel and survives a folder that is not a repository', () => { /* SEIKOU_CHANNEL: 'x' → 'dev'; cwd = empty temp dir → commit 'unknown' */ });
```

- [ ] **Step 2: Run them and see them fail** — `npx vitest run packages/nas/src/build-info.test.ts tests/build-info.test.ts`; expected: cannot import.
- [ ] **Step 3: Implement both files** (`scripts/build-info.ts` uses `execFileSync` with `stdio: ['ignore','pipe','ignore']`, catching failure as null). Add `build-info` to nothing public: the module is `@internal`, so `public-api.txt` is unchanged.
- [ ] **Step 4: Run the tests and `npx vitest run tests/documentation.test.ts tests/public-api.test.ts`** — all pass.
- [ ] **Step 5: Commit** — `feat(build): build info shared by site, server and encoder`.

### Task 2: The site knows its build; About and the changelog in Help

**Files:**
- Modify: `vite.config.ts` (`define: { __SEIKOU_BUILD__: JSON.stringify(readBuildInfo()) }`; also in the developer site's own build if it shares the config path that needs it — not required)
- Create: `src/ui/build.ts` (`export const SITE_BUILD: BuildInfo`), `src/ui/seikou-build.d.ts` (`declare const __SEIKOU_BUILD__: BuildInfo`)
- Modify: `src/ui/help/help-pages.ts` (append `{ slug: 'changelog', file: 'CHANGELOG.md', title: 'Changelog' }`), `src/ui/help/help-pages.test.ts` (seven slugs), `src/ui/help/HelpScreen.tsx` (About block on the index), `src/ui/App.tsx` (with `?telemetry=1`, `window.__seikouBuild = SITE_BUILD`)
- Create: `CHANGELOG.md`
- Test: `src/ui/help/HelpScreen.test.tsx` (create if absent, jsdom)

**Interfaces:**
- Consumes: `BuildInfo`, `formatBuild` (Task 1), `readBuildInfo` (Task 1).
- Produces: `SITE_BUILD` from `src/ui/build.ts`; help slug `changelog`; `data-testid="help-about"` holding `formatBuild(SITE_BUILD)` and a link to `/help/changelog`.

- [ ] **Step 1: Write the failing tests**: `help-pages.test.ts` expects slugs `['getting-started', 'playing-discs', 'nas', 'troubleshooting', 'self-hosting', 'credits', 'changelog']`; `HelpScreen.test.tsx` renders the index and expects `help-about` to contain `formatBuild(SITE_BUILD)` and a link with `href="/help/changelog"`. (In Vitest, `__SEIKOU_BUILD__` comes from the same `define` in `vite.config.ts`.)
- [ ] **Step 2: Run** `npx vitest run src/ui/help/` — fails.
- [ ] **Step 3: Implement**. `CHANGELOG.md` starts with `# Changelog`, a one-paragraph intro (stable and beta, where the beta site is), `## Unreleased` with `### Added` lines for this feature: version and channel in Help's About and in NAS settings, the beta channel and image tag, this changelog. Its links must resolve through `helpHref` (the existing link test checks every page).
- [ ] **Step 4: Run** `npx vitest run src/ui/help/ tests/documentation.test.ts` and `npm run typecheck` — pass.
- [ ] **Step 5: Commit** — `feat(help): About with the site's version, and the changelog page`.

### Task 3: The server reports its build

**Files:**
- Modify: `server/build.mjs` (esbuild `define: { __SEIKOU_BUILD__: JSON.stringify(readBuildInfo()) }`, importing `../scripts/build-info.ts`)
- Create: `server/src/build.ts` (`export const SERVER_BUILD: BuildInfo`, falling back to `{ version: '0.0.0', channel: 'dev', commit: 'unknown', commitsSince: 0 }` when the define is absent, as under Vitest/tsx), with a `declare const`
- Modify: `server/src/main.ts` (log `Seikou server <formatBuild(SERVER_BUILD)>` at start), `server/src/routes/titles.ts` (`me` answer adds `server: SERVER_BUILD`; the handler takes it as an optional parameter defaulting to `SERVER_BUILD`, so tests pass their own)
- Modify: `src/ui/nas/nas-client.ts` (`NasMe.server?: BuildInfo`, kept only when `isBuildInfo`)
- Modify: `server/Dockerfile` (`ARG SEIKOU_VERSION`, `ARG SEIKOU_COMMIT`, `LABEL org.opencontainers.image.version=$SEIKOU_VERSION org.opencontainers.image.revision=$SEIKOU_COMMIT`), `server/deploy/deploy.sh` (passes them; prints the build it deploys)
- Test: `server/src/routes/titles.test.ts` (or wherever `me` is tested: `grep -rn "'/api/me'" server/src/routes/*.test.ts`)

**Interfaces:**
- Consumes: Task 1.
- Produces: `GET /api/me` → `{ …, server: BuildInfo }`; `NasMe.server`.

- [ ] **Step 1: Failing test**: `me` answers `server` equal to the build passed in; `GET /api/health` has no `version` or `commit` key.
- [ ] **Step 2: Run** the test file — fails.
- [ ] **Step 3: Implement** the files above; a `NasClient.me()` unit test (existing file) gains a case where `server` is malformed and is dropped.
- [ ] **Step 4: Run** `npm run server:build && node -e "…"` is not needed; run the server and client tests plus `npm run typecheck`; check `npm run server:build` prints no warning about `__SEIKOU_BUILD__`.
- [ ] **Step 5: Commit** — `feat(server): report the server's version to paired devices`.

### Task 4: NAS settings shows both versions

**Files:**
- Create: `src/ui/nas/version-model.ts`, `src/ui/nas/version-model.test.ts`
- Modify: `src/ui/nas/AdminScreen.tsx` (a `nas-versions` line under the heading; it already has `nas`, ask `nas.me()` once)

**Interfaces:**
- Consumes: `NasMe.server` (Task 3), `SITE_BUILD` (Task 2), `formatBuild` (Task 1).
- Produces: `versionLines(site: BuildInfo, server: BuildInfo | null): { site: string; server: string; note: string | null }`.

- [ ] **Step 1: Failing tests**

```ts
const b = (version: string, channel: BuildChannel): BuildInfo => ({ version, channel, commit: 'abc1234', commitsSince: 0 });
it('no note when channels match and majors are equal', () => expect(versionLines(b('1.2.0', 'stable'), b('1.0.0', 'stable')).note).toBeNull());
it('notes a different channel', () => expect(versionLines(b('1.0.0', 'beta'), b('1.0.0', 'stable')).note).toBe('This NAS runs the stable channel and this site the beta one.'));
it('notes an older major on the NAS', () => expect(versionLines(b('2.0.0', 'stable'), b('1.4.0', 'stable')).note).toBe('This NAS runs an older major version (1.4.0) than this site (2.0.0); some features may not work until it is updated.'));
it('an older NAS that does not say', () => expect(versionLines(b('1.0.0', 'stable'), null)).toEqual({ site: '1.0.0', server: 'unknown (an older version)', note: null }));
it('a dev build on either side never notes the channel', () => expect(versionLines(b('1.0.0', 'dev'), b('1.0.0', 'stable')).note).toBeNull());
```

- [ ] **Step 2: Run** — fails.
- [ ] **Step 3: Implement** the model and the line (`data-testid="nas-versions"`: "This site: … · This NAS: …", the note below when non-null).
- [ ] **Step 4: Run** `npx vitest run src/ui/nas/` and `npm run typecheck` — pass.
- [ ] **Step 5: Commit** — `feat(nas): NAS settings shows the site's and the NAS's versions`.

### Task 5: The encoder reports its build

**Files:**
- Modify: `encoder/src/cli.ts` (`--version` / `version` prints `seikou-encode <formatBuild(b)>` and exits 0; `b = readBuildInfo({ cwd: <repo root> })` read once at start)
- Modify: `encoder/src/server/server.ts` (a `GET /api/build` route answering the `BuildInfo`, behind the existing token check), `encoder/web/src/api-types.ts`, `encoder/web/src/app/app-api.ts`, `encoder/web/src/app/SettingsPage.tsx` (an "About" line, `data-testid="encoder-version"`)
- Test: `encoder/tests/cli.test.ts` (or the existing CLI test file), `encoder/web/src/app/SettingsPage.test.tsx` (create if absent)

**Interfaces:**
- Consumes: Task 1.
- Produces: `GET /api/build` → `BuildInfo`.

- [ ] **Step 1: Failing tests**: `main(['--version'])` returns 0 and logs a line matching `/^seikou-encode \d+\.\d+\.\d+/`; the Settings page shows the formatted build from a stubbed API.
- [ ] **Step 2: Run** `npx vitest run --project encoder <files>` — fails.
- [ ] **Step 3: Implement.** USAGE lists `--version`.
- [ ] **Step 4: Run** the encoder project's tests and `npm run typecheck` — pass.
- [ ] **Step 5: Commit** — `feat(encoder): --version and the version on Settings`.

### Task 6: The release command

**Files:**
- Create: `scripts/release-lib.ts`, `tests/release-lib.test.ts`, `scripts/release.ts`
- Modify: `package.json` (`"release": "tsx scripts/release.ts"`)

**Interfaces:**
- Produces (`scripts/release-lib.ts`):
  - `compareVersions(a: string, b: string): number` (semver `x.y.z` only; throws on anything else)
  - `unreleasedNotes(changelog: string): string` (the body under `## Unreleased`, trimmed; `''` when empty; throws `ReleaseError('no Unreleased section')` when absent)
  - `cutChangelog(changelog: string, version: string, date: string): string` — Unreleased's body moves under `## <version> — <date>` placed right below a fresh empty `## Unreleased`; throws `ReleaseError` when Unreleased is empty or `## <version>` already exists
  - `backMergeChangelog(mainChangelog: string, patchSection: string): string` — inserts the patch's `## x.y.z — date` section below Unreleased (above older releases) and removes from Unreleased every bullet line the section holds, dropping a group heading left empty
  - `versionFiles(root: string): string[]` (root `package.json` and `packages/*/package.json`)
  - `setVersion(json: string, version: string): string` (only the `"version"` field, formatting kept)
  - `class ReleaseError extends Error`
- `scripts/release.ts <x.y.z> [--dry-run]`: the steps in the spec's "The release command", in order: checks (clean tree; branch `main` or `release/<x.y>` whose `x.y` matches; `git fetch` and HEAD equals `origin/<branch>`; version greater than the newest `v*` tag via `git tag --list 'v*'`; on `release/*`, the version's `x.y` equals the newest tag's `x.y`, so only the newest line is patched; `gh run list --commit HEAD --workflow ci.yml --json conclusion` has a `success`), prints notes and asks `Release <x.y.z>? [y/N]`, edits the changelog and every version file, runs `npm install --package-lock-only`, commits `release: <x.y.z>`, pushes, waits with `gh run watch <id> --exit-status` for the new commit's CI run (found by polling `gh run list --commit <sha>` for up to 2 minutes), then `git tag -a v<x.y.z> -m <notes>` and `git push origin v<x.y.z>`; on `release/*` then checks out `main`, applies `backMergeChangelog` and `setVersion`, commits `release: <x.y.z> back to main`, `git merge -s ours --no-edit v<x.y.z>`, and pushes `main`. `--dry-run` prints each action instead of running it.

- [ ] **Step 1: Failing tests** in `tests/release-lib.test.ts`, with a fixture changelog string:
  - `compareVersions('1.10.0','1.9.9') > 0`, `('1.0.0','1.0.0') === 0`, `('v1','1.0.0')` throws.
  - `cutChangelog(fixture, '1.1.0', '2026-12-10')` gives `## Unreleased\n\n## 1.1.0 — 2026-12-10\n\n### Added\n- …` with the older `## 1.0.0` section below unchanged.
  - `cutChangelog` with empty Unreleased throws `ReleaseError` with message `Unreleased is empty`; with `1.0.0` again throws `1.0.0 is already in the changelog`; with no `## Unreleased` throws `no Unreleased section`.
  - `backMergeChangelog`: main's Unreleased holds `- Fix A` and `- Feature B` under `### Fixed` and `### Added`; patch section `## 1.0.1 — d\n\n### Fixed\n- Fix A` → Unreleased keeps only `### Added\n- Feature B`, and `## 1.0.1` sits between Unreleased and `## 1.0.0`.
  - `setVersion('{\n  "name": "x",\n  "version": "0.1.0"\n}\n', '1.0.0')` changes only that field.
- [ ] **Step 2: Run** `npx vitest run tests/release-lib.test.ts` — fails.
- [ ] **Step 3: Implement** both files.
- [ ] **Step 4: Run** the tests; then `npm run release -- 1.0.0 --dry-run` on a scratch branch prints the planned actions and changes nothing (`git status` clean).
- [ ] **Step 5: Commit** — `feat(release): the release command`.

### Task 7: CI deploys beta from main; release.yml deploys stable

**Files:**
- Modify: `.github/workflows/ci.yml`, `scripts/ci-changes.sh`
- Create: `.github/workflows/release.yml`

**Interfaces:**
- Consumes: `readBuildInfo` through `SEIKOU_CHANNEL` (Tasks 1–3), `CHANGELOG.md` sections (Task 6's format).

- [ ] **Step 1: `ci.yml`**:
  - Trigger `push.branches: [main, 'release/**']` (drop `beta`).
  - Every job that builds checks out with `fetch-depth: 0`.
  - The `deploy` job runs only for `refs/heads/main`, builds with `SEIKOU_CHANNEL: beta`, and deploys with `--branch=beta`; its comment says the stable site comes from `release.yml`.
  - `publish-server-image` runs only for `main`, builds with `SEIKOU_CHANNEL=beta` and the build args, and tags `beta` and `beta-<short sha>` (no `latest`, no plain sha).
  - The Worker deploy job is removed from `ci.yml`.
  - `release/**` pushes run tests only.
- [ ] **Step 2: `release.yml`** on `push.tags: ['v*']`:
  - A `gate` job (`fetch-depth: 0`) that fails unless the tag equals `v` + root `package.json` version, the tag is the highest `v*` tag (`git tag --list 'v*' --sort=-v:refname | head -1`), and `gh api repos/${{ github.repository }}/actions/runs?head_sha=<sha>` has a `ci.yml` run with `conclusion == success`.
  - Then, each needing `gate`: `site` (as `ci.yml`'s deploy job, with `SEIKOU_CHANNEL: stable`, `--branch=main`), `image` (`SEIKOU_CHANNEL=stable`; tags `latest`, `stable`, `x.y.z`, `x.y`, `x`; labels), `worker` (moved from `ci.yml`, unchanged steps), and `github-release` (`gh release create v<x.y.z> --title <x.y.z> --notes "<section body>"`, the body cut from `CHANGELOG.md` by a small inline script or `node --experimental-strip-types -e` calling `scripts/release-lib.ts`'s `sectionOf(changelog, version)`; add `sectionOf(changelog: string, version: string): string` to Task 6's library with a test if used).
  - Permissions per job: `contents: write` only for `github-release`, `packages: write` only for `image`.
- [ ] **Step 3: `scripts/ci-changes.sh`**: `CHANGELOG.md` counts as site input; `.github/workflows/release.yml` and `scripts/release*.ts` and `scripts/build-info.ts` count as CI files (run every test job).
- [ ] **Step 4: Verify**: `npx --yes @action-validator/cli .github/workflows/ci.yml .github/workflows/release.yml` (or `actionlint` if installed) reports nothing; run the existing tests for `ci-changes.sh` if any (`grep -rln ci-changes tests scripts`).
- [ ] **Step 5: Commit** — `ci: main deploys the beta channel; a v* tag deploys stable`.

### Task 8: Documentation

**Files:**
- Modify: `docs/self-hosting.md` (a "Stable or beta" section: `BLURAY_IMAGE=ghcr.io/brianhvo02/bluray-server:beta`, `APP_URL=https://beta.bluray.pages.dev/` for a beta NAS, pin a version with `:1.0.0`, see the version in NAS settings, the changelog), `server/deploy/.env.example` (commented `BLURAY_IMAGE` lines for both channels), `docs/getting-started.md` (one line: the beta site exists, has its own pairing and settings), `docs/contributing.md` (how a change reaches people: changelog line in the same commit, beta from `main`, `npm run release -- <x.y.z>`, patching `release/<x.y>`), `CLAUDE.md` (Commands: `npm run release`; a rule: a user-facing change adds its line under Unreleased in `CHANGELOG.md` in the same commit; pushing `main` reaches only the beta site, which has its own pairing, device settings and local places; stable changes only on a release, so a fix people need now needs a release, a patch is fine; the CI section's deploy lines updated)
- Test: `src/ui/help/help-pages.test.ts` (existing link checks cover the edited pages)

- [ ] **Step 1: Edit** the files above.
- [ ] **Step 2: Run** `npx vitest run src/ui/help/ tests/documentation.test.ts` — pass.
- [ ] **Step 3: Commit** — `docs: channels, versions and releasing`.

### Task 9: Land it and cut 1.0.0

- [ ] **Step 1:** Full local check: `npm run typecheck`, `npm test`, `npm run build`, `npx playwright test tests/e2e/developers.spec.ts --project=chromium` and the help E2E (`grep -ln "help" tests/e2e/*.spec.ts`), all pass.
- [ ] **Step 2:** Write 1.0.0's notes in `CHANGELOG.md` under Unreleased: about a dozen lines by area (playback and formats, menus and BD-J, subtitles, HDR and video, the NAS and its library, people and remote play, quality levels, resume and Continue watching, Encodes and the encoder, DVD, self-hosting), user-facing words, no real titles. Commit `docs: 1.0.0 notes`.
- [ ] **Step 3:** Merge the branch into `main` (`--no-ff`), push, and wait for CI: green, and `https://beta.bluray.pages.dev/help` shows `0.0.0 beta · 0 since · <sha>` in About (no tag exists yet).
- [ ] **Step 4:** Tell the owner the beta site is up and ask for the go to release; on it, run `npm run release -- 1.0.0`. Then check: `release.yml` green; `https://bluray.pages.dev/help` About shows `1.0.0`; `docker manifest inspect ghcr.io/brianhvo02/bluray-server:1.0.0` succeeds; the GitHub Release `v1.0.0` exists with the notes.
- [ ] **Step 5:** Ask the owner before deleting the remote `beta` branch (`git push origin --delete beta`); note in `docs/known-issues.md`'s resolved list nothing (not an issue). Update memory: the release flow and that 1.0.0 is out.
