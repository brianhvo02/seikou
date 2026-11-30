# Season parts

Status: design, 2026-11-30.

## Why

On AniList each broadcast run is its own entry, and a season split in two (a "split cour") is two entries: "Ember Blade
Season 3" and "Ember Blade Season 3 Part 2". The catalogue (`anilistSeries`, `packages/titles/src/catalogue.ts`) makes
every TV entry in a sequel chain its own season, numbered by its place in the chain. So a show with one split season
shows one season more than it has, and every later season is numbered one too high. The box art, TMDB and viewers all
say otherwise.

The owner wants a split season shown as one season with parts: **Season 3 · Part 1** and **Season 3 · Part 2**. Later
seasons keep the numbers people know. It matters now because a backlog sorter (outside this repo) is about to write
hundreds of owner choices. That sorter takes every season from `GET admin/anilist-place` and writes the **place**
(§1) it answers, never a number it counts itself. So it stays right whatever the labels say, and this change needs
no label-to-place conversion on the wire.

## Goals

1. An AniList series whose chain contains split seasons shows them as one season with numbered parts. Later seasons
   are numbered as people count them.
2. Grouping is automatic, cautious, and correctable:
   - Two entries are grouped only when two independent signals agree (§2).
   - When the signals disagree, the entries stay separate seasons, as today, and the link is listed for the owner.
   - The owner can force any link either way, and that decision sticks.
3. Nothing already stored changes meaning: owner choices, matches, subtitle attachments, fansub state, encodes, and the
   encoder's filing through `anilist-place` all keep working without migration.

## Non-goals

- Parts for TMDB or own titles. TMDB already merges split seasons, and own titles are numbered by the owner.
- Changing episode numbering. Episodes stay numbered from 1 within each AniList entry, as today (§4).
- Merging two entries' discs into one list (layout "A" in the brainstorm). Each part keeps its own row, discs and
  episodes.
- Changing how discs are matched to entries. The matcher and `MATCH_RULES_VERSION` are untouched.

## Anti-goals

- **Squashing two real seasons into one.** A wrong grouping hides a season. A missed grouping only shows a part as its
  own season, which is today's behaviour. Every rule here prefers the miss.
- Any rewrite of `owner.json`, `metadata.json`, subtitle or fansub stores.
- Seikou failing to start, or the catalogue failing to build, because the mapping list is missing or unreachable.

## Approaches considered

Where the "same TMDB season" signal comes from:

1. **The community AniList↔TMDB mapping list** (Fribb's `anime-list-full.json`: per AniList id, the TMDB show and the
   TMDB season). The server downloads it and refreshes it. **Chosen.** It is direct, and it was checked against a real
   library: about 260 sequel links, of which 158 were "new season" by both signals, 31 were "part" by both, and about 70
   were in conflict or had no TMDB data.
2. Infer it from the TMDB data the matcher already fetches: twin series and per-season episode counts ("12 + 10 = TMDB
   season 3's 22"). Rejected: arithmetic guesswork that breaks on specials, recaps and airing shows, and much more code.
3. Name markers plus owner overrides only. Rejected: the name alone decides. "Lantern Watch PART 6", where "Part 6" is
   the season's name, would merge unless overridden.

Layout: each part as its own row under a season heading (chosen) versus one merged disc list per season (rejected,
see Non-goals). Keeping parts as their own rows also keeps every season id (`anilist:N#season`), which subtitle
attachments and fansub state are keyed by.

## Design

### 1. Place and label

The key decision: **a member's place in the chain stays the stored identity, and season and part become a label.**

- **Place** is today's number: `chainPlace`, 1-based position in the TV chain. It's what owner choices
  (`OwnerChoice.season`), `DiscMatch.season`, `anilist-place`, the encoder and encode tags use. None of that changes.
- **Label** is new: `{season, part}`, computed from places by the grouping rule (§2) and owner overrides (§3).
  - `part` is `null` for a season that isn't split.
  - Example chain:

    | Entry | Place | Label |
    |---|---|---|
    | Ember Blade | 1 | Season 1 |
    | Ember Blade Season 2 | 2 | Season 2 |
    | Ember Blade Season 3 | 3 | Season 3 · Part 1 |
    | Ember Blade Season 3 Part 2 | 4 | Season 3 · Part 2 |
    | Ember Blade Final Arc | 5 | Season 4 |

- The label is derived, never stored. Changing an override or a refreshed mapping relabels at the next catalogue build
  and moves nothing.

### 2. Grouping rule

Walk the chain in place order. For each member `m` with exactly one TV prequel `p` (the same condition `chainPlace`
already needs), `m` joins `p`'s season as its next part when:

1. the owner has set `m`'s link to "part", or
2. there's no owner setting for `m`, **and both** of these hold:
   - **Mapping:** the mapping list gives `p` and `m` the same TMDB TV id **and** the same TMDB season number, and
     that number is 1 or more. Season 0 (TMDB specials), and rows with only a TVDB season and no TMDB one, count as
     no mapping.
   - **Name:** one of `m`'s names (English, romaji, native, synonyms) carries a part marker (§2.1).

Otherwise `m` starts the next season. An owner "season" setting always starts one.

- Part numbers count up within a group from 1. A season of one member has `part: null`.
- A member whose own name says "Part 1" (a new season announced in parts) starts a new season as usual. A following
  "Part 2" that passes the rule joins it, giving `Season n · Part 1` and `Part 2`.
- **Grouping needs the whole chain.** Parts and relabelling apply only to a series whose every member got its number
  from the chain walk (`chainPlace`), i.e. no member's number came from the matcher's fallback in `seasonOf`.
  That rules out a provisional series, a chain with a missing middle entry, and a series with plain `#s{n}` seasons
  from owner choices. Every season of any other series is labelled `Season <place>` with `part: null`, exactly
  today's numbers. Shifting numbers from a partly known chain could put a later season under the wrong number, which
  breaks the first anti-goal. A gap (Season 4 next to Season 6) can already happen today in these cases and stays
  possible. *(My call, from the builder check.)*
- Branches (more than one TV prequel) count as an incomplete chain under the rule above.

#### 2.1 Part markers

A maintained list, matched case-insensitively on NFKC-normalised names:

- `Part N`, `Part II/III`
- `Nth cour`, `second cour`, `cour N`
- `第N クール`, `分割`, `後編`, `後半`, `kouhen`

The list is one of two votes and never decides alone, so it's allowed to be incomplete. It grows as the conflict list
shows new wordings. Builder: share it with, or derive it from, `SEQUEL_MARK` (`match.ts`) and `parse-name.ts`'s
`Part N`/`Cour N` handling where they overlap.

### 3. Owner overrides and the conflict list

- **Storage.** New optional field in `OwnerData` (`owner.json`):
  `seasonLinks: { [anilistEntryId]: { as: "part" | "season", setAt } }`, keyed by the later entry's AniList id. Entry
  ids are stable, while series ids can change while provisional (`docs/known-issues.md`). The field is optional:
  `load` accepts files without it, so there's no migration and no version bump.
- **Admin API.**
  - `GET admin/season-links`: the links needing a look. These are links where the two signals disagree, plus links
    with a part marker but no mapping data. Only series with filed discs are included. Each item gives the two
    entries' ids and names, TMDB ids and seasons from the mapping, the marker found if any, the current label of both,
    and any owner setting.
  - `PUT admin/season-links/:entryId` `{as: "part" | "season" | null}`: set or clear. Triggers the same
    catalogue rebuild as a choice (`rebuildAfter`).
- **Admin UI.** A "Season parts" section on `AdminScreen` (owner only) lists conflicts as
  `Ember Blade Season 3 → Ember Blade Season 3 Part 2`, with the signals shown and two buttons ("Part of Season 3" /
  "Its own season"). Decided links move to a collapsed "decided" list, where they can be changed. The series screen's
  season row menu has the same two actions for any link, conflicting or not, so a wrong automatic grouping can be
  fixed where it's seen.

### 4. Catalogue, API and client

- **Catalogue (`buildCatalogue`).**
  - AniList member seasons keep their ids (`${member.id}#season`), discs and episodes, and gain `label: {season, part}`.
  - `number` stays the place, for every existing consumer.
  - `SeasonDetail` gains `seasonNumber: number | null` and `part: number | null` (wire type, `nas-api.ts`).
  - `TitleSummary.seasons` counts distinct `seasonNumber`s, not members.
  - TMDB and own titles: `seasonNumber = number`, `part = null`.
- **Owner choices.** Unchanged on the wire and on disk (`season` = place). `seasonPrefill` and `seasonOnPick` work in
  places as today.
- **Unsorted screen season field** *(my call, from the builder check)*. Today it's a free-text number box
  (`UnsortedScreen.tsx`).
  - When the picked title is an AniList TV entry, the box becomes a **season picker**. Its options come from a new
    owner route, `GET admin/anilist-seasons/<anilistId>`, which walks the chain as `anilist-place` does, including
    entries with no disc filed yet. It answers `{ titleId, seasons: [{ place, label: {season, part}, name,
    entryId }] }`, with labels by the same rules as the catalogue.
  - Each option reads like `Season 3 · Part 2 — <entry name>` and saves its `place`. The suggested value
    (`seasonHint`, a place) preselects the option with that place.
  - When the route can't number the chain (`no-season`, `not-found`, source down), or the title is TMDB or own, the
    box stays a number box as today. For an AniList title it's labelled "Position in the AniList chain", so a typed
    value is always a place.
- **`anilist-place`.** The response keeps `season` (place) and adds `label: {season, part}`. The encoder needs no
  change.
- **Client.**
  - `SeriesScreen`: season rows are grouped under a `Season N` heading when a season has parts, each part a row
    (`Part 1`, `Part 2`) showing the AniList entry name as today. A season without parts renders as now.
  - `SeasonScreen` title: `Season N · Part M`.
  - `seasonLabel`, `seasonCounts` and `titleMeta` in `title-model.ts` use the label.
  - Continue watching shows the label. Up next keeps moving by index in `detail.seasons`, which is already in place
    order.
- **Encodes catalogue.** Season rows use the label for their name. `number` is unchanged, so encode ids and tags don't
  change.
- **Release uploads / fansubs.** `seasonBefore` and fansub `before` stay per member (place), since episodes are
  per member. No change.

### 5. The mapping list

- **Source.** Fribb `anime-list-full.json` from GitHub raw, cached at `DATA_DIR/anime-lists.json`. Only
  `anilist_id → {tmdb tv id, tmdb season}` is kept, as a compact index.
- **Refresh.** At start if the cache is missing or older than 7 days, then weekly. Failures keep the previous copy and
  are logged once.
- **No copy at all** (first start offline, or a fetch error): the mapping signal is "unknown", so nothing groups
  automatically. Only owner "part" settings group. That's the safe default from the anti-goals.
- **Config.** `ANIME_LISTS_URL` (override or empty to disable), documented in `.env.example` and `docs/nas.md`. Credit
  the source in `docs/credits.md`.
- Mapping data is used only for labels, never for matching. A refreshed list relabels at the next build.

## Testing

- **`catalogue.test.ts`**, extending the made-up Ember Blade chain:
  - a split season (both signals) becomes parts, and later seasons are renumbered;
  - mapping-only and marker-only links stay separate;
  - a "Part 1" start;
  - owner "part" and "season" overrides beat the rule;
  - no mapping list means no grouping;
  - branch and provisional series are unchanged;
  - TMDB and own titles are untouched.
- **`owner-store.test.ts`:** files without `seasonLinks` load, and set/clear round-trips.
- **`admin.test.ts`:** `season-links` GET (conflicts only, filed series only) and PUT, including the rebuild.
- **`titles.test.ts`:** `anilist-place` keeps `season` and adds `label`. `anilist-seasons` lists the chain with
  labels, includes unfiled entries, and answers `no-season` for a fork.
- **Catalogue:** an incomplete chain (provisional, missing middle, `#s{n}` seasons) is labelled by place with no
  parts, and TMDB season 0 or a TVDB-only row never groups.
- **Client jsdom tests:** `SeriesScreen` grouped rows, `SeasonScreen` title, the unsorted season field showing labels
  and saving places.
- **Mapping:** parse, index, a stale cache refresh, and a fetch failure keeping the old copy.
- The repo's rules apply: made-up names only, doc comments on every export, and `npm run devsite:model` after
  `packages/*` edits.

## Left to the builder

- Exact marker regexes and their sharing with `SEQUEL_MARK`.
- Where the mapping index lives (a `packages/titles` module fed by the server, so the catalogue stays pure).
- Admin UI details and test ids, following `AdminScreen` and `UnsortedScreen` patterns.
- Whether `TitleSummary.seasons` keeps counting members anywhere internally.
