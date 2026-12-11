# A disc under more than one movie

Some discs hold two films (a double feature, or two compilation films of one show on one disc). A disc had exactly one
place in the library, so one film's title listed the disc and the other showed nothing. The owner asked for the disc
to be listed under both entries; playing a particular playlist from each is optional.

## What is built

- **The record.** `owner.json` gains `discFilms`: per disc id, a list of at most eight `DiscFilm`s
  (`{titleId, playlistId}`, `playlistId` null for the whole disc), with the disc's fingerprint and a time
  (`OwnerStore.setDiscFilms`, `parseDiscFilms`). `reattach` gives the newest list of a fingerprint to every copy of the
  disc, as it does "Keep as filed". The record is beside the disc's own filing (its match or the owner's choice), which
  is unchanged.
- **The catalogue.** After every disc has its own place, each film of a disc is resolved (`buildCatalogue`): a title
  that is one film or one entry (an own movie, a TMDB movie, an AniList film, OVA or special row), never a series.
  When the film is the title the disc is already filed under, that filing only takes the film's playlist; otherwise
  the disc is filed a second time there, with no number. A film whose title isn't loaded, is a series, or names a
  playlist the disc lacks is passed over; a hidden disc is listed nowhere. The second filing takes part in the title's
  editions like any disc (so beside a release of that film alone it is a second edition, with the edition switch),
  but in no re-reading, and `Catalogue.editionOf` keeps answering for the disc's own place. Editions are kept per
  filing (`editionOfFiled`), since one disc may now be in two titles.
- **The slot.** `DiscSlot.playlistId` is sent only where a playlist was named. The title screen's disc row then opens
  that playlist (`DiscList` passes it to the pre-flight); without it the row opens the disc as any other, from its
  menu, which is the default and reaches every version of a film the disc carries. An episode list (an OVA row's) on
  a slot with a playlist is guessed from that playlist alone.
- **Metadata.** `TitleService.loadEntries` keeps and loads the entries the films name, so a film with no disc of its
  own shows its title.
- **The routes.** `GET admin/discs/<id>/films` answers the films with their titles' names and the disc's playlists of
  five minutes or more, longest first; `PUT … {films}` sets them (an empty list clears), refusing a malformed list,
  an own title that is no movie, and a playlist the disc lacks. A film the library has no title for starts a
  matching run, which loads it.
- **The screen.** Owners get **Films on this disc…** on each copy of a movie's disc (`DiscFilmsPanel`): the movie on
  screen is the first row, **Add a film** finds another movie in the library or, by a button, on AniList and TMDB,
  and each row chooses "The whole disc, from its menu" or one playlist by its length and chapters. **Save films**
  needs two or more rows; **One film only** clears the record. A NAS from before this says it needs an update.

## Approaches considered

1. *A second owner choice per disc* (the choice a list). It would touch every reader of `OwnerChoice` (grouping,
   copies, re-reading, the encoder's Mark checked) for a case only films need.
2. *A separate record beside the choice* (built). The disc's filing and everything that reads it stay as they are.
3. *Cut the disc in two virtual discs.* Places, subtitles and levels are keyed by the disc; two ids for one folder
   would split all of them.

## Not built

- A disc shared between a movie and a series, or between two series (it would need a season and episodes per part).
- Finding such discs automatically; the owner says so per disc.
- Continue watching names the title a place's episode belongs to; a film's place has no episode, so its card shows
  the disc as before, whichever film was opened.

## Checked by

`catalogue.test.ts` ("a disc of more than one film"), `owner-store.test.ts`, `admin.test.ts` ("admin disc films"),
`films-model.test.ts`, `DiscFilmsPanel.test.tsx`, `SeasonScreen.test.tsx`.
