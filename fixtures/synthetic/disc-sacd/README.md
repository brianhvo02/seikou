# disc-sacd

A synthetic Super Audio CD image of made-up content, built by `scripts/make-sacd-disc.ts` with the DSD modulator in
`tests/helpers/dsd-modulator.ts` and the builders in `tests/helpers/sacd-builders.ts`. Rebuild it with
`npx tsx scripts/make-sacd-disc.ts fixtures/synthetic` (part of `npm run fixture:synthetic`), which rewrites this folder,
this file included; add `--check` to have ffmpeg decode both areas as well.

Album `Starfall Wanderer` (master text offsets 16 and 32), character set code 1, no catalogue number. Two areas of the same
261 frames (1/75 s each), so they line up:

| Frames | What | Stereo (plain DSD, frame format 2) | 5.1 (DST, frame format 0) |
|---|---|---|---|
| 0 to 15 | lead-in, no track | silence | silence |
| 16 to 105 | `Lantern Road I` | 440 Hz at -12 dB in both channels | a tone a channel at -12 dB: L 220, R 330, C 440, LFE 55, Ls 660, Rs 880 Hz |
| 106 to 195 | `Lantern Road II` | 1760 Hz at -24 dB | the same tones, their phase running on |
| 196 to 200 | pause, no track | silence | silence |
| 201 to 260 | `Lantern Road III` | silence | silence |

Tones start and stop with 5 ms fades (track 1 and 2 of the stereo area each fade on their own). Levels are against
full scale, a DSD stream of all ones. Silence is the byte 0x69 repeated (as many ones as zeros), the idle pattern
FFmpeg's DSD decoders start from; nothing measured on a disc says what a real disc's silence is.

The 5.1 area's frames are DST frames in DST's not-coded form: a zero byte, then the six channels' DSD bytes
interleaved (L, R, C, LFE, Ls, Rs), 28,225 bytes a frame, in sound packets that run across sectors. Its table holds
an access list of five entries (one every 60 frames). The stereo area's frames are plain DSD, 9,408 bytes, three to
every fourteen sectors, behind a padding packet in each sector.

`--check` found that ffmpeg (9.0.2) reads all 261 not-coded DST frames without an error but decodes them wrongly:
its not-coded path copies the frame's bytes as they are, then converts them as if spread four bytes apart, as its
DST-coded path leaves them. The same DSD bytes wrapped as plain DSD decode to the tones above, so the frames are as
written; a player must not hand not-coded frames to that decoder as they are.

- Sectors 510 to 519: the master table, the master text (511; 512 to 518 hold only their signature) and `SACD_Man`;
  520 to 529 and 530 to 539 repeat them. Every other sector before 544 is zero.
- Stereo area: table at 544 (8 sectors), sound 552 to 1769, the table's copy at 1770.
  Track starts at sectors 626, 1046, 1490.
- 5.1 area: table at 1778 (10 sectors, the access list `SACD_ACC` at +5 and the track texts' index at +7),
  sound 1788 to 5391, the table's copy at 5392. Track starts at sectors
  2008, 3251, 4562; access list (frames 0, 60, 120, 180, 240) 1788, 2616, 3444, 4272, 5101.
- 5402 sectors in all (11063296 bytes).

Modelled on the images measured for `packages/sacd/FORMAT.md`. Our own: the lead-in is 16 frames (real discs have two
seconds), a DST area that is never DST-coded, the 5.1 area's tables of 10 sectors (A's are 40), no `SACD_IGL` codes,
the area tables' unread fields left zero, and nothing after the 5.1 area's table copy.
