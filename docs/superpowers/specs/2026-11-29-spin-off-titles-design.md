# Spin-off titles

Status: design, 2026-11-29.

## Why

The catalogue makes one series of every AniList TV entry joined by PREQUEL/SEQUEL relations (`anilistSeries`,
`packages/titles/src/catalogue.ts`). AniList usually marks a spin-off with SPIN_OFF or SIDE_STORY, which the
catalogue already keeps out of a series. Sometimes, though, it links two different shows with a plain
PREQUEL/SEQUEL, and then one show is filed as seasons of the other. The real library has two such links so far,
covering 8 discs, 6 of which Shūkō's backlog sorter now holds back from automatic filing:

- **A new franchise attached as a sequel.** Franchise-1 S1 (TV, 1998) → … → Franchise-1 final stage (TV, 2014) →
  Franchise-2 (TV, 2023) → Franchise-2 S2 (TV, 2024). Every link is a plain PREQUEL/SEQUEL between TV entries. Today
  Franchise-2 shows as places 4 and 5 under Franchise-1's title. The names share nothing, and there are 9 years
  across the boundary, against 0–3 years inside each franchise.
- **A prequel spin-off that aired later.** Original (TV, 2014-07) has PREQUEL → Spin-off (TV, 2016-07); Spin-off has
  SEQUEL → Original (story order, not air order). Today the series root is Spin-off, and Original is season 2 of its
  own spin-off. The prequel starts after its sequel, which a real run of seasons never does. The names are
  unrelated.

The owner wants a spin-off to be its own title, with its seasons counted from 1, and the two titles linked to each
other under **Related**. When Seikou is confident it should split without being asked; when it isn't, the owner
decides.

## Goals

1. A link that is confidently a spin-off (§2) is split automatically. The later side becomes its own title, and both
   titles list each other under Related.
2. A link with some evidence of a spin-off, but not enough, stays as today and is listed for the owner with the
   reasons.
3. The owner can force any link either way ("Spin-off" / "Same show"), and that decision sticks.
4. Nothing stored changes meaning (the same rule as season parts): owner choices, `DiscMatch.season`,
   `anilist-place`'s `season`, season ids, encode ids and tags, subtitle attachments, fansub state and places all keep
   working without migration. Undoing a split moves nothing.

## Non-goals

- Changing how discs are matched to entries. The matcher and `MATCH_RULES_VERSION` are untouched.
- Splitting TMDB or own titles. TMDB already separates shows, and own titles are the owner's.
- Merging two AniList series into one (the opposite case).
- A general franchise view. Related is the only link between the two titles.

## Anti-goals

- **Splitting one show in two.** A wrong split hides seasons under another title. A missed split only leaves today's
  behaviour, with the link listed for the owner. Every rule here prefers the miss.
- Any rewrite of `owner.json`, `metadata.json`, subtitle, fansub or playback stores.
- Changing what Shūkō's sorter or the encoder sends or receives through `anilist-place`.

## Approaches considered

How a split relates to what is stored:

1. **A split changes only what's shown. Chosen.** `anilistSeries` stays as it is: the raw series, its id (its root's)
   and every member's place along the full chain. Every stored number keeps meaning that raw place. On top of the
   raw series, splits partition the members into display titles. A display title renumbers its seasons from 1 for
   display, and the two sides list each other under Related. This is the season-parts pattern (stored place, shown
   label), so nothing stored moves and undoing a split is free. Cost: a stored number can differ from the season
   shown. The Unsorted picker already hides that by showing seasons by label and saving the place.
2. A split makes separate series and rewrites every stored choice that pointed into the old one. Rejected: each
   split, owner undo or refreshed TMDB mapping would rewrite `owner.json`, and the sorter's numbers would change
   under it.
3. Store new choices by AniList entry instead of series and place. Rejected: two kinds of choice forever, and a
   change to the wire contract the sorter and encoder use.

## Design

### 1. Raw series, links and display titles

- **Raw series:** `anilistSeries` exactly as today, including `id`, `members`, `number` (the place) and
  `provisional`.
- **Link:** an AniList TV member and one of its TV prequels in the raw series (the pairs `tvPrequels` gives). A link
  is named by both ids, `anilist:<prequel>>anilist:<entry>`, so a member with two prequels (a fork) has two
  distinguishable links.
- **Split link:** a link that §2 or the owner (§3) says is a spin-off.
- **Display title:** a connected part of the raw series once its split links are removed.
  - **Which part keeps the id** *(my call)*. The part holding the earliest-aired member keeps the raw series id.
  - **The other parts' ids:** each gets a new id derived from its own root member (no prequel inside the part,
    earliest by start date). It must be stable across rebuilds and must never equal a raw series id, because in Case
    B the spin-off's root member *is* the raw root. The format is the builder's, for example `<member id>~split`,
    checked against every place that parses a title id.
  - **The two cases:**
    - Case A: Franchise-1 keeps the raw id, as its root is the raw root anyway, and Franchise-2 gets a new id.
    - Case B: Original keeps the id the combined title has today, which names the spin-off's entry, and Spin-off gets
      a new id.
  - **Why the earliest-aired part:** everything keyed by title id today (fansub state and deleted tracks, `/nas/title/<id>`
    links and bookmarks, per-title progress, chapter subtitle uploads' `titleId`, the Encodes show id) was made for
    the combined title, which in practice is the original show. Keeping that id on the original means none of it
    moves, and no redirect is needed. An unsplit series looks exactly as today.
- **Display place:** a member's position within its display title, counted like `chainPlace` but only along
  unsplit links. Season parts' labels (`seasonLabels`) are computed per display title from display places, so a
  spin-off's first season reads "Season 1" and can have parts of its own.
- **Completeness:** a display title is complete when every member has a display place and no two share one. A fork
  where one branch is split off can therefore become complete for display. Season parts groups only within a
  complete display title, as today.
- **Members with no raw place** *(my call)*. A fork branch has no raw place, or shares one with its sibling, so no
  owner choice or `anilist-place` answer can name it. That stays true after a split: such a branch can be shown, but
  discs are filed to it only through matches (by entry), never by place. It is listed in `docs/known-issues.md`.
  Adding a second way to address a season would break "writes keep raw", and the real cases don't need it.
- **Plain `#s<n>` seasons** *(my call)*. An owner choice whose number no member has lands in the display title that
  keeps the raw series id. Season parts' "plain seasons turn grouping off" rule then applies to that display title
  only.
- **One decision, shared** *(my call)*. Which links are split is computed once on the server, over every AniList
  entry `TitleService` holds (the disc catalogue's entries and the encodes' chain entries), with the mapping index
  and the owner's `seriesLinks`. That one set of split links is handed to the disc catalogue, the Encodes catalogue
  and the admin routes, as `seasonLabelsOf` is today. So a link can't be split in one view and joined in another.
  `anilist-place` and `anilist-seasons`, which may fetch entries the catalogue doesn't hold, compute the signals on
  the entries they have, plus the owner's settings. When an entry needed for a signal is missing, that signal is
  unknown, so the link stays joined: the safe miss.

### 2. When a split is automatic

Three signals per link, computed from the entries the catalogue already holds and the mapping index season parts
already downloads:

- **Names unrelated.** No name of one entry (English, romaji, native, synonyms; NFKC, case-insensitive, punctuation
  folded to spaces) contains, or shares a prefix of 6 or more characters with, any name of the other. Names shorter
  than 4 characters (2 if all CJK) are ignored, because short synonyms match too much. If either entry has no
  usable name, the signal is unknown.
- **TMDB says different shows.** The mapping gives both entries a TMDB TV id, and the ids differ. Unknown when
  either is unmapped.
- **Reversed air dates.** The prequel's start date is later than its sequel's. Start dates come from the relations
  (as `anilistSeries` reads them) or the entry's year. Unknown when either is missing.

A link is split automatically when **names are unrelated, and also TMDB says different shows or the air dates are
reversed.** A link where at least one signal fires but the rule doesn't is listed for the owner (§3). An air-date
gap of several years is shown in the list as a hint, but it is not a signal: some sequels return after years.

Both real cases split by the rule: Case A on names and TMDB (Franchise-2 has its own TMDB show), Case B on names and
reversed dates. A sequel with a new subtitle ("Ember Blade: Ashes") shares a prefix and never splits.

### 3. Owner overrides and the list

- **Storage.** A new optional field in `owner.json`:
  `seriesLinks: { "anilist:<prequel>>anilist:<entry>": { as: "spin-off" | "same-show", setAt } }`. It is separate
  from `seasonLinks` (part/season), because the two questions are independent. It is optional, so files without it
  load, with no migration and no version bump, and it is written only when non-empty. The key format is validated
  on load like `seasonLinks`.
- **Precedence.** An owner setting beats the rule. "Same show" keeps the link whatever the signals say; "Spin-off"
  splits it.
- **Admin API.** `GET admin/season-links` gains the spin-off items, or a sibling route `GET admin/series-links` does
  (builder's choice, §Left to the builder):
  - **Suggested:** links where a signal fires and no owner setting exists. Each item gives both entries' ids, names
    and display titles, which signals fired, the air-date gap, and whether the link is currently split.
  - **Decided:** links with an owner setting.
  - Only series with filed discs are listed, as for season parts.
  - `PUT admin/series-links/<link key>` `{as: "spin-off" | "same-show" | null}` sets or clears, then rebuilds through
    `rebuildAfter`.
- **Admin UI.** The Season parts section in NAS settings gets a second list, **Spin-offs**. Each row reads
  `<prequel title> → <entry title>`, then the signals ("Names unrelated · TMDB: different shows · Aired 2 years
  before its prequel"), then two buttons, "Spin-off" and "Same show". Decided rows move to a collapsed list where
  they can be switched or undone, like season links.
- **Series screen.** For an owner, a title split off automatically shows a line under its header ("Split from
  <other title>") with "Same show" to undo it. A season row's existing menu gains "Split off as its own title" for
  its link to its prequel.

### 4. Catalogue and wire

- **Titles.** `buildCatalogue` builds one title per display title. Each title's seasons keep their ids
  (`${member.id}#season`), discs and episodes.
  - `SeasonDetail.number` stays the raw place (stored identity).
  - `seasonNumber` and `part` are the label from display places.
  - `joins` (season parts) is null across a split link.
- **Resolving stored numbers.** Owner choices and matches are `{titleId: raw series id, season: raw place}`, and so
  is anything else stored. They resolve to a member through the raw series exactly as today, and the member then
  lands in its display title. A choice's `titleId` may also be a display title id that isn't the raw series id,
  because a client may write the id it shows. Such a choice resolves through the raw series that holds that member,
  so both forms work.
- **Writes keep raw.**
  - Anything the server writes from a title screen (owner choices, subtitle episode attachments) stores the raw
    series id and raw place.
  - `TitleDetail` gains `seriesId: string`, the raw series id, which clients send back.
  - `anilist-place` keeps answering the raw series id as `titleId` and the raw place as `season`, unchanged for the
    sorter and the encoder. It adds `displayTitleId`. Its `label` becomes display-relative ("Season 1" for
    Franchise-2), matching the library. The sorter writes only `titleId` and `season`, so this changes nothing it
    stores.
  - `anilist-seasons` lists the whole raw chain, each option carrying its display title's name, so the Unsorted
    picker can read "Franchise-2 · Season 1 — <entry name>" and save the raw place.
- **Related.** A display title's `related` includes the other display titles split from the same raw series, next to
  today's story-linked films and OVAs, in the same order (`byYear`).
- **Title counts and the library.** Each display title is its own card in the title library, with its own season
  count, poster and names (from its first member, as a series uses its first season's names today).
- **Encodes catalogue.** The same partition applies, so an encoded spin-off is its own show. Encode ids and tags
  (`ANILIST_ID`, per member) are unchanged.
- **Continue watching and Up next.** These move within a display title. Up next never crosses a split link.
- **Old clients.** `seriesId` and `displayTitleId` are additions. A client that writes a display title id is covered
  by the resolving rule above. `wire-compat.ts` fills `seriesId` with the title id from an older NAS.

### 5. Fansubs *(my call)*

- Fansub state stays keyed by catalogue title id, as today.
- The display title that keeps the raw id keeps its state. A split-off title starts with none, so the nightly pass
  or the owner's button runs it fresh.
- Tracks the owner deleted stay deleted: `isDeleted` checks every title. Undelete for them stays on the original
  title's screen. That's acceptable for two links in the library today, and it's noted in `docs/known-issues.md`.
- `titleUnits` follows `catalogue.detail(titleId)`, so absolute episode numbers count within each display title,
  which is how SeaDex and Anime Tosho number a separate show.

### 6. Discs already filed

Discs filed by owner choice under the raw series resolve to members, so the discs already filed in the real cases
move to the spin-off's display title when it splits, and back if it is undone. Nothing is rewritten. Shūkō can file
its held-back discs through `anilist-place` as normal once this ships.

## Testing

- **Signals and the rule:** made-up chains for both real cases (a new franchise attached as a sequel; a prequel that
  aired later). Also:
  - a sequel with a subtitle that shares a prefix (no split);
  - TMDB-only and dates-only cases (listed, not split);
  - unknown signals;
  - short and CJK names.
- **Partition:** display titles, ids (the raw root part keeps the raw id), display places, a fork resolved by a split,
  and season-parts labels within a display title.
- **Resolution:** an owner choice by raw place lands in the spin-off's display title, and back when the owner sets
  "Same show". A choice written with a display title id resolves the same.
- **Wire:**
  - `anilist-place` is unchanged apart from `displayTitleId`;
  - `anilist-seasons` names the display titles;
  - `related` lists both sides;
  - the series-links GET and PUT, with 403 for non-owners and 400 for bad keys and bodies.
- **Owner store:** `seriesLinks` loads when missing, round-trips, rejects malformed entries, and leaves untouched
  files byte-identical.
- **UI:** the Spin-offs list, the series screen's split line and menu item, and the Unsorted option text.
- **E2E:** the NAS stand-in's made-up metadata gains a Case B chain, and `nas.spec.ts` checks that the two titles show
  separately with Related links.
- Made-up names only. Every export documented. `npm run devsite:model` after `packages/*` edits.

## Left to the builder

- One admin route with both kinds of link, or a sibling `series-links` route.
- Where the partition lives: a new module beside `season-labels.ts` is suggested (`series-split.ts`). The catalogue,
  encode catalogue and admin routes call it once per raw series.
- The exact name-normalisation and the shared constant with season parts' marker list, where they overlap.
- Copy for the list and the series screen line, following the Season parts section.
