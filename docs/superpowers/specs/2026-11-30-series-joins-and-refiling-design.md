# Series joins and re-filing

Status: design, 2026-11-30.

## Why

Two problems in the real library (found by Shūkō's audit), which the owner wants fixed automatically wherever Seikou is
confident.

**One show split into several titles.** `anilistSeries` (`packages/titles/src/catalogue.ts`) links only TV/TV_SHORT
entries by PREQUEL/SEQUEL. When a film, a special (SPECIAL/OVA) or an ONA sits between two TV seasons, the later
season's PREQUEL names that non-TV entry, or skips it, so the TV chain ends at the earlier season and a new series
starts at the later one. The later season becomes its own title starting at "Season 1". Nine shows are affected. The
owner filed their discs as "Season 2" or "Season 3" under the later title, because that's what they are, so those
discs land in plain `#s2`/`#s3` seasons that match nothing.

Variants seen:
- a film between seasons;
- a recap or special between seasons;
- a second season whose prequel is an entry of another format;
- a 4-entry franchise (prequel film, TV, TV, film) that becomes 4 titles.

**Discs filed under a number whose meaning changed.**
- **Season parts changed a number's meaning.** A season that aired as two halves is two AniList TV entries. Before
  season parts, place 2 read "Season 2". Now it reads "Season 1 · Part 2". The owner filed the real Season 2's discs
  at place 2 (one show, 4 discs).
- **Box sets that span both parts of a split season.** For example "Season 3 Vol. 1–7" covering Part 1 and Part 2, or
  "Final Season Vol. 3–4". The owner filed every disc under one part (29 discs, 6 shows). Now that parts exist, some
  of those discs belong to the other part, and nothing tells the owner.

## Goals

1. **Join shows automatically when confident.** Two TV entries separated only by non-TV entries are joined into one
   title, with seasons numbered straight through, when the evidence agrees (§2). The non-TV entries are listed under
   Related. Weaker evidence lists the link for the owner.
2. **Re-read discs automatically when confident.** A disc filed under a number that no longer means what the owner
   meant is shown where it belongs (§4). The owner's saved choice is never rewritten.
3. **Owner can override everything.**
   - Every join can be forced either way.
   - Every re-reading can be refused ("Keep as filed").
   - NAS settings lists each automatic join and re-reading.
4. **Nothing stored changes meaning.** This is the rule of season parts and spin-off titles, kept here:
   - `owner.json` choices are never rewritten;
   - `DiscMatch.season`, `anilist-place`'s `titleId` and `season`, season ids, encode ids and tags, subtitle
     attachments, fansub state and places all keep working without migration;
   - undoing a join or a re-reading moves nothing that was stored.

## Non-goals

- **ONA-only franchises.** An ONA series whose second season is also ONA is not a TV chain at all, so each entry stays
  its own title. Treating ONA chains as series is a separate change, listed in `docs/known-issues.md`.
- Rewriting choices, or offering a one-shot "fix my library" migration. This was approach B, which the owner rejected.
- Matching changes. The matcher and `MATCH_RULES_VERSION` are untouched.
- TMDB and own titles.

## Anti-goals

- **Joining two different shows.** That is the spin-off problem in reverse, and it hides a show inside another. A
  missed join only leaves today's split, listed for the owner.
- **Moving a disc the owner filed correctly.** A re-reading needs evidence that leaves exactly one answer, and
  anything less leaves the disc where the owner put it.
- **Disagreeing with spin-off splits.** A link the spin-off rule splits is never joined. The two rules never fight;
  the owner's setting decides.

## Approaches considered

How a confident fix is applied to discs the owner already filed:

1. **Re-read, never rewrite. Chosen by the owner.** Saved choices stay as made. When Seikou is confident a choice was
   filed under an old meaning, the catalogue places the disc where it belongs and records the re-reading. NAS
   settings lists every re-reading with "Keep as filed". This is the same contract as season parts and spin-offs.
   - Cost: the saved number and the shown number can differ, and anything that reads `owner.json` directly sees the
     old number.
2. Rewrite choices once, with a backup and an undo log. Rejected: files change without the owner, a later metadata
   refresh can make a rewrite wrong, and it changes what Shūkō's sorter reads.

How a join is built:

1. **A display-level join over raw series. Chosen.** The raw series stays as `anilistSeries` builds it, with ids,
   places and `anilist-place` unchanged. A join merges two raw series into one display title, the way spin-offs split
   one raw series into several.
   - The display title's seasons are numbered across both raw series.
   - Each raw series' stored numbers keep their raw meaning.
   - It reuses the display-title machinery (`series-split.ts`, `displayTitles`, `seriesId`, Related).
2. Teach `anilistSeries` to link through non-TV entries. Rejected: it changes raw places for nine shows' worth of
   stored choices and `anilist-place` answers, which breaks the stored-meaning promise and Shūkō's sorter.

## Design

### 1. Join links

- **Join link:** a pair `(earlier TV entry A, later TV entry B)` in different raw series, where B is the root of its
  raw series (no TV prequel), and B's PREQUEL relations reach A through 1 to 3 non-TV entries (any format other than
  TV/TV_SHORT). The walk follows only PREQUEL relations (and SEQUEL relations pointing back) between loaded entries.
- If B's walk reaches more than one TV entry, there's no join link: that's a branch, and branches never join
  automatically.
- **Key:** `anilist:<A>~>anilist:<B>`, distinct from the spin-off key `>`. It is stored in owner.json `seriesJoins`.

### 2. When a join is automatic

A join link is joined automatically when all three hold:
- **Names related.** The spin-off name rule, inverted: a shared prefix of 6+ characters, or containment, between any
  names of A and B. The same normalisation and short-name rules apply.
- **TMDB says the same show.** The mapping gives A and B the same TMDB TV id. A different id, or no mapping on either
  side, leaves the link unjoined.
- **Dates in order.** A starts before B, compared by year when either date is partial, as in spin-offs.

Weaker evidence lists the link: names related, and either TMDB is unknown or the dates are unknown. Different TMDB ids
never list a link; that's a different show.

The owner can force either way:
- **"Same show"** joins it;
- **"Separate shows"** keeps it split.

The owner's setting beats the rule.

### 3. Joined display titles

- **Membership.** A joined display title holds both raw series' members (after any spin-off splits inside each), in
  order. Its id is the earlier raw series' display id, so A's title keeps its id. B's raw series id stops being a
  title of its own.
- **Season numbering.** Seasons are numbered straight through. B's members continue after A's last season, and season
  parts' labels apply across the join, so a split cour in B still shows as parts.
  - `SeasonDetail.number` stays each member's raw place in its own raw series.
  - Season ids stay `${member.id}#season`.
  - `seasonNumber`/`part` are the joined labels.
- **Related.** The non-TV entries the link passed through are listed under the joined title's Related, next to its
  existing films and OVAs.
- **Resolving stored numbers.** A choice `{titleId: B's raw id, season: n}` still means B's raw place n, so discs filed
  through `anilist-place` or the matcher land as today, now inside the joined title. Plain `#s<n>` seasons are handled
  by re-reading (§4).
- **Encodes.** The Encodes catalogue applies the same joins.
- **Writes keep raw.**
  - `TitleDetail.seriesId` for a joined title is A's raw series id, and clients write titles as today.
  - A choice written from a joined title names the raw series that holds the chosen season, and its raw place, never
    a joined number.
  - Writes therefore need the raw series per season: `SeasonDetail` gains `seriesId` (that season's raw series id).
    The Unsorted picker's options carry it too.

### 4. Re-reading discs

The catalogue computes a **reading** for each owner choice: where the disc is shown. That's the place the choice
names, unless one of the rules below finds exactly one better place. Each re-reading carries a reason. The rules:

1. **A plain season across a join.** The choice names B's raw series, or A's, with a season number n that no member of
   that raw series has (a plain `#s<n>`). The joined title has exactly one season whose label season is n. If that
   season has parts, rule 3 picks the part, and if rule 3 can't, it stays.
   - The disc is shown in that season.
   - Reason: "Filed as Season n of <B's old title>".
2. **A number whose meaning season parts changed.** A choice names raw place p whose label now has `part ≠ null` and
   `season ≠ p`. A season with label season p exists. The disc's episodes, by the episode guess, fit that season (or
   one of its parts, by rule 3) and don't fit place p's member.
   - The disc is shown in the fitting season or part.
   - Reason: "Filed as Season p before seasons had parts".
3. **A box that spans parts.** The discs filed under one part of a split season are taken in disc order. Each disc's
   episode count comes from `guessEpisodes`' per-disc logic, without the total check. The first k discs must add up
   to Part 1's episode count and the rest to Part 2's (extend the same way for more parts), with exactly one k that
   works.
   - Each disc is shown in its part.
   - Reason: "Box spans both parts".
   - If any disc's episodes are unknown, or no unique k works, nothing moves.

Common rules:
- Re-readings never apply to a choice the owner marked "Keep as filed" (owner.json `keepAsFiled: { <discId>: setAt }`).
- Re-readings apply only to `title` choices, not `extras`, `music` or `hidden` choices.
- A re-reading is computed from current metadata at each build, so a metadata change can only move the disc to
  another confident answer or back to where it was filed.
- **Season-parts conflict list.** Where a rule finds the shape but can't decide (for example rule 2 with no episode
  evidence), the choice is listed for the owner, with the suggested season and buttons "Move it" and "Keep as filed".
  - "Move it" saves a new choice, written by the owner and so not a rewrite by Seikou: the raw series and raw place of
    the suggestion.

### 5. Admin and UI

- **Routes.**
  - `GET admin/series-joins` lists `{ suggested, decided }` join links with their signals, like `series-links`.
  - `PUT admin/series-joins/<key>` takes `{as: 'same-show' | 'separate' | null}` and rebuilds through
    `rebuildAfter`.
  - `GET admin/rereadings` lists `{ automatic, suggested }`. Each item has:
    - the disc and its filed place;
    - the shown or suggested place, as title name, season label and part;
    - the reason;
    - for suggestions only, nothing that moves.
  - `PUT admin/rereadings/<discId>` takes `{keepAsFiled: boolean}` and rebuilds.
- **NAS settings.** The section that holds Season parts and Spin-offs gains:
  - **Joined shows**, laid out like Spin-offs: each row reads `<A title> + <B title>`, then its signals, then
    "Same show" / "Separate shows".
  - **Re-filed discs**:
    - automatic ones, each with its reason and "Keep as filed";
    - suggestions, each with "Move it" and "Keep as filed".
- **Series screen.** A joined title shows a small line under its header, "Joined with <B's old title>". An owner also
  gets a "Separate shows" button. The season row menu gains "Not the same show as the season before" for a row whose
  previous season comes from the other raw series.
- **Disc rows.** A re-read disc carries a small mark ("Re-filed") with its reason, visible to owners.
- **Wire.**
  - `SeasonDetail.seriesId`.
  - `TitleDetail.joinedWith: { titleName, key } | null`.
  - The re-reading mark on `DiscSlot`, `rereadReason: string | null`, owner-only.
  - `wire-compat.ts` fills in all three for an older NAS.

### 6. Interplay with spin-offs

The server decides splits first, then joins over the display titles that result. A join link whose ends are in the
same raw series can't exist, so the two key spaces don't overlap. If the owner sets "Spin-off" on a link inside B's
series, the join still applies to the part of B that holds B's root.

### 7. Settled for the builder *(my calls)*

1. **Fetching the in-between entries.** Joins need the non-TV entries between A and B, which the server doesn't hold
   today, because its chain walks (`chainIds`, `chainSeries`, `entriesFor`) follow TV only.
   - From every raw series root whose PREQUEL relation names a non-TV entry, the server fetches up to 3 hops of
     PREQUEL-linked non-TV entries.
   - The fetches are paced like other AniList lookups, kept with the metadata, and pruned when no root needs them.
   - The 30-entry chain limit applies per raw series, not to the in-between entries.
   - Without this, almost no real join would fire.
2. **B's id after a join.** B's raw series id stays valid as an alias of the joined title:
   - `detail(B)` and `/nas/title/<B>` answer the joined title;
   - per-title progress (`me/playback/title/<B>`), the Encodes show id and chapter uploads' `titleId` resolve
     through the alias;
   - fansub state keyed by B stays where it is and is read for B's seasons inside the joined title.
   - `titleUnits` numbers absolute episodes per raw series, not across the join, so fansub matching keeps its numbers.
   - Undoing a join brings B's title back with all of it in place.
3. **Which numbering each rule reads a filed number in.**
   - Rule 1 applies only to a plain season, a number no member of that raw series has, and reads it in the joined
     numbering, the true season.
   - A number that a member of B's raw series does have resolves to that member, as stored. When the joined reading
     would differ and the disc's episodes (by the group test in item 4) fit the joined reading and not the stored one,
     it is listed as a suggestion, never moved automatically.
   - Rule 2 reads place p against the season-parts labels of its own raw series (the numbering before any join),
     because that's the change it corrects.
   - *(Settled after the real-library check.)* A raw series that begins after the show's Season 1 (its first entry
     follows a film or special) is numbered as the show numbers it, everywhere: `seasonLabels` counts its seasons from
     the TMDB season the mapping list puts its first season on, with the parts grouped exactly as before. This
     applies only when the series isn't split by a spin-off link, isn't the later end of a join (a joined title is
     shifted from its first member, the earlier show's), and isn't a show kept apart (`separateShows`): no shift when
     the owner marked its join link "separate", or when the link isn't one the owner would be asked about
     (`listedJoin` false: names unrelated or unknown, TMDB lists different shows, or the dates are reversed). It is
     shifted when it has no join link at all or the link is undecided (names related, nothing known against it).
     Rule 1 and the collision suggestion read joined titles unshifted: the owner's plain numbers were filed before
     any shift existed. Where season n has parts and no one split of the discs fits them, rule 1 suggests Part 1 when
     the counts are known and only Part 1 could hold them (no more than its episodes, more than any other part's),
     else the season with no target; a disc in a plain row is always listed. A number no season has in parts is not
     read at all (it may be a season outside the chain, such as an ONA). Rule 2 reads
     place p against these labels, so Season p is the show's Season p; for a join's later end, against the joined
     title's numbering, with the same guards. In a shifted series place p can be a later part of the very season
     p names, and rule 2 then weighs that season's other parts. A reading in a shifted series is only ever a
     suggestion, and only with known counts. When place p's own season also takes the discs (they fit place p, or
     rule 3 splits them across its parts), it isn't listed and rule 3 runs as before. A choice at the first part of
     the season it names stays rule 3's.
   - A suggestion with no one target carries the season it means (`suggestedSeason`), numbered as the title shows
     its seasons, so the owner sees "Suggested: Season 2" beside where it was filed. It isn't listed when that is the season
     the disc is shown in already.
4. **"Fits" in rule 2 is a group test.** The discs filed at place p, taken together, add up to the target season's (or
   part's) episode count by the per-disc episode counts, and don't add up to place p's member's count. One disc on its
   own never decides.
5. **Rule 3's discs and order.**
   - It takes every disc shown in that part, matched or chosen, in disc-slot order: disc number, then folder.
   - A disc marked "Keep as filed", or one that isn't a `title` choice, counts in the sums but doesn't move.
   - A disc with a known 0 episodes counts as known.
   - Moved discs keep their disc numbers.
6. **"Keep as filed" lifetime.** It is stored with the disc's fingerprint and spreads to copies like a choice. It is
   cleared when the owner saves a new choice for that disc.
7. **What a suggestion's "Move it" saves.** Only a suggestion with exactly one concrete target (a raw series and raw
   place) gets "Move it". The others are listed with "Keep as filed" only.
8. **`anilist-place` and `anilist-seasons` on a joined title.**
   - `titleId` and `season` stay raw.
   - `label` and `displayTitleId` are the joined ones, as spin-offs did. For B's place 1 that is the joined title's id
     and "Season 2".
   - Shūkō is told, since its sorter reads these routes.

## Testing

- **Join links:** made-up chains for each variant:
  - film between seasons;
  - special between seasons;
  - a different-format prequel;
  - the 4-entry franchise;
  - a branch (no join);
  - a link the spin-off rule splits (no join).
- **The rule:**
  - all three signals give a join;
  - unknown TMDB or dates give a listed link;
  - different TMDB ids give neither;
  - owner settings beat the rule.
- **Catalogue:**
  - season numbering across a join, including a split cour in B;
  - Related lists the passed-through entries;
  - stored choices resolve to the same member before and after a join;
  - undoing a join restores today's catalogue exactly.
- **Re-reading:**
  - each rule's positive case, and its no-move case when evidence is missing or ambiguous;
  - "Keep as filed" wins;
  - a refreshed metadata answer moves a disc back;
  - `extras` choices are never re-read.
- **Routes:** list, set, clear, 403 for non-owners, 400 for a bad key or body.
- **UI:**
  - the Joined shows and Re-filed discs lists;
  - the series screen line and menu item;
  - the Re-filed mark.
- **E2E:** the NAS stand-in gains a made-up film-between-seasons pair. The test checks the joined title's "Season 2",
  and that the film is under Related.
- Made-up names only, every export documented, `npm run devsite:model` after `packages/*` edits.

## Left to the builder

- **Where joins live:** a module beside `series-split.ts` (`series-join.ts` suggested), feeding the same
  `displayTitles` output.
- **Per-disc episode counts:** the exact shape of the helper factored out of `episodes.ts`.
- **Copy:** list rows and the series screen line, following the Spin-offs section.

## Joins made by hand (added 2026-12-10)

The rule joins only what AniList's relations connect through a film or special. Two series it doesn't connect at all (a sequel AniList lists as unrelated, a retitled continuation) had no way to become one title.

- **The setting.** `SeriesJoinAs` gains `manual`. A key set to `manual` is joined whether or not it names a join link (`joinedLinks`, `manualJoins`). `same-show` and `separate` on a key that names no link still do nothing.
- **Grouping.** `joinDisplayTitles` takes the manual keys: for one of them the later entry needn't be TV and no path through non-TV entries is needed (`via` is empty). The other rules hold: both entries loaded, the later one the root of its raw series, the earlier a member of another, one earlier end for a later one, and never two display titles of one raw series in a group. The catalogue (`CatalogueInput.manualJoins`), the Encodes catalogue and the walks all get the same set.
- **The route.** `POST admin/series-joins {first, second}` takes two title ids; the key is the two titles' raw series roots (`TitleService.manualJoinKey`). 409 `cannot-join` unless both are AniList series titles of the library, of different raw series, and the second follows no title yet. `PUT …/<key> {as: null}` (or `separate`) undoes it.
- **The page.** **Join with another title…** on an owner's series title (`JoinTitlePanel`): a search of the library's AniList series, which comes first, **Join titles**. `GET admin/series-joins` lists a manual join under `decided` with `owner: 'manual'` and null signals.
- **Not done.** Films, TMDB and own titles can't be joined. A title can't be put between two already joined.

