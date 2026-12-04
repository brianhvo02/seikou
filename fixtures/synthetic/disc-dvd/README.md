# disc-dvd

A synthetic DVD-Video disc (made-up content), built by `scripts/make-dvd-disc.ts` with ffmpeg, spumux and dvdauthor 0.7.2.
Rebuild it with `npx tsx scripts/make-dvd-disc.ts fixtures/synthetic/disc-dvd` (part of `npm run fixture:synthetic`); the script
replaces only `VIDEO_TS/` and keeps this file. Only `VIDEO_TS/` (IFO, BUP, VOB; about 4 MB) is generated.

Common: NTSC, 720x480, 16:9, MPEG-2 interlaced (top field first, 29.97 fps). The picture is ffmpeg's `testsrc2` pattern with a running
timestamp that changes every frame; title 1's second half carries on from the first (4.00 s to 8.00 s).

Files: `VIDEO_TS.IFO/.BUP/.VOB` (VMG and its menu), `VTS_01_*` (title 1), `VTS_02_*` (title 2). There are two titlesets because the
audio attributes differ.

## Navigation and commands

- First-play PGC: `jump vmgm menu 1;`
- VMG menu (title-entry PGC, in `VIDEO_TS.VOB`): a 2 s colour-bars still, held with `pause="inf"`. One subpicture stream with two
  buttons (highlight blue, select red):
  - `b1`, x 160-559, y 140-209: `jump title 1;`
  - `b2`, x 160-559, y 260-329: `jump title 2;`
- Title 1 post command: `call vmgm menu 1;`
- Title 2 post command: `call vmgm menu 1;`

## Title 1 (titleset 1)

- Duration about 7.97 s (PGC playback time 00:00:07:29 at 29.97 fps).
- 3 programs (chapters) starting at 0 s, about 3 s and about 6 s (program map: cells 1, 2 and 4).
- 4 cells: dvdauthor cuts a cell at every chapter and every `<vob>` file. Cell 1 is 0 to about 3 s (sectors 0-440), cell 2 about 3 to
  4 s (441-676), cell 3 4 to about 6 s (677-983), cell 4 about 6 to 8 s (984-1379).
- The 4 s boundary (cells 2 and 3) is where the two source program streams meet: the picture clock and the tones carry on, but the MPEG
  system timestamps restart there (ffprobe reads PTS jumping back to about 0.5 s), so a demuxer must treat it as a discontinuity.
- Audio 0: AC-3 stereo, 48 kHz, 96 kb/s, language `en`, a 440 Hz tone. Audio 1: LPCM stereo, 48 kHz, 16-bit, language `en`, a 1 kHz tone.
- Subpicture stream 0 (`en`): two timed subtitles drawn as white boxes (no text): 1-3 s (a 320x40 box at x 200, y 380) and 5-7 s (a
  400x40 box at x 160, y 380 above a 200x30 box at x 160, y 330). Each unit's display area is its boxes' bounding rectangle, colour index 1 opaque white (CLUT entry 0, Y 235) and the rest
  transparent; both units' PTS is 1 s into their own VOB's timestamps.

## Title 2 (titleset 2)

- About 2.97 s, 1 program (one chapter), 1 cell.
- Audio 0: LPCM stereo, 48 kHz, 16-bit, language `en`, a 1 kHz tone. Audio 1: MPEG-1 Layer II (MP2) stereo, 48 kHz, 128 kb/s, language `en`, a 660 Hz tone. No subpictures.
