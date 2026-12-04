# Super Audio CD images, with a visualizer

Seikou opens a Super Audio CD image (an `.iso` as rippers write it), lists the album's tracks under the disc's own
titles, and plays them with the DSD sound converted to PCM, locally and from the NAS. It is the first format with no
picture, so a visualizer drawn from the music fills the screen: **Beam** by default, **Score** as the other choice.

## Why

The owner has three SACD images (two releases, one of them a two-disc set) and wants them in the same player and
library as every other disc. Nothing in Seikou opens them today, and the NAS scan does not see them, so they are in
neither the title library nor the Music shelf. The owner asked for the visualizer because an album otherwise plays
to an empty screen: "some visual that responds to the volume and/or pitch of the music playing".

## What three real images showed (2026-12-04)

Read from the owner's images on the NAS, read-only (never named in the repo; aliases `SACD_IMAGE_A`, a single disc,
and `SACD_IMAGE_B1`/`SACD_IMAGE_B2`, the two discs of one release). Every number below is a measurement.

- An image is a whole number of 2048-byte sectors and is not a UDF volume the BDMV reader opens. Sector 510 starts
  with `SACDMTOC` (the master table), with copies at 520 and 530; sectors 511 to 518 start with `SACDText`, 519 with
  `SACD_Man`.
- The master table holds, as big-endian numbers: at byte 64 the first sector of the stereo area's table, at 68 its
  second copy, at 72 and 76 the same for the multichannel area (zero when there is none), at 84 and 86 the two
  tables' lengths in sectors. It also holds a 16-byte catalogue number as text (present on A, blank on B1 and B2), a
  date, and a language and character set code (`en`, 1).
- An area table starts with `TWOCHTOC` or `MULCHTOC`. Byte 21 is the frame format: **0 on A (DST, in both areas), 2
  on B1 and B2 (plain DSD)**. Byte 20 is 4 on all (2.8224 MHz). Byte 32 is the channel count (2, and 6 on A's
  multichannel area), bytes 64 to 66 the area's playing time as minutes, seconds and frames, byte 69 the track
  count (the same in both of A's areas), bytes 72 and 76 the first and last sound sectors.
- The sectors after the area table carry their own signatures: `SACDTRL1` (one big-endian sector number per track),
  `SACDTRL2` (one start time per track as minutes, seconds, frames and a fourth byte), `SACD_IGL` (a 12-character
  code per track; never read by the player), `SACDTTxt` (a table of offsets to each track's text), and on the DST
  disc only `SACD_ACC` (an access list, 32 sectors long).
- **A sound sector** starts with one byte: three bits of packet count, three of frame count, one unused, one that
  is set when the area is DST. Then two bytes per packet (one bit: a frame starts here; three bits of kind, 2 for
  sound and 3 for padding; eleven bits of length), then one entry per frame start: a time as minutes, seconds and
  frames, plus a fourth byte on a DST disc. The packets' bytes follow.
- **Plain DSD** (B1): every sector is 24 bytes of padding and 2016 of sound; a frame is 9408 bytes (two channels of
  4704, byte-interleaved, most significant bit first), 75 frames a second, so three frames fill fourteen sectors
  and a time is a byte offset.
- **DST** (A): frames vary from 14 to 3836 bytes in stereo and 40 to 9287 in 5.1, and run across sectors.
- **Decoding works and is fast enough** (a throwaway probe on about a minute from each kind of area, every frame
  decoded): FFmpeg's `dst` and `dsd_msbf` decoders compiled to WebAssembly ran at 481× real time for plain DSD
  stereo, 18× for DST stereo and 7.7× for DST 5.1, on the owner's Mac, one thread. The two decoders add about
  0.3 MB to `audio.wasm` (0.84 MB today). The NAS's own ffmpeg managed only 2.65× on DST 5.1.

## Goals

- An SACD `.iso` opens as a disc of format `sacd`: picked with **Open disc image**, dropped on the page, or from the
  NAS.
- The album plays as one piece, its tracks as chapters named by the disc: the chapter list is the track list, next
  and previous chapter are next and previous track, and one track runs into the next with no gap (movements of a
  symphony often do).
- Plain DSD and DST both play, in stereo and in 5.1. Seeking, pause, resume at a saved place and the night mode
  work as for any disc.
- Where a disc has a stereo and a multichannel area, the viewer chooses between them in the audio menu.
- While it plays, the visualizer draws the music: Beam by default, Score or none by a setting that is remembered.
- The NAS lists these images beside the others, files them on the Music shelf, serves them at Original, and hides
  them from a site too old to open them.

## Non-goals (this stage)

- Sending DSD to a DAC untouched (DoP, native DSD output). The browser's audio output is PCM.
- DSD files that are not disc images (`.dsf`, `.dff`), and a disc in a drive.
- The disc's other text (performers, composers, genre), its index points inside a track, and the manufacturer
  sector. Track and album titles are read; the rest is left unread.
- The CD layer of a hybrid disc (it is not in these images).
- Quality levels, buffer-first, the encoder, fansubs.
- A visualizer for anything else (a Blu-ray playlist with no picture keeps its `no-picture` notice). It is built so
  that another audio-only source could use it later, and no more.
- Picture in Picture and the video's own fullscreen: they present the `<video>` element, and an SACD has none.

## Anti-goals

- No code from sacd-ripper, libsacdread, the foobar2000 SACD plugins or any other GPL source. The format is read
  from this document's measurements and public descriptions; check a source's licence before reading it closely.
  The FFmpeg decoders stay inside `audio.wasm` under LGPL-2.1-or-later, as that module already is.
- No real album, artist, track title, catalogue number or recording code in the repo, in a log line or in a test's
  output. The disc's text is shown to the viewer and goes nowhere else.
- The player never guesses at a table it has not been measured against: a field this document doesn't establish is
  left unread and `FORMAT.md` says so.
- The visualizer never runs ahead of or behind the sound: it is drawn for the audio clock's time, not for the time
  the samples were decoded.

## Approaches

Where DSD becomes PCM, measured before choosing (table of the probe's speeds in the section above):

1. **FFmpeg's decoders in the existing audio WASM module** (chosen by the owner after the probe). One audio path
   for both kinds of disc, and it is the only option that plays all three images everywhere with headroom.
2. **Seikou's own DSD filter in TypeScript, FFmpeg only for DST.** Fast enough for plain DSD (72 to 85×), but the
   DST disc needs FFmpeg anyway: two audio paths for no gain.
3. **Convert on the NAS and send PCM.** A local image would not play at all, DST 5.1 has little headroom there
   (2.65× on a busy NAS, competing with quality-level encodes), and nothing else in Seikou works that way.

The format side has one sensible shape, the one HD DVD and Video CD took: a new package written from measurements,
a pipeline in the engine, and the NAS listing the format only to clients that announce it.

For the look, the owner compared three live mockups (Surface, Score, Beam) and chose **Score and Beam, Beam the
default**.

## Design

### Measure first

The build starts by measuring, because this document establishes only part of the layout and nothing may be
guessed. `scripts/sacd-probe.ts` (the counterpart of `hddvd-probe.ts` and `vcd-probe.ts`) reads an image, where it
lies on the NAS over ssh or from a local path, and prints structure and numbers only, with every run of text
masked. With it the builder establishes, on all three images, and records in `FORMAT.md` before writing the
reader for each: the catalogue number's place in the master table; the `SACDTRL1` and `SACDTRL2` entries (what is
known: on A the first entries of `SACDTRL1` are sector numbers inside the area's sound range and those of
`SACDTRL2` times in the form mm:ss:ff, the first 00:02:00, so whether a sector number counts from the image or the area, and where track lengths are, is to be settled against
the area's sound range); the text layout inside `SACDText` and `SACDTTxt` (known: `SACDTTxt` begins with one
two-byte offset per track, the first 0x1000); the fourth byte of a DST frame's entry (8 on A's stereo area, 0x16 on
its 5.1 area); and the `SACD_ACC` list. Reading the owner's images this way is allowed: read-only, at low
priority, nothing copied into the repo, as the measurements above were made.

### The format: `packages/sacd/` (`@seikou/sacd`)

A new package on the pattern of `@seikou/vcd`: README, NOTICE, `FORMAT.md`, `public-api.txt`, examples, the devsite
model. Original code, LGPL-3.0-or-later.

- `image.ts`: `isSacdImage(source)` (the `SACDMTOC` signature at sector 510, and a size that is a multiple of
  2048), and sector reads over a `ByteSource`.
- `master.ts`: the master table: where the area tables are and how long, the catalogue number, the language and
  character set code. `text.ts`: the album title from the `SACDText` sectors.
- `area.ts`: an area table: frame format, sampling rate code, channel count, playing time, track count, the sound
  sectors' range; the track list (`SACDTRL1` start sectors, `SACDTRL2` start times); the track titles (`SACDTTxt`).
  Text in a character set the package has not been measured on is not decoded: the track is "Track 3".
- `sound.ts`: the sound sector reader: packets, frame starts and their times, yielding whole frames (plain DSD or
  DST) with the time each carries.
- `model.ts`: `openSacd(source)` and `sacdPlaylists(disc)`.

Refused with their own messages: an image whose sound sectors don't parse (an image that was never decrypted looks
like this), a sampling rate code other than 4, and a frame format this document has not measured (code 3, plain DSD
in another packing) unless the packet reader reads it cleanly, in which case it plays and `FORMAT.md` records it as
untried.

### The model: the album is one playlist

`sacdPlaylists` gives **one synthetic playlist for the album, with the tracks as its chapters** (marks named by the
disc's track titles) and one play item. The areas are its audio streams: "Stereo" and "5.1 surround". This is what
makes play gapless (the pipeline reads straight through a track boundary), makes the chapter controls into track
controls, and lets a place be saved and resumed as a single time.

When the two areas don't line up (a different track count, or a track starting more than a second apart), they are
two playlists, "Stereo" and "5.1 surround", each with its own chapters; the title list then shows both.

The playlist's stream table carries a new audio coding for DSD; nothing else in the stream table is new.

### The engine

- **How an image arrives.** As for a Video CD, the page decides: `src/ui/iso-input.ts` reads the signature before
  it tries the UDF reader on an `.iso`, and passes an SACD as one entry, the whole image. From the NAS the entries
  are the manifest's made-up table paths and the image for range reads. `disc/open-disc.ts` opens either as
  `format: 'sacd'`. The engine imports `@seikou/sacd` by module path.
- **A session with no video.** `Player` refuses a playlist with no video stream today (`no-video`), and its
  read-ahead and end-of-playlist logic assume a video stream is at least present. The session gains an audio-only
  mode, taken only for a playlist whose stream table has no video: the audio clock runs it, the playlist ends when
  the sound does, and the compositor draws the visualizer where the picture would be. No stub video stream is put
  in the table. This touches the core session, so every existing format's tests must stay green unchanged.
- **Trick play.** Fast forward, fast reverse, slow motion and frame step are hidden for an SACD in this stage;
  seeking and the chapter (track) controls remain.
- `playback/sacd-pipeline.ts` implements `SessionPipeline`: it reads the selected area's sound sectors and hands
  frames to the audio decoder with their times. There is no video; the session's clock is the audio clock, as for
  any playlist.
- **Seeking.** Plain DSD: the time gives the sector and byte directly. DST: the sector is estimated from the
  track list and the area's length, the frame times in the sectors there are read, and the estimate is corrected,
  a few steps at most. The `SACD_ACC` access list is used once its layout has been measured and recorded; until
  then the corrected estimate is the whole method.
- **Switching area** in the audio menu re-reads at the same album time in the other area, as a secondary-audio
  change does.
- **Sound.** `audio.wasm` gains FFmpeg's `dst` and `dsd_msbf` decoders (rebuilt with `npm run wasm:build:audio`).
  Both give float PCM at 352.8 kHz. The shim's `audio_open` cannot be told a channel count or rate today, and these
  two decoders need both set before they open (the probe set 2 or 6 channels and 352,800 Hz): the shim gains that,
  under its existing licence header.
- **Down to the output's rate.** `Resampler` refuses any input at or above 96 kHz and `WasmFrameDecoder` accepts
  only its own set of rates, so a decimating stage from 352.8 kHz comes first (to 88.2 kHz, a ratio of four), and
  the existing resampler takes it from there. DSD carries strong noise above the audible band, and what matters is
  how much of it the decimation folds back into it. The test: on a fixture stream of a 1 kHz tone, the output's
  tone level is within 0.1 dB of the input's and the noise from 20 Hz to 20 kHz is within 1 dB of what a reference
  decimation computed in the test (a long windowed-sinc filter in double precision) leaves; and on a stream of
  digital silence the output stays below −100 dB full scale.
- **Channel order.** Nothing measured declares the order of the six channels. The probe assumed front left, front
  right, centre, low frequency, surround left, surround right, the order public descriptions of the format give,
  and the levels it decoded looked plausible, which proves nothing about order. It is built that way and **gated on
  the owner listening to `SACD_IMAGE_A`'s 5.1 area** (a channel check screen is not built; ordinary music with a
  clear centre and surrounds is enough). Until that listen, known issues says the order is untried. Whether the
  low-frequency channel needs a gain is settled by the same listen.
- **Which area starts.** The multichannel area when the output has more than two channels, else stereo; the saved
  place's choice wins on a resume. The constrained memory profile (phones) starts in stereo and offers 5.1 only
  if a measurement on the owner's iPhone shows DST 5.1 decodes with headroom; until that is measured it offers
  stereo only on a DST disc, as lossless audio offers cores there.
- Chapters, resume, the audio menu, night mode and the title list need nothing new beyond the above.

### The visualizer

Drawn in the engine worker by the `Compositor` (a 2D canvas already), so it does not depend on React, for a session
of format `sacd`.

- **Analysis** (`visualizer/analysis.ts`, pure and unit-tested): from the PCM on its way to the ring, mixed to one
  channel, a spectrum is taken about sixty times a second and folded into pitch bands from C2 to C7, a fixed
  number per octave, with the overall level beside it. Each result is stamped with the ring position it describes
  and kept for a few seconds; the picture for a frame is the result at the audio clock's position, so what is drawn
  is what is heard. A seek, a pause and an area switch clear or hold it as they do the sound.
- **Beam** (default): one horizontal line of light that is all there is in silence. Each pitch band lifts a
  filament out of the line at its place, bass at the left and treble at the right, as tall as the band is strong;
  the line thickens and the glow behind it grows with the level.
- **Score**: pitch on the vertical axis and time on the horizontal. What sounds now is written at a bright line
  near the right edge and drifts left, twelve seconds across, so a melody draws its shape; faint horizontal lines
  mark the octaves, and the line glows with the level.
- **On real sound.** The first mockups were drawn from a note list. A second pair analysed about a minute from
  each of two of the owner's discs, as the real thing must. Score holds up: an orchestra reads as stacked streaks
  (each note with its overtones above it), softer than the mockup's single lines but a melody's shape is plain.
  Beam needed its response reshaped (a power curve on each band's strength) before quiet passages lifted more
  than a few short filaments. Both are to be tuned on real music, the owner's images through the local test, not
  on the fixture's tones alone.
- Both use Seikou's colours only: the night background, `--laser` blue shading toward cyan-white with pitch, `--ice`
  for the line. The mockups the owner chose from are the reference for proportions and motion; they are kept
  outside the repo and their drawing code is rewritten, not copied in.
- **The setting.** "Visualizer: Beam, Score, Off" in the player's settings, a device setting in `localStorage`
  (`bluray-web:visualizer`) like the other picture settings, applied at once. Off leaves the caption on the night
  background. When the system asks for reduced motion the default is Off; choosing Beam or Score still works.
- **The caption.** The album title and the current track's title, bottom left, drawn by the page over the canvas
  (so the text is selectable and tagged for its language), always visible while an SACD plays.
- **Load.** The drawing steps down (fewer filaments, a lower canvas resolution) when frames run late, in the way
  the deinterlacer steps down, and the constrained profile starts a step down.

### The app

- **Open disc image** and drag and drop take an SACD `.iso`. The local disc key is the image's name and size under
  its own marker, as the Video CD key is its files'.
- The landing text, the picker's messages, the "not a disc" errors and the help pages name the format where they
  name the others; `docs/playing-discs.md` gains a short section on SACDs and the visualizer setting.

### The NAS

- The scan looks at an `.iso` that is not a UDF disc for the SACD signature, and lists a match as a disc of format
  `sacd`. An image that is not one is remembered by path, size and time so it is not opened again.
- `@seikou/sacd` runs on the server to read the tables. The manifest inlines the master table, the text sectors and
  the area tables with their track lists under made-up paths, and lists the image for range reads; the client
  builds the album from the inline bytes and reads sound by range. Levels answer Original only, and buffer-first is
  off, as for a Video CD.
- **The Music shelf.** A disc is filed as music today only when its path reads as a CD-with-Blu-ray release or it
  sits under a folder named `Music` (`musicRelease` in `packages/titles/src/match.ts`); one of the owner's three
  images does, two don't. Format `sacd` by itself makes a disc a music release: `DiscEvidence` carries the format
  and `musicRelease` takes it. The release is then looked up as any other, by the folder's name and by catalogue
  numbers: the master table's, where it has one, goes through `catalogueNumbers()` like a folder's. The disc's
  album and track titles are not sent to outside services.
- `sacd` joins the announced formats (`packages/nas/src/disc-formats.ts`, `server/src/hidden-formats.ts`): a client
  that does not announce it is never told the disc exists.

### Tests and fixtures

- `fixtures/synthetic/disc-sacd`: a small image written by `scripts/make-sacd-disc.ts` with Seikou's own table and
  sector writers in `tests/helpers/`: two areas (stereo and 5.1), three short tracks with made-up titles, tones
  whose pitch and loudness the tests know. The DSD is made by a sigma-delta modulator in `tests/helpers/` (FFmpeg
  has no DSD encoder).
- **DST.** No free DST encoder exists. The fixture's DST area is written by a helper that wraps frames in DST's
  own "not compressed" form, which exercises the sector reader, variable frame sizes and seeking by estimate, but
  not the decoder's decompression. That part is covered by `tests/local/sacd.test.ts` on `SACD_IMAGE_A` (read over
  ssh where it lies, printing only numbers, skipped without access), and FFmpeg's decoder is upstream's. If the
  helper's frames turn out not to be accepted by FFmpeg's decoder, the fixture's second area is plain DSD and the
  DST paths are tested on the real image only; known issues then says so.
- Unit tests beside each module; `tests/e2e/sacd.spec.ts` (the album opens, plays on the audio clock, crosses a
  track boundary without a gap in the ring, seeks, switches area, resumes, and the visualizer's pixels follow a
  known tone: a filament at the tone's place in Beam, a streak at its height in Score, nothing drawn in silence);
  one NAS case each for listing, the Music shelf and hiding.
- `packages/sacd/FORMAT.md` records each structure, how it is known and what is unproven.

### Documents

`CLAUDE.md` (the feature table, the package list, the commands), `docs/roadmap.md`, `docs/known-issues.md`,
`CHANGELOG.md` under Unreleased, the help pages, and `packages/engine/wasm/audio/NOTICE` for the two decoders.

## This design's calls

The owner chose the conversion (FFmpeg in WASM) and the visualizer (Beam and Score, Beam the default), and asked
for the disc's names to be shown. The rest are this design's calls, to check while reading:

- The album is one playlist with tracks as chapters (for gapless play), not a title per track as a Video CD has.
- The two areas are audio streams of that playlist when they line up, and two playlists when they don't.
- The area that starts follows the output's channel count; phones start in stereo.
- The visualizer is drawn in the worker's compositor from the PCM going to the ring, timed on the audio clock.
- The player's session gains an audio-only mode (no stub video stream); trick play is hidden for an SACD.
- An SACD is a music release by its format alone, wherever its folder is.
- The 5.1 channel order is the publicly described one, and ships only after the owner's listen confirms it.
- With reduced motion asked for, the visualizer defaults to Off.
- The caption (album and track title) is always visible, bottom left.
- The disc's catalogue number is used as evidence for the Music shelf; its titles are shown and never sent out.
- Only album and track titles are read from the disc's text in this stage.

## What is not proven

- **Phones.** Every speed here is the owner's Mac. DST 5.1 at 7.7× there may be too slow on a phone.
- **How it sounds.** The probe checked levels, not a listen. The resampler's filter from 352.8 kHz and whether the
  LFE channel needs a gain are open until heard.
- **Seeking in DST and the access list.** The probe read from the start of each area; the `SACD_ACC` layout is
  not measured yet.
- **Text.** Only one character set code (1) was seen. The byte layouts inside `SACDText` and `SACDTTxt` are
  measured only as far as their offset tables.
- **Other discs.** No disc with plain DSD in 5.1, with the other DSD packing (frame format 3), with areas that
  don't line up, or still encrypted has been read.
- **Evidence.** Whether the catalogue number in the master table matches what MusicBrainz or Discogs list for the
  release is untried; two of three images have none.

## Left to the builder

File and function names inside the package, the band count and window sizes of the analysis, the exact drawing
constants of Beam and Score (within the mockups' look), how the step-down under load is staged, the fixture's
tones, test names, and the wording of notices and help pages (plain, like the Video CD ones).

## As built

Where the build departed from the design above (2026-12-04):

- **The sampling rate code's place.** An early draft put it at byte 16 of an area table; the measurements put it at
  byte 20 (4 on every image), as the section above now says. Each area carries it and the player refuses any other code.
- **The album starts at the first track.** Playlist time 0 is the first track's start, not the area's first frame:
  on the real discs the area begins about two seconds earlier (a lead-in), and the album ends at the last track's end.
- **Pauses inside the album.** The design said the tracks are contiguous. On one real disc a few seconds of pause
  lie between some tracks and belong to no track. They play as part of the album, and a chapter is at each track's start.
- **The plain DSD reader aligns itself.** A plain DSD frame can start in the middle of a sector's sound, so at its
  first flagged start the reader drops the bytes before the frame's start itself; seeking only has to find the
  sector that holds the frame.
- **The access list is used for DST seeks.** The design left `SACD_ACC` unused until measured. It was measured (one
  entry per 60 frames, 34 of 34 agreed), so a DST seek goes through it, and falls back to estimating and refining
  without one.
- **The fixture's size.** The synthetic image is 261 frames per area (a 16-frame lead-in and tracks of 90, 90 and 60
  frames, so the album lasts 3.27 s) in 11,063,296 bytes, to stay about the size of the largest existing fixture.
- **Not-coded DST frames go to the DSD decoder.** FFmpeg 9.0.2's `dst` decoder decodes a frame stored not coded to
  wrong sound, so Seikou sends those frames' bytes to the plain DSD decoder. The synthetic 5.1 area relies on this.
- **The analysis runs while the visualizer is Off.** The design said nothing is analysed when Off; the analysis
  (about 8 ms for each second of sound) keeps running so switching back shows the music at once. Only the drawing stops.
- **The phone rule's wording.** The constrained profile leaves out a multichannel DST area only when the same
  playlist also offers stereo; an album whose only area is DST 5.1 offers and plays it, since an empty offer would
  play nothing.
- **Release folders for image files.** A Super Audio CD image's release is its parent folder, walking up past `Disc N`
  and `CD N` folders so a set in `Disc 1` and `Disc 2` is one release; two or more images lying loose in a folder that
  does not read as a release are each their own release, named by the file. Music releases of Blu-ray and DVD images
  take the same walk-up.
  Loose images all named only for their place in a set (`CD1.iso`, `Disc 2.iso`) stay one release under their folder.
- **The matching rules moved to version 9.** The release-folder rules change what is filed where, so
  `MATCH_RULES_VERSION` went to 9 (6 when this was written; other rule changes took 7 and 8 first): the first scan after the NAS is updated matches
  every disc again. A music title's id is a hash of its group, so a release whose grouping changed gets a new id and
  an old link to it stops resolving; owner choices are keyed by disc and kept, and where two discs with different
  owner-given release names merge, the first disc's name is used.
- **Chapters and length follow the area that plays.** Two areas are one album when their track starts agree within
  75 frames, which leaves them up to a second apart. The playlist's marks are the first area's and its length the
  longer area's; while the other area plays the engine sends that area's own track starts as the chapters and its own
  end as the length, so a chapter change coincides with the sound's track start and no area is cut short.
