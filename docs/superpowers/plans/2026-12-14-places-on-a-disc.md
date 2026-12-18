# A Disc in More Than One Place Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** List one disc in up to eight places (seasons of series and films), each holding a stated share of the disc's episodes, so a volume that crosses a season break shows in both seasons with the right episodes.

**Architecture:** The films record beside a disc's own filing grows into listings (`DiscListing`). The catalogue files the disc a second time in each listing's season (or narrows its own filing), slices the disc's found episodes by position before the season's episode guess, and orders a split disc last or first in its season. Up next indexes a play-all's parts from every season. A server route and an owner panel edit the listings; the films route stays for older sites; the encoder skips second filings.

**Tech Stack:** TypeScript 7 (strict), Vitest, React, Playwright; packages `@seikou/nas`, `@seikou/titles`; `server/`, `src/ui/nas/`, `encoder/`.

**Spec:** `docs/superpowers/specs/2026-12-13-places-on-a-disc-design.md`

## Global Constraints

- Work in `.worktrees/shared-discs` (branch `shared-discs`); another session works in `.worktrees/followups`; never touch the main checkout, `tvos-spike`, or the NAS. No push, no deploy.
- Names: the spec's `DiscPlace` / `discPlaces` / `places` route are renamed **`DiscListing` / `discListings` / `admin/discs/<id>/listings`**, and the panel's button is **Where this disc is listed…**, because `DiscPlaces` already names saved playback places in `@seikou/nas` and "places" means resume points in the help pages. Everything else is as the spec says.
- At most `MAX_DISC_FILMS` (8) listings a disc; each (titleId, season) once.
- `episodes: { from, to }` are 1-based positions among the disc's found episodes, inclusive, `1 <= from <= to`; never together with a `playlistId`.
- owner.json: a disc whose listings are all film-shaped (`season: null`, `episodes: null`) stays in `discFilms` in the old `{titleId, playlistId}` shape; any other disc goes in `discListings` (`{ listings, fingerprint, setAt }`); never both.
- The repo is public: tests, fixtures and docs use made-up names only (Tide Pool Diaries, Starfall Wanderer…).
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`. Every export has a doc comment with no planning history (`tests/documentation.test.ts`). After a change under `packages/*/src`, run `npm run devsite:install` once in this worktree, then `npm run devsite:model` before `npm test`.
- Wire changes are additive; an older site or encoder keeps working (`DiscSlot.also` optional; `films` route kept).
- `CHANGELOG.md` gets one line under `## Unreleased` in the task that makes the feature visible (Task 6).

## Review Focus

1. A listing whose share runs past what that season's runtime finds on the disc: passed over (disc not listed there), the rest of the catalogue unchanged, and the panel says "This season finds only N episodes on this disc". Pinned in Task 3 and Task 6.
2. A matcher-filed disc whose owner saves listings, then the match changes: the own filing was pinned as an owner choice by the save, so nothing moves. Pinned in Task 5.
3. A season numbered by position (no volumes) that takes a split disc: the disc sorts last (share holds the disc's first episode only) or first (holds its last), and never merges into another slot with its number. Pinned in Task 3.
4. A server rolled back past this feature: film-only listings still in `discFilms` in the old shape. Pinned in Task 1.
5. Up next after finishing a play-all listed in two seasons: the next episode after the later season's last part on it. Pinned in Task 4.

---

### Task 1: Wire types and the owner store

**Files:**
- Modify: `packages/nas/src/nas-api.ts` (beside `DiscFilm`, `DiscFilms`, `DiscSlot`)
- Modify: `packages/titles/src/owner-store.ts` (`parseDiscFilms`, `setDiscFilms`, `reattach`, load/parse, snapshot)
- Modify: `packages/titles/examples/owner-store.ts` (an example region for `setDiscListings`)
- Test: `packages/titles/src/owner-store.test.ts`

**Interfaces:**
- Produces (`@seikou/nas/nas-api`, `@internal`):
  - `interface DiscListing { readonly titleId: string; readonly season: number | null; readonly playlistId: string | null; readonly episodes: { readonly from: number; readonly to: number } | null }`
  - `interface DiscListings { readonly own: { readonly titleId: string; readonly season: number | null; readonly label: string | null; readonly titleName: string | null; readonly fromMatch: boolean } | null; readonly listings: readonly (DiscListing & { readonly titleName: string | null; readonly found: number | null })[]; readonly playlists: DiscFilms['playlists'] }`
  - `DiscSlot.also?: true` (doc: "A second listing of a disc filed elsewhere (`DiscListing`); absent on its own filing and from older NAS servers.")
- Produces (`@seikou/titles/owner-store`): `parseDiscListings(v: unknown): DiscListing[] | null`; `OwnerStore.setDiscListings(discId: string, listings: readonly DiscListing[] | null, fingerprint: string | null): void`; snapshot field `discListings?: ReadonlyMap<string, readonly DiscListing[]>` holding **both** records (a `discFilms` entry read as listings with `season: null, episodes: null`). `snapshot().discFilms` stays as it is for the films route.
- `setDiscFilms` keeps its signature and now replaces only the disc's film-shaped listings, keeping the others.

- [ ] **Step 1: Write the failing tests** in `owner-store.test.ts`, `describe('disc listings')`:
  - `parseDiscListings` accepts `[{titleId:'anilist:990',season:6,playlistId:null,episodes:{from:1,to:1}}, {titleId:'anilist:990',season:7,playlistId:null,episodes:{from:2,to:3}}]`; returns null for: 9 entries; a repeated (titleId, season); `from: 0`; `from: 3, to: 2`; `episodes` with a `playlistId`; an unknown key; a non-integer season.
  - `setDiscListings('d1', <the two above>, 'FP')` writes `discListings.d1` and no `discFilms.d1` in the file; `setDiscListings('d2', [{titleId:'tmdb-movie:5',season:null,playlistId:'00001',episodes:null},{titleId:'tmdb-movie:6',season:null,playlistId:null,episodes:null}], 'FP2')` writes `discFilms.d2 = { films: [{titleId:'tmdb-movie:5',playlistId:'00001'},{titleId:'tmdb-movie:6',playlistId:null}], … }` and no `discListings.d2`.
  - Changing d2 to a list with a season moves it from `discFilms` to `discListings`; clearing (null) removes it from both and clears copies with the same fingerprint (as `setDiscFilms` does).
  - `snapshot().discListings.get('d2')` gives the films as listings.
  - `setDiscFilms('d1', [{titleId:'tmdb-movie:5',playlistId:null}], 'FP')` keeps d1's two season listings and adds the film.
  - `reattach` gives a copy with the same fingerprint the newest `discListings` entry, as it does for `discFilms`.
  - A file holding `discListings` with an unknown key in an entry fails to load (as other malformed records do).

- [ ] **Step 2: Run** `npx vitest run packages/titles/src/owner-store.test.ts -t "disc listings"`. Expected: FAIL (`parseDiscListings` not exported).

- [ ] **Step 3: Implement** the types in `nas-api.ts` and the store changes. `OwnerData.discListings?: Record<string, { listings: DiscListing[]; fingerprint: string | null; setAt: number }>`. Film-shaped = every entry has `season === null && episodes === null`. Extend the existing `reattach` block to run over both records (a disc's newest entry by fingerprint across both, written back to whichever record its shape belongs in).

- [ ] **Step 4: Run** the same command, then `npx vitest run packages/titles/src/owner-store.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(titles): disc listings in owner.json, films kept in their old record`.

### Task 2: Episode shares in the guess

**Files:**
- Modify: `packages/titles/src/episodes.ts`
- Modify: `packages/titles/examples/guess-episodes.ts` (a share in the example)
- Test: `packages/titles/src/episodes.test.ts`

**Interfaces:**
- Produces: `interface EpisodeShare { readonly from: number; readonly to: number }` (exported, `@internal`); `guessEpisodes(season, discs: readonly { discId: string; playlists: DiscEvidence['playlists']; share?: EpisodeShare }[], firstNumber: number): EpisodeRef[] | null`; `foundEpisodeCount(playlists: DiscEvidence['playlists'], runtimeMin: number): number | null` — the disc's episode playlists when it has any, else its play-all's parts (`playAllEpisodes`), else null.

- [ ] **Step 1: Write the failing tests** (`describe('guessEpisodes with shares')`), with a season of runtime 24 min and play-all discs built as in the existing "guessEpisodes in a play-all" tests:
  - Discs of 2, 3, 3, 3 parts and a 3-part disc with `share: {from:1,to:1}`, season count 12 → 12 refs; the last ref is the 5th disc's first part (`startS` 0).
  - Same 3-part disc with `share: {from:2,to:3}` first, then discs of 3,3,3,3, season count 14 → refs 1–2 are its parts 2 and 3 (their `startS` equal those parts' starts).
  - `share: {from:3,to:4}` on a 3-part disc → null.
  - A disc of three episode playlists with `share: {from:2,to:2}` → that disc contributes its second playlist only.
  - `foundEpisodeCount` → 3 for the 3-part play-all disc, 3 for the three-playlist disc, null for a disc with neither.

- [ ] **Step 2: Run** `npx vitest run packages/titles/src/episodes.test.ts -t "shares"`. Expected: FAIL.

- [ ] **Step 3: Implement.** In each of the three orders, slice disc `i`'s found list to `share.from-1 .. share.to` after it is chosen; a list shorter than `share.to` makes the order fail like a null list.

- [ ] **Step 4: Run** `npx vitest run packages/titles/src/episodes.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(titles): a disc's share of its episodes in the episode guess`.

### Task 3: The catalogue files listings

**Files:**
- Modify: `packages/titles/src/catalogue.ts` (the `discFilms` block near line 720, `filedDiscs`, `numberByVolume` call site, `slots`, `episodes`, `knownEpisodes`, `readDisc`)
- Modify: `packages/titles/src/rereading.ts` (`ReadDisc.shared?: true`; rule 3 skips such discs)
- Test: `packages/titles/src/catalogue.test.ts`, `packages/titles/src/rereading.test.ts`

**Interfaces:**
- Consumes: `OwnerSnapshot.discListings` (Task 1); `EpisodeShare`, `guessEpisodes(…share)`, `foundEpisodeCount` (Task 2); `DiscSlot.also`.
- Produces: catalogue answers where a listed disc appears in each listing's season with `also: true`, and a narrowed own filing.

Rules to implement (from the spec, with this plan's names):
- Replace the films loop with a listings loop over `owner.discListings`. A listing with `season === null` on a film/one-entry title behaves exactly as films do today. A listing with a season resolves through `resolve(titleId, season, …)` as an owner choice's season does; a series listing with no season, or an unresolved one, is passed over.
- A listing whose (raw title, season) equals the own filing's narrows it: the own `filedDiscs` entry takes its `playlist` or `share`. Every other listing pushes a filing with `also: true`, the disc's own `vol` (own choice's volume/disc, else `discVolume(e.path)`), and its `share`.
- A share is passed over (listing ignored; a narrowing listing leaves the own filing whole) when `foundEpisodeCount(e.playlists, season runtime)` is null or below `share.to`.
- Order after `numberByVolume`: in each season, a filing whose share holds the disc's first found episode but not its last sorts after every other disc; one that holds the last but not the first sorts before every other disc (renumber the season's `disc` values so they stay 1..n); otherwise as now.
- `slots`: a filing with `also` keys as `a${discId}`, never merged by number; its label is the disc's own (volume label, else `Disc N` from its own number before reordering, else its name).
- `episodes`: a slot's share comes from the copy holding it; when any slot of the season has a share, skip TheDiscDB and call `guessEpisodes` with shares. `knownEpisodes` uses `foundEpisodeCount` sliced by the share for counts.
- Re-reading: `readDisc` sets `shared: true` for a disc with any listing; rule 3 (box spans parts) skips shared discs. Second filings stay out of re-reading (as `also` today).

- [ ] **Step 1: Write the failing tests** in `catalogue.test.ts`, `describe('a disc in more than one place')`, on a made-up AniList chain "Lantern Road" (entry 990710, 12 episodes, 24 min; sequel 990711, 14 episodes, 24 min) with nine volume folders `Lantern Road Vol.1`…`Vol.9`, play-all discs of 2,3,3,3,3,3,3,3,3 parts, Vol.1–4 chosen at place 1 (volumes 1–4), Vol.5 chosen at place 2 volume 5 with a listing `{titleId:'anilist:990710', season:1, episodes:{from:1,to:1}}` and a narrowing listing `{titleId:'anilist:990710', season:2, episodes:{from:2,to:3}}`, Vol.6–9 at place 2:
  - Season 1: 5 slots, the last Vol.5 with `also: true`, 12 episodes, Vol.5's slot `episodes: {first:12,last:12}`.
  - Season 2: 5 slots, the first Vol.5 (no `also`), 14 episodes, its range `{first:1,last:2}`.
  - The same with choices by `disc` number and no volumes (Season 1's discs 1–4, Vol.5 own choice disc 5 at place 2, Season 2's other discs 1–4): Vol.5 is last in Season 1 and first in Season 2, and Season 2 has 5 slots (Vol.5 not merged into disc 1–4's slots).
  - A listing `{season:1, episodes:{from:3,to:4}}`: Vol.5 isn't listed in Season 1, Season 1 has no episode list (11 ≠ 12), nothing else changes.
  - A TheDiscDB hit on every first copy of Season 2: ignored while Vol.5 holds a share (the guess is used).
  - A film listing still behaves as before (the existing "a disc of more than one film" tests pass unchanged).
- In `rereading.test.ts`: a box-spans-parts case where one disc has `shared: true` produces no rule-3 re-reading for it.

- [ ] **Step 2: Run** `npx vitest run packages/titles/src/catalogue.test.ts -t "more than one place"`. Expected: FAIL.

- [ ] **Step 3: Implement** the rules above.

- [ ] **Step 4: Run** `npx vitest run packages/titles/src/catalogue.test.ts packages/titles/src/rereading.test.ts packages/titles/src/editions.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(titles): a disc listed in two seasons holds its share of episodes in each`.

### Task 4: Up next across seasons

**Files:**
- Modify: `packages/titles/src/up-next.ts` (`indexEpisodes`, `slotOf`)
- Test: `packages/titles/src/up-next.test.ts`

**Interfaces:**
- Consumes: catalogue from Task 3.

- [ ] **Step 1: Write the failing tests** (`describe('a play-all listed in two seasons')`) on the Lantern Road catalogue from Task 3 (build it through the same helper; export the fixture builder from the test file's helpers if it lives there):
  - A place on Vol.5's play-all at the first part's middle → Continue watching names Season 1 episode 12.
  - At the second part → Season 2 episode 1.
  - Finished → Up next is Season 2 episode 3 on Vol.6.

- [ ] **Step 2: Run** `npx vitest run packages/titles/src/up-next.test.ts -t "two seasons"`. Expected: FAIL (Season 2 parts not indexed).

- [ ] **Step 3: Implement.** `indexEpisodes` adds slots for a (disc, playlist) pair from every season (still one edition list per season, as now), then sorts each pair's slots by `startS ?? 0`; `slotOf` is unchanged in shape.

- [ ] **Step 4: Run** `npx vitest run packages/titles/src/up-next.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(titles): Up next and Continue watching follow a play-all across two seasons`.

### Task 5: The listings route

**Files:**
- Modify: `server/src/routes/admin.ts` (new `listingsRoute` beside `filmsRoute`; three-segment dispatch at line ~198)
- Test: `server/src/routes/admin.test.ts`

**Interfaces:**
- Consumes: `parseDiscListings`, `setDiscListings`, `foundEpisodeCount`, `DiscListings` (Tasks 1–2).
- Produces: `GET admin/discs/<id>/listings` → `DiscListings`; `PUT … { listings }` → the same. `films` route answers film-shaped listings only, and its `PUT` replaces only those.

- [ ] **Step 1: Write the failing tests** (`describe('admin disc listings')`):
  - GET on a disc with none: `{ own: {…, fromMatch: true}, listings: [], playlists: [...] }` for a matcher-filed disc; `own: null` for an unsorted one.
  - PUT two season listings → 200; GET gives them with `titleName` and `found` (3 for a 3-part play-all at the season's runtime; null for a title without runtime).
  - PUT on a matcher-filed disc writes an owner choice equal to the match (title, season, volume, disc), so `owner.snapshot().choices.get(id)` is set; a disc with an owner choice keeps it unchanged.
  - 400 `bad listings` for each malformed case of Task 1, and for a duplicate pair; 400 `unknown title` for an own movie with a season or an own series with a season past its seasons; 400 `unknown playlist`; 404 `unknown disc`; 403 for a guest.
  - PUT `[]` clears.
  - `films` GET on a disc with two season listings and one film answers only the film; `films` PUT `[]` keeps the season listings.

- [ ] **Step 2: Run** `npx vitest run server/src/routes/admin.test.ts -t "listings"`. Expected: FAIL (404).

- [ ] **Step 3: Implement** `listingsRoute(method, discId, req, library, titles)` sharing the films route's title and playlist checks; `found` from `foundEpisodeCount(disc.playlists, runtime)` where `runtime` is the listing's season's runtime (`titles.service` gives it for a resolved season; null when unknown). Pin the own filing only when it is a match (not an owner choice), with the match's place. Call `rebuildAfter` and start a matching run for an unknown title as `filmsRoute` does.

- [ ] **Step 4: Run** `npx vitest run server/src/routes/admin.test.ts`. Expected: PASS.

- [ ] **Step 5: Commit** `feat(nas): admin route for the places a disc is listed in`.

### Task 6: The owner panel

**Files:**
- Create: `src/ui/nas/listings-model.ts` (from `films-model.ts`, which it replaces), `src/ui/nas/DiscListingsPanel.tsx` (from `DiscFilmsPanel.tsx`, which it replaces)
- Delete: `src/ui/nas/films-model.ts`, `src/ui/nas/DiscFilmsPanel.tsx` and their tests (moved into the new tests)
- Modify: `src/ui/nas/nas-client.ts` (`admin.discListings(discId)`, `admin.setDiscListings(discId, listings)`), `src/ui/nas/SeasonScreen.tsx` (panel on every owned disc copy, not only a movie's), `src/ui/nas/wire-compat.ts` if 404 handling lives there
- Modify: `docs/nas.md` ("A disc with two movies" → "A disc in more than one place"), `CHANGELOG.md`
- Test: `src/ui/nas/listings-model.test.ts`, `src/ui/nas/DiscListingsPanel.test.tsx`, `src/ui/nas/SeasonScreen.test.tsx`

**Interfaces:**
- Consumes: `DiscListings`, `DiscListing` (Task 1); the routes (Task 5); `nas.admin.anilistSeasons` and title detail seasons for the season list (as `UnsortedScreen` does).
- Produces: `interface ListingRow { readonly titleId: string; readonly titleName: string; readonly season: number | null; readonly seasonLabel: string | null; readonly what: { kind: 'whole' } | { kind: 'playlist'; id: string } | { kind: 'episodes'; from: number; to: number }; readonly found: number | null; readonly own: boolean }`; `startRows(answer: DiscListings, current: { id: string; name: string; season: number | null; seasonLabel: string | null }): ListingRow[]` (own filing first); `toListings(rows: readonly ListingRow[]): DiscListing[]`; `rowProblem(row: ListingRow): string | null` (returns `This season finds only ${found} episodes on this disc` when `what.to > found`); `playlistLabel` and `filmCandidates` kept as they are.

Copy: the button **Where this disc is listed…**; add-button **Add a place**; save **Save places** (enabled with two or more rows and no row problem); clear **One place only**; episode control "Episodes [from] to [to] of [found]"; an older NAS (404): "The NAS needs an update to list a disc in more than one place." (the films panel's wording, adapted).

- [ ] **Step 1: Write the failing tests**: model (`startRows` puts the own filing first; `toListings` round-trips; `rowProblem` text with found 3 and to 4); component (opening on a series disc shows the own filing row with "Episodes 1 to 3 of 3"; Add a place → pick a library series → season list → episodes → Save sends `setDiscListings` with both rows; the 404 message; a film disc still offers playlists); SeasonScreen (the button shows on a series season's disc copies for an owner, not for a guest).
- [ ] **Step 2: Run** `npx vitest run src/ui/nas/listings-model.test.ts src/ui/nas/DiscListingsPanel.test.tsx src/ui/nas/SeasonScreen.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement**, following `DiscFilmsPanel`'s structure and styles; write the `docs/nas.md` paragraph (what it does, the order rule in plain words, "Nothing is moved on the NAS") and the CHANGELOG line ("A disc can be listed in more than one season or film, each with its own episodes: for a volume that holds the end of one season and the start of the next.").
- [ ] **Step 4: Run** the same command, then `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(nas): list a disc in more than one season or film from its disc row`.

### Task 7: The encoder skips second listings

**Files:**
- Modify: `encoder/src/nas/nas-titles.ts` (where seasons' slots are read, beside `withoutDvds`)
- Modify: `encoder/src/nas/README.md` (one line: slots with `also` are skipped)
- Test: `encoder/src/nas/nas-titles.test.ts`

- [ ] **Step 1: Write the failing test**: a title answer with a season holding a slot `also: true` → `shows`/`show` list that season without the slot, and its episodes on that disc are left out of the season's list.
- [ ] **Step 2: Run** `npx vitest run --project encoder encoder/src/nas/nas-titles.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the filter next to `withoutDvds` (drop `also` slots and the season's episodes whose `discId` is only in dropped slots).
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(encoder): a disc listed in a second season is encoded from its own filing only`.

### Task 8: Browser test and full checks

**Files:**
- Modify: `tests/e2e/fixtures/nas-metadata.json` (a made-up sequel entry for Tide Pool Diaries: one TV entry, 1 episode, same runtime, linked as SEQUEL, so the title gets a Season 2)
- Modify: `tests/e2e/nas.spec.ts` (new test after "a disc that keeps its episodes in one play-all…")

- [ ] **Step 1: Write the test** "a disc listed in two seasons plays its later episode from the second": through `ownerApi`, PUT listings on the Tide Pool Diaries disc `[{own season 1, episodes 1–2}, {season 2, episodes 2–2}]`; open the title → Season 2 shows 1 episode row; play it → clock ≥ 4 000 000 µs and `pl` `00000`; finally PUT `[]` to restore. Check the existing play-all test still sees 2 episodes in Season 1 (the sequel entry must not change Season 1).
- [ ] **Step 2: Run** `npm run build`, then `npx playwright test tests/e2e/nas.spec.ts --project=chromium -g "play-all|two seasons"`. Expected: PASS (stop any stale preview on :4173 first; run no other checkout's NAS E2E at the same time).
- [ ] **Step 3: Full checks**: `npm run devsite:model && npm test`, `npx vitest run --project encoder`, `npm run typecheck`, `npm run licence-check`, `npx vitest run tests/documentation.test.ts tests/examples.test.ts tests/public-api.test.ts`. Expected: all PASS; fix what fails in the task that owns it.
- [ ] **Step 4: Commit** `test(nas): a disc listed in two seasons in the browser`.
