# 3D Blu-ray, first stage

Date: 2026-12-04. Status: design, waiting for the owner's approval.

## What it is

A 3D Blu-ray carries a second view of the film beside the ordinary one. The first view (the base view) is plain
H.264 that any player shows in 2D; the second (the dependent view) is coded as differences from the first, in H.264's
MVC extension, and no browser decodes it. libbluray parses part of the playlist's 3D tables and plays the base view
only. Decoding the pair and showing it are Seikou's own.

The owner wants a 3D disc from the NAS or a folder to play in 3D on whatever they end up watching on. That is not
settled (a headset is being considered), so the first stage must be watchable with what is to hand, and prove the
whole chain that a later headset output would reuse.

Goals:

1. A 3D playlist plays with both views decoded, paired picture by picture and in sync with the sound.
2. The viewer chooses how the pair is shown: **Off** (2D, the default), **Side by side**, **Top and bottom**,
   **Anaglyph** (red and cyan, for paper glasses: the one output that needs no 3D display).
3. With 3D off, or where the device can't decode the pair in time, the disc plays in 2D exactly as it does today.
4. A disc is told the player is 3D only while a 3D output is chosen (the capability registers stay honest).

Non-goals for this stage: a headset through WebXR; frame-sequential and other display-specific outputs; 3D menus and
3D subtitles of their own (the second graphics streams of `STN_table_SS`); BD-J's stereoscopic classes; interlaced 3D
(the decoder does not decode it yet); 3D at a NAS quality level (levels re-encode the base view, so a level is 2D);
the element path, Picture in Picture, shaders and deinterlacing for a 3D pair; the encoder.

Anti-goals: a 3D disc that used to open in 2D must not stop opening; nothing about 3D may run or load for a 2D
disc; no guessed table layouts (each one read is checked against a disc or a public source, as below).

## What a disc holds

Measured on the one 3D disc in the library, `BD3D_DISC_A` (an ISO; two more are on the way):

- Playlists are version `0200`. 145 of 151 carry extension data with two entries: ID1 2 / ID2 1 (`STN_table_SS`,
  which names the dependent view's stream: PID 0x1012, coding type 0x20) and ID1 2 / ID2 2 (the sub-path extension,
  holding one sub-path of type 8 whose items are the dependent view's clips, one per play item).
- Each dependent clip is numbered one above its base clip (00272 and 00273). Both are ordinary `.m2ts` files with
  their own clip information and EP maps. A third file, `SSIF/<base>.ssif`, is the two interleaved as they lie on the
  disc; on this image the `.m2ts` files are views onto its extents.
- The base view is 1080p24 H.264 High at about 26 Mbit/s on PID 0x1011; the dependent view runs at about 8 Mbit/s.
  A base access unit starts with NAL type 9, a dependent one with NAL type 24; the dependent stream carries NAL types
  15 (subset sequence parameter set) and 20 (its slices).
- The image marks every stream file as a UDF real-time file (type 249), which the reader now accepts (e2e4bfdc).

## Measurements that fixed the design

The decoder is edge264 (BSD-3-Clause, `github.com/tvlabs/edge264`, commit `c2b1eb8`), which decodes progressive High
and MVC stereo and builds to WebAssembly. On the developer's Mac, with 17 seconds of the disc's film:

| | Pairs a second | Needed |
|---|---|---|
| WebAssembly, one thread, both views | 91 | 24 |
| WebAssembly, one thread, base view alone | 122 | |
| WebAssembly, four threads, both views | 276 | 24 |

The base view's pictures equal FFmpeg's bit for bit over 401 pictures; the dependent view has no second decoder to
compare with and was checked by eye and by the MVC conformance streams (11 of 18 decode; the rest are refused as
unsupported, which was not looked into). One, four and eight threads give identical pictures. No phone or headset has
been measured: `https://3d-speed-test.bluray.pages.dev/3d-speed/` (a throwaway branch) measures one.

## Approaches

**The decoder.** (a) edge264 in WebAssembly, both views in one software decoder: chosen. (b) The browser's hardware
decoder for the base view and software for the dependent one: not possible, because the dependent view predicts from
the base view's decoded pictures inside one decoder. (c) FFmpeg, which Seikou already ships: its MVC decoding was
never merged. (d) A side-by-side re-encode on the NAS, so any hardware decoder plays it: halves the resolution and
needs a GPU job per disc; it stays possible later as a 3D quality level for slow devices.

**Reading the two views.** (a) The base and dependent `.m2ts` files as two ordinary clips, each through its own clip
information and EP map: chosen. It reuses the clip reader as it is, works over the NAS's range reads, and needs
nothing of the `.ssif` file or the clip's extent start points. (b) The `.ssif` file split by extent start points, as
a drive reads it: one sequential read instead of two, which matters on a spinning disc and not over a network. The
owner was told the views would be read from the `.ssif` files; (a) is this document's correction, for the reasons
here. A rip that holds only `.ssif` files (no dependent `.m2ts`) is refused for 3D with a notice and plays in 2D.

**Handing the pair to the picture path.** (a) The decoder's worker lays the two views side by side in one double-wide
picture and hands that on as a single frame, marked as a pair: chosen. The presenter, the clock and the frame queue
stay as they are, and each output is one drawing step over the two halves. (b) Two frames per picture through the
queue: every stage that counts or times frames would need to know about pairs.

## Design

**Parsers (`packages/bdmv`).** `parseMpls` reads the sub-path extension (ID1 2 / ID2 2) into `Mpls.extSubPaths`, as
libbluray's `_parse_subpath_extension` does, and `STN_table_SS` (ID1 2 / ID2 1) into a per-play-item record of the
dependent video stream entry. libbluray skips `STN_table_SS`, so its layout is taken from the disc and from the
patent family the real-player audit cites (P-460), and only the fields this stage uses are read; a table that does
not fit reads as "no 3D", never as an error of the playlist. A helper answers "the dependent clip of play item *n*".
`AppInfoPlayList`'s `mvc_base_view_r_flag` is read too (libbluray's `mpls_parse.c` reads it): it says the base view is
the right eye's, so "left" below means the base view unless that flag is set.

**Reading (`packages/engine`).** A 3D session opens a second clip reader on the dependent clip of each play item,
demuxes PID 0x1012 from it, and pairs its access units with the base view's by decode time. A seek goes through each
clip's own EP map to the same time. The pair goes to the decoder as base unit then dependent unit. A dependent clip
that is missing, unreadable or runs dry ends 3D for that playlist with the `stereo-failed` notice; the base view goes
on in 2D on the same decoder.

**Decoder.** A fourth WebAssembly module, `packages/engine/wasm/mvc/` (edge264 pinned to a commit, a shim, a `NOTICE`
with its BSD text, built by `npm run wasm:build:mvc` in the pinned emsdk container like the others), run in a worker
on the pattern of the MPEG-2 and VC-1 decoder (`decode/video-worker.ts`): an `MvcVideoDecoder` implementing
`CanvasVideoDecoder`. It is fetched only when a 3D session starts. One thread in this stage; threads are a later
step if a device needs them (they measured exact and three times faster, but need the threaded build's own workers).
The speed probe that gates MPEG-2 and VC-1 (`decode/video-probe.ts`, which times committed bench clips) gains an
entry for this decoder. Its clip is plain H.264 High at a disc's bitrate, made with x264 like the other bench clips,
because no MVC clip can be committed unless the fixture below works out: the pair cost 1.34 times the base view on
the disc, so the probe asks for 48 base pictures a second (24 pairs, times 1.34, with a margin of a half). That is a
design call, not something the owner chose. A device under it plays in 2D with the `stereo-slow` notice; so does a
session whose decoder falls behind while playing (pairs dropped for some seconds), which goes on in 2D.

**Output.** A pair is drawn by the chosen mode: the left half (2D); both halves squeezed side by side or stacked
into the canvas (what a 3D television or projector expects from a computer); or anaglyph, red from the left view and
green and blue from the right. `Compositor` draws on a 2D context, so the first three are its own draws and anaglyph
is a WebGL2 stage before it, on the pattern of `render/tone-mapper.ts`. Subtitles, text and menus are drawn once per eye at
the screen's depth, but a disc's PG subtitles, which take the disc's own depth offsets in the split modes. Those were
confirmed on the disc and built: each group of pictures of the dependent view opens with an SEI message (MVC
scalable nesting holding user data marked `OFMD`) of ten header bytes and then one byte a picture for each of the
playlist's offset sequences (a direction bit and seven bits of pixels), sequence by sequence; the sizes account for
every byte, the sequence count equals `STN_table_SS`'s, and the pictures counted equal the stream's. `STN_table_SS`
gives each PG stream's sequence in two bytes after the video entry. Menus (IG) and text keep the screen's depth.

**The setting and the registers.** "3D" is a device setting of its own (`localStorage`, default Off), shown in the
video output menu. `disc/capabilities.ts` reports a stereoscopic player and display (PSR21 to PSR24, profile 5) only
while a 3D mode is chosen and the probe passed, and follows a change on the open disc as the other capabilities do
(`syncCapabilities`). A change between the three 3D modes is only a change of drawing and applies at once. Turning
3D on or off re-reads the playing playlist where it is, with or without the dependent view, when that playlist has
the tables. A disc that already chose its 2D playlists when it started keeps them until it is started again, since
it read the registers then; the menu says so. These are design calls. A playlist opened directly (the library, a play link) is 3D when it has
the tables and the setting is on. `?capabilities=all` keeps answering as libbluray does.

**Protocol and telemetry.** A `setStereoOutput` command; `Telemetry.stereo` (mode, pairs decoded, the decoder's time
per pair, why 3D is off when it is); the three notices above.

**NAS.** Nothing new on the wire: the dependent clip is another file read by range. The server must run the build
with the real-time-file fix to serve this image's clips at all. A quality level stays 2D.

## Testing

No free encoder writes MVC, and the ITU conformance streams carry no licence to redistribute, so the fixture is the
riskiest piece. Plan: a small synthetic pair made by the JMVC reference encoder in a container at fixture time
(`fixtures/synthetic/disc-3d`, the output committed, as the other synthetic discs are), muxed into two clips with a
playlist carrying both extension tables. If JMVC can't be built or its output can't be committed, unit tests cover
the parsers and the pairing on synthesized bytes, and the decoder and E2E run only under `LOCAL_DISCS=1` against
`BD3D_DISC_A`; the plan says which it is before the decoder task starts. E2E checks, per mode, that the two halves
differ where the fixture's views do, that anaglyph mixes the channels, that Off equals today's picture, and that A/V
sync holds.

## Left to the builder

The shim's licence header is LGPL-3.0-or-later (it links BSD code, so the reason the other shims give for 2.1 does
not apply); `wasm/freetype/` is the precedent for a module that is not LGPL, and `licence-check` needs no change.
The build joins `wasm:build` and the matrix in `.github/workflows/wasm.yml`. libbluray's source is in the main
checkout's `.cache/libbluray` (`scripts/fetch-libbluray.sh`), not in a worktree.

The shim's interface; how the worker lays out and transfers the double-wide picture; where the pairing lives
(pipeline or decoder front end); the exact wording of notices and menu entries (in the house style); the anaglyph
matrix (start from the plain red/cyan one).

## Later stages

A headset through WebXR (after a device is chosen and measured); the disc's 3D menus and subtitles; threads;
interlaced 3D when the decoder has it; a 3D quality level on the NAS; BD-J stereoscopic output.
