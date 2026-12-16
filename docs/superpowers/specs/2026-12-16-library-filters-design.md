# Library filters: audio, subtitles and country

Status: design, awaiting the owner's approval.

## 1. Intent

The NAS library can be searched by name and browsed by shelf, and nothing else. The owner wants to narrow it by what
the discs offer, for two uses:

- **Finding something to watch:** "everything with an English dub", "films with Japanese subtitles".
- **Taking stock:** "which Japanese releases do I hold", "what do I have with French audio".

## 2. Goals, non-goals, anti-goals

**Goals**

1. Three filters on the title library: **Audio**, **Subtitles** and **Country**, each one value or none.
2. Filters set together are true of **one edition**: "Japanese audio, English subtitles" finds a title only when a
   single edition of one of its seasons has both. A title whose Japanese release has the audio and whose US release
   has the subtitles is not a match, because nothing the owner holds plays that way.
3. A title opened from a filtered list shows the matching edition first in each season that has one, and marks the
   editions that match, without changing the edition the person picked for themselves.
4. The filters live in the address bar, like the search, so a filtered view can be reloaded, bookmarked and reached
   with Back.
5. A country is known for every edition the rules can name one for, including the only edition of a season.

**Non-goals**

- No "unknown" entry in any filter: a title with no known country appears under no country.
- No filter on the Music shelf, Unsorted, the encodes library or the folder view.
- No disc inventory table (a possible later project).
- No new way of deciding a country or a language; the rules are those of `regionOf` and the main-title languages.
- No more than one value per filter (no "Japanese or Korean audio").

**Anti-goals**

- A match that no single disc set can deliver (goal 2's case).
- A filter that silently saves an edition pick, so the title opens differently for that person afterwards.
- A filter list padded with languages no title has.

## 3. Constraints

- The server has no native dependencies and never writes under `/mnt`; this feature writes nothing.
- An app may meet an older NAS that sends no edition facts. Then the filters are not shown at all (a language filter
  over a title's summed languages would break goal 2).
- A Blu-ray's languages are right only once the NAS has read it again after the main-title fix; until then a disc can
  be missing from, or wrongly in, a language's results. Nothing here waits for that.
- Names and titles from the owner's library never enter tests or fixtures.

## 4. Approaches

1. **Filters on the title list only.** Cheapest; opening a title shows it as today. Weak for taking stock: the list
   says a title matches, not which of its editions does.
2. **Filters carried into the title (chosen by the owner).** The list is filtered and a title opened from it leads
   with the matching edition. Serves both uses; needs the NAS to send each edition's facts with every title.
3. **A separate disc inventory.** Best for taking stock, poor for choosing something to watch; a new screen. Left for
   later.

## 5. Design

### 5.1 What the NAS sends

`TitleSummary` gains `offers`: the distinct sets of facts over the title's editions, each
`{ audio: string[], subtitles: string[], country: string | null }` (ISO 639-2 codes as today; a country code as
`EditionSummary.region`). One entry per edition of each season, a season with a single edition counting as one
edition; identical entries are sent once. Music titles send none. An edition with no known languages and no country
sends none.

One set of facts serves the list, the server's `matches` and the edition labels the title screen already shows: the
catalogue's own `Edition.languages` and `Edition.region`, which cover every disc filed in the edition's season,
its extras discs included (a title's own extras belong to no edition and are left out). The catalogue keeps each
season's editions by title, season and key, and both `offers` and the summaries read them from there. So a title in a filtered list always opens with a matching edition, and
the marked edition shows the language it was matched on. (The author's call.)

The catalogue already builds an `Edition` (region, languages) for every season's disc sets, including a lone one; only
the detail view drops a season's single edition. `offers` is filled from those, so goal 5 needs no new rule.

`TitleSummary.languages` stays as it is, for the cards' language codes.

### 5.2 Matching (a pure function in the app)

A title matches filters `{audio?, subtitles?, country?}` when one of its `offers` has every set value: the audio code
among its `audio`, the subtitle code among its `subtitles`, the country equal to its `country`. With no filter set
every title matches. Codes that name no language (`und`, `zxx`, `mis`, `mul`) are never offered as values.

Each filter's list holds the values found in the library's `offers`, named in the page's language
(`languageName`; countries by `Intl.DisplayNames`, the code where that has no name), sorted by name, each with the
number of titles that would match **with the other filters as they are**; a value with none is left out, except the
one that is set. The lists and counts cover the shelf being shown (every series and movie on the front page, the
series on Series, the movies on Movies); the search text does not narrow them. (The author's call.)

### 5.3 The library screen

- A row of three pickers under the search field, shown on the front page and on the Series and Movies shelves when the
  NAS sends `offers`. Each is closed by default and reads "Audio", "Subtitles" or "Country", or its value once set,
  with a way to clear it. They work with the arrow keys and a remote like every other control.
- With a filter set: the A to Z list, the shelves and the search results show only matching titles; Continue watching
  and Recently added are hidden, as they are while searching; the list's heading says how many titles match; and a
  **Clear filters** control appears. No match shows one line saying so, with Clear filters.
- The route: `NasRoute`'s `library` kind gains `audio`, `subtitles` and `country`, written as `?audio=jpn&subs=eng&country=JP`
  beside `q` and `shelf`. A malformed value (not three letters for a language, two for a country) is dropped when
the address is read. A well-formed value the library no longer has is kept: the picker shows it as set and the list
shows the no-match line, so reading an address never depends on the loaded titles. (The author's call.)

### 5.4 Carried into the title

- Opening a title from a filtered list carries the filters in the title's address (`/nas/title/<id>?audio=…`), and
  the season and extras routes under it keep them.
- `GET titles/<id>` takes the same three parameters. For each season with more than one edition the server shows the
  first matching edition, in the order editions are listed, when the edition it would otherwise show (the person's
  pick, else the preferred one) does not match. Nothing is saved. A season with no matching edition shows what it
  would have shown.
- `EditionSummary` gains `matches?: boolean`, set when filters were sent. The title screen marks the matching editions
  in the edition list and shows one line above the seasons, "Showing editions with …", with a control that drops the
  filters from the address and reloads the title as the person normally sees it.
- Choosing an edition by hand while filtered saves the pick as today and drops the filters from the address.

### 5.5 Older servers and apps

- New app, older NAS: no `offers`, so no pickers; filter parameters in an address are ignored.
- Older app, new NAS: `offers` and `matches` are ignored.

## 6. Testing

- Unit: the catalogue's `offers` (several editions, a lone edition, duplicates sent once, extras and music left out,
  an edition with nothing known); the matcher (each filter alone, together on one edition, together across two
  editions not matching); the filter lists and their counts; the route's parsing and writing; the server's choice of
  shown edition (pick matches, pick doesn't, none matches) and that no pick is written.
- Component: the pickers on the library (set, clear, no match, hidden without `offers`), the title's line and marks.
- E2E (`tests/e2e/nas.spec.ts`, made-up titles): filter the library, open a title, see the matching edition, go Back
  to the filtered list, reload it. The stand-in's two-edition title has a Japanese set and a preferred US set whose
  folder names no country; its folder becomes `Paper Kite [US]`, so Country: US opens the title on the edition it
  would not otherwise lead with (confirm the stand-in's regions with one `GET titles/<id>` before writing the test).

## 7. Documentation and release

`docs/nas.md` gains the filters where it describes the library. `CHANGELOG.md` gets one Added line ("needs the NAS
updated"). The feature table in `CLAUDE.md` gets this spec.

## 8. Left to the builder

- The pickers' markup and styling, within the app's tokens.
- Where the matcher and the filter lists live (`title-model.ts` or a file of their own).
- Whether the server filters editions through `titleDetail`'s existing pick argument or a new one.
