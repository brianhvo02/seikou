# Spin-off Titles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split an AniList PREQUEL/SEQUEL link that joins two different shows, so the later side becomes its own title,
linked both ways under Related. Splits happen automatically when confident and by owner choice otherwise, and nothing
stored changes meaning.

**Architecture:**
- A pure module in `@seikou/titles` (`series-split.ts`) scores each link of a raw series and partitions the series
  into display titles.
- The server computes the split set once, over every entry `TitleService` holds plus the owner's `seriesLinks`, and
  hands it to the disc catalogue, the Encodes catalogue and the admin routes.
- Stored numbers stay raw chain places. Display titles only change what's shown.

**Tech Stack:** TypeScript (strict), Vitest (jsdom for components), React, the NAS server on plain Node, Playwright.

**Spec:** `docs/superpowers/specs/2026-11-29-spin-off-titles-design.md`

## Global Constraints

- **Stored meaning never changes.** These all stay raw:
  - `OwnerChoice.titleId`/`season`, `DiscMatch.season` and `SeasonDetail.number`;
  - `anilist-place`'s `titleId` and `season`;
  - season ids (`${member.id}#season`, `#s${n}`);
  - encode ids and tags, and subtitle attachments' `titleId`/`seasonId`;
  - fansub state keys and places.
- **Automatic split** = names unrelated **and** (TMDB says different shows **or** reversed air dates). Any signal
  firing without a split means the link is listed. An unknown signal never counts as firing.
- **Names unrelated:**
  - Compare every name of each entry (English, romaji, native, synonyms; NFKC, case-insensitive, punctuation folded
    to spaces, spaces collapsed).
  - Unrelated when no pair has one containing the other, or a shared prefix of 6+ characters.
  - Ignore names under 4 characters, or under 2 if all CJK. No usable name on either side means unknown.
- **TMDB different:** both entries are mapped (`TmdbSeasonIndex.get`) and their `tv` differs. Unknown when either is
  unmapped.
- **Reversed dates:** the prequel's start is later than the entry's, using YYYYMMDD from the relations' `startDate`,
  else `Entry.startDate`, else `year * 10000`. Compare only when both are known; month/day `00` compares as written.
- **Owner beats the rule:** `same-show` keeps a link, `spin-off` splits it. The owner's `seriesLinks` key is
  `anilist:<prequel>>anilist:<entry>`.
- **Display title ids:**
  - The part holding the earliest-aired member keeps the raw series id.
  - Every other part's id is `<its root member id>~split` (for example `anilist:42~split`). It is stable and never
    equals a raw series id.
  - Any code that parses a title id must accept this form or treat it as opaque.
- **Writes keep raw:**
  - `TitleDetail.seriesId` is the raw series id.
  - Clients send it, not the display id, wherever they write a title id.
  - A stored choice whose `titleId` is a display id still resolves.
- `owner.json` stays loadable without `seriesLinks`. No version field, no migration, and it's written only when
  non-empty.
- The repo is public: made-up names only. Reuse the Ember Blade chain, and add made-up franchises (for example "Kiln
  Road" and "Tide Bell Academy").
- Every export needs a doc comment (`tests/documentation.test.ts`). Run `npm run devsite:model` after any
  `packages/*/src` change and before `npm test`. New exports stay `@internal`, and `public-api.txt` is unchanged.
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`.
- `packages/nas` never imports from `@seikou/titles`.

## Review Focus

1. **A split must never move a stored choice to a different season.** A choice `{titleId: raw, season: 4}` must still
   land on the member at raw place 4, now under the display title that holds it. Test: Task 3
   `a raw choice lands in the split-off title`.
2. **Undoing a split** (owner `same-show`) must put every disc back where it was before the split, with identical
   season ids and numbers. Test: Task 3 `same-show restores today's catalogue exactly`.
3. **An unsplit series must render exactly as today**: same title id, seasons, labels and related. Test: Task 3
   `a series with no split is unchanged`, which compares against a catalogue built with an empty split set.
4. **A link with an unknown signal must stay joined**, for example a mapping missing or an entry not loaded. Test:
   Task 1 `unknown signals never split`.
5. **A client that writes the display id**, such as an older client or a bookmark, must still file correctly. Test:
   Task 3 `a choice naming a display id resolves`.

---

### Task 1: Signals, the rule and the partition

**Files:**
- Create: `packages/titles/src/series-split.ts`
- Test: `packages/titles/src/series-split.test.ts`

**Interfaces:**
- Consumes: `Series`, `Entry` (`catalogue.ts`, `sources.ts`); `TmdbSeasonIndex` (`season-labels.ts`).
- Produces:
  - `type SeriesLinkAs = 'spin-off' | 'same-show'`
  - `function linkKey(prequelId: string, entryId: string): string` (returns `${prequelId}>${entryId}`)
  - `interface SplitSignals { readonly prequelId: string; readonly entryId: string; readonly namesUnrelated: boolean | null; readonly tmdbDifferent: boolean | null; readonly reversedDates: boolean | null; readonly gapYears: number | null }`
  - `function linkSignals(series: Series, entries: ReadonlyMap<string, Entry>, mapping: TmdbSeasonIndex | null): readonly SplitSignals[]` (one per TV prequel→member pair inside the raw series, as `tvPrequels` pairs them)
  - `function autoSplit(s: SplitSignals): boolean`
  - `function splitLinks(signals: readonly SplitSignals[], owner: ReadonlyMap<string, SeriesLinkAs>): ReadonlySet<string>` (link keys)
  - `interface DisplayTitle { readonly id: string; readonly keepsSeriesId: boolean; readonly series: Series }`. Its `series` is a `Series` of the part's members, with `number` = display places, `provisional` = the raw series' value when `keepsSeriesId`, else false, and `id` = the display id.
  - `function displayTitles(raw: Series, split: ReadonlySet<string>, entries: ReadonlyMap<string, Entry>): readonly DisplayTitle[]` (exactly one, equal to the raw series, when no link of the series is split)

- [ ] **Step 1: Write the failing tests** with made-up chains and an index fake from a `Record<string, TmdbSeason>`:
  - `a new franchise attached as a sequel splits`:
    - Chain: Kiln Road S1 (`anilist:500`, 1998) → Kiln Road Final (`anilist:501`, 2014) → Tide Bell Academy
      (`anilist:600`, 2023) → Tide Bell Academy S2 (`anilist:601`, 2024).
    - Mapping: 500 and 501 on tv 10, 600 and 601 on tv 20.
    - Expect `linkSignals` for `anilist:501>anilist:600`: `{namesUnrelated:true, tmdbDifferent:true, reversedDates:false, gapYears:9}`, and `autoSplit` true.
    - `displayTitles` gives two parts:
      - `{id:'anilist:500', keepsSeriesId:true}`, members 500 and 501, places 1 and 2;
      - `{id:'anilist:600~split'}`, members 600 and 601, places 1 and 2.
  - `a prequel that aired later splits on dates`:
    - Original `anilist:700` (2014-07) has PREQUEL → Spin-off `anilist:701` (2016-07). There is no mapping.
    - Expect `reversedDates:true`, `tmdbDifferent:null` and a split.
    - The raw series id is `anilist:701`. The part `[700]` has `id:'anilist:701', keepsSeriesId:true`, and the part
      `[701]` has `id:'anilist:701~split'`.
  - `a sequel with a subtitle never splits`: Ember Blade → "Ember Blade: Ashes", with different TMDB ids. Expect
    `namesUnrelated:false` and no split.
  - `one signal lists but doesn't split`:
    - names unrelated, mapping the same, dates in order: not split;
    - names related, TMDB different: not split;
    - each case has at least one signal true.
  - `unknown signals never split`: names unrelated, no mapping, dates missing. Expect both other signals null and
    `autoSplit` false.
  - `short and CJK names are ignored`: a 3-letter synonym shared by both entries doesn't make the names related. A
    single-kanji native name is ignored, while a 2-kanji one counts.
  - `owner beats the rule`:
    - `same-show` on an auto-split link removes it from `splitLinks`;
    - `spin-off` on a joined link adds it.
  - `a split fork branch gets display places`: entry 800 has two TV sequels, 801 and 802, and the link 800→802 is
    split. Expect the part `[800, 801]` with places 1 and 2, and `[802]` with place 1.
  - `no split returns the raw series`: `displayTitles(raw, new Set(), …)` returns one item whose `series` is `raw`
    (same object) and `keepsSeriesId` true.
- [ ] **Step 2: Run** `npx vitest run packages/titles/src/series-split.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `series-split.ts`.
  - Read prequel pairs the same way `catalogue.ts`'s `tvPrequels` does: export a small helper from `catalogue.ts`, or
    move it; don't copy it.
  - Display places count along unsplit single-prequel links inside the part, like `chainPlace`.
  - Choose the earliest-aired part by its earliest member's date (the same date rule as reversed dates); break a tie
    by the part holding the raw root.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): spin-off signals and display titles`.

### Task 2: Owner series links

**Files:**
- Modify: `packages/titles/src/owner-store.ts`, `packages/titles/examples/owner-store.ts`, `OwnerSnapshot` literals
  where `npm run typecheck` demands them
- Test: `packages/titles/src/owner-store.test.ts`

**Interfaces:**
- Consumes: `SeriesLinkAs`, `linkKey` (Task 1).
- Produces:
  - `OwnerSnapshot.seriesLinks: ReadonlyMap<string, SeriesLinkAs>`
  - `OwnerStore.setSeriesLink(key: string, as: SeriesLinkAs | null): void`
  - `OwnerData.seriesLinks?: Record<string, { as: SeriesLinkAs; setAt: number }>`

- [ ] **Step 1: Write failing tests**, mirroring the existing `seasonLinks` tests:
  - `loads a file without seriesLinks`;
  - `set and clear round-trip`;
  - `rejects a malformed seriesLinks`, with `as: "maybe"`, a missing `setAt`, and keys `anilist:1` or
    `anilist:1>tmdb-tv:2` (both must be `anilist:<n>>anilist:<n>`);
  - `keeps the bytes of a file that never used series links`.
- [ ] **Step 2: Run** `npx vitest run packages/titles/src/owner-store.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** it beside `seasonLinks`, with the same validation style. `setSeriesLink` throws on a bad
  key. Add a `#setSeriesLink` example region.
- [ ] **Step 4: Run** the test file, then `npm run devsite:model && npx vitest run tests/examples.test.ts tests/documentation.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): owner series links in owner.json`.

### Task 3: Catalogue by display title

**Files:**
- Modify: `packages/titles/src/catalogue.ts`, `packages/nas/src/nas-api.ts`, `packages/titles/src/up-next.ts` (only
  if it needs `seriesId`), `packages/titles/examples/build-catalogue.ts`
- Modify: `server/src/titles/service.ts`, to pass `splitLinks: new Set()` for now. Task 4 wires it.
- Test: `packages/titles/src/catalogue.test.ts`

**Interfaces:**
- Consumes:
  - `displayTitles` and `DisplayTitle` (Task 1);
  - `seasonLabels`, `seasonJoins`, `labelledChain` and `hasPlainSeasons` (`season-labels.ts`).
- Produces:
  - `CatalogueInput.splitLinks: ReadonlySet<string>` (link keys)
  - `TitleDetail.seriesId: string` (wire, `nas-api.ts`): the raw series id for AniList series titles, else the title's
    own id.
  - `TitleDetail.splitFrom: { readonly titleId: string; readonly titleName: string; readonly key: string } | null`.
    For a display title that doesn't keep the series id, it names the display title on the other side of its split
    link and that link's key. It is null otherwise. Add a test in Step 1 that Tide Bell Academy's `splitFrom` is
    `{titleId:'anilist:500', titleName:'Kiln Road', key:'anilist:501>anilist:600'}`.
  - `SeasonDetail.prequelId: string | null`: for an AniList member season with exactly one TV prequel in its display
    title, that prequel's entry id (so the client builds the link key `${prequelId}>${entryId}`), else null. Add a
    test that `anilist:501#season`'s `prequelId` is `anilist:500`, and that `anilist:600#season`'s is null, because
    the link is split.

- [ ] **Step 1: Write failing tests** in `catalogue.test.ts`, with the Kiln Road / Tide Bell chain from Task 1 and a
  disc filed under each member:
  - `a split makes two titles linked under Related`:
    - Titles `anilist:500` (Kiln Road, 2 seasons) and `anilist:600~split` (Tide Bell Academy, 2 seasons).
    - Each `related` contains the other's summary.
    - Season ids stay `anilist:600#season` and the others.
    - `number` stays the raw places 3 and 4 for 600 and 601.
    - `seasonNumber` is 1 and 2.
    - Both titles' `seriesId` is `anilist:500`.
  - `a raw choice lands in the split-off title`: the choice `{titleId:'anilist:500', season:3}` files the disc in
    `anilist:600~split`'s season `anilist:600#season`.
  - `a choice naming a display id resolves`: the choice `{titleId:'anilist:600~split', season:3}` files the disc in
    the same place.
  - `same-show restores today's catalogue exactly`: building with `splitLinks` empty and with the split undone gives
    deep-equal title lists and details.
  - `a series with no split is unchanged`: for Ember Blade, building with an empty and a non-matching `splitLinks`
    gives deep-equal output.
  - `a prequel that aired later keeps the original on the old id`: for Case B, title `anilist:701` holds Original's
    season (`anilist:700#season`), and `anilist:701~split` holds the spin-off. Both are related.
  - `plain seasons go to the part that keeps the id`: a choice for raw place 9 on the split chain lands as `#s9` in
    `anilist:500`, and season parts' labels are off for `anilist:500` only.
  - `joins is null across a split`: `anilist:600#season`'s `joins` is null.
- [ ] **Step 2: Run** `npx vitest run packages/titles/src/catalogue.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **One title per display title:** build a title for each display title of each raw series, using the display
    title's `series` for names, poster, labels and `joins`.
  - **Resolving:** resolve choices and matches through the raw series. A display id `<x>~split` maps to its raw
    series through the member `<x>`. The member then lands in its display title.
  - **Related:** add the series' other display titles to `related`, then sort with `byYear`.
- [ ] **Step 4: Run** `npm run devsite:model`, then `npx vitest run packages/titles tests/documentation.test.ts tests/examples.test.ts tests/public-api.test.ts` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(titles): a split series becomes linked titles`.

### Task 4: Server: one decision, routes and encodes

**Files:**
- Modify: `server/src/titles/service.ts`, `server/src/routes/admin.ts`, `server/src/routes/encodes.ts`,
  `packages/titles/src/encode-catalogue.ts`, `packages/nas/src/nas-api.ts`
- Test: `server/src/titles/service.test.ts`, `server/src/routes/admin.test.ts`, `server/src/routes/titles.test.ts`,
  `server/src/routes/encodes.test.ts`, `packages/titles/src/encode-catalogue.test.ts`

**Interfaces:**
- Consumes:
  - `linkSignals`, `splitLinks` and `displayTitles` (Task 1);
  - `OwnerSnapshot.seriesLinks` and `OwnerStore.setSeriesLink` (Task 2);
  - `CatalogueInput.splitLinks` (Task 3).
- Produces:
  - `TitleService.splitLinksNow(): ReadonlySet<string>`, the split set over every AniList entry the service holds
    (disc catalogue entries plus encode chain entries), with the mapping and `owner.seriesLinks`. It is cached per
    rebuild and used by `rebuild()`, `seasonLabelsOf` and the Encodes route.
  - `buildEncodeCatalogue(encodes, anilist, names, labels?, split?: ReadonlySet<string>)`: shows follow display titles,
    with the same id rule.
  - Wire (`nas-api.ts`):
    - `AnilistPlace.displayTitleId: string | null`;
    - `AnilistSeasons.seasons[].titleName: string` (the option's display title name);
    - `interface SeriesLinkItem { readonly key: string; readonly prequel: { id: string; name: string; titleId: string; titleName: string }; readonly entry: { id: string; name: string; titleId: string; titleName: string }; readonly namesUnrelated: boolean | null; readonly tmdbDifferent: boolean | null; readonly reversedDates: boolean | null; readonly gapYears: number | null; readonly split: boolean; readonly owner: 'spin-off' | 'same-show' | null }`;
    - `interface SeriesLinks { readonly suggested: readonly SeriesLinkItem[]; readonly decided: readonly SeriesLinkItem[] }`.
  - Routes:
    - `GET admin/series-links` → `SeriesLinks`. `suggested` holds links with any signal true and no owner setting;
      `decided` holds links with an owner setting. Only series with filed discs are included.
    - `PUT admin/series-links/<key>` `{as: 'spin-off'|'same-show'|null}` → 204 and a rebuild via `rebuildAfter`.
      A bad key or body gets 400, and a non-owner 403.
  - `anilist-place`: `titleId` and `season` are unchanged (raw). `label` comes from the display title, and
    `displayTitleId` is added.
  - `anilist-seasons`: the whole raw chain, each option carrying `titleName`, labels from its display title, and
    `place` raw.
  - Both compute signals over the entries they walked, plus `owner.seriesLinks`. A missing entry means an unknown
    signal, so the link stays joined.

- [ ] **Step 1: Write failing tests:**
  - `service.test.ts`:
    - `splits once for every view`: one split, and the disc catalogue, the Encodes catalogue and `seasonLabelsOf`
      all agree.
    - `owner same-show undoes a split after rebuild`.
  - `titles.test.ts`:
    - `anilist-place keeps raw titleId and season`: Tide Bell Academy answers `{titleId:'anilist:500', season:3, label:{season:1, part:null}, displayTitleId:'anilist:600~split'}`.
    - `anilist-seasons names each display title`.
  - `admin.test.ts`:
    - `series-links lists suggestions with their signals`;
    - `PUT sets, clears and rebuilds`;
    - `PUT rejects a bad key with 400`;
    - `non-owner gets 403`.
  - `encode-catalogue.test.ts`: `a split series gives two shows`.
  - `encodes.test.ts`: `encodes route shows a split-off show by its own name`.
- [ ] **Step 2: Run** those files. Expected: FAIL.
- [ ] **Step 3: Implement.** The split-set computation lives beside `seasonLabelsOf`. `seasonLabelsOf(series)` takes
  a display title's series.
- [ ] **Step 4: Run:**
  - `npx vitest run server/src packages/titles`;
  - `npm run devsite:model && npx vitest run tests/documentation.test.ts tests/public-api.test.ts`;
  - `npm run typecheck && npm run server:build`.
  Expected: PASS.
- [ ] **Step 5: Commit** `feat(server): one split decision for titles, encodes and the admin routes`.

### Task 5: Client: raw writes and the title screens

**Files:**
- Modify: `src/ui/nas/wire-compat.ts`, `src/ui/nas/nas-client.ts`, `src/ui/nas/SeriesScreen.tsx`,
  `src/ui/nas/SeasonLinkMenu.tsx`, `src/ui/nas/TitleLibrary.tsx`, and every place that writes a title id from a title
  screen (owner choices from "file differently", subtitle episode uploads in `SubtitleUpload` and `subtitle-model.ts`)
- Test: `src/ui/nas/nas-client.test.ts`, `src/ui/nas/SeriesScreen.test.tsx`, `src/ui/nas/subtitle-model.test.ts`

**Interfaces:**
- Consumes: `TitleDetail.seriesId` and `splitFrom` (Task 3), `PUT admin/series-links` and `SeriesLinks` (Task 4).
- Produces:
  - `NasClient.admin.setSeriesLink(key: string, as: 'spin-off' | 'same-show' | null): Promise<void>`
  - `NasClient.admin.seriesLinks(): Promise<SeriesLinks>`

- [ ] **Step 1: Write failing tests:**
  - `nas-client.test.ts`: `an old NAS gives seriesId = the title id`.
  - `subtitle-model.test.ts`: `an episode upload from a split-off title sends the raw series id`.
  - `SeriesScreen.test.tsx`:
    - `a split-off title shows Split from <other> with Same show for an owner`. It PUTs `same-show` for the link's
      key and refetches; a viewer sees the line without the button.
    - `the season row menu offers Split off as its own title`: it PUTs `spin-off` for
      `${season.prequelId}>${entryId}`, and only shows when `prequelId` is set.
    - `related lists the other split title`.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - **Split line:** shown when `detail.splitFrom` is set (Task 3). "Same show" PUTs `same-show` for
    `splitFrom.key`. `wire-compat.ts` fills `splitFrom: null` and `seriesId` from an older NAS.
  - **Raw writes:** every write of a title id uses `detail.seriesId`.
- [ ] **Step 4: Run** `npx vitest run src/ui/nas tests/documentation.test.ts` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): split-off titles on the title screens`.

### Task 6: Spin-offs in NAS settings and the Unsorted picker

**Files:**
- Modify: `src/ui/nas/SeasonLinksSection.tsx`, `src/ui/nas/season-links-model.ts`, `src/ui/nas/unsorted-model.ts`,
  `src/ui/nas/UnsortedScreen.tsx`, `src/ui/styles.css`
- Test: `src/ui/nas/SeasonLinksSection.test.tsx`, `src/ui/nas/season-links-model.test.ts`,
  `src/ui/nas/unsorted-model.test.ts`, `src/ui/nas/UnsortedScreen.test.tsx`

**Interfaces:**
- Consumes: `NasClient.admin.seriesLinks` and `setSeriesLink` (Task 5); `AnilistSeasons.seasons[].titleName` (Task 4).
- Produces: `seriesSignalsText(item: SeriesLinkItem): string`, which joins the firing signals with ` · `:
  - `Names unrelated`;
  - `TMDB: different shows`;
  - `Aired <n> years before its prequel`, or `Aired before its prequel` under a year;
  - `<n> years apart` (when `gapYears` ≥ 3 and no reversal).

- [ ] **Step 1: Write failing tests:**
  - `season-links-model.test.ts`: `describes spin-off signals`, with the exact strings above.
  - `SeasonLinksSection.test.tsx`:
    - `lists suggested spin-offs`: each row reads `Kiln Road Final → Tide Bell Academy`, with the signals line and
      buttons `series-link-spin-off` ("Spin-off") and `series-link-same-show` ("Same show");
    - `a click PUTs and moves the row to Decided`;
    - `a decided row can be switched or undone`;
    - `an empty list shows Nothing to check`.
  - `unsorted-model.test.ts`: `seasonOptions names the display title when the chain splits`. Text
    `Tide Bell Academy · Season 1 — Tide Bell Academy`, value 3; the title name is left out when the chain has a
    single display title.
  - `UnsortedScreen.test.tsx`: `saving a split-off season sends the raw place`, with body `season: 3` and `titleId`
    the raw series id.
- [ ] **Step 2: Run** them. Expected: FAIL.
- [ ] **Step 3: Implement.** Add a **Spin-offs** list under the Season parts lists in the same section, following
  their pattern (busy state, errors, collapsed Decided).
- [ ] **Step 4: Run** `npx vitest run src/ui/nas tests/documentation.test.ts` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): spin-offs in NAS settings and the Unsorted picker`.

### Task 7: Fixture, docs and full check

**Files:**
- Modify:
  - `tests/e2e/fixtures/nas-metadata.json`: a made-up Case B pair (Original and a later-aired prequel spin-off), with
    one synthetic disc filed under each through the stand-in's matching or an owner choice made in the test;
  - `tests/e2e/nas.spec.ts`;
  - `docs/nas.md`, `docs/known-issues.md` and `CLAUDE.md`.

- [ ] **Step 1: Add the E2E test** `a prequel spin-off shows as its own title`. The library shows both titles; each
  title page lists the other under Related; the spin-off's season reads "Season 1".
- [ ] **Step 2: Write the docs:**
  - **`docs/nas.md`, in plain words:**
    - when shows are split;
    - the Spin-offs list;
    - "Split from" and Same show;
    - that filing numbers don't change.
  - **`docs/known-issues.md`:**
    - a fork branch can be shown but not filed by season number;
    - Undelete for fansub tracks deleted before a split stays on the original title.
  - **`CLAUDE.md`:**
    - one sentence in the NAS server paragraph naming `series-split.ts`, `splitLinksNow`, the `series-links` routes,
      `seriesId` and the `~split` id;
    - the feature in "What this is", with the spec path.
- [ ] **Step 3: Run** `npm run devsite:model && npm run typecheck && npm test`. Expected: all pass. The known
  `srt.test.ts` "stays fast" timing flake may fail under load; if so, rerun that file alone and report it.
- [ ] **Step 4: Run** `npm run build && npx playwright test tests/e2e/nas.spec.ts tests/e2e/encodes.spec.ts --project=chromium`. Expected: PASS.
- [ ] **Step 5: Run** `npm run licence-check`. Expected: ok.
- [ ] **Step 6: Commit** `docs: spin-off titles`.
