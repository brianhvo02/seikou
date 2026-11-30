# Season Parts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show an AniList split season as one season with parts ("Season 3 · Part 2") without changing anything
stored, with owner overrides and a conflict list.

**Architecture:** A pure labelling function in `@seikou/titles` turns a fully walked series into
`{season, part}` labels per member. It reads two signals: the mapping list's TMDB season and a part marker in the
name. Owner overrides in `owner.json` beat the rule. The catalogue, encode catalogue, `anilist-place` and a new
`anilist-seasons` route attach labels while every stored number stays the chain place. The server keeps a compact
AniList→TMDB season index from Fribb's list, refreshed weekly. The client shows labels, groups parts under a season
heading, lists conflicts in NAS settings and turns the Unsorted season box into a picker for AniList titles.

**Tech Stack:** TypeScript (strict), Vitest (jsdom for components), React, the NAS server on plain Node.

**Spec:** `docs/superpowers/specs/2026-11-30-season-parts-design.md`

## Global Constraints

- Stored meaning never changes. `OwnerChoice.season`, `DiscMatch.season`, `SeasonDetail.number`, `AnilistPlace.season`, season ids (`${member.id}#season`, `#s${n}`), encode ids and tags all stay the **place**.
- Group only when **both** signals agree, or the owner set "part". Any doubt means a separate season, labelled `Season <place>`, `part: null`.
- Labels apply only to a series whose every member has `series.number` (the chain walk). Otherwise every season's label is `{ season: place, part: null }`.
- Mapping signal: same TMDB tv id **and** same TMDB season, with season ≥ 1. Season 0 and rows without `themoviedb_id.tv` or `season.tmdb` count as no mapping.
- No mapping index at all means no automatic grouping.
- `owner.json` stays loadable without `seasonLinks`. No version field, no migration.
- Mapping cache at `DATA_DIR/anime-lists.json`, refreshed when missing or older than 7 days, then weekly. `ANIME_LISTS_URL` overrides the source, and an empty value disables it.
- The repo is public: made-up names only in tests, fixtures and docs (reuse the Ember Blade chain in `catalogue.test.ts`).
- Every export needs a doc comment (`tests/documentation.test.ts`). Run `npm run devsite:model` after any `packages/*/src` change, before `npm test`. Update `public-api.txt` through `scripts/public-api.ts` only if something becomes public; new exports stay `@internal`.
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`.

## Review Focus

1. **A chain whose middle entry isn't loaded yet** must keep plain place labels for every member, not just the unloaded part. Test: Task 1 `incomplete chain labels by place`.
2. **An owner "part" override on an entry whose prequel is a branch** must not group. A fork has no single "previous season". Test: Task 1 `part override on a branch is ignored`.
3. **A corrupt or truncated mapping download** must leave the previous cache in place, not replace it with an empty index. Test: Task 2 `bad download keeps the old cache`.
4. **`owner.json` with a `seasonLinks` entry of the wrong shape** must fail `load` like any other corrupt field, with no silent drop. Test: Task 3 `rejects a malformed seasonLinks`.
5. **The Unsorted picker for a fork in the chain** (`anilist-seasons` answers `no-season`) must fall back to the number box labelled as a chain position, not show an empty picker. Test: Task 8 `fork falls back to the position box`.

---

### Task 1: Labelling rule

**Files:**
- Create: `packages/titles/src/season-labels.ts`
- Test: `packages/titles/src/season-labels.test.ts`

**Interfaces:**
- Consumes: `Series`, `Entry` (`catalogue.ts`, `sources.ts`).
- Produces:
  - `interface SeasonLabel { readonly season: number; readonly part: number | null }`
  - `interface TmdbSeason { readonly tv: number; readonly season: number }`
  - `interface TmdbSeasonIndex { get(entryId: string): TmdbSeason | null }` (entryId like `anilist:123`)
  - `type SeasonLinkAs = 'part' | 'season'`
  - `function partMarker(en: Entry): string | null` (the matched text, else null)
  - `function seasonLabels(series: Series, mapping: TmdbSeasonIndex | null, links: ReadonlyMap<string, SeasonLinkAs>): ReadonlyMap<string, SeasonLabel>` (by member id; covers every member with a place)
  - `interface LinkSignals { readonly prequelId: string; readonly entryId: string; readonly mapping: 'same' | 'different' | 'unknown'; readonly marker: string | null }`
  - `function seriesLinks(series: Series, mapping: TmdbSeasonIndex | null): readonly LinkSignals[]` (one per member with a single TV prequel in the series)

- [ ] **Step 1: Write the failing tests** in `season-labels.test.ts`, with a made-up chain built like `catalogue.test.ts`'s `entry()` helper: Ember Blade `anilist:300` → S2 `anilist:120` → S3 `anilist:450` → `anilist:451` "Ember Blade Season 3 Part 2" → `anilist:452` "Ember Blade Final Arc", and an index fake from a `Record<string, TmdbSeason>`.
  - `groups a split season when both signals agree`: mapping 451 and 450 both `{tv: 77, season: 3}`, 452 `{tv: 77, season: 4}`. Expect 300 `{1,null}`, 120 `{2,null}`, 450 `{3,1}`, 451 `{3,2}`, 452 `{4,null}`.
  - `mapping alone does not group`: 451 renamed "Ember Blade Season 4", same mapping. Expect 451 `{4,null}`.
  - `marker alone does not group`: mapping 451 `{77, 4}`. Expect 451 `{4,null}`.
  - `season 0 and missing mapping never group`: 450 and 451 both `{77, 0}`. Expect no part. Mapping `null`, expect every label equal to its place.
  - `owner part beats the rule`: links `{anilist:451: 'part'}` with no mapping. Expect 451 `{3,2}`.
  - `owner season beats the rule`: both signals agree, links `{anilist:451: 'season'}`. Expect 451 `{4,null}`.
  - `a Part 1 start opens a new season`: 450 named "Ember Blade Season 3 Part 1", mapping 120 `{77,2}`, 450 and 451 `{77,3}`. Expect 450 `{3,1}`, 451 `{3,2}`.
  - `incomplete chain labels by place`: drop entry 120 from the entries, so `series.number` lacks members. Expect every member with a place `{place, null}` and none grouped.
  - `part override on a branch is ignored`: give 451 two TV prequels (450 and a made-up `anilist:460`). Links `{anilist:451:'part'}`. Expect no part on 451.
  - `partMarker` cases: `"X Part 2"`→`"Part 2"`, `"X 2nd Cour"`, `"X Cour 2"`, `"X 第2クール"`, `"X 後編"`, `"X Season 2"`→null. Only English, romaji, native and synonyms are read, NFKC, case-insensitive.
  - `seriesLinks reports the signals`: for the first chain, 451's link is `{prequelId:'anilist:450', mapping:'same', marker:'Part 2'}`, and 120's is `{mapping:'unknown', marker:null}` when 120 isn't mapped.

- [ ] **Step 2: Run** `npx vitest run packages/titles/src/season-labels.test.ts`. Expected: FAIL, module not found.

- [ ] **Step 3: Implement** `season-labels.ts`.
  - Walk `series.members` in place order (sort by `series.number`). If any member lacks a number, return `{place, null}` for those with one.
  - For each member after the first, find its single TV prequel: the member whose place is one less and which names it, or which it names, as a PREQUEL/SEQUEL. If there are two candidate prequels, it's a branch and never groups.
  - Join the previous season when the override is `part`, or when there's no override and `sameTmdbSeason && partMarker !== null`. Otherwise increment the season.
  - Afterwards, number parts within each season of size > 1 from 1. A season of one member gets `part: null`.
  - Marker regex: share one constant with `SEQUEL_MARK`'s Part/Cour alternatives in `match.ts` by exporting a narrower `PART_MARK` from `season-labels.ts` and reusing it there if the alternatives coincide. Otherwise keep a separate constant with a comment saying why.

- [ ] **Step 4: Run** the test file. Expected: PASS.

- [ ] **Step 5: Commit** `feat(titles): season labels with parts from two signals`.

### Task 2: Mapping index (pure parse + server store)

**Files:**
- Create: `packages/titles/src/anime-lists.ts`, `packages/titles/src/anime-lists.test.ts`
- Create: `server/src/titles/anime-lists-store.ts`, `server/src/titles/anime-lists-store.test.ts`
- Modify: `server/src/config.ts` (`animeListsUrl: string | null`, default `https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json`, empty string → null), `server/deploy/.env.example`, `server/src/main.ts` (start the store and pass it to `TitleService`)
- Modify: `tests/e2e/nas-server.ts` and `encoder/tests/e2e/nas-stand-in.ts`: set `ANIME_LISTS_URL=''` in the stand-in server's environment, so no test reaches the network.

**Interfaces:**
- Consumes: `TmdbSeasonIndex`, `TmdbSeason` (Task 1).
- Produces:
  - `function compactAnimeLists(raw: unknown): Record<string, [number, number]>`: anilist id (number as string) → [tv, season], only rows with both `themoviedb_id.tv` (first if an array) and `season.tmdb`. Throws on input that isn't an array.
  - `function tmdbSeasonIndex(compact: Readonly<Record<string, readonly [number, number]>>): TmdbSeasonIndex`
  - `class AnimeListsStore { constructor(opts: { dataDir: string; url: string | null; fetch: typeof fetch; now: () => number; log: (msg: string) => void }); index(): TmdbSeasonIndex | null; start(): Promise<void>; stop(): void }`. `start` loads the cache, refreshes if it's missing or older than 7 days, and schedules weekly refreshes.

- [ ] **Step 1: Write failing tests.**
  - `compactAnimeLists`: keeps `{anilist_id: 5, themoviedb_id: {tv: 9}, season: {tmdb: 2}}` as `"5": [9, 2]`; keeps `tv: [9, 10]` as 9; drops rows without `anilist_id`, without `tv`, or with only `season.tvdb`; throws on `{}`.
  - Store with a fake fetch and a temp `dataDir`: `fresh cache is used without fetching`; `stale cache is refreshed`; `fetch failure keeps the old cache and logs once`; `bad download keeps the old cache` (fetch returns `{"oops":1}`, the file is unchanged and `index()` still answers the old row); `no url means index() is null and nothing is fetched`; `no cache and failed fetch means index() is null`.

- [ ] **Step 2: Run** `npx vitest run packages/titles/src/anime-lists.test.ts server/src/titles/anime-lists-store.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement.** The cache file holds `{ fetchedAt: number, rows: Record<string,[number,number]> }`, written atomically (temp file + rename, as `store.ts` does). Refuse to save fewer than 1000 rows from a download, since that's a truncated or wrong file. In tests, inject the threshold through the constructor (`minRows`, default 1000).

- [ ] **Step 4: Run** the tests. Expected: PASS.

- [ ] **Step 5: Commit** `feat(server): AniList to TMDB season index from the anime-lists mapping`.

### Task 3: Owner season links

**Files:**
- Modify: `packages/titles/src/owner-store.ts`
- Test: `packages/titles/src/owner-store.test.ts`

**Interfaces:**
- Produces:
  - `OwnerSnapshot.seasonLinks: ReadonlyMap<string, SeasonLinkAs>`
  - `OwnerStore.setSeasonLink(entryId: string, as: SeasonLinkAs | null): void` (null clears)
  - `OwnerData.seasonLinks?: Record<string, { as: SeasonLinkAs; setAt: number }>`

- [ ] **Step 1: Write failing tests:** `loads a file without seasonLinks` (empty map); `set and clear round-trip through the file`; `rejects a malformed seasonLinks` (`{"anilist:1": {"as": "maybe"}}` makes `load` throw "is corrupt"); `rejects a key that isn't anilist:<n>`.
- [ ] **Step 2: Run** `npx vitest run packages/titles/src/owner-store.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Validate in `load` next to the other fields, and write `seasonLinks` only when it's non-empty so untouched files stay byte-identical.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): owner season links in owner.json`.

### Task 4: Catalogue and encode catalogue labels

**Files:**
- Modify: `packages/titles/src/catalogue.ts`, `packages/nas/src/nas-api.ts`, `packages/titles/src/encode-catalogue.ts`, `packages/titles/src/up-next.ts`
- Modify: `server/src/titles/service.ts`, so it still compiles: pass `tmdbSeasons: null` at the `buildCatalogue(` call for now. Task 5 wires the real index.
- Test: `packages/titles/src/catalogue.test.ts`, `encode-catalogue.test.ts`, `up-next.test.ts`; update `packages/titles/examples/build-catalogue.ts` for the new input field

**Interfaces:**
- Consumes: `seasonLabels`, `TmdbSeasonIndex` (Task 1), `OwnerSnapshot.seasonLinks` (Task 3).
- Produces:
  - `CatalogueInput.tmdbSeasons: TmdbSeasonIndex | null`
  - `SeasonDetail.seasonNumber: number | null` and `SeasonDetail.part: number | null`. TMDB and own seasons get `seasonNumber = number`, `part = null`. A movie's single season gets both null.
  - `TitleSummary.seasons` counts distinct non-null `seasonNumber`s.
  - `buildEncodeCatalogue(encodes, anilist, names, labels?: (series: Series) => ReadonlyMap<string, SeasonLabel>)`. `EncodeSeason.label: SeasonLabel | null`, and the row `name` becomes `Season N` or `Season N · Part M` from the label.
  - `ContinueItem.seasonPart: number | null`, and `seasonNumber` becomes the label's season.

- [ ] **Step 1: Write failing tests** in `catalogue.test.ts`, extending the Ember Blade fixture with a split S3 (two members, both signals) and filing a disc under each:
  - `parts share a season number and keep their ids`: seasons are `anilist:450#season` `{number:3, seasonNumber:3, part:1}` and `anilist:451#season` `{number:4, seasonNumber:3, part:2}`, and Final Arc `{number:5, seasonNumber:4, part:null}`. `title.seasons === 4`.
  - `an owner choice by place still files into the right part`: choice `{titleId:'anilist:300', season:4, disc:1}` lands in `anilist:451#season`.
  - `incomplete chain keeps place labels`.
  - `TMDB and own titles are unchanged` (`seasonNumber === number`, `part === null`).
  - `no index, no grouping`: `tmdbSeasons: null` gives every `seasonNumber === number`.
  - `encode-catalogue.test.ts`: `row name shows the part`. `up-next.test.ts`: `continue item carries season and part labels`.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Compute `labelsOf(series)` once per series inside `buildCatalogue`, from `input.tmdbSeasons` and `owner.seasonLinks`.
  - Carry `label` on `SeasonBuild` and emit it in the detail map.
  - Leave `resolve`, `seasonOf` and season ids untouched.
- [ ] **Step 4: Run** `npm run devsite:model`, then the three files and `npx vitest run tests/documentation.test.ts tests/examples.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): season and part labels in the catalogue`.

### Task 5: Service and admin routes

**Files:**
- Modify: `server/src/titles/service.ts`, `server/src/routes/admin.ts`, `packages/nas/src/nas-api.ts`
- Test: `server/src/titles/service.test.ts`, `server/src/routes/admin.test.ts`, `server/src/routes/titles.test.ts`

**Interfaces:**
- Consumes: Tasks 1–4. `TitleService` opts gain `tmdbSeasons: () => TmdbSeasonIndex | null`.
- Produces (wire, `nas-api.ts`):
  - `AnilistPlace.label: SeasonLabel | null` (null for non-TV)
  - `interface AnilistSeasons { readonly titleId: string; readonly seasons: readonly { readonly place: number; readonly label: SeasonLabel; readonly name: string; readonly entryId: string }[] }`
  - `interface SeasonLinkItem { readonly titleId: string; readonly titleName: string; readonly prequel: { id: string; name: string; label: SeasonLabel }; readonly entry: { id: string; name: string; label: SeasonLabel }; readonly mapping: 'same' | 'different' | 'unknown'; readonly marker: string | null; readonly owner: SeasonLinkAs | null }`
  - Routes:
    - `GET admin/anilist-seasons/<anilistId>` → `AnilistSeasons`, with 404 `not-found`, 409 `no-season` (a fork or an incomplete chain) and 503 `source-unreachable`, sharing `anilistPlaceRoute`'s limiter and timeout.
    - `GET admin/season-links` → `{ conflicts: SeasonLinkItem[], decided: SeasonLinkItem[] }`.
    - `PUT admin/season-links/<entryId>` with `{as: 'part'|'season'|null}` → 204, then a rebuild via `rebuildAfter`.
  - `TitleService.anilistSeasons(anilistId, signal)` and `TitleService.seasonLinks()`, each next to `anilistPlace`, which also gains `label`.

- [ ] **Step 1: Write failing tests:**
  - `titles.test.ts`: `anilist-place adds the label` (season stays 4 and label is `{3,2}` for the Part 2 entry); `anilist-seasons lists the chain with unfiled entries`; `anilist-seasons answers no-season for a fork`.
  - `admin.test.ts`: `season-links lists only conflicts of series with filed discs` (a mapping-only link is listed, a both-agree link isn't, and a series with no filed disc isn't); `PUT season-links sets, clears and rebuilds`; `PUT rejects a bad body with 400`; `non-owner gets 403`.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Reuse `anilistPlace`'s chain walk by extracting it into a private `chainSeries(anilistId, signal)` that both methods call.
  - Conflicts are `seriesLinks()` items where `(mapping === 'same') !== (marker !== null)`, or `mapping === 'unknown' && marker !== null`.
  - `decided` is every link with an owner setting.
- [ ] **Step 4: Run.** Expected: PASS. Also run `npx vitest run server/src/titles` as a whole.
- [ ] **Step 5: Commit** `feat(server): season labels in anilist-place, anilist-seasons and season-links routes`.

### Task 6: Title screens

**Files:**
- Modify: `src/ui/nas/title-model.ts`, `src/ui/nas/SeriesScreen.tsx`, `src/ui/nas/SeasonScreen.tsx`, `src/ui/nas/resume-model.ts`, `src/ui/nas/nas-client.ts`
- Test: `src/ui/nas/title-model.test.ts`, `src/ui/nas/SeriesScreen.test.tsx` (create if absent, jsdom), `SeasonScreen.test.tsx`, `resume-model.test.ts`

**Interfaces:**
- Consumes: `SeasonDetail.seasonNumber/part`, `ContinueItem.seasonPart`, `PUT admin/season-links`.
- Produces:
  - `seasonLabel(s)` returns `'Season 3 · Part 2'`, `'Season 3'`, or `s.label` when `seasonNumber` is null.
  - `seasonGroups(seasons: readonly SeasonDetail[]): readonly { seasonNumber: number | null; rows: readonly SeasonDetail[] }[]`
  - `NasClient.setSeasonLink(entryId: string, as: 'part' | 'season' | null): Promise<void>`

- [ ] **Step 1: Write failing tests:**
  - `title-model.test.ts`: `labels a part`; `titleMeta counts seasons, not parts` (two parts plus one season gives "2 seasons"); `seasonGroups groups consecutive parts`.
  - `SeriesScreen.test.tsx`: `renders a season heading over its parts` (`data-testid="season-group"` with two `season-row`s showing "Part 1" and "Part 2" plus the entry names); `owner menu offers Part of Season N and Its own season` (it calls `setSeasonLink` with the row's entry id, which is the season id without `#season`).
  - `SeasonScreen.test.tsx`: `title shows Season N · Part M`.
  - `resume-model.test.ts`: `continue card shows S3 · Part 2`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** The row menu appears only for an owner and only on AniList member seasons (`id` ending `#season`). After a set, refetch the title.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): seasons with parts on the series and season screens`.

### Task 7: Season parts in NAS settings

**Files:**
- Create: `src/ui/nas/SeasonLinksSection.tsx`, `src/ui/nas/season-links-model.ts`, and their tests
- Modify: `src/ui/nas/AdminScreen.tsx`, `src/ui/nas/nas-client.ts` (`seasonLinks(): Promise<{conflicts, decided}>`)

**Interfaces:**
- Consumes: `GET`/`PUT admin/season-links` (Task 5), `NasClient.setSeasonLink` (Task 6).

- [ ] **Step 1: Write failing tests:**
  - `season-links-model.test.ts`: `describes the signals` gives "TMDB: same season · Name: “Part 2”", and "TMDB: no data" for unknown.
  - `SeasonLinksSection.test.tsx`: lists conflicts with the two buttons (`season-link-part` and `season-link-season`); a click PUTs and moves the item to the collapsed "Decided" list; "Decided" items have "Undo" (PUT null); an empty list shows "Nothing to check".
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement**, following `DrivesSection.tsx`'s pattern for an owner section in `AdminScreen`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): season parts section in NAS settings`.

### Task 8: Unsorted season picker

**Files:**
- Modify: `src/ui/nas/UnsortedScreen.tsx`, `src/ui/nas/unsorted-model.ts`, `src/ui/nas/nas-client.ts` (`anilistSeasons(id: number): Promise<AnilistSeasons | 'no-season' | 'not-found'>`)
- Test: `src/ui/nas/unsorted-model.test.ts`, `src/ui/nas/UnsortedScreen.test.tsx`

**Interfaces:**
- Consumes: `GET admin/anilist-seasons` (Task 5).
- Produces: `seasonOptions(a: AnilistSeasons): { value: number; text: string }[]` (text `Season 3 · Part 2 — <name>`, value the place).

- [ ] **Step 1: Write failing tests:**
  - `unsorted-model.test.ts`: `seasonOptions labels parts and keeps places`.
  - `UnsortedScreen.test.tsx`:
    - `AniList pick shows a picker preselected from seasonHint` (a hint of 4 selects the Part 2 option);
    - `saving sends the place` (PUT choice body `season: 4`);
    - `fork falls back to the position box` (`no-season` shows the number box with the label "Position in the AniList chain");
    - `TMDB pick keeps the number box labelled Season`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** Fetch on pick, once per title, through the client's lookup line. While loading, keep the number box disabled.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): pick an AniList season by its label when sorting`.

### Task 9: Docs and full check

**Files:**
- Modify: `docs/nas.md` (seasons with parts, the Season parts section, `ANIME_LISTS_URL`), `docs/credits.md` (Fribb/anime-lists), `docs/known-issues.md` (labels fall back to places for incomplete chains), `CLAUDE.md` (one sentence in the NAS server paragraph naming `season-labels.ts`, `anime-lists-store.ts` and the routes), `server/deploy/.env.example` (if not already done in Task 2)

- [ ] **Step 1: Write the doc changes.**
- [ ] **Step 2: Run** `npm run devsite:model && npm run typecheck && npm test`. Expected: all pass.
- [ ] **Step 3: Run** `npx playwright test tests/e2e/nas.spec.ts --project=chromium` (the stand-in has no mapping index, so labels equal places). Expected: PASS, unchanged.
- [ ] **Step 4: Run** `npm run licence-check`. Expected: PASS.
- [ ] **Step 5: Commit** `docs: season parts`.
