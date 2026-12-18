# Library Filters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The NAS title library can be narrowed by audio language, subtitle language and release country, and a title opened from a filtered list leads with the matching edition.

**Architecture:** The catalogue sends each title's distinct edition facts (`offers`). One small matcher in `@seikou/nas` is shared by the app (filtering the list, building the pickers) and the server (choosing the shown edition and marking matches in `GET titles/<id>`). The filters live in the address bar on the library and title routes.

**Tech Stack:** TypeScript, React (`src/ui/nas`), the Node server (`server/`), Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-16-library-filters-design.md`

## Global Constraints

- One value per filter; filters set together are true of one edition (one `offer`).
- No "unknown" entry in any filter; codes `und`, `zxx`, `mis`, `mul` are never offered.
- Pickers only on the front page and the Series and Movies shelves, and only when at least one title carries `offers`.
- Query parameters: `audio`, `subs`, `country`. A language is three lower-case letters, a country two upper-case letters; anything else is dropped when read.
- A filter never saves an edition pick.
- New wire fields are optional: an older app ignores them, an older NAS sends none.
- New files carry `SPDX-License-Identifier: LGPL-3.0-or-later`; every export has a doc comment; no comment names planning history.
- Made-up titles only in tests and fixtures (the stand-in's "Paper Kite").
- After changing `packages/*/src`: `npm run devsite:model` before `npm test`. `tests/public-api.test.ts` must pass: new modules are internal (`@seikou/nas/offers`), not root exports, unless the root barrel's rule requires them.
- A user-facing change adds its line under `## Unreleased` in `CHANGELOG.md` (Task 6).

## Review Focus

1. A title whose two editions each satisfy one of two set filters, but no edition both: not listed, and its detail marks no edition.
2. A filter value that is well-formed but absent from the library (an old bookmark): the picker shows it as set, the list shows the no-match line, nothing throws.
3. A title opened with filters when the person's saved pick does not match: the matching edition is shown, and the saved pick in their player settings is unchanged afterwards.
4. A season with a single edition and a known country: the title is found by Country, though its detail lists no editions.
5. An older NAS (no `offers` on any title): no pickers, and `?audio=jpn` in the address shows the whole library.

---

### Task 1: The shared matcher and the wire types

**Files:**
- Create: `packages/nas/src/offers.ts`, `packages/nas/src/offers.test.ts`
- Modify: `packages/nas/src/nas-api.ts` (`TitleSummary`, `EditionSummary`)

**Interfaces — Produces:**

```ts
/** One edition's facts for the library's filters. */
export interface TitleOffer { readonly audio: readonly string[]; readonly subtitles: readonly string[]; readonly country: string | null }
/** The library's filters; a key is absent when that filter is not set. */
export interface OfferFilters { readonly audio?: string; readonly subtitles?: string; readonly country?: string }
export function offerMatches(offer: TitleOffer, filters: OfferFilters): boolean;
export function anyFilter(filters: OfferFilters): boolean;
/** Reads `audio`, `subs`, `country`; drops a malformed value. */
export function readOfferFilters(params: URLSearchParams): OfferFilters;
/** Sets or deletes the three parameters on `params`. */
export function writeOfferFilters(params: URLSearchParams, filters: OfferFilters): void;
/** Whether `code` names a language a filter can offer (not und, zxx, mis, mul). */
export function namesLanguage(code: string): boolean;
```

`TitleSummary` gains `readonly offers?: readonly TitleOffer[]` (absent when there are none, and from an older NAS). `EditionSummary` gains `readonly matches?: boolean` (present only on a detail asked for with filters).

- [ ] **Step 1: tests** in `offers.test.ts`: `offerMatches` for each filter alone, all three together, a filter whose value is missing, `country: null` against a set country (false), empty filters (true), case (codes compare as given; `readOfferFilters` lower-cases a language and upper-cases a country before testing the shape); `readOfferFilters` drops `audio=ja`, `audio=japan`, `country=JPN`, `country=1X`, keeps `audio=JPN` as `jpn` and `country=jp` as `JP`; `writeOfferFilters` round-trips and deletes unset keys.
- [ ] **Step 2:** run `npx vitest run packages/nas/src/offers.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** implement `offers.ts` and the two wire fields.
- [ ] **Step 4:** run the test (PASS), `npm run devsite:model`, `npx vitest run tests/public-api.test.ts tests/documentation.test.ts`. Expected: PASS.
- [ ] **Step 5:** commit `feat(nas): edition offers on the wire and the filter matcher`.

### Task 2: The catalogue sends `offers`

**Files:**
- Modify: `packages/titles/src/catalogue.ts` (where `TitleSummary` is built, beside `titleLanguages`)
- Test: `packages/titles/src/catalogue.test.ts` (or the editions catalogue test file that already builds two-edition titles; follow its helpers)

**Interfaces — Consumes:** `TitleOffer`, `namesLanguage`. **Produces:** `TitleSummary.offers`.

Rule: for each season of the title, the distinct edition keys over its discs and extras discs (as `showEditions` gathers them) give the season's editions, each read where it was sorted (`editionsIn`; one key sorted in two places in a season is one edition of both); each yields `{ audio, subtitles, country: region }` with codes filtered by `namesLanguage` and folded by `languageCode`; an offer with no audio, no subtitles and a null country is dropped; identical offers (same arrays in order, same country) appear once; music titles and titles with no offer omit the field.

- [ ] **Step 1: tests**: a title with a Japanese and a US edition of one season sends two offers with their own languages and countries; a series whose two seasons each have one edition sends each season's (a lone edition counts, with its country); two editions with identical facts send one offer; a title's own extras contribute nothing while a season's extras disc contributes its languages to its edition; a music title sends none; an edition with `languages: null` evidence and no country sends none.
- [ ] **Step 2:** run them. Expected: FAIL (`offers` undefined).
- [ ] **Step 3:** implement.
- [ ] **Step 4:** `npx vitest run packages/titles`. Expected: PASS (existing snapshot-like expectations of whole summaries may need `offers` added: add it, never loosen them).
- [ ] **Step 5:** commit `feat(titles): each title carries its editions' languages and countries`.

### Task 3: The server shows and marks the matching edition

**Files:**
- Modify: `packages/titles/src/catalogue.ts` (`CatalogueInput`, `showEditions`), `server/src/titles/service.ts` (`titleDetail`), `server/src/routes/titles.ts`
- Test: `packages/titles/src/catalogue.test.ts`, `server/src/titles/service.test.ts`, `server/src/routes/titles.test.ts`

**Interfaces — Consumes:** `OfferFilters`, `offerMatches`, `anyFilter`, `readOfferFilters`. **Produces:**

```ts
// CatalogueInput
/** Filters a title's detail was asked with: each of its seasons shows its first matching edition when the one it would show does not match, and every edition says whether it matches. */
readonly editionFilters?: (titleId: string) => OfferFilters | null;
// TitleService
titleDetail(titleId: string, picks: Readonly<Record<string, string>>, filters?: OfferFilters): TitleDetail | null;
```

In `showEditions`, with filters for the title: an edition matches when `offerMatches` holds for its facts (the same object Task 2 builds an offer from, unfiltered editions included); `matches` is set on every `EditionSummary`; `shown` stays the pick or the preferred edition when that one matches, else becomes the first matching edition in `eds` order, else stays. A season of one edition is untouched (it lists no editions). `titleDetail` with `anyFilter(filters)` builds with the person's pick and the filters, cached under a key of title id, pick and the three values, within `MAX_PICK_BUILDS`; without filters it behaves exactly as today. The route passes `readOfferFilters(url.searchParams)`.

- [ ] **Step 1: tests**: (catalogue) preferred edition matches → shown unchanged, `matches` true on it and false on the other; preferred does not match, second does → second shown; none matches → preferred shown, all `matches` false; two filters each met by a different edition → none matches; a person's pick that does not match is overridden for this detail only; no filters → no `matches` field. (service) a filtered detail does not change what an unfiltered call returns next, and the cache stays within its bound. (route) `GET titles/<id>?country=JP` returns the Japanese edition shown; a malformed parameter is ignored; the person's player settings are byte-identical before and after.
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement.
- [ ] **Step 4:** `npx vitest run packages/titles server/src`. Expected: PASS.
- [ ] **Step 5:** commit `feat(nas): a title asked for with filters shows and marks its matching editions`.

### Task 4: The app's filter model and routes

**Files:**
- Create: `src/ui/nas/filter-model.ts`, `src/ui/nas/filter-model.test.ts`
- Modify: `src/ui/nas/nas-route.ts`, `src/ui/nas/nas-route.test.ts`, `src/ui/nas/nas-client.ts` (`title(id, filters?)`), `src/ui/nas/wire-compat.ts` only if it lists fields to pass through

**Interfaces — Produces:**

```ts
/** Whether any title carries offers: the pickers are shown only then. */
export function filtersAvailable(titles: readonly TitleSummary[]): boolean;
/** The titles one of whose offers meets every set filter; all of them with none set. */
export function filterTitles(titles: readonly TitleSummary[], filters: OfferFilters): TitleSummary[];
/** One picker's entries. */
export interface FilterOption { readonly value: string; readonly label: string; readonly count: number }
/** The entries of `which` over `titles` with the other two filters applied, by label; a value with no title is left out unless it is the one set. */
export function filterOptions(titles: readonly TitleSummary[], filters: OfferFilters, which: 'audio' | 'subtitles' | 'country'): FilterOption[];
/** A country's name in the page's language, the code where there is none. */
export function countryName(code: string): string;
```

Routes: `library`, `title`, `season` and `extras` kinds gain `filters: OfferFilters` (always present, `{}` when none); `parseNasRoute` reads them with `readOfferFilters`, `nasRoutePath` writes them with `writeOfferFilters`. Every place that builds one of these routes passes `{}` or carries the current filters (Task 5 decides which); typecheck finds them all. `NasClient.title(id, filters = {})` adds the parameters.

- [ ] **Step 1: tests**: `filterTitles` (Review Focus 1 and 4 as unit cases); `filterOptions` counts with the other filters applied, the set value kept at count 0, `und` never listed, sorted by label; `filtersAvailable` false for titles without `offers`; routes parse and write all three on each of the four kinds, drop malformed values, and round-trip beside `q` and `shelf`.
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement; `countryName` uses `Intl.DisplayNames([document language or 'en'], { type: 'region' })` inside a try, falling back to the code; languages use `languageName` from `edition-model.ts`.
- [ ] **Step 4:** `npx vitest run src/ui/nas` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** commit `feat(ui): the library's filter model, and filters in the NAS routes`.

### Task 5: The pickers, and the filters carried into a title

**Files:**
- Create: `src/ui/nas/FilterBar.tsx`, `src/ui/nas/FilterBar.test.tsx`
- Modify: `src/ui/nas/TitleLibrary.tsx`, `src/ui/nas/TitleLibrary.test.tsx`, `src/ui/nas/SeriesScreen.tsx`, `src/ui/nas/EditionSwitch.tsx` (and their tests), `src/ui/styles.css`

**Interfaces — Consumes:** Task 4's model and routes. **Produces:** `FilterBar({ titles, filters, onChange })` where `titles` is the shelf's titles and `onChange(next: OfferFilters)` replaces the route (history replace while changing filters on the same screen is wrong: push, so Back undoes a filter).

Behaviour, as the spec's 5.3 and 5.4:
- `FilterBar` renders three native `<select>` controls labelled Audio, Subtitles, Country (a first entry "Any"; each entry "Japanese (12)"), and a **Clear filters** button when any is set. `data-testid`: `filter-audio`, `filter-subtitles`, `filter-country`, `filter-clear`. Native selects give keyboard and remote behaviour without new directional-navigation code; check with the arrow keys that focus can leave each one, as the directional-navigation spec requires of drop-downs.
- `TitleLibrary`: the bar sits under the search field on the front page and the Series and Movies shelves when `filtersAvailable`; with a filter set the list, the shelves and search results pass through `filterTitles`; Continue watching and Recently added are hidden; the list's heading gains the count ("Series and movies · 14"); no match shows "No titles match these filters." with Clear filters (`data-testid="filter-empty"`). Opening a title from here carries the filters into its route; opening one with no filter set carries `{}`.
- Title screens: `nas.title(id, route.filters)`; season and extras navigation under the title keeps the filters; with filters set a line above the seasons reads "Showing editions with Japanese audio, English subtitles, from Japan." (only the set parts, in that order) with a **Show all** button that replaces the route with the same title and `{}` (`data-testid="filter-line"`, `filter-line-clear`). `EditionSwitch` and the owner's `EditionsSection` list mark an edition whose `matches` is true (a small "Matches" label, `data-match="true"`). Picking an edition by hand saves it as today and then replaces the route with `{}`.

- [ ] **Step 1: component tests** (jsdom): the bar lists options with counts and calls `onChange`; hidden without offers; `TitleLibrary` filtered list, hidden rows, the empty line, a stale value (Review Focus 2), an older NAS (Review Focus 5); the title's line, its Show all, the marks; a hand pick clears the filters from the route.
- [ ] **Step 2:** run. Expected: FAIL.
- [ ] **Step 3:** implement; style the bar with the existing tokens (no new colours; check `theme-contrast.test.ts` still passes).
- [ ] **Step 4:** `npx vitest run src/ui` and `npm run typecheck`. Expected: PASS.
- [ ] **Step 5:** commit `feat(ui): filter the NAS library by audio, subtitles and country`.

### Task 6: End to end, documentation, changelog

**Files:**
- Modify: `tests/e2e/nas-server.ts` (`'Anime/Paper Kite US/…'` → `'Anime/Paper Kite [US]/…'`), `tests/e2e/nas.spec.ts` (the assertion on that folder, and the new test), `docs/nas.md`, `CHANGELOG.md`, `CLAUDE.md` (feature table row: "Library filters (audio, subtitles, country)" → this spec)

- [ ] **Step 1:** start the stand-in as the spec does and confirm with one `GET titles/<Paper Kite's id>` that the two editions' regions are `JP` and `US` after the rename, and note their languages. If the languages are identical, the E2E filters by country only.
- [ ] **Step 2: the E2E test** "the library filters by country and opens the matching edition": pick Country: US; only matching cards remain and Continue watching is gone; open Paper Kite; the filter line shows and the US edition's disc path (`Paper Kite [US]/Paper Kite Vol.1`) is first; Back returns to the filtered list with the picker still set; reload keeps it; Clear filters restores the list. Run `npx playwright test tests/e2e/nas.spec.ts -g "filters by country" --project=chromium` after `npm run build`. Expected: PASS; then the whole `tests/e2e/nas.spec.ts` on chromium (the renamed folder must not break the editions tests).
- [ ] **Step 3:** `docs/nas.md`: the filters where the library is described (what each does, that several together mean one edition, that a title opened from a filtered list leads with the matching edition, that it needs the NAS on this version). `CHANGELOG.md` under Unreleased, Added: "**Filter the library by language and country:** …  Needs the NAS updated." `CLAUDE.md` table row.
- [ ] **Step 4:** gates: `npm run typecheck`; `npm run devsite:model`; `npm test`; `npm run licence-check`. Expected: PASS.
- [ ] **Step 5:** commit `feat(nas): library filters end to end, with their documentation`.
