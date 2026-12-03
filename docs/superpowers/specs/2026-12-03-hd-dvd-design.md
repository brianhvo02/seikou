# HD DVD, first stage: play the titles

Seikou opens an HD DVD (a folder or image with `HVDVD_TS` and `ADV_OBJ`) and plays its titles with Seikou's own
title, chapter, audio and subtitle controls. The disc's interactive menus (HDi: XML layouts and JavaScript in the
`.aca` archives) are a second stage with its own design.

## Why

The owner has HD DVDs and wants them in the same player and library as Blu-rays and DVDs. The film itself is within
reach: an HD DVD's video and audio are codecs Seikou already decodes, and its playlist is a readable XML file. The
menus are a separate, much larger piece (a scripting runtime), and a disc is worth playing before they exist, as a
DVD already is when its menus can't run.

## What two real discs showed (2026-12-03)

Read from the owner's two discs (never named in the repo; aliases `HDDVD_DISC_A`, `HDDVD_DISC_B`):

- `ADV_OBJ/VPLST000.XPL`: the playlist, XML in the namespace `http://www.dvdforum.org/2005/HDDVDVideo/Playlist`.
  It has a `MediaAttributeList` (video codecs VC-1, AVC, MPEG-2; audio DD+; subpicture `8bitRLC`), a `TitleSet`
  (`timeBase="60fps"`, `tickBase="24fps"`) and `Title`s. A title has a duration, a display name, `onEnd`, one or
  more `PrimaryAudioVideoClip`s on the title's timeline (`titleTimeBegin`/`titleTimeEnd`, `src` naming a `.MAP`
  file, `seamless`), each listing its video, audio and subtitle tracks with stream numbers and descriptions; a
  `ChapterList` with names and times; a `TrackNavigationList` with language codes; and `ApplicationSegment`s naming
  the menu applications. One disc has a `FirstPlayTitle`. Times are `HH:MM:SS:FF` in the time base.
- `HVDVD_TS/<NAME>.EVO`: the streams, an MPEG program stream in 2048-byte packs like a DVD's VOB. In the feature:
  VC-1 video in extended stream id `0xFD` (sub-id `0x55`), Dolby Digital Plus in private stream 1 with sub-ids
  `0xC0`, `0xC1`. Each unit (EVOBU) starts with a navigation pack (a system header, then a private stream 2 packet).
- `HVDVD_TS/<NAME>.MAP`: the time map (`HDDVD_TMAP00`), naming its `.VTI` and holding one 4-byte entry per EVOBU
  from offset `0x1A0`. The low 10 bits of an entry's second 16-bit word are the unit's size in packs: checked
  against the first 14 units of a feature file, every size matched. The first word's upper 11 bits follow the size
  of the unit's first picture. The remaining bits (a `24` in the upper 6 bits of the second word on every entry but
  the first) are not yet understood.
- `HVDVD_TS/HVA00001.VTI` (`ADVANCED-VTS`): title set information; not needed for what follows.
- `ADV_OBJ/*.aca` (`HDDVDACA`): archives of `.js`, `.xmf`, `.xmu` and `.png` files, the menus.

Both discs are "advanced content". A "standard content" HD DVD (DVD-style navigation in `.IFO`-like files) has not
been seen.

## Goals

- A folder or image with `HVDVD_TS` opens, locally and from the NAS, and lists its titles with the playlist's names
  and durations.
- A title plays from start to end across its clips, with seeking, chapters (with their names), audio and subtitle
  track choice (with the playlist's descriptions and languages), and resume.
- The video, audio and subtitle formats on the two discs play: VC-1, AVC and MPEG-2 video; Dolby Digital Plus
  audio; `8bitRLC` subtitles. Other audio formats the specification allows (TrueHD, DTS, DTS-HD, LPCM) play where
  their stream ids can be confirmed from a disc or a public source, and are otherwise listed as not playable.
- The NAS library lists an HD DVD as a disc, files it under a title like any other, and serves it.
- A notice says the disc's own menus are not run and the titles are listed instead.

## Not goals (this stage)

- The menus and anything else in HDi: applications, scripts, bookmarks made by a menu, network content,
  persistent storage.
- Secondary video and audio (`SecondaryAudioVideoClip`, substitute audio), angles.
- Standard content discs: opened only far enough to say they are not supported.
- Quality levels, fansub search, and the encoder for HD DVD.
- Decryption (AACS). As everywhere, Seikou plays decrypted copies.

## Must not

- Break or slow DVD and Blu-ray opening: detection is one directory check.
- Put a real title, name or chapter name from the owner's discs into the repo.
- Copy code from a GPL source. Nothing from libdvdread or libdvdnav; FFmpeg's LGPL code may be derived from, with
  the header and NOTICE entry the licence rules require.

## Approaches

1. **Titles first, menus later (chosen).** Read the playlist, time maps and streams; drive playback with
   Seikou's own controls. Reuses the DVD work (program stream reader, title picker, pipeline shape). The disc's
   menus, extras reached only through them, and anything a script decides (seamless branching chosen by a menu)
   are missing until stage two.
2. **Menus first.** Build the HDi runtime, then playback under it. Faithful from day one, but nothing plays until a
   large, unknown piece is done, and it cannot be designed well before the two discs' applications are studied.
3. **Remux to another container on the NAS.** No player work, but it throws away the playlist, chapters' names,
   seamless joins and any path to menus, and the server never writes the library.

The owner agreed to the split on 2026-12-03 ("play the film without the disc's menus" first).

## Design

**A new package, `@seikou/hddvd`** (LGPL-3.0-or-later, no React, no `src/`), beside `@seikou/dvd`:

- `playlist.ts`: `parsePlaylist(xml: string): HdDvdPlaylist`. Titles, clips, tracks, chapters, track navigation,
  first-play title, media attributes; times converted to microseconds from `timeBase`. Unknown elements are kept
  out of the model and never fail the parse; a playlist with no title fails with a `DiscError`. It needs an XML
  parser that runs in a worker: a small one of our own for this well-formed subset (no DOM in workers, no new
  dependency).
- `tmap.ts`: `parseTimeMap(bytes): TimeMap`, the EVOBU sizes in order and so each unit's byte offset. Until the
  other bits are understood, a unit's time is found by reading its navigation pack; the pipeline seeks by
  estimating the unit from the title time and correcting from the packs it reads (as the DVD reader does from NAV
  packs).
- `evo.ts`: the pack reader. It extends the DVD package's program stream reading (shared code moves to where both
  can import it without `dvd` importing `hddvd`) with the extended stream id and the HD DVD sub-ids, and returns
  the same elementary stream packets the DVD pipeline hands to decoders.
- `subpicture.ts`: the `8bitRLC` decoder, derived from FFmpeg's `dvdsubdec.c` HD DVD path (LGPL-2.1-or-later,
  recorded in the package's NOTICE), giving the same bitmap type the DVD subpicture decoder gives.
- `detect.ts`: advanced or standard content, and the newest `VPLST*.XPL` (the highest number is the one a player
  uses).

**Engine.** `open-disc.ts` opens a source with `HVDVD_TS` as `format: 'hddvd'`. There is no navigator: as with a
DVD whose menus can't run, the player itself shows the title picker, and raises the new notice `hddvd-menu` at
open. Resume by title and the stream choices must work in that state (for a DVD they depend on its navigator
today). `playback/hddvd-pipeline.ts` implements `SessionPipeline`: a title's clips in order on one
timeline (through `nav/timeline.ts`'s rules for joins), reading EVOBUs through the time map, feeding the existing
video decoders (WebCodecs for AVC, the WASM decoder for VC-1 and MPEG-2), the existing audio framers and
decoders, and a subpicture control like `dvd-spu-control.ts`. Chapters, track names and languages come from the
playlist. The first title offered is the longest one (the picker lists all).

**App.** The disc opens like a DVD: the title list, the same control bar, the notice in
`docs/troubleshooting.md`. Places (resume) are a title number and a time.

**NAS.** `server/src/library.ts` recognises `HVDVD_TS` as a disc root; its evidence for matching is the folder
name and the playlist's title durations (`titles/evidence.ts`). The disc API serves its files as it does a DVD's;
ISO images go through `iso.ts` (UDF 2.5, which the reader already handles for Blu-ray). No quality levels: the
level list shows Original only.

**Tests.**

- Unit: the playlist parser on a made-up playlist covering every element read; the time map on bytes built by a
  test builder; the pack reader on built packs; the subpicture decoder on built bitmaps; the navigator and the
  pipeline with fakes, as the DVD ones are tested.
- A synthetic disc, `fixtures/synthetic/disc-hddvd`, written by `scripts/make-hddvd-disc.ts` with our own muxer
  (AVC and MPEG-2 video, AC-3 audio in EVO packs with navigation packs, a time map, a playlist with two titles,
  two clips joined seamlessly, chapters, two audio tracks, a subtitle). There is no VC-1 encoder to hand, so VC-1
  is covered by the decoder's own tests and the local discs.
- E2E `tests/e2e/hddvd.spec.ts` on that disc: opens, lists titles, plays in sync across the join, seeks, switches
  audio, shows a subtitle.
- `LOCAL_DISCS=1`: the owner's two discs open, the feature plays, seeks land within a unit, both audio tracks and
  both subtitle tracks decode.

**Documentation.** Help pages (getting started, playing discs, troubleshooting), `CHANGELOG.md`, `CLAUDE.md`,
the package's README and examples, known issues (menus not run; what the time map's unknown bits cost), and the
roadmap row for stage two.

## What the code needs that this reads past (from a builder's read of the repo, 2026-12-03)

This is a milestone the size of DVD-Video's, not a small addition. The parts that are larger than the sections
above suggest:

- **The disc model is Blu-ray shaped.** `DiscModel.format` is `'bdmv' | 'dvd'` and titles are synthetic `Mpls`
  playlists; `player.ts` branches on `'dvd'` in about a dozen places. HD DVD titles, clips and tracks map onto
  synthetic playlists the way `dvdPlaylists` does, with a side table on the model for what `Mpls` cannot carry
  (track descriptions, chapter names: the `name` fields on `Chapter`, `AudioTrack` and `PgTrack` exist but only
  encodes fill them today).
- **The pack reader shares less than "extends" says.** `PsReader` is built on VOB sector runs, DVD's stream ids
  and DVD's navigation packets. What is truly shared is pack, PES header and timestamp parsing; the extended
  stream id, the HD DVD private-stream headers, subpictures larger than 64 KiB and the navigation pack are new.
- **AVC from a program stream needs an access-unit splitter.** The WebCodecs decoder takes whole access units
  starting at a parameter set; the program stream reader yields slabs between timestamps. VC-1 and MPEG-2 go to
  the WASM decoder, which parses for itself.
- **Subtitles need their own bitmap type and control.** DVD's is four colours into a 16-entry table on a 720-wide
  plane; `8bitRLC` has a palette in the unit and an HD plane.
- **The NAS change is spread wide:** the manifest's folder allow-list, inlined files and probe clip
  (`server/src/manifest.ts`), the scan and stored entries (`library.ts`), the ISO probe (`iso.ts`), the wire type
  and fingerprint (`packages/nas`), the evidence type and the matcher, which treats every disc that is not a DVD
  as a Blu-ray (`packages/titles`), and the encoder's library, which must not offer an HD DVD for encoding.
- **Opening locally** touches the folder and image pickers and the buffer and library models in `src/ui`, which
  know only `BDMV` and `VIDEO_TS`.
- **The synthetic disc needs tools that don't exist:** a program stream muxer, an `8bitRLC` encoder, and writers
  for the navigation pack and the time map. Tests of structures we wrote ourselves prove only that reader and
  writer agree; the owner's discs are what validate the reader, so the local-disc tests carry real weight here,
  and the fixture's bytes for each structure are modelled on the real discs' bytes.
- **A twelfth package** brings its public API list, examples, NOTICE, licence check and developer-site model.

## Left to the builder

- The stream ids of the audio formats not on the two discs, and of subtitles and MPEG-2/AVC video in EVO, from
  the discs' other titles and public sources (FFmpeg's `mpeg.c`); anything unconfirmed is listed as not playable
  instead of guessed.
- The time map's remaining bits, if a look at more files explains them; reading times from navigation packs is
  enough without them.
- Where the code shared by the DVD and HD DVD pack readers lives.
- How a `.MAP` names its `.EVO` (the same base name on both discs), the navigation pack's layout (the first video
  timestamp of a unit is the fallback), whether `60fps` is exact or 60/1.001, the playlist's text encoding, how a
  standard content disc is recognised (no `VPLST*.XPL`), an encrypted-stream check, and places as a title and a
  time under the existing `'none'` mode.
- Whether the UDF reader opens an HD DVD image: untested, since both discs are folders.

## Calls made here, for the owner to check

- The longest title is the one offered first; nothing plays by itself that the disc's first-play title would
  (logos, warnings).
- HD DVD on the NAS at Original quality only.
- Standard content discs get a "not supported" message, not an attempt.
- Stage two (the menus) gets its own design after this ships and both discs' applications have been read.
- A NAS with this change lists HD DVDs only to a client that says it can open them (`wire-compat`), so the stable
  site, on an older build, doesn't try one as a Blu-ray.
