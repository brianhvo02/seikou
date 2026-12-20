# Tracks from another release of the same episode — Design

Date: 2026-12-19. Status: design, not built.

## 1. Intent

A season is often on the NAS twice: the Japanese Blu-rays, with the best picture and no English, and the US Blu-rays,
with the English dub and English subtitles. Today the owner joins the two by hand, or with the encoder's remux
(`encoder/docs/superpowers/specs/2026-12-08-remux-second-disc-design.md`), which writes a new file per episode.

This makes the join live. While an episode plays from one release, the Audio and Subtitles menus also offer the
other release's tracks, read from that release's disc on the NAS and kept on the picture to the frame. Usually that is
the US dub and subtitles over the Japanese picture; nothing in it is tied to that direction.

The two releases are the same footage. The US one may add studio logos at either end, carries English credits over
the opening and ending, has a lower bitrate, and is cut into discs differently (six Japanese discs can be two US
ones), so the pairing is per episode, never per disc.

## 2. Goals, non-goals, anti-goals

Goals:

- For every season the NAS holds in two or more editions, each edition has its own episode list, and an episode of
  one is paired with the episode of the same number in another.
- The NAS finds where the paired episode's picture lines up with this one's, only when a viewer asks for it in the
  player (owner's decision, 2026-12-19: nothing is lined up automatically), and says so.
- The player offers the paired episode's audio and PGS streams that add a language this episode lacks, named by
  their release (`[USBD] English Dub`, `[USBD] Full Subtitles`, `[USBD] Signs & Songs`), and plays them in step.
- A pick is remembered with the place and carried to the next episode, as a disc's own tracks are.
- It works on every route a NAS disc plays over (HTTP, WebRTC) without doubling the bytes a viewer pulls.

Non-goals:

- The other release's video, its menus, or tracks in a language this release already has.
- Encoded (AV1) episodes: their tracks are fixed when they are encoded.
- Local discs and disc-server discs: there is no catalogue to pair them by.
- A pair whose pictures differ mid-episode (a scene cut, a recap trimmed): refused, with where they differ.
- A third release at once: one other release is offered per episode, the first that adds a language.
- Choosing the dub automatically from the person's audio language. It is picked by hand, then remembered.

Anti-goals (a failure even if it runs):

- A dub that drifts, or starts on the wrong frame.
- A track offered before its line-up is known to hold.
- A viewer's connection carrying the other disc's whole video to get its audio.
- The library mounts written to, or real titles in the repo.

## 3. Approaches

**How the two episodes are lined up** (decided by the owner, 2026-12-19): by picture, on the NAS, and only when a
viewer asks in the player. There is no nightly pass and nothing starts when an episode opens.

- A. Match the pictures (chosen). Exact, and already proven by the remux. Costs a decode of both episodes' video.
- B. Match the sound, with the fansub line-up's decoder. Seconds per pair, but fails where the US mix differs.

**How the other disc's streams reach the player:**

- A. The NAS filters them (chosen). A new read on a disc's clip answers only the packets of the asked PIDs, so the
  player pulls the dub's own bitrate (1 to 5 Mbit/s) beside the main disc's.
- B. The player reads the other disc's clip whole and drops the video. No server work, but the viewer pulls two
  Blu-ray bitrates (60 to 80 Mbit/s together), which no remote connection carries.

**Where the borrowed streams join the engine:**

- A. A second reader beside the main one (chosen), as audio on a sub-path already is (`openSubAudio`): the pipeline
  hands the borrowed audio and PG on ahead of each main read, on playlist time. The decoders, the audio ring and the
  PG renderer are the disc's own.
- B. Decode the dub on the NAS and send PCM. Simple for the player, but it puts an ffmpeg per viewer on the NAS and
  loses lossless audio.

## 4. Design

Four parts, each usable when the ones before it are built.

### 4.1 Episodes of every edition, and pairs

`Catalogue.seasonEdition(titleId, seasonId, key)` already builds an edition's discs and episodes on request; a season
detail lists only the shown edition's. A pair is made on the NAS:

- For a season with two or more editions, each edition's episode list comes from `seasonEdition`. An edition whose
  episodes can't be told (null) pairs with nothing.
- Episode N of the playing edition is paired with episode N of another edition when that edition's discs give an
  audio or subtitle language the playing disc's don't (`DiscEvidence.languages`). With several such editions, the
  preferred one first, then by key.
- A pair names both sides fully: disc id, playlist, and for a part of a play-all its start and end.
- "Preferred" is the catalogue's preferred edition (the owner's choice), never a person's pick, so a pair is the
  same for everyone. A line-up is keyed by its two sides, so a changed preference loses no work.
- Two guards before any decode (builder's call, 2026-12-19): the two editions must list the same number of
  episodes for the season, and the two episodes' lengths must be within five minutes of each other (room for logos
  and a next-episode preview). A pair that fails either is `refused` as `no-match` without a job.
- There is no screen to edit or veto a pair in these stages. A wrong pair is refused by the matcher; the owner's
  count (4.4) shows it.

A pair is an identity, not yet an offer: the offer needs the line-up (4.2) and the streams (4.3).

### 4.2 The line-up, on the NAS

The matcher is the encoder's, unchanged: 64 by 36 greyscale fingerprints with brightness evened out, a coarse search
on the scene-change signal, a check in windows of about a minute, the first and last two minutes excused, and its
refusals (`frame-rate`, `no-match`, `differs`, `too-long`). `encoder/src/second/lineup.ts` and `normaliseFingerprint`
are pure TypeScript; they move to a package both applications import (a new `@seikou/lineup`, with the encoder
importing them from there), so there is one matcher.

What differs is how frames are read. The NAS has no VapourSynth: it fingerprints with ffmpeg, spawned as the levels'
and the fansubs' ffmpeg are (`FFMPEG_PATH`, nice 10), decoding the episode's stretch of its clips and writing
`scale=64:36:flags=bilinear,format=gray` as raw video, 2,304 bytes a frame. A folder disc's clip is read by path, an
ISO's piped in, both through `LevelDiscSource.clip`. Both sides of a pair are fingerprinted by the same ffmpeg, so the
scaler's details cancel; the encoder's cached line-ups are not reused.

- **When.** Only when asked from the player (4.4): for one episode's pair, or for every pair of the season. Asked
  jobs run one at a time in a queue of their own, the playing episode's first, without waiting for the night or
  for the NAS to be idle; a level encoding for someone else is not interrupted, the job runs beside it.
- **Kept.** `<data>/lineups/<key>.json`, the key a hash of both sides' disc stamps, playlists, stretches and the
  matcher's version, so a changed disc is lined up again. A refusal is kept too, with its code and time.
- **Fingerprints kept** per side under `<data>/lineups/fingerprints/`, bounded in bytes (oldest dropped), since one
  episode may be paired more than once.
- **Speed is not known.** Software decode of 1080p on the NAS's processor has not been measured; the plan's first
  task measures it, with and without QSV decoding, and the choice between them is made from that figure.

- **Thresholds.** The matcher's thresholds become parameters with today's values as defaults. Stage 1 checks them
  on a real season against the offsets the remux found for the same pairs; they change only if that check fails.

The answer is one number, as the remux's: the other episode's frame that shows this episode's frame 0, at a shared
frame rate. As a time: `other = this + offset`, on each side's own episode time.

### 4.3 Reading the other disc's streams

A new route beside a disc's range reads: the packets of chosen PIDs from a span of a clip.

- `GET discs/<id>/streams/<clip>?pids=<hex,…>&from=<spn>&to=<spn>` answers the source packets (192 bytes each) of
  those PIDs between two source packet numbers, in order, with nothing else. Any paired device may ask, as for a
  range read. At most eight PIDs; a PID the clip's program doesn't list is refused.
- The player already has what it needs to ask: the other disc's manifest carries its playlist and clip information
  inline, so the EP map gives the packet number for a time.
- The filter is the fansubs' (`demuxAudioPid`'s packet walk) made to pass packets through, not their payloads.
- Over WebRTC the read goes through the same disc transport as a range read.

In the engine, `PlaybackPipeline` gains a borrowed read: a second reader on a second `ByteSource`, the other disc's,
whose reads are this route's. It is opened for the selected borrowed audio and PG streams from the time
`this + offset` maps to on the other playlist, and paced as the sub-path audio reader is: before a main read's units
are handed on, the borrowed units are handed on up to that read's time plus half a second. A unit's playlist time is
its own episode time less the offset. Outside the stretch both episodes share (before the other's start, past its
end) the audio is silence and no subtitle shows.

Only the pictures are lined up; each disc's audio and subtitles keep their own time stamps against their own
picture, as in the remux, so no correction per stream is needed and the result is exact below a frame. The dub plays
through the excused two minutes at each end (the credits differ in text, not in timing), as the remux keeps them.

The second source is not a `ByteSource`: it is a reader of source packets by clip and packet span, feeding the
demuxer's packet parser. It asks in spans of a few seconds found from the other clip's EP map, ahead of the main
read; a seek drops what it holds and asks again from the EP entry at or before the new time.

The borrowed pick lives in the `Player`, keyed by the playlist and stretch it was made on. It survives a seek and a
video span's reopening of the same playlist, and whatever menu or program starts that playlist again; another
playlist drops it unless that playlist has an offer naming the same streams (the next episode's).

- **Audio** goes to the audio sink with its coding type, so the disc's decoders play it; switching to or from a
  borrowed track restarts at the current time, as any audio switch does.
- **PG** goes to the PG decoder as a stream of its own. A seek starts the read early enough to pass an epoch start,
  as the remux's `shiftPgsTrack` drops what comes before one.
- **Lists.** The `tracks` and `subtitles` events carry the borrowed streams after the disc's own, each with its
  name and a mark that it is borrowed. PSR1 and PSR2 are the disc's and are left alone: a borrowed pick is the
  player's, over the disc's, as a text subtitle file is. It is offered only while a paired episode's playlist
  plays, and dropped when the playlist changes.
- **Quality levels.** A level's audio is encoded on the NAS from the main clip; the borrowed audio replaces it in
  the player and is read at Original, which costs only its own bitrate.
- **Failure.** A borrowed read that fails mid-play falls back to the disc's own track with a notice, never to a
  stopped picture.

### 4.4 The offer, in the app

- `GET discs/<id>/other-release?playlist=<id>` answers what the playing playlist can borrow: for each episode on
  it, its stretch, the other side (disc key, playlist, stretch), the release labels, the streams worth offering with
  their names, and the line-up's state: `none` (never asked), `pending` (asked, running or queued), `ready` with
  the offset, or `refused` with its code. Reading it starts nothing.
- `POST discs/<id>/other-release/line-up {playlist, number, season?}` asks for that episode's pair, and with
  `season: true` for every pair of its season after it. Any paired person may ask.
- **Streams offered** are read from the other playlist's own stream table (in its manifest), not from the disc's
  evidence: every audio and PGS stream there in a language this playlist's table lacks. A second audio stream in
  the same language (a commentary) is offered too, numbered (`[USBD] English 2`).
- **Names** follow the remux: `[<label>] English Dub` for English audio, `[<label>] Full Subtitles` and
  `[<label>] Signs & Songs` for English PGS (the signs stream told as the remux tells it), `[<label>] <Language>`
  otherwise. A label is the edition's country and medium (`USBD`, `JPBD`), from the edition's facts.
- **Menus.** The Audio menu and the Subtitles menu each gain a group under the disc's own, headed by the release's
  label. Until a pair is lined up the group lists its tracks greyed, with one question: "Line these up with the
  picture?", answered **This episode** or **The whole season** (or left alone). While it runs the group says so,
  with the playing episode's progress; when it is ready the tracks can be picked, and the one the viewer first
  tapped is picked for them. A refusal says why once and offers nothing.
- **Remembered.** A borrowed pick is saved with the place (by language and name, as tracks carried to a next
  episode are) and picked again on resume and by Up next when the next episode has the same offer.
- **Owners** see, on the edition's screen, how many of a season's pairs are lined up, running and refused.

## 5. Stages

Each stage ends in something that can be checked on the real library.

1. **Pairs and line-ups on the NAS.** 4.1 and 4.2, the `other-release` routes (the answer and the ask), the
   question in the player's menus with the tracks still greyed when ready, and the owner's count. Checked by lining a real season up and comparing a few offsets with the remux's.
2. **Borrowed audio.** The streams route, the second source, the pipeline's borrowed read for audio, the Audio
   menu. Checked by ear and by the A/V sync telemetry.
3. **Borrowed PG.** The same read carrying PG, the Subtitles menu.
4. **Remembered.** Places, resume and Up next.

## 6. Left to the builder

- The measured choice between software and QSV decoding for fingerprints, and how many frames a second that gives.
- The shape of the engine's second source (a `PlayerDeps`-style injectable, so unit tests use fakes).
- How a part of a play-all on either side maps through its playlist's play items.
- The fixture: a second synthetic disc of the same picture with a logo added in front and an English audio stream,
  so the whole path runs in CI with made-up names.
- Wire compatibility: an older NAS has neither route; the app then offers nothing.
