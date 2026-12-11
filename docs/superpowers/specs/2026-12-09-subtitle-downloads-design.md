# Subtitle downloads: progress, queues and a season at a time

Status: design, 2026-12-09. Touches the player's Anime Tosho search (the Subtitles menu while a NAS disc plays), the NAS
server's viewer picks (`server/src/fansubs/picks.ts`, `server/src/routes/fansubs.ts`) and the encoder's subtitle helper
(`encoder/src/subs/release-cache.ts`, its fetch route, and steps 1 to 3 of the page). Builds on
`2026-10-23-fansubs-design.md` (viewer picks, the Anime Tosho pacing) and the helper's own spec in
`encoder/docs/superpowers/specs/`.

## Why

Picking subtitles from Anime Tosho means waiting, with nothing on screen that says how long:

- In the player, a pick downloads and lines up one track for the episode on screen ("Lining up…", no progress). The
  next episode's track is fetched only when that episode starts (Up next), so a season is a wait at every episode.
- In the encoder's helper, adding a release downloads every track of every file, one after another, and the page can't
  go on until the last has arrived: on a 12-episode release a minute or more of a disabled button, then lining up
  starts.

The owner wants to see progress, to queue downloads instead of waiting for each, and to start lining up an episode as
soon as its own subtitles are there.

## Goals

1. **Player, a season at a time.** After picking a track for the episode playing, the viewer can ask for the same
   track of every other episode of the season from the same release, in one go. The NAS gets and lines them up in the
   background; the next episode then starts with its subtitles ready.
2. **Player, progress.** A pick shows where it is (downloading, lining up), and a season batch shows how many
   episodes are ready, with a bar.
3. **Helper, line up early.** A release's tracks download episode by episode, and an episode can be lined up as soon
   as its own tracks and fonts are in, while the rest keep downloading.
4. **Helper, progress and a queue.** Each release shows a bar while it downloads; each episode shows whether its
   subtitles are downloading, ready or lined up. More releases can be added while one downloads; they wait their turn.

## Non-goals

- Asking Anime Tosho faster. Every request still starts at least 2.5 s after the last one to the same service (the
  `Pacer(1, 2_500)` of `server/src/main.ts` and `encoder/src/server/sources.ts`, as `docs/self-hosting.md` states).
  The speed-up comes from overlapping downloads that have started, overlapping download with line-up, and not
  waiting for the whole release before working.
- The owner's season run ("Fetch subtitles" on a season screen, `FansubService`): unchanged here.
- A release picker in the owner's screens; ticking episodes one by one in the player (considered, below).

## Anti-goals

- Being rate-limited or blocked by Anime Tosho. Nothing here may send requests closer together than today.
- A batch using up a viewer's hourly allowance (`PICKS_PER_HOUR`, 20): a season would leave nothing for other picks.
- A background batch holding up an interactive pick: the pick the viewer is waiting for goes first.
- A half-downloaded release in the helper's cache passing as complete (the cache's rule: complete or absent).

## Approaches considered (player)

- **A. "Also get the other episodes" (chosen by the owner).** One button after a pick: the NAS queues the same track
  for every other episode of the season and works through them; a row in the Subtitles menu shows the batch's
  progress. One tap for a season; fits the phone menu.
- **B. Only the next episode ahead.** A pick quietly prepares the next episode. Smallest, but a season is still a wait
  at each episode beyond the next.
- **C. Tick episodes in the release's files.** Most control, but a long list of checkboxes in a menu built one step per
  view to fit a phone.

The helper has one sensible shape (download in episode order, publish each file as it lands), so it had no separate
choice.

## The player

### What the viewer sees

In the Subtitles menu's Anime Tosho search, the tracks step (`ToshoSearchView`, `src/ui/ToshoSearch.tsx`):

```
  ← 12 files
  ● English (Full)                      ✓
  ○ English (Signs)
  ─────────────────────────────────────
  Also get the other 11 episodes
```

- The button appears once a pick of this release's track is placed for the episode playing, and only when the
  season has other episodes the release has a file for (with a track of the same listed name, as Up next matches it,
  `sameTrack`). Its count is those episodes, asked of the NAS before the button shows (`GET
  /api/fansubs/batches/preview`, below), since only the NAS knows the season and the release's files (my call).
- Behind a closed title gate (`TITLE_LIBRARY` not open to guests) a guest gets no batches: the preview answers
  `count: 0` and the button never shows, because a batch lists the season's episodes, which the gate hides from
  guests (`matchedFile` runs only for those who see the catalogue). My call.
- A pick in progress shows a stepped bar in place of "Lining up…": `Downloading` then `Lining up` (my call: a single
  track is small, and line-up time can't be measured ahead, so the steps are the honest progress).
- Once a batch starts, the menu's top level (beside the search's own row) shows one row while the batch runs and
  until the viewer dismisses it after it ends:

```
  Subtitles for 11 episodes   ▓▓▓▓▓░░░░░░  5 ready      Stop
```

  Failed episodes are counted in the row ("5 ready · 1 failed"); the row's detail lists which and why (the same
  reasons a pick fails with today). Stop ends the batch; what is ready stays ready.
- When the next episode starts (Up next) and its batch item is ready, it loads at once as a pick does today. If the
  item is still running, Up next waits for that same item instead of starting a second fetch.

### Which episodes

The season (the catalogue's unit) of the episode playing, every episode but the one playing that has a disc playlist
the catalogue knows. When an episode is on more than one disc (editions, volume copies, a BD and a DVD), its item
targets the disc and playlist Up next would play after the episode playing (the same edition or set); one item per
episode, never one per copy (my call: Up next is what will ask for it, and a pick is keyed by disc and playlist): later episodes first, in order, then earlier ones (my call: the next ones matter first). An
episode the release has no file for, or whose file has no track of that name, is left out of the count before the
batch starts.

When the player plays an encoded episode (an encode's Subtitles menu, `encodeSource`), the batch uses the encode's
source disc and playlist as the episode playing; the items are picks on the source discs' playlists, which Up next on
encodes already looks up through the encode's sources. (Builder: confirm `pickNextEncode`'s path reaches the same
pick; if it can't without new placement work, encodes are left out of the first version and the button doesn't show
there.)

### On the NAS

- New viewer routes beside `POST picks` (same token rules: every paired person, whatever `TITLE_LIBRARY` says):
  - `GET /api/fansubs/batches/preview?releaseId&trackName&discKey&playlistId`: `{ count }`, the episodes a batch
    would get (0 for a guest behind a closed gate, and when another batch of the person's runs). Counts nothing
    against the limit.
  - `POST /api/fansubs/batches` with `{ releaseId, trackName, discKey, playlistId }` (the episode playing): works out
    the episodes, answers `201 { id, items: [{ episode, discKey, playlistId, status }] }`; `400 bad-request`,
    `404` as `releases/<id>` answers, `409 nothing-to-get` when no other episode qualifies, `429 too-many` past the
    hourly limit.
  - `GET /api/fansubs/batches/<id>`: `{ id, state: 'running' | 'done' | 'stopped', items }`, each item's
    `status` one of `queued`, `downloading`, `lining-up`, `ready` (with the pick's `id`) or `failed` (with `reason`).
    Only the person who made it can read it (`404` for anyone else).
  - `DELETE /api/fansubs/batches/<id>`: stop; items not yet ready become `failed` with `reason: 'stopped'`.
- A batch counts as one pick against the person's hourly limit; its items don't count. At most one running batch per
  person (`409 batch-running` with its id), and at most 60 items (a long season's cap, my call).
- Each item is exactly a pick (`FansubPicks.pick`), so it lands in the pick store and a later pick of the same file,
  track and playlist is answered from there. Items run with the pacer's non-urgent option. That alone is not enough:
  with `Pacer(1, 2_500)` the urgent share is one start per window, so urgent and waiting calls would take turns and a
  viewer's pick made during a batch would take about twice as long. So the batch runner also holds back: it starts no
  new request while any interactive pick is in progress on the NAS, and resumes after (my call; the pacer itself is
  unchanged). The release's listing (`byId`) is asked once per batch, not once per item. Up to three items may be downloading at once (starts still paced); line-ups go
  through the existing limit of two decoder runs (`ALIGN_FFMPEG`).
- A single pick gets its progress the same way: `POST picks` keeps its answer, and a pick in progress is readable
  (`GET /api/fansubs/picks/<id>/status`, or the pick answer carries a status id: builder's choice), so the menu can
  step its bar.
- Batches are kept in memory: a restart ends them (their ready picks stay in the pick store). A finished batch is
  forgotten an hour after it ends.
- `packages/nas/src/nas-api.ts` gets the request and answer types; `NasClient` (`src/ui/nas/nas-client.ts`) the calls,
  with `wire-compat.ts` treating a NAS without the routes as "no batches" (the button doesn't show).

### Polling

The player asks for the batch every 2 s while the Subtitles menu is open and every 10 s otherwise until it ends
(my call). A pick's status is asked every second while its bar shows.

## The helper (encoder)

### What the owner sees

- Step 1, the release pool: a release being downloaded shows a bar (`7 of 24 tracks`) and is usable at once; a
  release added while another downloads shows `Queued`. A failed download shows its reason and Try again, and the
  episodes it already gave stay.
- Step 2 and step 3: an episode whose chosen file is still downloading shows `Downloading subtitles…` with the file's
  own progress; once its tracks and fonts are in, it behaves as today. If the session's line-up answer is "Line up",
  an episode on screen waiting for its tracks lines up as soon as they arrive.
- Save waits until every chosen track is downloaded (the button says why while it waits).

### The download

- `ReleaseCache.fetchTosho` becomes a download that reports as it goes: the release's listing first (one request),
  then each file in the order of the episodes it matches at the session's offset (files no episode matches last),
  each file's tracks then its font pack. Up to three downloads in flight at once; every start still goes through the
  pacer, so starts stay 2.5 s apart.
- The cache stays complete-or-absent: tracks are written into the release's folder as they arrive, but `release.json`
  is written last, as today. While a release downloads, the backend keeps its partial state (files done, tracks and
  fonts stored so far) in memory, and the routes that read tracks and fonts (preview, line-up, fonts) serve a file
  that is done from there.
- Releases download one at a time, in the order they were added: one queue per backend (the app's sessions share the
  release cache, so they share its queue and the partial state; my call). Removing a queued or downloading release
  cancels it for the session that removed it, and the download stops once no session wants it.
- A fetch of a release already queued or downloading (another session, or the page fetching its pool again after an
  offset change) attaches to that download and answers its state; the files still to come are put in the order of the
  newest request's offset (my call: no restart, no wasted requests).
- Routes: `POST /api/sessions/<id>/fansubs/fetch` answers at once with the release's listing, its `match`, and a
  `download` state (`{ state: 'queued' | 'running' | 'done' | 'failed', files: [{ id, state, tracks, tracksDone }],
  reason? }`); `GET /api/sessions/<id>/fansubs/downloads/<key>` gives the latest. A release already complete answers
  `state: 'done'` with no download, as today. The page polls every second while any download runs (my call; the helper
  already polls `lineUpFetch` this way).
- `api-types.ts` and `helper-model.ts` carry the download state per pooled release; `canEnter` opens step 3 once one
  episode has a chosen file with its tracks in (not once the release is complete).

### Select all and deselect all (step 2)

The owner asked for these on the helper's subtitle selection. Step 2 ("Match episodes", `MatchStep`) ticks each
episode's tracks one by one; on a 12-episode release with two tracks each that is 24 clicks.

```
  Match episodes
  Check which release file goes with each episode, and which of its tracks to keep.
  [ Select all ]  [ Deselect all ]
  01  Episode title    [file ▾]   ☑ Full dialogue  ☑ Signs and songs   ☐ No subtitles
  …
```

- **Select all** ticks every track of the chosen file of every episode that has one. An episode marked "No
  subtitles" keeps that mark (my call: it was set on purpose).
- **Deselect all** unticks every track of every episode. Files stay chosen, and no episode is marked "No subtitles"
  (my call: the choices of file are the slow part to redo, and a ticked-nothing episode is what the owner can then
  tick again).
- Both are one state change each (`selectAllTracks`, `deselectAllTracks` in `helper-model.ts`'s `reduce`), mark the
  state dirty like any other change, and are disabled when they would change nothing.
- Details (the per-episode track list with its own "Include" ticks) is not changed here.

### A typed nudge (step 3)

The owner asked for a text box for the nudge. Step 3's nudge is moved only by the buttons and keys (`[` `]` 42 ms,
`{` `}` 10 ms), shown read-only as `+1.250 s`; an offset known from elsewhere (another release, a forum note) takes
many presses.

```
  Nudge  [ +1.250 ] s   [−42] [−10] [+10] [+42]
```

- The value becomes a text field in seconds, showing what `formatNudge` shows without the unit (`+1.250`, `−0.042`,
  `0.000`).
- Typed text is read on Enter or when the field loses focus: an optional sign (`+`, `-` or `−`), a number of seconds
  with up to three decimals (`1.25`, `-0.5`), or milliseconds with `ms` (`1250ms`); my call. The nudge becomes that
  value, kept within `MAX_NUDGE_MS` either way. Escape, or text that reads as none of these, puts back the current value
  (the field says "Seconds, like 1.25 or -0.5" under it while the text is unreadable).
- The buttons and keys work as before and update the field; the keys don't act while the field has focus (a text
  field already stops them, `NOT_TYPED_INTO`).
- It is one `nudge` action (the difference from the current value), so accepting, Use original timing and the record
  behave as for a button press.

### The next episode's clips fetched ahead (step 3, a NAS disc)

On a NAS disc, step 3 waits on "Fetching from the NAS (x of y MB)" at every episode: an episode's clips are fetched
only when its line-up starts (`fetchEpisodeClips` in `encoder/src/server/align-routes.ts`). Audio alone would not help
(a clip interleaves audio and video, and the line-up needs the clip), so the owner chose fetching ahead (approaches:
A fetch ahead, chosen; B the NAS sending audio-only clips, not chosen: seeking in the preview works by byte offsets
into the full clips, and the encode needs the full clips anyway).

- Once an episode's clips are whole for a line-up, the backend starts fetching the next episode's (the session's next
  episode in its list), for the same holder (`session:<id>`), with no request waiting on it. Its progress is kept as a
  line-up fetch's is, so when the page reaches that episode, "Fetching from the NAS" shows where it has got to.
- The session holds at most three episodes' clips (the one before, the one shown, the next): `KEEP_EPISODES` becomes
  3 for the held clips, while the decoded-audio cache keeps its own limit (my call: the step goes back one episode
  often).
- A prefetch that fails is dropped silently; the line-up's own fetch then tries again and reports as today. The last
  episode prefetches nothing; a local disc never does.

### Copy one episode's track settings to every episode (Details)

The owner asked for this. Details edits each episode's tracks one by one, though a season's episodes usually want the
same names, ticks and order.

```
  Details    Episode 3 ▾                         [ Copy to all episodes ]
```

- **Copy to all episodes** copies the episode shown's track settings to every other episode: the video's name and
  language, the disc audio rows and PGS rows (name, language, tick, matched by PID), the second release's rows (matched
  by language and place) and the subtitle tracks (name, language, tick and order, matched by the track's original name,
  then by place among those of its kind). Titles, episode titles and chapter names are never copied.
- A row the other episode doesn't have is skipped; a row it has that the episode shown doesn't keeps its own values.
- A confirm first: "Copy episode 3's track settings to the other 11 episodes? Their titles and chapter names stay."
  with Copy and Cancel. Each copied field is marked edited, as if typed.
- It is one action (`copyTracksToAll` in `metadata-model.ts`'s reducer), and the state is dirty after it.

## Constraints

- Pacing: no change to the pacers or their windows; three downloads in flight is a ceiling on overlap, never a
  shorter gap.
- The public repo rule: tests and fixtures use made-up release and group names (Lantern Road, grp).
- Packages stay host-free: `@seikou/fansubs` may gain a progress callback on its download helpers, nothing that needs
  Node or React.
- CHANGELOG: one line each for the player's season batch and the helper's progress, under `## Unreleased`.
- Docs: `docs/playing-discs.md` (or wherever the Subtitles menu's Anime Tosho search is described) for the button
  and row; `encoder/README.md` and `encoder/web/README.md` for the helper.

## Left to the builder

- Where the batch runner lives (beside `FansubPicks`, or inside it), and how an item's progress is reported out of
  `FansubPicks.pick`.
- The exact wording of failure reasons in the batch row's detail (reuse the pick's notices where one fits).
- The look of the bars (the player's tokens; the helper's dark page), within each app's existing styles.

## Playlists of several episodes (added 2026-12-10)

A disc title that plays several episodes as one playlist used to take one subtitle for the whole of it, which fits no release: releases are one file an episode.

- **Parts.** The engine's `chapters` event carries the playlist's `episodeStarts` (the starts of its play items of five minutes or more). The page cuts the playlist there (`episodeParts`); it is a playlist of several episodes when there are two or more parts and each is at least 15 minutes (shorter parts are one episode in halves, which stays one pick).
- **The wire.** `FansubPickRequest.part` (`{fromMs, toMs}`, playlist milliseconds, at least a minute) asks the NAS to line the track up with that stretch alone (`AlignOptions.part`, `partReader`) and time it from the stretch's start. The part is in the pick's id, so the same track for the whole playlist is another pick. `FansubSource.linedUpOn.fromMs` records it. An older NAS answers 400 to a body with `part`; the pick then fails with the usual notice.
- **The set.** Where the NAS matched a file to the playlist's first episode (`matchedFileId`; for a play-all, the disc's first episode when the request's `parts` equals the number of episodes the disc holds), the episodes count on from that file, whichever file was picked. Otherwise the picked file is the episode playing; the others are the release's files of the neighbouring episode numbers with a track of the same name and language (`setTracks`). `StoredSubtitlePicker.pickFansubSet` picks them one after another, loads them as one text set, places each at its part's start, and notes each in the place with its part (`PlaceFansub.part`), so a resume picks each again. Up next does not carry a pick made for a part.
- **Stored subtitles.** `storedSet` gathers the stored subtitles of the same playlist, language, name and uploader attached to other chapters; `pickSet` loads them together, each at its chapter.
- **Left open.** Each episode of a set counts against the hourly allowance. The pick's progress bar does not follow a set (the notice counts episodes). The nightly fansub pass still attaches one track to a playlist.

