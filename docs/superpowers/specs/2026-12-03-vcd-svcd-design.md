# Video CD and Super Video CD, first stage: play the tracks

Seikou opens a Video CD or a Super Video CD from a disc image (a cue sheet with its `.bin` files) or from a folder
copied off a mounted disc, lists its tracks, and plays the one picked with Seikou's own chapter, audio and subtitle
controls, locally and from the NAS. The disc's own menus (playback control: selection lists, stills, jumps) are a
second stage with its own design.

## Why

The owner has a Video CD and wants both formats in the same player and library as Blu-rays, DVDs and HD DVDs. A
film on these discs plays straight through, so it is worth playing before the menus exist, as an HD DVD is. Most of
what is needed is already here: MPEG-1 and MPEG-2 video decode through the WASM decoder (MPEG-1 is wired but has no test stream yet: this
work adds one), and MPEG-2 pack parsing can be shared with DVD (the MPEG-1 system stream needs its own parser). What is missing is the sound (MPEG Layer II, which no Seikou decoder plays yet: the same
gap as the DVD "MP2 tracks don't play" known issue), a reader for CD images, and the two formats' small tables.

## What one real disc showed (2026-12-03)

Read from the owner's disc (never named in the repo; alias `VCD_DISC_A`, a film on two discs, each its own image):

- The image is a cue sheet and one `.bin` per track, every track `MODE2/2352` (raw sectors: 12 bytes of sync, a
  4-byte header, an 8-byte subheader, the data). Disc 1 has four tracks, disc 2 two. Tracks after the first have a
  two-second pregap (`INDEX 00` at 0, `INDEX 01` at 00:02:00) held in the file.
- Track 1 is an ISO 9660 volume (system `CD-RTOS CD-BRIDGE`, sectors of form 1, 2048 data bytes at offset 24). It
  holds `VCD/INFO.VCD` (at sector 150; `VIDEO_CD`, version 1, profile 1: Video CD 1.1; volume 1 of 2; no playback
  control: its list sizes are zero), `VCD/ENTRIES.VCD` (at 151; `ENTRYVCD`, ten entries of track and
  minute:second:frame in BCD: one each for tracks 2 and 3, eight in track 4, the film's chapters), `MPEGAV/AVSEQnn.DAT`
  (directory entries pointing at the sectors of tracks 2 to 4), and a `CDI` folder (a CD-i player application,
  never run here). There is no `PSD.VCD` or `LOT.VCD`.
- An MPEG track is form 2 sectors, 2324 data bytes each, one MPEG-1 pack per sector (`00 00 01 BA`, the system
  stream's 12-byte pack header) at a fixed 1,411,200 bit/s. The subheader's submode says what the sector holds
  (video `0x62`, audio `0x64`, empty `0x60`); after the pregap come 30 empty sectors, then packs. Video is stream
  `0xE0` (MPEG-1, 352×240, frame rate code 1: 23.976, 1,150,000 bit/s), audio stream `0xC0` (Layer II, 44.1 kHz,
  224 kbit/s, stereo).
- **Time is the sector count.** Over 1,819 sectors the pack clock advances exactly 1/75 s per sector, so a time in
  a track is a sector number and a seek needs no index.

No Super Video CD has been read. What this design says about one comes from public descriptions of the format and
has to be checked against a real disc before the SVCD half is called done (see "What is not proven").

## Goals

- A cue sheet with its `.bin` files, or a folder with `MPEGAV` (VCD) or `MPEG2` (SVCD) copied from a mounted disc,
  opens as a disc of format `vcd` or `svcd`.
- Its MPEG tracks are listed as titles ("Track 2", …; these discs carry no names) in the disc's order, each with
  its length; the chapters are the disc's entry points. When a track ends the next one plays, as on a player,
  so a film or a music disc split over tracks runs through.
- A title plays with picture and sound in sync, seeks, pauses, resumes at a saved place, and switches between its
  audio streams (a VCD 2.0 or SVCD may carry two).
- A Super Video CD's interlaced video is deinterlaced, and its subtitles (up to four bitmap streams) can be shown.
- Both formats' pictures are shown at 4:3 (or 16:9 where an SVCD says so), not at their stored widths.
- The NAS lists these discs beside the others, files them under titles by folder name, serves them at Original, and
  hides them from a site too old to open them.
- MPEG Layer II sound plays everywhere it appears: this also turns on a DVD's MP2 tracks.

## Non-goals (this stage)

- Playback control (`PSD.VCD`/`LOT.VCD`, `PSD.SVD`): selection lists, play lists with waits and repeats, jumps. A
  disc that has it opens to the title list with one notice, as an HD DVD does.
- Segment play items (`SEGMENT/ITEMnnnn.DAT`: stills and short clips the menus use), high-resolution stills.
- The CD-i application, karaoke information files, CD audio tracks on the same disc.
- The multichannel extension of MPEG audio on an SVCD (its stereo base plays).
- Other image formats (`.nrg`, `.mdf`, `.ccd`/`.img`), zip archives, and reading a disc in a drive.
- Quality levels on the NAS, the encoder, fansubs.
- Joining the discs of a set into one title: each disc plays by itself, filed as Disc 1, Disc 2 by the library.

## Anti-goals

- No code from VCDImager, libvcdinfo, libcdio or any GPL source. The tables are read from this document's
  measurements and public format descriptions. Anything taken from FFmpeg or another LGPL source keeps
  `LGPL-2.1-or-later` with its "Derived from" line and a NOTICE entry, as the repo's licensing rules say.
- No real title, label or catalogue number in the repo: the volume label and album id of a real disc are never
  printed by a probe or a test.
- The player never guesses at a table it has not been measured against: a field this document doesn't establish is
  left unread, and the format notes say so.

## Approaches

1. **A new package, `@seikou/vcd`, on the pattern of `@seikou/hddvd`** (chosen): the CD image reader, a small
   ISO 9660 reader, the info and entry tables, the track model as synthetic playlists, and a pipeline in the engine
   that implements `SessionPipeline`. One package covers both formats: they share the image, the file system, the
   tables' shape and the stream reader, and differ in names, codecs and the search index.
2. **Fold it into `@seikou/dvd`.** The program stream parsing is shared already (HD DVD uses it from there), but a
   CD image, ISO 9660 and these tables are nothing a DVD has, and the DVD package would grow a second format.
3. **Convert on the NAS** (remux to something the player already opens). It would leave local discs out, need the
   server to write or stream converted data, and lose the entry points; the NAS has no such path for any format.

The owner chose stage one as "play the tracks from a list" and left the how to this design.

## Design

### The image: `packages/vcd/src/cd-image.ts`, `cue.ts`

- `parseCue(text)` reads `FILE`, `TRACK nn MODE…`, `INDEX 00/01`: tracks with their file, mode (`MODE2/2352`,
  `MODE2/2336`, `MODE1/2352`, `MODE1/2048`; an `AUDIO` track is listed and never read), and the byte offset of
  index 1. A single `.bin` holding every track (offsets in one file) and one `.bin` per track are both read. A cue
  it can't read is a `DiscError` with its own message.
- `CdImage` turns that into tracks of sectors over a `ByteSource`: `readData(track, sector, count)` gives each
  sector's data bytes (2048 for form 1, 2324 for form 2, told apart by the subheader's form bit, never assumed) and
  its submode. Disc addresses (the file system's sector numbers, the entry table's minute:second:frame) are mapped
  through the cue's track starts, where a per-track file leaves the pregap of 150 sectors per earlier gap to be
  counted: the mapping is checked on the real disc by finding `INFO.VCD` at 150 and each `AVSEQ` file's first
  sector at its track's index 1.
- A copied folder has no image: `MPEGAV/AVSEQnn.DAT` or `MPEG2/AVSEQnn.MPG` are the tracks. A `.DAT` copied by a
  system that keeps raw sectors is a RIFF `CDXA` file of 2352-byte sectors and is read as one track; a plain
  `.MPG` is a program stream of 2324-byte packs with no sector headers. The tables come from the `VCD` or `SVCD`
  folder beside it; without them the tracks are still listed, with no chapters.

### The file system and tables: `iso9660.ts`, `info.ts`, `entries.ts`, `search.ts`

- `iso9660.ts`: the primary volume descriptor and directory records, enough to find a file's first sector and size
  by path. Read-only, bounds-checked, no Joliet or Rock Ridge.
- `info.ts`: `INFO.VCD` / `INFO.SVD`: the system id (`VIDEO_CD`, `SUPERVCD`, `HQ-VCD`), version and profile (which
  give "Video CD 1.1", "2.0", "Super Video CD"), the volume number and count, and whether playback control is
  present (the play sequence descriptor's size is not zero). The album id is read and never shown or logged.
- `entries.ts`: `ENTRIES.VCD` / `ENTRIES.SVD`: up to 500 entries of track number and BCD address.
- `search.ts` (SVCD): `SEARCH.DAT`, where the disc has one: a table of addresses at a fixed time interval, used for
  seeking. `TRACKS.SVD` (each track's playing time and stream kinds) is read for durations.

### The stream: `packages/vcd/src/stream.ts`

One pack per sector. The reader takes sectors' data, parses the MPEG-1 system stream's pack and packet headers
(VCD) or the MPEG-2 program stream's (SVCD; the pack parsing shared with DVD), and yields video, audio and subtitle
packets with their 90 kHz times. Empty sectors and ones whose data is not a pack are skipped. Stream ids: video
`0xE0` (and `0xE1`, `0xE2`: stills, not played), audio `0xC0`–`0xC1`, SVCD subtitles in private stream 1 with
sub-ids `0x70`–`0x73` (to be confirmed on a disc).

### The model: `packages/vcd/src/model.ts`, `open-vcd.ts`

`openVcd(source)` finds the image or folder, reads the tables, and peeks each track's first packs for its codec,
picture size, frame rate, aspect and audio streams. `vcdPlaylists(disc)` gives one synthetic playlist per MPEG
track (`T02`, `T03`, …, numbered as the disc's tracks) with one play item, the entry points inside it as marks,
and a stream table (video coding MPEG-1 or MPEG-2, audio MPEG Layer II, subtitles a new coding for SVCD's). A
track whose file is missing or cut short is listed as unplayable; the others play.

Durations and seeking:

- **VCD:** a track's length is its packs' sector span over 75; a time is a sector. A seek reads from the sector for
  the time, back to the nearest earlier video sector that starts a group of pictures (found by reading back a
  bounded stretch for a sequence header).
- **SVCD:** variable rate. The length comes from `TRACKS.SVD`, else from the last pack clock in the track. A seek
  uses `SEARCH.DAT` when present; otherwise it estimates the sector from the average rate and corrects by reading
  the pack clock there, at most a few steps.

### The engine

- `disc/open-disc.ts`: a source with a `.cue`, or with `MPEGAV`/`MPEG2` and neither `BDMV`, `VIDEO_TS` nor
  `HVDVD_TS`, opens as `format: 'vcd'` or `'svcd'`; the titles are listed (in track order) with the notice
  `vcd-menu` only when the disc has playback control. The engine imports `@seikou/vcd` by module path.
- `playback/vcd-pipeline.ts` implements `SessionPipeline` over the stream reader, as `hddvd-pipeline.ts` does:
  video goes to the WASM decoder in the chunks the disc stamps, audio to the framer, subtitles to their control.
- **Sound:** `audio.wasm` gains FFmpeg's `mp2` decoder (rebuilt with `npm run wasm:build:audio`; LGPL, as the rest
  of that module), and coding types `0x03`/`0x04` become playable. The framer cuts Layer II frames by their header.
  This turns on DVD MP2 tracks too; the known issue is resolved in the same change.
- **Picture shape:** the stream's own aspect (MPEG-1's pixel aspect code, MPEG-2's display aspect) sets the display
  size, so 352×240 and 480×480 show at 4:3.
- **Interlace:** SVCD video takes the existing deinterlacing path, told from the MPEG-2 sequence and picture
  headers, as a DVD's is.
- **SVCD subtitles:** a decoder for the format's four-colour run-length bitmaps and a control that shows them at
  their times, sharing the `SubpictureControl` interface. Written from the public description; if an LGPL source is
  used for the run-length scheme it is recorded as derived.
- Chapters, resume, the title list, track names and the menus need nothing new: tracks have no names, so the audio
  menu shows "1. MPEG audio (stereo)" and the like.

### The app

- **Open disc folder** takes a folder holding a cue sheet and its `.bin` files, or a copied disc folder. **Open
  .iso** becomes **Open disc image** and also takes a `.cue` picked together with its `.bin` files (a browser can't
  reach the `.bin` from the `.cue` alone; the message says so when they are missing). Drag and drop takes the same.
- The local disc key is the names and sizes of the cue's files (or the copied stream files), under its own marker.

### The NAS

- The scan lists a folder holding a cue sheet whose first data track carries `VCD/INFO.VCD` or `SVCD/INFO.SVD`, or
  a copied folder, as a disc of format `vcd` or `svcd`. A cue of a music CD (the library has many) is told apart by
  its track modes before any file is opened: only a cue with a `MODE2` first track is looked into.
- The manifest inlines the cue sheet and the tables and serves the `.bin` files by range, as it serves any stream
  file. Evidence is the track lengths and the folder name. Levels answer Original only.
- A client announces the formats it opens (`formats=hddvd,vcd`); the server hides `vcd` and `svcd` discs from one
  that doesn't, through the filter HD DVD uses.

### Tests and fixtures

- `fixtures/synthetic/disc-vcd` and `disc-svcd`: small images written by a fixture script from ffmpeg-encoded
  streams, with Seikou's own muxer and table writers in `tests/helpers/`, and checked by an independent reader
  (ffprobe on the tracks; VCDImager's `vcd-info`, run as an outside tool like `dvdauthor`, where installed).
  Made-up content, a few seconds per track, two audio streams and subtitles on the SVCD.
- Unit tests beside each module; `tests/e2e/vcd.spec.ts` on both fixtures (list, play in sync, seek, chapters,
  audio switch, SVCD subtitles by pixels, resume); one NAS case each for listing and for hiding.
- `tests/local/vcd.test.ts` reads `VCD_DISC_A` (and `SVCD_DISC_A` when the owner has one) where it lies, over ssh,
  printing only numbers.
- `packages/vcd/FORMAT.md` records each structure, how it is known (measured on which disc, or from which public
  description), and what is unproven.

## Decisions after the design check

These are this design's calls (the owner left the how to it), made after a fresh reader checked the draft against
the code.

- **A disc is one cue sheet.** Locally and on the NAS, each `.cue` that proves to be a Video CD is one disc; its id
  file is the cue. It is named after its folder, or after the cue when the folder holds more than one. A local pick
  holding two cue sheets answers `multiple-discs`, as two disc folders do. The info table's volume number is not
  used for numbering: the library's folder names do that, as for other discs.
- **A cue's `FILE` names are untrusted.** Only the base name is used, looked up in the cue's own folder without
  regard to case; a name that isn't there falls back to the folder's only `.bin` when there is exactly one, and
  otherwise the disc is refused with a message naming the missing file. A `.bin` or `.img` with no cue sheet is
  refused with a message saying a cue is needed (rebuilding one from a bare image is left for later).
- **On the NAS the server opens the image, the client doesn't re-read it.** The server needs the cue parser, the
  sector reader and the file system reader anyway to tell a Video CD from a game or CD-i image whose cue looks the
  same, so `@seikou/vcd` runs there (as `@seikou/hddvd` does for evidence). The manifest inlines the cue sheet and,
  under made-up paths (`VCD/INFO.VCD` and the like), the small tables the server read from the image, plus each
  track's sector span; the `.bin` files are listed for range reads. The app's NAS title list is built from those
  inline bytes alone. The files route serves exactly the files the cue names, in the cue's folder, nothing else.
- **The nightly scan reads each cue sheet once.** A cue is decoded by its byte order mark (music cue sheets are
  often UTF-16 or Shift-JIS; only the ASCII keywords matter) and looked into only when its first track is `MODE2`;
  one that turns out not to be a Video CD is remembered by path, size and time so it is not opened again. The
  walk does not go on into a cue disc's folder, and the `.bin` files must be settled as other discs' files must.
- **Buffer-first is off for these discs**, as quality levels are: a title is a byte range of a shared file, which
  the buffer's file model has no place for. A disc is 700 MB at most and plays at 1.4 Mbit/s.
- **Recent discs remembers a folder pick**, as today; a cue picked together with its `.bin` files plays and is not
  remembered (the list holds one handle per disc). The file picker takes several files; a lone `.cue` or a lone
  `.bin` gets a message saying what else to pick. Local picks on iOS are tried on a device and, if its picker won't
  give the files, recorded in known issues: the NAS route is the phone's way in.
- **Announcing formats becomes a list.** `disc-formats.ts`, the server's filter and the disc routes name `hddvd`
  alone today; they are changed to take any announced format, with `vcd` and `svcd` added.
- **`ByteSource` gains a way to list a disc's root files**, which finding a `.cue` needs; `FileSource` and
  `RemoteSource` answer nothing for the root today.
- **MPEG audio on DVD is tested on a synthetic disc**: the DVD fixture gains an MP2 track, and a track coded as
  MPEG-2 audio with an extension plays its stereo base.
- **Wording:** the landing text, the picker's messages, the "not a disc" errors and the help pages name these
  formats where they name the others.

## The owner's ruling on Super Video CD (2026-12-03)

Built now: what both formats share (the image, the MPEG-2 stream, interlaced video, sound, the track list), so a
Super Video CD opens and plays its tracks. Left until a real disc is measured: its entry table (chapters), its
search index and its subtitles. Where the sections above describe those three, they describe the later work.

## What is not proven

- Everything about Super Video CD: its tables' offsets, the search index, the subtitle streams' ids and coding.
  The SVCD half is built against the synthetic disc and marked untried in known issues until a real disc is read.
- A PAL Video CD (352×288 at 25), a VCD 2.0 with two audio streams, and a disc with playback control: one more
  download each would settle them.
- Whether every image keeps the pregap in the file as this one does (the cue's `INDEX 00`/`PREGAP` forms differ).

## Left to the builder

File and function names inside the package, the muxer's layout, how the read-back for a group of pictures is
bounded, test names, and the wording of notices and help pages (plain, like the HD DVD ones).
