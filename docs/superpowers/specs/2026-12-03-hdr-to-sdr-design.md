# HDR to SDR conversion on the canvas path

Status: built on 2026-12-03. PQ (HDR10) video drawn on the canvas is converted to SDR by one WebGL2 pass with a fixed
curve; there is no setting. Checked by unit tests, by a probe in Chrome and WebKit on a Mac, and by one end-to-end
test; not yet watched on a real disc, and not measured on an iPhone, Windows or Android.

## Why

A real player converts HDR for a screen or an output without it (audit E8: OPPO "HDR content will be converted to
SDR", Panasonic's Dynamic Range Conversion, Sony's HDR Conversion). Seikou's canvas has no HDR, and the canvas path is
what HDR video takes when a shader set is on, when Video output is Always the canvas, and after the video element
failed. Until now those pictures were whatever the browser made of the frame.

## What a browser hands over (measured 2026-12-03)

A one-frame HEVC Main 10 picture (PQ, BT.2020, limited range) with bars of known luminance was decoded through
WebCodecs and read back on every route, in Chrome 158 and Playwright's WebKit (the Safari 27.2 engine) on macOS.

| bar | PQ value | WebGL2 `texImage2D` (both) | 2D `drawImage`, Chrome | 2D `drawImage`, WebKit |
|---|---|---|---|---|
| grey 100 cd/m² | 0.508 | 0.506 | 135 | 137 |
| grey 203 cd/m² | 0.581 | 0.580 | 187 | 188 |
| grey 1000 cd/m² | 0.752 | 0.75 | 249 | 255 |
| grey 4000 cd/m² | 0.903 | 0.902 | 255 | 255 |
| grey 10000 cd/m² | 1.0 | 1.0 | 255 | 255 |
| BT.709 red, 100 cd/m² | (0.462, 0.271, 0.177) | (0.463, 0.271, 0.176) | (137, 0, 0) | (142, 2, 0) |

- **WebGL2 gets the frame intact**: R'G'B' still PQ-coded in BT.2020 primaries, with only the matrix and the range
  applied, the same in both browsers and for `RGBA8`, `RGBA16F` and `RGBA32F` targets. Every upload is quantised to
  8 bits a channel, the float ones too.
- **A 2D canvas gets the browser's own conversion** to sRGB, which puts 203 cd/m² at about half of white: the picture
  is dim. This is what the canvas path drew with no shader set.
- **With a shader set** the frame went through WebGL2, so raw PQ values were shown as sRGB: washed out.
- `VideoFrame.format` is null in both, so the decoded planes can't be copied out; WebKit's `createImageBitmap` of the
  frame gives a third, brighter picture; WebKit's WebGPU `copyExternalImageToTexture` gives wrong colours; Chrome's
  `unpackColorSpace = 'display-p3'` converts and clips at 203 cd/m². None of these is used.
- Firefox has no HEVC in WebCodecs, so HDR video never reaches its canvas.

## Goals

- One conversion for PQ video on the canvas path, the same in every browser, with ordinary whites at full brightness.
- Shaders get an SDR picture, as they do for any other disc.
- No setting. A brightness adjustment like the players' is added only if the fixed result is wrong on real discs.

## Non-goals

- HLG video: left to the browser as before (no disc format here carries it; a UHD Blu-ray is PQ).
- The BT.2020 PQ palettes of UHD subtitles and menus (audit D6); the pass's maths is there for them to use.
- HDR output on the canvas, HDR10+ or Dolby Vision dynamic metadata, and the secondary video window.
- The element path, which shows HDR as HDR and is unchanged.

## The conversion (`render/tone-map.ts`)

For one pixel of PQ-coded BT.2020 R'G'B':

1. PQ to linear light in cd/m² (SMPTE ST 2084).
2. BT.2020 to BT.709 (BT.2087's matrix); a colour BT.709 can't hold is clipped to it (negative parts to 0).
3. BT.2390's EETF for a display whose peak is SDR white, 203 cd/m² (BT.2408's HDR reference white): in PQ values
   scaled by the stream's peak, everything under the knee (1.5 × the target's share − 0.5) is unchanged and a Hermite
   spline eases the rest up to the peak landing on SDR white. It is applied to the brightest of the three channels
   and the others follow in proportion, which keeps the hue of bright colours. *(My call: per-channel curves, which
   the browsers use, shift bright colours towards yellow and white.)*
4. Divide by 203 and encode as sRGB.

With a peak of 1000 cd/m², 100 cd/m² grey comes out at sRGB 187 (the browsers: 135) and 203 cd/m² at 229 (187).

**The peak** is the stream's maximum content light level (the SEI of its first access unit) when it gives one, else
1000 cd/m²; never under 203, never over 10000. The mastering display's peak is not used: discs often declare 4000 or
10000 for pictures that never get near it, and trusting that would darken everything. *(My call.)* Light above the
peak is treated as the peak.

**Banding.** The uploaded frame has 8 bits a channel, and in the mid-tones one step of PQ is two to three steps of
sRGB. Each pixel's value is moved by up to half an input step either way (interleaved gradient noise, fixed per
pixel) before the conversion, so a gradient's bands become a fine grain.

## Where it runs

- `render/tone-mapper.ts`: `createWebGlToneMapper`, WebGL2 on a canvas of its own, made at the first HDR frame. One
  pass at the frame's visible size; the result stays on that canvas until the next frame. A lost context is made again
  at the next frame; after three failures in a row it stops trying.
- `Compositor.drawVideo`: a frame whose `colorSpace.transfer` is `pq` is converted first; the shader stage then gets
  the converted picture (named by its frame, so its cache works), and the 2D canvas draws the result. Where the tone
  mapper has no picture (no WebGL2, a lost context) the frame is drawn as before, as the browser converts it.
- `Compositor.setHdrPeak`: the player passes the content light level when it configures the canvas decoder
  (`configureDecoder` in `player.ts`).
- `worker-main.ts` gives the compositor its tone mapper; a host that builds its own `Compositor` without one keeps
  the old behaviour.

## Subtitle and menu palettes (audit D6)

Over HDR video an Ultra HD disc codes the palettes of its PG and IG streams like the video: BT.2020 primaries and
matrix, the PQ curve (the format's white paper; white text sits near 203 cd/m², PQ code 0.58, which read as BT.709 is
a mid grey). The compositor reads them so whenever the video is PQ: on the canvas path while the last frame drawn was
PQ, on the element path while the stream is HDR.

- `OverlayPlane.rgba(rect, colours)` (`@seikou/pg`) takes the conversion of an entry from the caller (`PlaneColours`,
  with a key, so the plane's colour cache is refilled when the conversion changes); `ycrcbToRgb` gives an entry's
  R'G'B' for a matrix, BT.2020 among them.
- `render/graphics-colour.ts`: `pqPlaneColours(peak)` reads an entry as BT.2020 PQ and puts it through
  `toneMapPixel`, the video's conversion.
- Flattened to SDR (the canvas path, and the element path where the HDR overlay isn't taken) the peak is the video's,
  so graphics and picture go through one curve, as a player converting its mixed output does. On the element path the
  stream's content light level isn't read, so it is 1000 cd/m² there, and the browser's own conversion of the video
  is another curve.
- On the HDR overlay layer the peak is 203 cd/m²: nothing is eased, 203 cd/m² is the layer's white, and the
  presenter's gain puts white back at 203 cd/m² (`2026-11-24-hdr-overlays-design.md`). Graphics a disc draws brighter
  than that are held at 203 cd/m², since the layer is an 8-bit sRGB canvas.
- A plane with a matrix of its own (a DVD subpicture) is left alone, as are the BD-J plane, text subtitles and the
  viewer's own subtitle files. A change of conversion redraws the whole plane.
- Not checked on a disc: no fixture has PQ palettes, and the rule is the white paper's, not a measurement.

## Checks

- `render/tone-map.test.ts`: the curve (identity under the knee, the peak at SDR white, no step, no slope over 1),
  the pixel reference (greys, gamut, hue), the peak rule, the SEI reader.
- `render/compositor.test.ts`: which frames are converted, the peak, the hand-over to the shader stage, the fallback.
- A probe (not in the repo) ran the real shader on the test picture in Chrome and WebKit: every bar within 5 of the
  reference in 8 bits, the differences being the browsers' own upload rounding; the picture is upright.
- `tests/e2e/hdr-to-sdr.spec.ts`: disc-hdr on the canvas path shows the player's conversion, not the browser's.
  Skipped in Firefox (no HEVC in WebCodecs) and in WebKit on Linux (below).

## Left open

- Not watched on a real HDR disc: whether 203 cd/m² as white and the 1000 cd/m² default look right is the owner's to
  judge. A wrong look is the reason to add the adjustment the players have.
- An extra WebGL2 pass and a 2D copy of its canvas for every UHD frame; not timed on a phone (HDR normally plays in
  the video element there).
- Measured on macOS only. In CI's WebKit on Linux the frame WebGL2 receives is another picture: the test's orange
  bar came out 236, 232, 19 where macOS gives about 255, 149, 0, so the conversion is wrong there. Linux WebKit is
  not a supported browser; real Safari, iPhone, Windows and Android are not measured.
- The test-only frame capture still reads the browser's conversion, not the tone mapper's.
