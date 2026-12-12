# Episodes inside a play-all

Many releases, most Japanese volumes among them, give a disc no playlist per episode: the episodes are the parts of
one play-all playlist. A season of such discs showed its discs only, with no Episodes tab, no Continue watching by
episode and no fansubs. A read of the owner's library found 1,119 series discs (633 release folders) whose play-all
holds one clip per episode, 85 whose episodes sit in one clip divided by chapters, and 851 with a playlist per episode.

## What is built

- **The evidence.** A Blu-ray's `DiscEvidence.playlists` gain `items` (each play item's length in seconds, in step
  with `clips`) and `marks` (each chapter's start on the playlist's time). Evidence cached without them is read again
  by the next scan that reaches the disc (`Library`, with the discs whose 3D was never read); until then the disc is
  as before.
- **The guess.** `guessEpisodes` (`packages/titles/src/episodes.ts`) finds, per disc, its episode playlists as before
  and the parts of its play-all (`playAllEpisodes`). A play-all is a playlist at least 1.6 episode runtimes long that
  isn't a looping menu (six or more items over one or two clips). Where two or more of its play items are
  episode-length and none is longer, each such item is an episode, from its start to the next one's (a short item
  between two episodes goes to the one before it): the split is exact. Otherwise the playlist is cut at the chapters
  nearest an even split into `round(length / runtime)` parts, taken only when each cut lies within two minutes of the
  even split and every part is within 0.85 to 1.2 of the even length. The playlist with an exact split wins, then
  the one with the most parts, then the lower id. The season's list is first each disc's own playlists alone, as before, so a season that already added up is
  unchanged; then each disc's own playlists where it has any and its play-all's parts where it has none; then the
  parts wherever a disc has them. The first whose total is the season's episode count is taken. Still nothing unless the total equals the season's episode count.
- **The episode.** `EpisodeRef` gains `startS` and `endS`, the part's place on the playlist; absent when the playlist
  is the episode.
- **Older apps.** An app names `parts` beside the formats it opens (`withFormats`); to a request without it the NAS
  answers an episode list holding a part as null (`hideUnannounced`), a season whose episodes aren't known, because
  such an app would start every episode of a disc at its first.
- **Playing.** An episode row opens the pre-flight with the part (`OpenDisc`, `Preflight.part`): Play starts the
  playlist at the part's start, and playback runs on into the next episode. The place is the playlist's, one for all
  its episodes: Resume is offered when the place lies inside the episode (and isn't only just into it); otherwise
  Play starts the episode with the place's audio and subtitle settings, and Start from beginning starts the episode,
  not the disc (`resumeOffer`, `startFromBeginning`).
- **Progress.** An episode row's bar is the place's share of the part, with no bar on the episodes before or after
  the place (`episodeProgress`). Continue watching names the episode the place is in, and Up next follows a finished
  play-all with the episode after its last (`up-next.ts`: a playlist's slot holds each of its episodes).
- **Subtitles.** An episode attachment gains `startMs`, the part's start, set by the NAS when the upload is
  registered; the player places the file there (`startFor`) and, when one is picked, loads the same-named tracks of
  the playlist's other episodes with it (`storedSet`), as it does for chapter attachments.
- **Fansubs.** A unit's episode carries its part; the line-up reads only that stretch of the playlist
  (`AlignOptions.part`, which the player's own picks already used), records `linedUpOn.fromMs`, and attaches with
  `startMs`. A track is stale when its episode's playlist or part start has changed since.

## Approaches considered

1. *Parts on the episode* (built): one playlist, several `EpisodeRef`s with a range. Places, levels, subtitles and
   the encoder stay keyed by disc and playlist.
2. *Virtual playlists*, one per episode, made by the NAS. Every reader of a manifest would need them, quality levels
   plan bytes per real playlist, and a place would stop matching the disc's own menu.
3. *A place per episode.* It would track each episode on its own (see below) at the cost of a second place key
   through the saver, the outbox, the NAS store and Continue watching. Left for later; nothing here blocks it.

## Not built, and what that means

- **One place per playlist.** Starting episode 3 of a disc directly leaves episodes 1 and 2 with no bar and loses a
  place that was in episode 1; a finished mark comes only at the play-all's end, so Up next appears after a disc's
  last episode, not between its episodes (playback simply continues).
- **A Continue watching card on a part** resumes at the place; its Start from beginning starts the playlist, and its
  bar is the share of the whole playlist.
- **DVDs, HD DVDs and Video CDs** carry no `items`, so nothing changes for them.
- **The encoder** asks without `parts` and sees such seasons as before (no NAS episode list).
- **Discs whose play-all is one long clip with irregular chapters**, and seasons whose totals don't add up, stay a
  disc list.

## Checked by

`episodes.test.ts` ("guessEpisodes in a play-all"), `evidence.test.ts`, `hidden-formats.test.ts`,
`resume-model.test.ts` ("an episode that is one part of a play-all"), `up-next.test.ts` ("episodes inside a
play-all"), `subtitle-model.test.ts`, `server/src/fansubs/service.test.ts` ("an episode inside a play-all").
