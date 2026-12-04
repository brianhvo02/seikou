# disc-hddvd

A synthetic HD DVD with advanced content and no menus (made-up content), built by `scripts/make-hddvd-disc.ts` with ffmpeg and
the program stream muxer in `tests/helpers/ps-muxer.ts`. Rebuild it with
`npx tsx scripts/make-hddvd-disc.ts fixtures/synthetic/disc-hddvd` (part of `npm run fixture:synthetic`), which rewrites the
whole folder, this file included.

The picture is ffmpeg's `testsrc2` at 640x360 and 29.97 fps, a key picture every 15 frames, no B pictures. Every clip's first
time stamp is 45045 (90 kHz).

## Titles (`ADV_OBJ/VPLST000.XPL`)

- Title 1, "Starfall Wanderer", 8.008 s (`00:00:08:00`): `FEATURE_1` then `FEATURE_2`, 120 frames each, the second
  `seamless` (its time stamps carry on from the first's, and the picture's clock and the tones run on). AVC in stream 0xE2 with
  access unit delimiters. Audio 1 (`en`, "Stereo") is AC-3 stereo in sub-stream 0xC0, audio 2 (`ja`, "Surround") AC-3 5.1 in
  0xC1. Subtitle 1 (`en`, "Captions", sub-stream 0x20) has two captions, white boxes with a black edge at y 300 to 323: 200
  pixels wide from 1 s to 3 s, 120 wide from 5 s to 7 s. Chapters "Departure" at 0 s, "The Long Dark" at 2.5025 s and
  "Landfall" at 6.006 s.
- Title 2, "Lantern Road", 3.003 s: `EXTRA`, 90 frames of MPEG-2 in stream 0xE0 with AC-3 stereo in 0xC0.

## What follows real discs and what is our own

Modelled on the discs measured for `packages/hddvd/FORMAT.md`: the playlist's elements and attributes, the time base, the
time map (header fields at 0x00, 0x72, 0x180 to 0x187, and the entries), the 2048-byte packs, the navigation pack's three
packets with their sizes and the fields FORMAT.md lists, the stream ids and sub-stream ids, the audio and subtitle payload
headers, and the subtitle unit's layout.

Our own minimum: everything else. The time map's bytes 0x0C to 0x47 and every navigation pack byte FORMAT.md doesn't list
are zero; a unit holds its pictures, then its audio, then its subtitles, not interleaved by time; the pack clock is not
paced to a multiplex rate; there is no `.VTI`, no `ADV_OBJ` application and no 0xBF/0x80 packets; the aperture is the
picture's size, not 1920x1080; the audio is Dolby Digital under the playlist's `DD+` name.
