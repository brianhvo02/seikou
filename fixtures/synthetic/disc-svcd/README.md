# disc-svcd

A synthetic Super Video CD image (made-up content), built by `scripts/make-vcd-disc.ts`; see `disc-vcd/README.md` for
how to rebuild it.

- Track 1 (160 sectors): the file system, with `SVCD/INFO.SVD` and `MPEG2/AVSEQ01.MPG`.
- Track 2, 3 s (245 packs): MPEG-2 480x480 at 29.97 fps, interlaced, top field first (`testsrc2` at 59.94 fields a
  second woven into 90 frames, so anything that moves combs until it is deinterlaced), Layer II 44.1 kHz stereo at
  224 kbit/s in stream 0xC0 (660 Hz). MPEG-2 packs, no filler packs: the pack clock runs at 150 sectors a second and
  jumps where nothing was due, so the track is not constant rate.

No Super Video CD has been measured (`packages/vcd/FORMAT.md`): this image holds only what the reader shares with a
Video CD, and no entry table, search index, track table or subtitle stream.
