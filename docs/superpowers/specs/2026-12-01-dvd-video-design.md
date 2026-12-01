# DVD-Video

Status: design, 2026-12-01. The owner asked for DVD support at parity with Blu-ray and left the design and the build
to Claude overnight, so every decision below is Claude's call, made from the owner's library and the earlier scope.

## Why

The owner's NAS holds 218 DVDs (survey, 2026-11-30, read-only):
- About 105 discs are two Japanese R2 DVD TV series; another 10 are a third series.
- About 95 are bonus DVDs inside Blu-ray box folders, next to the Blu-ray discs.
- 74 are VIDEO_TS folders and 141 are ISOs (ISO9660/UDF bridge).
- Video is always MPEG-2 at 720 wide. NTSC on 274 of 275 title sets; one disc is PAL.
- Audio is LPCM (182 streams) or AC-3 (100). There is no DTS, no MPEG audio, no MPEG-1, no multi-angle.
- 211 of 215 discs have menus. Only 21 have subpictures.
- Titles per disc: mostly 1–3, with a few of 10 or more (up to 181 short titles).

Seikou plays none of them today. The goal is the same experience as a Blu-ray: open a disc (local folder, ISO or the
NAS), get its menu, pick episodes, play with audio, subtitles, seeking, chapters and resume, and see the discs in the
NAS library.

## Goals

1. A DVD folder (`VIDEO_TS`) or a DVD ISO opens in the player, locally and from the NAS.
2. Its titles play: MPEG-2 through the WASM decoder with deinterlacing, LPCM and AC-3 audio (DTS through the existing
   framer if present), audio and subtitle track choice, seeking, chapters and places (resume).
3. Subpictures (DVD subtitles) show, including forced ones.
4. The disc's menus work: the DVD virtual machine runs the disc's navigation commands, menus show with their button
   highlights, and keys, mouse and touch drive them, as with HDMV menus.
5. The NAS lists DVDs, plays them and files them in the title library, a bonus DVD inside a Blu-ray set's folder as
   that title's extras.

## Non-goals

- CSS decryption: only decrypted rips play (the same rule as AACS for Blu-ray).
- Quality levels for DVD: MPEG-2 decodes in every supported browser, so the NAS offers DVD at Original only.
- The encoder: encoding DVD sources is later work.
- Multi-angle beyond the first angle, karaoke modes, parental-level enforcement beyond the register's default.
- MPEG audio (MP2): none in the library; the audio WASM is not rebuilt.

## Anti-goals

- Nothing about Blu-ray playback changes. Every existing test, E2E and trace comparison passes unchanged.
- No code ported from libdvdread or libdvdnav (GPL-2.0-or-later), which would make Seikou's packages GPL.

## Licensing

- Seikou's packages are LGPL-3.0-or-later. libdvdread and libdvdnav are GPL; nothing is ported from them.
- Format knowledge comes from public documentation of the DVD-Video structures (IFO tables, PCI/DSI, the VM command
  set), written as original code (`LGPL-3.0-or-later`).
- Where FFmpeg (LGPL-2.1-or-later) already decodes something DVD-specific (DVD LPCM's sample grouping, the
  subpicture RLE), a port is allowed: such files keep `LGPL-2.1-or-later`, name FFmpeg in their header and are listed
  in the package NOTICE, as the existing FFmpeg-derived files are.
- libdvdnav may be used later as a comparison oracle in a Docker harness (like `tools/vm-trace`), never as source.

## Approaches

1. **Present a DVD as a Blu-ray-shaped disc model (chosen).** A new package parses the IFOs and turns each title (a
   PGC's programs and cells) into a synthetic playlist with play items (cells), chapter marks (PTTs) and a stream
   table. The engine's timeline, seeking, chapters, track menus, places and title picker then work unchanged. Only
   the container differs: a new pipeline reads MPEG-PS packs through the VOBU address map and feeds the existing
   decoders through `PipelineSinks`, as the Encodes library's MKV pipeline already does. The DVD VM drives the player
   through the same narrow port the HDMV navigator uses.
2. **A separate DVD player beside `Player`.** Rejected: duplicates the clock, decode, render, places and UI work.
3. **Server-side remux of DVDs into M2TS.** Rejected: local folders and ISOs wouldn't play, and it doubles storage or
   CPU on the NAS.

## Design

### 1. Package `@seikou/dvd` (`packages/dvd`)

Pure TypeScript, no DOM, like `@seikou/bdmv`:
- `ifo/`: VMG (`VIDEO_TS.IFO`) and VTS (`VTS_nn_0.IFO`) parsers: title search pointers (TT_SRPT), PTT search
  pointers, PGC information (programs, cells with playback time, still time, first/last VOBU sectors, cell commands,
  pre/post commands, the 16-entry CLUT, audio and subpicture stream control), menu PGC units by language, time maps,
  VOBU address maps, video, audio and subpicture attributes. Reading a `.BUP` when an `.IFO` fails.
- `ps/`: an MPEG-PS reader over 2048-byte packs across `VTS_nn_1..9.VOB` (and `VIDEO_TS.VOB`/`VTS_nn_0.VOB` for menus),
  splitting video (0xE0), private stream 1 substreams (AC-3 0x80–0x87, DTS 0x88–0x8F, LPCM 0xA0–0xA7, subpicture
  0x20–0x3F), and NAV packs (PCI and DSI parsed).
- `spu/`: the subpicture decoder (RLE, display control commands) producing overlay operations.
- `vm/`: the DVD virtual machine: GPRM/SPRM, the command set (link, jump, goto, set, compare, call/resume), pre/post
  and cell commands, button commands, resume information.
- `model.ts`: titles and menu PGCs as synthetic playlists for the engine, and `PlaylistSummary` for the picker.

### 2. Engine

- `DiscModel` gains `format: 'bdmv' | 'dvd'` and, for DVD, the parsed IFO set.
- `openDisc` dispatches on the root marker (`VIDEO_TS/VIDEO_TS.IFO` versus `BDMV/INDEX.BDMV`); `normalizeDiscPaths`
  and the ISO entry accept `VIDEO_TS`.
- `playPlaylist` gets a per-format seam: preparing a playlist and creating its pipeline. Blu-ray keeps its path.
- `DvdPipeline implements SessionPipeline`: seeks by time map and VOBU address map, rebases PTS per cell into playlist
  time, delivers video, the chosen audio substream, the chosen subpicture stream and NAV packs.
- DVD LPCM decoding (`decode/dvd-lpcm.ts`, from FFmpeg's `pcm_dvd`) behind a synthetic coding type; AC-3 and DTS reuse
  the existing framers.
- MPEG-2 uses `video.wasm` and the deinterlacer through the synthetic stream table's coding type and format; the
  display aspect comes from the stream.
- Subpictures: a DVD subpicture control draws into an overlay plane like PG; the compositor fits an overlay plane to
  the video's display rectangle, and the palette conversion takes BT.601 for DVD.
- Menus: a `DvdNavigator` owns the VM and drives the player through the navigator port (an interface extracted from
  the HDMV `Navigator`), shows menu PGCs, applies button highlights from PCI, takes keys, mouse and touch, and handles
  stills and resumes. A disc whose VM fails falls back to the title picker, as BD-J does.
- Places: a DVD place stores register mode `dvd` with the VM's registers, and resumes a title at its time.

### 3. App

- A dropped or picked folder with `VIDEO_TS`, or a DVD ISO, opens like a Blu-ray. Messages that say BDMV also allow
  VIDEO_TS.
- The title picker lists DVD titles (duration, chapters).

### 4. NAS

- The library scan finds `VIDEO_TS` folders and DVD ISOs; disc ids and settling use the IFO files; manifests inline
  the IFO and BUP files; `RemoteSource` reads the VOBs.
- Evidence reads the IFOs (title durations, chapter counts) and the folder names; the matcher treats a DVD like a
  Blu-ray, and a DVD inside a Blu-ray set's folder files as that title's extras when no match is better.
- The NAS offers DVDs at Original only (no quality levels).

### 5. Tests and fixtures

- `fixtures/synthetic/disc-dvd*`: tiny DVDs built by a script with ffmpeg (MPEG-2, AC-3 and LPCM elementary streams,
  the `dvd` muxer) and `dvdauthor`/`spumux` (IFOs, menus with buttons and commands, subpictures), committed like the
  other synthetic discs.
- Unit tests per parser; IFO samples from the owner's library stay in the git-ignored `fixtures/local/dvd-ifo` for
  local-only tests.
- E2E: a DVD title plays in sync, seeks, changes audio and subtitles; a DVD menu shows and a button starts a title.

## Order of work

1. IFO parsing and the synthetic model; detection; the title picker.
2. The PS pipeline, audio and video: a title plays, seeks, has chapters and places.
3. Subpictures.
4. The VM and menus.
5. NAS library and matching.
6. Docs.

## What's left to the builder

The exact module split inside `@seikou/dvd`, the synthetic coding type values, the fixture script's details, and how
much of the VM's rarer commands to cover first (the ones dvdauthor emits and the owner's discs use come first).
