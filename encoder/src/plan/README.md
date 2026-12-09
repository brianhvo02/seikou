# plan/: from chapter ranges to frame and sample cuts

The planner decides exactly which frames and which audio samples of which clips make up each episode, and where the episode's chapters fall. It is pure: it takes a loaded playlist and the clip probes and returns plans, touching no files.

## Uses

`disc/` (playlists, probes, PMTs), `subs/` (the saved record) and `@seikou/nas` (encode titles).

## Concepts

- Episode. A run of chapters of one playlist, written as a range (`1-3`). An episode runs from its first chapter's start to the start of the chapter after its last, or to the end of the playlist. Chapters between ranges belong to no episode.
- Segment. A playlist can span several clips, so an episode is a list of segments, one per clip it touches: a half-open frame range of the video and, for each chosen audio stream, a half-open sample range at that stream's rate, all within that clip.
- Audio streams by PID. A playlist's audio streams are named by PID everywhere, because the STN table (a player's numbering), the CLPI, the PMT and the saved record can each list them in another order. `selectAudio` decides which streams an episode keeps and in what MKV order: without a saved record every main-path stream of the first play item in STN order, named after its language (`jpn` is `Japanese`, `und` is `Unknown`), the first default; with one, the episode's `metadata.audio` order, ticks, names and languages, the first kept stream default. A stream's channel count and sample rate come from the playlist's STN entry (what players go by; a clip's CLPI can disagree), its coding type from the CLPI. A playlist stream the record does not list is left out, and a record entry for a PID the playlist lacks is ignored, each with a warning.
- BestSource track. BestSource opens an audio stream by its position among the audio streams libavformat finds (`track=-n`), which follows the clip's PMT; the same PID can sit at another position in another clip. The planner gives each stream of each segment its `bsTrack` from that clip's PMT (`audioTrackIndex` in `disc/pmt.ts`) and fails naming the clip and PID when the PMT lacks it.
- Clocks. Playlist and chapter times are 45 kHz ticks; PES timestamps are 90 kHz, so a time is doubled before it is compared with a PTS. Frame and sample indexes are rounded to nearest, so the same time always gives the same index and a cut lands on the closest frame.
- Audio origin. Audio samples are counted from the clip's first video PTS, not from the audio's own first PTS. BestSource (called with `adjustdelay=-1`) pads or trims the audio so its sample 0 coincides with the first video frame, so counting from the video makes the video and audio cuts cover the same stretch of time and the MKV needs no audio offset.
- Chapters in the MKV. An episode's chapters are placed on the millisecond grid the video blocks use (`videoMs`), so a chapter never falls between two frames' timestamps.

## API

- `parseEpisodeSpec(text, chapterCount)` returns `EpisodeSpec[]` and throws `EpisodeSpecError` for a bad list.
- `selectAudio(playlist, record, episodeIndex, warn?)` returns the episode's `SelectedAudio[]` (PID, name, language, default flag, coding type, channels, sample rate) in MKV order; `record` is the saved subtitle record or null. It reads the first play item's STN entries and CLPI, never a clip's bytes, so an episode that does not play the first item's clip plans without it.
- `planEpisodes(playlist, probes, specs, audio, pmts)` returns one `EpisodePlan` per spec: segments (each with `audioTracks`: PID, `bsTrack`, sample range per stream, in the order of `audio`; and `enhancementLayer`, the play item's Dolby Vision enhancement layer or null), chapters, frame count, duration, and the video and per-stream audio attributes. `audio` lists the streams by PID with their sample rates (a `SelectedAudio[]` will do; empty plans no audio): samples are counted at that rate, the STN's, which is also the rate the audio guard holds the decode to, never at the CLPI's, and a play item whose STN entry gives a stream another rate is refused; `probes` and `pmts` (`readPlaylistPmts`) need hold only the clips the specs' episodes play (`episodeItems`), so a clip no wanted episode plays is never read. `planRanges(playlist, probes, ranges, audio, pmts)` plans `{ startMs, endMs }` stretches of playlist time the same way (same frame and sample rounding, no chapters; a bad range is a `RangeError`). `firstFramePlaylistUs(playlist, plan)` is the playlist time of a plan's first frame, in microseconds. `episodeItems(playlist, spec)` is the play items an episode's segments come from, with no probes (the NAS fetcher's `clipsOfEpisode` uses it before the clips are here).
- The helper's planner and the alignment audio use the playlist's first STN audio stream: `firstStnAudio(playlist)`, which resolves only that entry, so an unknown code on another stream does not stop the helper.
- `timing.ts`: `frameAt`, `sampleAt`, `framesToNs`, `frameDurationNs`, `videoMs`. Units are in the names (`*45`, `*90`, `*Ns`, `*Ms`).
- `episode-groups.ts`: `startGroups(starts, chapterCount)`, a playlist's episode groups when its info saved none (each titled or extra chapter running to the next), pure so the app's Episodes page imports it too and opens on the grouping pairing reads.
- `episode-info.ts`: what the user said about a playlist's episodes beyond the subtitle record, keyed by playlist chapter so that regrouping keeps it: `EpisodeInfo` is `{ chapterNames, titles, savedAt }` (with optional `extras`, `groups`, `checked` and `secondChoices`, the second disc picked for an episode on several by its first chapter, `{ discKey, playlistId }`; `keptFields` copies the optional ones for a save that keeps them), chapter number to name and an episode's first chapter number to its `EpisodeTitle` (`title`, an `EncodeTitle` of `@seikou/nas`: an AniList entry, a TMDB season, a TMDB film or an own title; `episode`; `name`, the episode's own name; and optionally `showName`). A file an earlier version wrote (`anilist: { chapter: { anilistId, episode, title } }`) is read as AniList titles and saved in the new form on its next save. `EpisodeInfoStore(dataDir)` reads (null when none) and saves (atomically, stamping `savedAt`) `<data>/chapters/<disc key>/<playlist>.json`; a damaged file reads as `EpisodeInfoError('info-unreadable')`. `parseEpisodeInfo` validates (keys whole numbers from 1 without leading zeros, names trimmed to 1 to 100 characters without control characters, AniList ids and episodes whole numbers from 1, titles null or at most 300 characters, at most 999 entries a map) and throws `EpisodeInfoError('bad-info')`. `chapterName(info, n)` is chapter n's name or null for the encoder's own; `migrateRecordChapters(info, record, episodeSpec, chapters)` moves an older record's per-episode chapter names onto playlist chapters (names already there win; `Chapter <n>` and empty names count as none), null when nothing moves; `hasChapterNames(record)` says whether a record names any chapter. `CHAPTER_NAMES` are the names the Episodes page offers. `aniListIdOf(title)` is an episode title's AniList id, or null.

## Files

- `episodes.ts`: the spec parser and the planner.
- `audio-streams.ts`: which audio streams an episode keeps.
- `timing.ts`: the rounding rules. Change them here only; the muxer and the scripts rely on them.
- `episode-info.ts`: chapter names and episode titles per disc and playlist (the one module here that touches the disk).
- Tests: `encoder/tests/plan/`.

## Documentation

- [Encoding tools design (spec)](../../docs/superpowers/specs/2026-11-06-encoding-tools-design.md)
- [M1 pipeline prototype (plan)](../../docs/superpowers/plans/2026-11-06-m1-pipeline-prototype.md)
- [Library by show design (spec)](../../docs/superpowers/specs/2026-11-10-library-by-show-design.md)
- [VapourSynth documentation](https://www.vapoursynth.com/doc/)
- [BestSource](https://github.com/vapoursynth/bestsource)
