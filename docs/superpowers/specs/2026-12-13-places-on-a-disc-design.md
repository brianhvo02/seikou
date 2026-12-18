# A disc in more than one place

A disc is filed in one place: one title, one season. "Films on this disc" (`2026-12-11-films-on-a-disc-design.md`)
lets a disc also be listed under other films, but not under a series. Some volumes hold the end of one season and the
start of the next. The owner's first case: a volume set of a split-cour show, nine volumes for 26 episodes, where
Vol.5 is one play-all of three episodes, the last of the first cour and the first two of the second. Filed under one
season, the other season loses those episodes, and neither season's discs add up to its episode count, so neither
gets an Episodes tab. The owner asked to list one disc in as many places as it belongs, series or films.

## Intent

- A disc can be listed in up to eight places: titles, seasons of a series, or films, in any mix.
- In a season, the disc holds only the episodes the owner gave it there, so each season's episodes add up and number
  from 1 as they would if the release had split its discs at the season break.
- Playing an episode from either season plays that episode, and Continue watching and Up next name the right one.

**Non-goals.** Finding such discs by itself (the owner says so per disc). A place per episode (one place per
playlist stays, as in the play-all design). Encoding a disc's episodes from a second filing (below, under the
encoder).

**Anti-goals.** Nothing that moves, renames or re-files a disc's own choice, its saved places, subtitles, fansubs or
quality levels: they stay keyed by the disc and playlist. A disc never shows its episodes twice in one season. An
older site or encoder must not start a part-episode at the start of the playlist (the `parts` rule of the play-all
design keeps covering this).

## Approaches considered

1. **Extend the films record into places** (chosen by the owner). The record beside the disc's own filing grows from
   films to places; each place names a title, a season where the title has seasons, and which of the disc's
   episodes it holds. Readers of the disc's own choice (grouping, copies, re-reading, the encoder's Mark checked) are
   untouched.
2. *The filing itself a list.* The clean model, but every reader of `OwnerChoice` changes; the films design turned
   it down for this reason, and seasons make it costlier.
3. *Virtual discs, one per place.* Places, subtitles and levels are keyed by the disc id; two ids for one folder
   split them. Rejected by the films design.

Inside approach 1, the owner chose to say which episodes go where **by their order on the disc** ("episodes 1 to 1 of
the disc here, 2 to 3 there"), not by hand-picked chapter ranges. The disc's episodes are the ones the play-all
design already finds: its episode playlists, or the parts of its play-all.

## Design

### The record

- `DiscPlace` (in `@seikou/nas`'s API, `@internal` like `DiscFilm`):
  `{ titleId: string; season: number | null; playlistId: string | null; episodes: { from: number; to: number } | null }`.
  - `titleId` as a choice names it (a display id of a spin-off is stored raw when a season is named, as the choice
    route does today).
  - `season`: the raw place in the chain, as an owner choice's `season`; null for a film or a title with no seasons.
  - `playlistId`: as `DiscFilm` (a film's playlist); null for the whole disc. A place with `episodes` has a null
    `playlistId`.
  - `episodes`: the disc's episodes the place holds, 1-based positions on the disc, inclusive, `1 <= from <= to`;
    null for the whole disc. Only for a place with a season, or a title whose entry is a series row (an OVA row).
- At most `MAX_DISC_FILMS` (8) places a disc, each (titleId, season) pair once.
- **Storage.** owner.json keeps `discFilms` as it is for a disc whose places are all films in the old shape (no
  season, no episodes), so an older server still reads them; a disc with any other place is kept in a new
  `discPlaces` record of the same form (`{ places, fingerprint, setAt }`), never in both. An older server ignores
  `discPlaces` (unknown top-level keys are passed over) and drops it on its next write: rolling the server back loses
  those places, and nothing else. (My call: the alternative, new keys on `discFilms` entries, makes an older server
  refuse the whole file.) `reattach` treats `discPlaces` as it treats `discFilms`.

### The disc's own filing

- The places panel always shows the disc's own filing as its first row, as the films panel does with the film on
  screen. When that filing comes from the matcher, **Save places** also saves it as the owner's choice (the same
  title, season, volume and disc the match gave), so a later change of match can't turn the narrowing place into a
  second filing while the whole disc goes elsewhere. That is the owner's choice, made by pressing Save on a row that
  names it, not a re-filing by Seikou. (My call.)
- A place whose title and season are the own filing's (raw ids compared) narrows the own filing: it takes that
  place's playlist or episodes. That is how the owner says "Vol.5's own filing, Season 7, holds the disc's episodes
  2 to 3". With no such place the own filing takes the whole disc, as today.
- Every other place is a second filing (`also: true` in `buildCatalogue`), as a film's is.

### Placing a second filing

- A title that is one film or one entry takes the disc as films do today.
- A series takes it in the season `season` names (resolved as a choice's season is, through parts, joins and
  spin-offs). A season that doesn't resolve, or a place on a series with no season, is passed over.
- Its place among the season's discs, where it holds part of the disc: a share that holds the disc's first episode
  but not its last (the disc runs on into another season) sorts **last** in its season; one that holds the last but
  not the first sorts **first**; any other share, or the whole disc, sorts by the disc's own volume and disc number
  (its own choice's `volume`/`disc`, else its folder's `discVolume`), or last with neither. The same rule orders a
  narrowed own filing. This holds whether the season numbers its discs by volume or by position, so Vol.5 is the last
  disc of the first season and the first of the second. (My call.)
- Its slot: a second filing is always a slot of its own, never merged as a copy into another disc's slot with the same
  number. Its label is the disc's own (its volume label, else `Disc N` from its own number, else its name).
- It takes part in editions like any disc and in no re-reading (as films). A disc with any place is also left out of
  re-reading rule 3 ("box spans both parts") for its own filing: the owner has said where its episodes go. (My call.)
- A hidden disc is listed nowhere (as films).

### Episodes

- `guessEpisodes` takes per disc an optional `share: { from, to }`. In each of its three orders, a disc's found list
  is sliced to positions `from..to` after it is found; a disc whose found list is shorter than `to` makes that order
  fail, as a null list does. The season's total check then works on the slices: in the owner's case 2+3+3+3+1 = 12
  and 2+3+3+3+3 = 14.
- A slot's share is the share of the copy that holds a place record for this season (copies with one fingerprint share
  a record, as `reattach` gives it); a copy of another release in the same slot without one holds no episodes of its
  own here, and the slot's episodes are guessed from the copy with the share. (My call.)
- `catalogue.episodes` passes each slot's share (own filing narrowed, or second filing). A season where any slot has
  a share skips TheDiscDB (its episode numbers can't be sliced by position on the disc) and uses the guess. `knownEpisodes`
  for the edition sort applies the same slice.
- A slot's `episodes` range comes out of `withRanges` as now, so the row reads "Vol.5 · Episode 12" in one season and
  "Vol.5 · Episodes 1–2" in the other.
- The disc's positions are found with the season's runtime; the two seasons of one show have near enough the same
  runtime that the disc splits the same way in each. Where they don't, a place whose share runs past what that
  season's runtime finds is passed over, and the panel says so (below).

### Playing, Continue watching, Up next

- An episode row plays as a part already does (`Preflight.part`): from the part's start, running on into the next
  part. Playing season 1's last episode from Vol.5 runs on into season 2's first; that is the disc.
- `up-next.ts` `indexEpisodes` indexes a (disc, playlist) pair from every season holding it, not only the first title
  or list to hold it, and keeps each pair's slots in order of `startS`. `slotOf` then finds the part holding the
  place's time whichever season it is in, and a finished playlist's last part (the second season's last episode on
  Vol.5), so Up next follows with Vol.6's first episode.
- Continue watching names the episode by the same lookup.
- Subtitles and fansubs need nothing new: an episode is a disc, a playlist and a part start, as in a play-all.

### Routes

- `GET admin/discs/<id>/places`: the disc's places, each with its title's name (as `films` does), plus, for each place
  with a season, `found`: how many episodes that season's runtime finds on the disc (null when none or unknown), and
  the disc's playlists of five minutes or more, longest first. Also the own filing (title, season and its label) so
  the panel can draw the first row.
- `PUT admin/discs/<id>/places { places }`: sets them; an empty list clears. Refuses (400) a malformed list, a
  duplicate (titleId, season), `episodes` with `from > to` or below 1, `episodes` together with a `playlistId`, a
  season on an own title that has no seasons, an own movie with a season, and a playlist the disc lacks. A title the
  library doesn't hold starts a matching run, as `films` does. Places past `found` are stored (the guess can change
  with metadata) and simply passed over by the catalogue.
- `GET`/`PUT admin/discs/<id>/films` stay for older sites: `films` answers the film places only, and a `PUT films`
  replaces only the film places, keeping the others.

### The screen

- **Places on this disc…** on every disc copy an owner sees in a title's seasons, extras or film rows; it replaces
  **Films on this disc…** (same panel, grown).
- First row: the own filing (title, season label), with "What of the disc": **The whole disc**, or on a disc with
  episodes **Episodes [from] to [to] of [found]**, or on a film a playlist (as now).
- **Add a place** finds a title in the library or by a button on AniList and TMDB (as **Add a film**); a series asks
  for the season (the title's seasons by label, as Unsorted's filing form lists them), then the episodes.
- A row whose episodes run past what the disc holds for that season shows "This season finds only N episodes on this
  disc". **Save places** needs two or more rows; **One place only** clears the record.
- A NAS from before this answers 404 for `places`: the panel says the NAS needs an update, as the films panel does.

### Formats

- Any disc with episodes the guess finds can take a share: a Blu-ray's play-all parts or episode playlists, a DVD's,
  HD DVD's or Video CD's playlists per episode. A disc where the guess finds none can take a season place only as
  the whole disc, and a film place as the whole disc or a playlist. (My call: the guess, not the format, decides.)

### Older sites and the encoder

- An older site shows the second filings as discs, and the `parts` rule already hides an episode list of parts from
  it.
- `DiscSlot` gains `also?: true` on a second filing. The encoder skips such slots: it keeps one checked record per
  disc and tags an encode with one season, so it sees and encodes a shared disc only in its own filing, as today.
  Encoding a second filing's episodes is later work. Mark checked sets only the disc's own choice. (My call.)

## Left to the builder

- Names in code (`DiscPlace`, `discPlaces`, `share`) and the panel's layout, following `DiscFilmsPanel`.
- How the places route and the films route share their checks.
- Tests: `catalogue.test.ts` (a disc in two seasons; a narrowed own filing; a share past `found`; TheDiscDB skipped),
  `episodes.test.ts` (shares in each order), `owner-store.test.ts` (both records, the old shape kept in `discFilms`),
  `admin.test.ts` (the routes), `up-next.test.ts` (a play-all across two seasons), the panel's model and component
  tests, and a NAS E2E on a synthetic volume set with a play-all disc across a season break (made-up names).
- `docs/nas.md`'s "A disc with two movies" paragraph becomes "A disc in more than one place"; a `CHANGELOG.md` line.
