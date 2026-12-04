# disc-vcd

A synthetic Video CD 1.1 image without playback control (made-up content), built by `scripts/make-vcd-disc.ts` with ffmpeg
and the system stream muxer in `tests/helpers/mpeg1-muxer.ts`. Rebuild it with
`npx tsx scripts/make-vcd-disc.ts fixtures/synthetic` (part of `npm run fixture:synthetic`), which rewrites this folder and
`disc-svcd`, this file included.

- Track 1 (160 sectors): the file system, with `VCD/INFO.VCD` (volume 1 of 1), `VCD/ENTRIES.VCD` and
  `MPEGAV/AVSEQ01.DAT`, `AVSEQ02.DAT`.
- Track 2, 4 s (300 packs): MPEG-1 352x240 at 29.97 fps (`testsrc2`, 120 pictures, B pictures), Layer II 44.1 kHz stereo
  at 224 kbit/s in stream 0xC0 (1 kHz, a 4 kHz beep at each second).
- Track 3, 6 s (450 packs): the same picture at 900 kbit/s (two audio streams leave no room for 1150), 174 pictures; audio 0xC0 as track 2's and a second stream 0xC1 at
  440 Hz. Entry points at its start and at packs 148 and 298 (1.973 s and 3.973 s), each the pack in which a picture
  with a sequence header starts.

Modelled on the discs measured for `packages/vcd/FORMAT.md`: the cue sheet, one file per track with 150 sectors of
pregap in every track after the first, 30 empty sectors before a track's first pack, the tables at sectors 150 and 151,
one pack per sector with the clock at 36,000 and 1/75 s per sector, the mux rate, the stream ids. Our own: track 1 is
160 sectors with no CD-i application, no empty sectors follow a track's last pack, the raw sectors carry no error
correction bytes, and a second audio stream has not been seen on a real disc.
