# Series Joins and Re-filing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Join an AniList show that a film, special or ONA splits into separate titles back into one display title.
Show discs filed under a number whose meaning changed where they belong, without rewriting any saved choice.

**Architecture:**
- A pure join module beside `series-split.ts` finds join links between raw series and scores them.
- The catalogue merges joined raw series into one display title on top of the spin-off partition, and keeps the later
  raw series' id as an alias.
- A pure re-reading module decides, per owner choice, where the disc is shown and why.
- The server fetches the in-between non-TV entries, decides joins once per rebuild, and serves owner routes.
- Stored numbers stay raw everywhere.

**Tech Stack:** TypeScript (strict), Vitest (jsdom for components), React, the NAS server on plain Node, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-30-series-joins-and-refiling-design.md`

## Global Constraints

- **Stored meaning never changes.** These all stay raw:
  - `owner.json` choices are never rewritten;
  - `DiscMatch.season`, `SeasonDetail.number`, season ids (`${member.id}#season`, `#s${n}`);
  - `anilist-place`'s `titleId` and `season`;
  - encode ids and tags, subtitle attachments, fansub state keys, places.
- **Join link:**
  - an earlier TV entry A and a later TV entry B in different raw series;
  - B is its raw series' root;
  - B's PREQUEL relations (and SEQUELs pointing back) reach A through 1–3 non-TV entries;
  - reaching more than one TV entry means no link.
- **Join key:** `anilist:<A>~>anilist:<B>`.
- **Automatic join** = names related (a shared prefix ≥ 6 or containment, using the spin-off normalisation and
  short-name rules) **and** TMDB the same TV id **and** A starts before B (year-only when either date is partial).
- **Listed, not joined:** names related, with TMDB unknown or dates unknown. Different TMDB ids are never listed.
- **Owner settings beat the rule:** `seriesJoins` values are `'same-show' | 'separate'`.
- **Spin-offs come first.** Splits are decided first. A link the spin-off rule splits is never joined.
- **The joined title's id** is A's display id. B's raw series id is an alias that resolves to the joined title.
- **Re-readings:**
  - only `title` choices are re-read, and never one marked "Keep as filed";
  - a disc moves only when the rule leaves exactly one target;
  - "Keep as filed" (`keepAsFiled`) is stored with the fingerprint, spreads like choices, and clears when the owner
    saves a new choice for that disc.
- **Writes keep raw.** Clients write `SeasonDetail.seriesId` and the raw place.
- **`anilist-place` on a joined title:**
  - `titleId` and `season` stay raw;
  - `label` and `displayTitleId` are the joined ones.
- Made-up names only. Reuse Kiln Road and add, for example, "Willow Gate" (TV) → "Willow Gate: The Movie" (MOVIE) →
  "Willow Gate Season 2" (TV).
- Every export needs a doc comment, with no task, ruling or milestone numbers in comments.
- Run `npm run devsite:model` after `packages/*/src` changes.
- `public-api.txt` is unchanged; new exports are `@internal`.
- `packages/nas` never imports `@seikou/titles`.
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`.

## Review Focus

1. **An unjoined library is unchanged.** A library with no join links must build exactly as today. Test: Task 4
   `no join, no change` (deep-equal against a build without join input).
2. **Undoing a join restores everything.** After the owner sets `separate`, B's title, seasons and every stored
   choice's placement are exactly as before the join. Test: Task 4 `separate restores today's catalogue exactly`.
3. **A correctly filed disc never moves.** A choice whose raw place exists and whose episodes fit it is never re-read.
   Test: Task 5 `a disc filed where it belongs stays`.
4. **B's old id keeps working.** `/nas/title/<B>`, progress, the Encodes show and fansub state still answer through
   the alias. Test: Task 6 `B's id answers the joined title`.
5. **No join across a spin-off split.** A link inside a series the spin-off rule split never joins the split-off part
   back. Test: Task 1 `a split link never joins`.

---

### Task 1: Join links and the rule

**Files:**
- Create: `packages/titles/src/series-join.ts`
- Test: `packages/titles/src/series-join.test.ts`

**Interfaces:**
- Consumes:
  - `Series` and `anilistSeries` (`catalogue.ts`);
  - `namesOf` (`season-labels.ts`);
  - the name, date and memoised-index helpers in `series-split.ts`. Export what's needed as `@internal`; don't copy.
- Produces:
  - `type SeriesJoinAs = 'same-show' | 'separate'`
  - `function joinKey(earlierId: string, laterId: string): string` (returns `${earlierId}~>${laterId}`)
  - `interface JoinSignals { readonly earlierId: string; readonly laterId: string; readonly via: readonly string[]; readonly namesRelated: boolean | null; readonly tmdbSame: boolean | null; readonly datesInOrder: boolean | null }`
  - `function joinLinks(seriesOf: ReadonlyMap<string, Series>, entries: ReadonlyMap<string, Entry>, mapping: TmdbSeasonIndex | null, split: ReadonlySet<string>): readonly JoinSignals[]`
  - `function autoJoin(s: JoinSignals): boolean`
  - `function listedJoin(s: JoinSignals): boolean`
  - `function joinedLinks(signals: readonly JoinSignals[], owner: ReadonlyMap<string, SeriesJoinAs>): ReadonlySet<string>` (join keys)

- [ ] **Step 1: Write failing tests:**
  - `a film between seasons is a join link`: Willow Gate (TV, 2016) ← Willow Gate: The Movie (MOVIE, 2018) ← Willow
    Gate Season 2 (TV, 2020), both TV entries mapped to tv 30. Expect one link with `via` the film and all three
    signals true, and `autoJoin` true.
  - `a special and a different-format prequel are links too`, plus the 4-entry franchise case.
  - `a branch is no link`: B's walk reaches two TV entries.
  - `more than 3 hops is no link`.
  - `different TMDB ids neither join nor list`.
  - `unknown TMDB or dates list, don't join`.
  - `a split link never joins`: B is in a split-off part, and `split` holds the split key. Expect no link from B's part
    root into the series it was split from.
  - `owner beats the rule`.
- [ ] **Step 2: Run** `npx vitest run packages/titles/src/series-join.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Walk B's PREQUEL relations (and SEQUELs naming B) through loaded non-TV entries
  breadth-first, at most 3 hops, collecting the TV entries reached.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): join links across a film or special`.

### Task 2: Owner joins and "Keep as filed"

**Files:**
- Modify: `packages/titles/src/owner-store.ts`, `packages/titles/examples/owner-store.ts`, and the `OwnerSnapshot`
  literals typecheck demands
- Test: `packages/titles/src/owner-store.test.ts`

**Interfaces:**
- Produces:
  - `OwnerSnapshot.seriesJoins: ReadonlyMap<string, SeriesJoinAs>`
  - `OwnerStore.setSeriesJoin(key: string, as: SeriesJoinAs | null): void` (key `anilist:<n>~>anilist:<n>`)
  - `OwnerSnapshot.keepAsFiled: ReadonlySet<string>` (disc ids, including copies reached through the fingerprint)
  - `OwnerStore.setKeepAsFiled(discId: string, keep: boolean, fingerprint: string | null): void`
  - `OwnerData.seriesJoins?` and `OwnerData.keepAsFiled?: Record<string, { fingerprint: string | null; setAt: number }>`

- [ ] **Step 1: Write failing tests**, mirroring `seriesLinks`:
  - `loads a file without seriesJoins or keepAsFiled`;
  - set and clear round-trips for both;
  - malformed keys and values are rejected;
  - an untouched file keeps its bytes;
  - `keepAsFiled follows a copy by fingerprint`;
  - `a new choice clears keepAsFiled for that disc` (`setChoice` removes its entry).
- [ ] **Step 2: Run** `npx vitest run packages/titles/src/owner-store.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** beside `seriesLinks`, following the choices' fingerprint handling for `keepAsFiled`.
- [ ] **Step 4: Run** the file, then `npm run devsite:model && npx vitest run tests/examples.test.ts tests/documentation.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): owner series joins and keep-as-filed`.

### Task 3: Fetching the in-between entries

**Files:**
- Modify: `server/src/titles/service.ts` (chain walks: `chainIds`, the matching run's entry fetch, `entriesFor` and
  pruning)
- Test: `server/src/titles/service.test.ts`

**Interfaces:**
- Produces: `TitleService` holds, with its metadata, the non-TV entries within 3 PREQUEL hops of every raw series root
  whose PREQUEL names a non-TV entry. They are pruned when no root needs them.

- [ ] **Step 1: Write failing tests:**
  - `fetches the film between two seasons`: with a fake AniList holding the Willow Gate chain and discs filed only
    under both TV entries, the film's entry is fetched and held after a matching run.
  - `stops at 3 hops`.
  - `prunes in-between entries no root needs`.
  - `paces the fetches like other lookups` (through the existing paced source).
- [ ] **Step 2: Run** `npx vitest run server/src/titles/service.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** inside the existing fetch-missing and keep-used flow. The 30-entry chain limit stays per
  raw series.
- [ ] **Step 4: Run** `npx vitest run server/src/titles` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): fetch the films and specials between seasons`.

### Task 4: Joined display titles in the catalogue

**Files:**
- Modify: `packages/titles/src/catalogue.ts`, `packages/titles/src/encode-catalogue.ts`, `packages/nas/src/nas-api.ts`,
  `packages/titles/examples/build-catalogue.ts`
- Modify: `server/src/titles/service.ts` to pass `joinLinks: new Set()` for now
- Test: `packages/titles/src/catalogue.test.ts`, `packages/titles/src/encode-catalogue.test.ts`

**Interfaces:**
- Consumes: `joinedLinks` and `JoinSignals` (Task 1), the spin-off `displayTitles`.
- Produces:
  - `CatalogueInput.joinLinks: ReadonlySet<string>` (join keys)
  - `Catalogue.aliasOf(titleId: string): string | null` (B's raw id → the joined title's id; null otherwise)
  - `Catalogue.detail(id)` answers the joined title for an alias
  - `SeasonDetail.seriesId: string` (the season's raw series id)
  - `TitleDetail.joinedWith: { readonly titleName: string; readonly key: string } | null`
  - `buildEncodeCatalogue(…, split?, joins?: ReadonlySet<string>)`

- [ ] **Step 1: Write failing tests** with the Willow Gate chain and a disc under each TV entry:
  - `a join makes one title numbered through`: title `anilist:<A>`; seasons A (number 1, `seasonNumber` 1) and B
    (number 1, `seasonNumber` 2); each season's `seriesId` is its raw series; the film is under `related`;
    `joinedWith` is `{titleName: <B's name>, key}`.
  - `a split cour in B keeps its parts across the join`.
  - `stored choices land in the same member`: `{titleId: B, season: 1}` lands in B's season inside the joined title.
  - `B's id is an alias`: `aliasOf(B)` is A's id, and `detail(B)` is the joined title.
  - `no join, no change`: deep-equal against the same input with an empty `joinLinks`.
  - `separate restores today's catalogue exactly`: the join removed by an owner `separate` setting, computed through
    `joinedLinks`, deep-equals the no-join build.
  - `encode catalogue follows the join`.
- [ ] **Step 2: Run** the two files. Expected: FAIL.
- [ ] **Step 3: Implement.** After the spin-off partition, merge joined parts in date order, renumbering labels
  across the join with `seasonLabels` over a merged `Series` whose `number` counts through.
- [ ] **Step 4: Run:**
  - `npm run devsite:model && npx vitest run packages/titles tests/documentation.test.ts tests/examples.test.ts tests/public-api.test.ts`;
  - `npx vitest run server/src src/ui/nas` (must still pass);
  - `npm run typecheck`.
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): a joined show is one title`.

### Task 5: Re-reading discs

**Files:**
- Create: `packages/titles/src/rereading.ts`
- Modify: `packages/titles/src/episodes.ts` (export a per-disc episode count), `packages/titles/src/catalogue.ts`,
  `packages/nas/src/nas-api.ts`
- Test: `packages/titles/src/rereading.test.ts`, `packages/titles/src/catalogue.test.ts`

**Interfaces:**
- Consumes: `OwnerSnapshot.keepAsFiled` (Task 2), joined titles (Task 4).
- Produces:
  - `function discEpisodeCount(playlists: DiscEvidence['playlists'], runtimeMin: number): number | null` (in
    `episodes.ts`)
  - `type RereadReason = 'plain-season' | 'parts-changed' | 'box-spans-parts'`
  - `interface Rereading { readonly discId: string; readonly filed: { readonly seriesId: string; readonly place: number }; readonly target: { readonly seriesId: string; readonly place: number }; readonly reason: RereadReason; readonly automatic: boolean }`
  - `Catalogue.rereadings: readonly Rereading[]`
  - `DiscSlot.rereadReason: string | null` (the reason's text, for owners): "Filed as Season n of <title>", "Filed as
    Season p before seasons had parts", "Box spans both parts"
  - Exact copy for suggestions is left to Task 7.

- [ ] **Step 1: Write failing tests:**
  - `plain season across a join`: `{titleId: B, season: 2}`, with no member at B's place 2, is shown in the joined
    "Season 2" (B). Automatic.
  - `a number that collides is suggested, not moved`: B has two members, and the owner filed "Season 2" under B. When
    the group's episodes fit the joined Season 2, it's a suggestion (`automatic: false`).
  - `parts-changed moves a group that fits`: four discs at place 2, whose summed episodes equal the real Season 2's
    count and not place 2's, move together.
  - `parts-changed with unknown episodes is a suggestion`.
  - `box spans parts`: seven discs under Part 1 split at the unique k into Part 1 and Part 2, keeping their disc
    numbers.
  - `box with no unique k stays`.
  - `keep as filed wins`.
  - `extras are never re-read`.
  - `a disc filed where it belongs stays`.
  - `metadata change moves it back`.
- [ ] **Step 2: Run** the files. Expected: FAIL.
- [ ] **Step 3: Implement** the three rules exactly as spec §4 and §7 items 3–5 state. The catalogue places each
  disc by its reading.
- [ ] **Step 4: Run** `npm run devsite:model && npx vitest run packages/titles tests/documentation.test.ts` and
  `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): re-read discs filed under an old meaning`.

### Task 6: Server: one join decision, aliases and routes

**Files:**
- Modify: `server/src/titles/service.ts`, `server/src/routes/admin.ts`, `server/src/routes/titles.ts`,
  `server/src/routes/playback.ts`, `server/src/routes/encodes.ts`, `server/src/fansubs/service.ts` (and
  `server/src/fansubs/units.ts`), `packages/nas/src/nas-api.ts`
- Test: matching `*.test.ts` files

**Interfaces:**
- Consumes: Tasks 1–5.
- Produces:
  - `TitleService.joinLinksNow(): ReadonlySet<string>`: decided once per rebuild after splits, over held entries, and
    passed to the catalogue and the Encodes route.
  - Routes:
    - `GET admin/series-joins` → `{ suggested, decided }`, with each `SeriesJoinItem` carrying `key`, `earlier` and
      `later` (`{id, name, titleName}`), `via` names, the three signals, `joined`, and `owner`;
    - `PUT admin/series-joins/<key>` takes `{as: 'same-show'|'separate'|null}`, answers 204 and rebuilds;
    - `GET admin/rereadings` → `{ automatic, suggested }`;
    - `PUT admin/rereadings/<discId>` takes `{keepAsFiled: boolean}`, answers 204 and rebuilds.
    - All are owner-only (403 for others), with 400 for a bad key or body.
  - Aliases: title routes, `me/playback/title/<id>`, the Encodes show route and fansub state lookups accept B's id and
    answer for the joined title.
  - `titleUnits` numbers absolute episodes per raw series.
  - `anilist-place` and `anilist-seasons`: `titleId` and `season` are raw, while `label` and `displayTitleId` are joined.

- [ ] **Step 1: Write failing tests:**
  - `joins once for every view`.
  - `B's id answers the joined title`, through `/titles/<B>`, progress, the Encodes show and fansub state.
  - `anilist-place keeps raw on a joined title`: B's place 1 answers raw `{titleId: B, season: 1}`, with label
    `{season: 2, part: null}` and `displayTitleId` A's id.
  - the series-joins and rereadings routes: list, set, clear, 403 and 400.
  - `fansub units count per raw series across a join`.
- [ ] **Step 2: Run** the files. Expected: FAIL.
- [ ] **Step 3: Implement** beside `splitLinksNow`.
- [ ] **Step 4: Run:**
  - `npx vitest run server/src packages/titles packages/nas`;
  - `npx vitest run --project encoder encoder/tests/nas`;
  - `npm run devsite:model && npx vitest run tests/documentation.test.ts tests/public-api.test.ts`;
  - `npm run typecheck && npm run server:build`.
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): joins, re-readings and aliases on the NAS`.

### Task 7: Client

**Files:**
- Modify: `src/ui/nas/wire-compat.ts`, `src/ui/nas/nas-client.ts`, `src/ui/nas/SeriesScreen.tsx`,
  `src/ui/nas/SeasonLinkMenu.tsx`, `src/ui/nas/SeasonLinksSection.tsx`, `src/ui/nas/season-links-model.ts`,
  `src/ui/nas/SeasonScreen.tsx` (disc rows), `src/ui/nas/unsorted-model.ts`, `src/ui/nas/UnsortedScreen.tsx`,
  `src/ui/styles.css`
- Test: the matching `*.test.ts(x)` files

**Interfaces:**
- Consumes: Task 4's and Task 6's wire fields and routes.
- Produces: `NasClient.admin.seriesJoins()`, `setSeriesJoin(key, as)`, `rereadings()` and
  `setKeepAsFiled(discId, keep)`.

- [ ] **Step 1: Write failing tests:**
  - `wire-compat fills seasonDetail.seriesId, joinedWith and rereadReason for an old NAS`.
  - The series screen:
    - `a joined title shows Joined with <B> and, for an owner, Separate shows` (it PUTs `separate`);
    - `the row menu offers Not the same show as the season before` when the previous row's `seriesId` differs.
  - NAS settings:
    - `Joined shows lists links with Same show / Separate shows`;
    - `Re-filed discs lists automatic ones with Keep as filed and suggestions with Move it / Keep as filed`.
    - "Move it" saves the owner choice `{kind: 'title', titleId: target.seriesId, season: target.place, disc}`.
  - The season screen: `a re-read disc shows Re-filed with its reason to owners`.
  - Writes:
    - `writes from a joined title use the season's seriesId`;
    - `Unsorted options carry seriesId`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement**, following the Spin-offs list's pattern: 404-only hiding, busy state, and errors.
- [ ] **Step 4: Run:**
  - `npx vitest run src/ui/nas tests/documentation.test.ts`;
  - `npm run typecheck`;
  - `npm run build && npx playwright test tests/e2e/nas.spec.ts --project=chromium` (stop any preview on 4173 first).
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): joined shows and re-filed discs`.

### Task 8: Fixture, docs and full check

**Files:**
- Modify: `tests/e2e/fixtures/nas-metadata.json`, `tests/e2e/nas-server.ts`, `tests/e2e/nas.spec.ts`,
  `docs/nas.md`, `docs/known-issues.md`, `CLAUDE.md`

- [ ] **Step 1: Add the E2E fixture and test** `a show split by a film is one title`:
  - Fixture: a made-up TV, MOVIE, TV chain, with one existing synthetic disc copy under each TV entry. The stand-in has
    no TMDB mapping, so give the owner `same-show` in the test through the admin route, then check.
  - The test checks:
    - one card;
    - the joined title's season rows "Season 1" and "Season 2";
    - the film under Related;
    - `/nas/title/<B>` showing the joined title.
  - Keep other tests' shelf counts right.
- [ ] **Step 2: Write the docs:**
  - **`docs/nas.md`, in plain words:**
    - joined shows and the Joined shows list;
    - Re-filed discs, "Keep as filed" and "Move it";
    - that saved choices are never rewritten.
  - **`docs/known-issues.md`:**
    - ONA-only franchises stay separate titles;
    - a collision is only ever suggested.
  - **`CLAUDE.md`:**
    - one sentence in the NAS server paragraph naming `series-join.ts`, `rereading.ts`, `joinLinksNow`, the routes,
      `aliasOf`, `SeasonDetail.seriesId` and `keepAsFiled`;
    - the feature in "What this is", with the spec path.
- [ ] **Step 3: Run** `npm run devsite:model && npm run typecheck && npm test`. Expected: all pass. The known
  `srt.test.ts` "stays fast" flake may fail under load; if so, rerun that file alone and report it.
- [ ] **Step 4: Run** `npm run build && npx playwright test tests/e2e/nas.spec.ts tests/e2e/encodes.spec.ts --project=chromium`. Expected: PASS.
- [ ] **Step 5: Run** `npm run licence-check`. Expected: ok.
- [ ] **Step 6: Commit** `docs: series joins and re-filing`.
