# mvc-es

A small two-view H.264 stream in the MVC extension, as a 3D Blu-ray carries its two views, for the 3D decoder's tests
and `disc-3d`. Made by `npm run fixture:mvc` (`scripts/make-mvc-es.sh`: needs ffmpeg and Docker; it fetches and builds
the JMVC 8.5 reference encoder, which is not kept).

- `base.264`: the base view (the left eye), plain H.264 High, 320x176, 96 pictures, an IDR picture every 24. Each
  access unit starts with an access unit delimiter (NAL type 9).
- `dependent.264`: the dependent view (the right eye): each access unit starts with NAL type 24, then the subset
  sequence parameter set (15) and its picture parameter set at every 24th picture, then the slice (20).
- `reference.json`: the picture size and count, and the SHA-256 of each view's pictures (I420, in display order) as
  the encoder reconstructed them. A decoder that is right gives exactly these.

The left view is ffmpeg's `testsrc2`; the right view is the same shifted 8 pixels to the right, with a white square
at (40, 40), 16 pixels a side, that only the right view has.
