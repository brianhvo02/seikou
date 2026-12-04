# ASS glyph source: FreeType outlines and shaping for the libass port

Status: approved by the owner on 2026-12-03 with every *My call* as written, the first open question included
(build this, measure what is left, then decide on the rasteriser). Nothing here is built. `docs/known-issues.md`, section "ASS subtitles".

## Why

`@seikou/ass` follows libass function by function, except where libass calls FreeType, HarfBuzz and FriBidi. There
the port asks the browser: advances come from `measureText`, glyphs are drawn with `fillText` one character at a
time, and nothing reorders text. Every difference from libass that is still open comes from that one substitution.

A second consumer now depends on the answer. Hikkō, a subtitle editor in the browser, uses this renderer as its
preview and promises that what it shows is what a libass player shows. A typesetter judges spacing and edges by eye,
so a difference a viewer of a film would not notice matters there.

## What was measured

Each case is a short script run through the local gate (`ASS_LOCAL=1`, live libass 0.17.5 in the harness, 1920×1080)
on 2026-12-03, in Chrome on macOS. The scripts used fonts from the machine and are not committed.

| Case | Script | Layout differences | Pixels differing | What is wrong |
| --- | --- | --- | --- | --- |
| Right-to-left | Hebrew, Arabic and mixed lines, DejaVu Sans, `Encoding` 1 and -1 | 124 | 33610 (budget 1208) | Glyphs are in logical order, so Hebrew is mirrored. Arabic advances come from the shaped string but each letter is drawn in its isolated form. |
| Instructed TrueType font | Chalkboard at 24, 48 and 96 | 117 | 1482 (budget 711) | Glyph positions drift along the line, up to 1.69 px by the end of a 55-character line; the text box is 2 px narrower. |
| Vertical forms | `@Hiragino Sans W4`, CJK punctuation and kana, two sizes | 0 | 5481 (budget 991) | Positions match. The punctuation and long-vowel mark are drawn in their horizontal forms, turned, where libass draws the font's vertical forms. |
| Small text | DejaVu Sans at 10, 14, 20 and 28, still and moving | 0 | 0 over budget | Passes. Nothing to fix at the gate's tolerance. |
| Large `\be` | `fixtures/ass/be-large` (`\be4` to `\be40`) | 0 | 0 over budget | A ring 1 px wide at 1 or 2 levels of 255 on some sides. |

Three more facts from the same runs:

- **The advance difference is not limited to fonts without hinting.** `docs/known-issues.md` records it for a font
  with no hinting instructions, where FreeType's auto-hinter runs. Chalkboard has `fpgm` and `prep` tables, so
  FreeType runs its bytecode, and the port's rule (round the unhinted advance at 256 px) still misses by a fraction
  of a pixel per glyph. The cause is the same in both: libass shapes with hinted advances and the port cannot
  compute them.
- **A green comparison is a tolerance, not identity.** On the committed fixtures the gate passes frames in which 4000
  to 25000 pixels differ from libass by more than 2 levels of 255, almost all on glyph edges. The browser's
  rasteriser and FreeType's produce slightly different coverage for the same outline.
- **Large `\be` cannot be matched from ink boxes.** libass sizes a glyph's bitmap from its outline's points,
  off-curve control points included. A clip built from the browser's ink boxes was tried and cut one side a pixel
  short.

## What libass does (0.17.5)

- **Shaping** (`ass_shaper.c`): per style run, FriBidi resolves embedding levels, HarfBuzz shapes the run with the
  face at the shaping size and returns glyph indices with advances and offsets, and `ass_shaper_reorder` puts the
  line in visual order. `Encoding: -1` sets the base direction to automatic and turns on whole-text layout
  (`ass_shaper_set_base_direction`), which resolves levels across style runs.
- **Vertical text**: for an `@` face HarfBuzz applies the `vert` and `vkna` features, so punctuation and kana are
  replaced by their vertical glyphs before the quarter turn.
- **Metrics**: `ass_glyph_metrics_construct` loads each glyph with `FT_LOAD_DEFAULT`, so advances are hinted (by
  bytecode, or by the auto-hinter when the font has none) at the 256 px shaping size.
- **Outlines**: `ass_font_get_glyph` loads the outline without hinting, `ass_outline_construct` strokes the border on
  it, and libass's own rasteriser fills it into tile-aligned 8-bit bitmaps.

## Approaches

**A. A glyph source backed by FreeType, with the browser still shaping.** The renderer gets advances and outlines
from FreeType (`packages/engine/wasm/freetype`, already shipped for TextST and BD-J) and draws outlines as `Path2D`.
Closes the instructed and uninstructed advance differences for left-to-right text, gives outline boxes for `\be`,
and removes the dependence on the browser's glyph cache. It does not close right-to-left text or vertical forms,
because both need glyph indices from a shaper: `fillText` cannot draw a glyph by index, and `measureText` cannot
report which glyphs it chose.

**B. FreeType plus HarfBuzz and FriBidi, the three libraries libass itself uses.** *My call:* this one. Shaping
returns glyph indices, so every open difference has the same answer as in libass: advances from FreeType's hinted
metrics, vertical forms from HarfBuzz's features, order from FriBidi, outlines from FreeType. Ligature clustering in
`gsub.ts` and the device-independent parts of `measure.ts` are replaced by the shaper's own output. The trace
comparison stops needing per-font exceptions.

**C. Stay on browser text and narrow each difference.** A TrueType bytecode interpreter and auto-hinter in
TypeScript for advances, a GSUB single-substitution reader for `vert` with a `glyf` and CFF outline parser to draw
the result, a bidi algorithm with Arabic joining tables. Each is a port of a large piece of one of the three
libraries, written again, and the results still pass through the browser's shaper for everything else. More code
than B and less faithful.

| | A | B | C |
| --- | --- | --- | --- |
| Advances | closed | closed | closed with two large ports |
| Right-to-left | open | closed | closed with a third port |
| Vertical forms | open | closed | closed with an outline parser |
| Large `\be` | closable | closable | open |
| Added download | none (FreeType is shipped) | HarfBuzz about 1 MB and FriBidi about 150 KB of WASM before compression, loaded only when a script is shown | none |
| Licences | FTL, carried | HarfBuzz is MIT; FriBidi is LGPL-2.1-or-later, as libbluray's and FFmpeg's ports are | none new |

## Design (approach B)

### The interface, in `@seikou/ass`

`@seikou/ass` must not import `@seikou/engine`, which already imports it. The package defines the interface and the
host passes an implementation, as it passes the measurer and the canvas factory today.

```ts
/** Shapes text and supplies glyph metrics and outlines for one font file, as HarfBuzz and FreeType do for libass. */
export interface GlyphSource {
  /** Registers a font file's bytes (and face index in a collection) and returns a handle for it. */
  openFace(bytes: Uint8Array, index: number): FaceHandle;
  closeFace(face: FaceHandle): void;
  /** shape_harfbuzz: one style run in logical order; returns glyphs with clusters, 26.6 advances and offsets. */
  shape(face: FaceHandle, sizePx: number, text: Uint32Array, opts: ShapeOptions): ShapedGlyph[];
  /** ass_glyph_metrics_construct: hinted metrics of one glyph at the shaping size, 26.6. */
  metrics(face: FaceHandle, sizePx: number, glyph: number, vertical: boolean): GlyphMetrics;
  /** ass_font_get_glyph: the unhinted outline of one glyph, as path segments in 26.6, with its control box. */
  outline(face: FaceHandle, sizePx: number, glyph: number): GlyphOutline;
  /** fribidi_get_par_embedding_levels_ex and fribidi_reorder_line for one paragraph. */
  bidi(text: Uint32Array, baseDirection: 'ltr' | 'auto'): { levels: Uint8Array; visualOrder: Uint32Array };
}
```

`AssRendererDeps` gains an optional `glyphs: GlyphSource`. With it, `layout.ts` shapes through it and `raster.ts`
draws outlines; without it the renderer works as it does today, so a host that cannot load the WASM (or a browser
where it fails) still shows subtitles. *My call:* keep the browser path as the fallback, not delete it. The libass
comparison runs with the glyph source on.

### The implementation

A new package, `@seikou/glyphs`, holds the WASM-backed `GlyphSource`. *My call:* a package of its own, not a module
of the engine, because Hikkō needs it without the engine. It builds one WASM module from FreeType 2.13.2 (the
version and configuration the engine's module uses, HarfBuzz support in the auto-hinter off as there), HarfBuzz and
FriBidi, with a C shim exporting the calls above. The build follows `packages/engine/wasm/freetype/build.sh`: Docker,
emsdk pinned by digest, a recorded sha256. The harness's libass uses Ubuntu 24.04's FreeType, HarfBuzz and FriBidi;
the shim's versions are pinned to those so that a difference in output is a porting bug and not a version skew.

The engine keeps its own `freetype.wasm` for TextST and BD-J for now. *My call:* merging the two modules is a
later clean-up, not part of this work.

### What changes in the port

- `layout.ts` `shape()`: replaces `measurer.measureRun` and `ligatureClusters` with `glyphs.shape`, then
  `glyphs.metrics` for the hinted advance, exactly where `shape_harfbuzz` and `ass_glyph_metrics_construct` sit.
  Glyph records carry a glyph index and face, not only a code point.
- `layout.ts` `reorderText`: becomes the full port of `reorder_text`, using the visual order from `glyphs.bidi`.
  Run splitting follows `ass_shaper_find_runs` including the whole-text switch; `state.fontEncoding`, parsed today and
  read by nothing, selects the base direction as `ass_resolve_base_direction` does.
- `events.ts`, `fonts.ts`: `@` faces pass `vertical: true` to the shaper, which applies `vert` and `vkna`.
- `raster.ts` `drawGlyph`: fills a `Path2D` built from `glyphs.outline`. Emboldening and the italic shear move from
  canvas tricks to the outline, as `ass_glyph_embolden` and `ass_glyph_italicize` do.
- `raster.ts` borders: with outlines available, `ass_outline_stroke` can be ported and every border built before
  the transform. That removes the distance-transform fallback. *My call:* a follow-up after the first version, since
  the current borders pass the comparison.
- `raster.ts` `\be`: the bitmap box comes from the outline's control box, tile-rounded, plus `ass_be_padding`.
- `fonts.ts`: faces still register as `FontFace`s only for the fallback path. Fonts installed on the device have no
  bytes, so they keep the browser path and stay marked as not exact; a host that can supply their bytes (Hikkō, with
  the browser's local font access on Chrome and Edge) adds them through `AssFonts.add` and gets the exact path.

### What stays the same

The rasteriser. Outlines are filled by the browser's canvas, supersampled as now, not by a port of libass's
rasteriser. See the first open question.

## Testing

- The four probe scripts become committed fixtures under `fixtures/ass/`, with fonts that may be committed: DejaVu
  Sans for right-to-left text, an OFL TrueType font with instructions and one without for advances, and an OFL CJK
  font carrying `vert` for vertical forms, each subset to the characters used.
- The local gate's recorded exceptions for the one real script (57 layout differences in 2 events, the Chalk Board
  title card) must drop to none.
- `GlyphSource` is an interface, so `layout.ts` unit tests run against a fake in Node, as they do against the fixed
  measurer today.
- The frame budget stays: the local gate's p95 for animated draws under 8 ms. Shaping results and outlines are
  cached per face, size and glyph, as libass's caches are.

## Out of scope

- Line breaking with libunibreak, which libass leaves off for ASS scripts.
- Colour and bitmap glyphs (emoji fonts); libass draws none.
- WOFF2 input, which is a separate item.

## Open questions for the owner

1. **Is "within the gate's tolerance" the bar, or identical pixels?** With this design, layout matches libass to the
   trace's precision and shapes come from the same outlines, but edge coverage still comes from the browser's
   rasteriser, so several thousand pixels per frame will still differ from libass by a few levels. Identity needs a
   port of libass's rasteriser (`ass_rasterizer.c`, about 800 lines of C) filling 8-bit tiles on the CPU, which
   also makes the result the same in every browser. It is slower than the GPU canvas and would need the frame budget
   checked again. *My call:* build this design first, measure what is left, and decide then.
2. **Download size.** About 1.2 MB of WASM more for anyone who watches or edits ASS subtitles, cached after the
   first load. Acceptable?
3. **Safari and Firefox.** The WASM path is the same in every browser, so this work also moves them toward the
   libass bar, which the comparison does not check today. Should the comparison run in WebKit and Firefox once this
   lands?
4. **Order.** Right-to-left text is the largest visible fault and vertical forms the smallest. *My call:* one
   change for shaping and outlines together, since they share the glyph record, with the stroker and the `\be` box
   after.
