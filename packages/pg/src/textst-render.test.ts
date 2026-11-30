import { describe, expect, it } from 'vitest';
import { OverlayPlane, type OverlayOp } from './overlay-plane';
import { RleEncoder } from './rle-encode';
import type { RleElem } from './segments';
import type { TextStData, TextStDialog, TextStDialogRegion, TextStDialogStyle, TextStRegionStyle } from './textst';
import { textStRender, type TextStBitmap, type TextStGlyphs, type TextStRenderOptions, type TextStSlot } from './textst-render';
import { TextStRenderer } from './textst-renderer';

/** Every glyph a 10×20 box of full coverage, advance 12, ascender 16 (so bitmap_top 16); 'L' has coverage 0x7F. */
class FakeGlyphs implements TextStGlyphs {
  fonts = 1;
  missing = new Set<number>();
  calls: string[] = [];
  /** Every code point loaded, in order. */
  loads: number[] = [];
  private loaded = 0;
  private rendered = false;
  addFont(): boolean {
    this.fonts++;
    return true;
  }
  fontCount(): number {
    return this.fonts;
  }
  setSize(font: number, size: number): void {
    this.calls.push(`size ${font} ${size}`);
  }
  styleFlags(): number {
    return 0;
  }
  loadChar(_font: number, cp: number, flags: 'default' | 'render'): boolean {
    this.loaded = cp;
    this.loads.push(cp);
    this.rendered = flags === 'render';
    return !this.missing.has(cp);
  }
  embolden(): void {
    this.calls.push('embolden');
  }
  oblique(): void {
    this.calls.push('oblique');
  }
  renderSlot(): boolean {
    this.calls.push('render');
    this.rendered = true;
    return true;
  }
  ascender(): number {
    return 16;
  }
  slot(): TextStSlot {
    const cov = this.loaded === 0x4c ? 0x7f : 0xff;
    return { width: 10, rows: 20, pitch: 10, left: 0, top: 16, advanceX: 12, buffer: new Uint8Array(200).fill(cov) };
  }
  /** A (10 + 2r) by (20 + 2r) box around the glyph, as FreeType's stroker grows it; null once rendered (a bitmap slot). */
  stroke(_font: number, r: number): TextStSlot | null {
    this.calls.push(`stroke ${r}`);
    if (this.rendered) return null;
    const w = 10 + 2 * r, h = 20 + 2 * r;
    return { width: w, rows: h, pitch: w, left: -r, top: 16 + r, advanceX: 12, buffer: new Uint8Array(w * h).fill(0xff) };
  }
  reset(): void {
    this.fonts = 0;
  }
}

const str = (s: string): TextStData => ({ type: 'string', bytes: new TextEncoder().encode(s) });

function regionStyle(over: Partial<TextStRegionStyle> = {}): TextStRegionStyle {
  return {
    regionStyleId: 0, region: { xpos: 100, ypos: 800, width: 320, height: 120 }, backgroundColor: 0,
    textBox: { xpos: 10, ypos: 10, width: 300, height: 100 }, textFlow: 1, textHalign: 1, textValign: 1,
    lineSpace: 30, fontIdRef: 0, bold: false, italic: false, outlineBorder: false, fontSize: 32, fontColor: 5,
    outlineColor: 0, outlineThickness: 0, ...over,
  };
}

function region(elems: TextStData[], lineCount = 1): TextStDialogRegion {
  return { continuousPresent: false, forcedOn: false, regionStyleIdRef: 0, elems, lineCount };
}

function render(style: TextStRegionStyle, r: TextStDialogRegion, glyphs = new FakeGlyphs()) {
  const bmp: TextStBitmap = { mem: new Uint8Array(300 * 100), width: 300, height: 100, stride: 300 };
  const ok = textStRender(glyphs, bmp, style, r, { additions: false, charCode: 1 });
  return { bmp, ok, glyphs };
}

/** The bounding box of non-zero pixels. */
function inked(bmp: TextStBitmap) {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = 0; y < bmp.height; y++) {
    for (let x = 0; x < bmp.width; x++) {
      if (bmp.mem[y * bmp.stride + x]) {
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
    }
  }
  return { x0, y0, x1, y1 };
}

describe('textStRender (textst_render.c)', () => {
  // "AB": width 24; baseline = ascender + 1 = 17; glyph rows from baseline - 16.
  it.each([
    [1, 0], // left
    [2, Math.trunc((300 - 24) / 2) - 1], // centre: 137
    [3, 300 - 24 - 1], // right: 275
  ])('halign %i puts the line at x %i', (textHalign, x) => {
    const { bmp } = render(regionStyle({ textHalign }), region([str('AB')]));
    expect(inked(bmp)).toEqual({ x0: x, y0: 1, x1: x + 12 + 9, y1: 20 });
  });

  it.each([
    [1, 0 + 17 - 16], // top
    [2, Math.trunc((100 - 30) / 2) + 17 - 16], // middle
    [3, 100 - 30 + 17 - 16], // bottom
  ])('valign %i puts the glyph top at y %i', (textValign, y) => {
    const { bmp } = render(regionStyle({ textValign }), region([str('A')]));
    expect(inked(bmp).y0).toBe(y);
  });

  it('a newline advances by line_space', () => {
    const { bmp } = render(regionStyle(), region([str('A'), { type: 'newline' }, str('B')], 2));
    // line 1 baseline 17, line 2 baseline 17 + (30 - 17) + 17 = 47: glyph top 31
    expect(bmp.mem[1 * 300]).toBe(5);
    expect(bmp.mem[30 * 300]).toBe(0);
    expect(bmp.mem[31 * 300]).toBe(5);
    expect(inked(bmp).y1).toBe(31 + 19);
  });

  it('a colour change writes the new palette index', () => {
    const { bmp } = render(regionStyle(), region([str('A'), { type: 'fontColor', fontColor: 9 }, str('B')]));
    expect(bmp.mem[5 * 300 + 0]).toBe(5);
    expect(bmp.mem[5 * 300 + 12]).toBe(9);
  });

  it('coverage 0x7F writes nothing (the 0x80 threshold)', () => {
    const { bmp } = render(regionStyle(), region([str('L')]));
    expect(bmp.mem.every((p) => p === 0)).toBe(true);
  });

  it('missing glyph is skipped: no pixels, no advance', () => {
    const glyphs = new FakeGlyphs();
    glyphs.missing.add(0x58); // 'X'
    const { bmp } = render(regionStyle(), region([str('XA')]), glyphs);
    expect(inked(bmp)).toEqual({ x0: 0, y0: 1, x1: 9, y1: 20 });
  });

  it('a flow other than left to right draws left to right, as libbluray does (it only logs)', () => {
    const { bmp, ok } = render(regionStyle({ textFlow: 2 }), region([str('A')]));
    expect(ok).toBe(true);
    expect(inked(bmp).x0).toBe(0);
  });

  it('draws nothing and fails with no fonts', () => {
    const glyphs = new FakeGlyphs();
    glyphs.fonts = 0;
    const { bmp, ok } = render(regionStyle(), region([str('A')]), glyphs);
    expect(ok).toBe(false);
    expect(bmp.mem.every((p) => p === 0)).toBe(true);
  });

  it('decodes UTF-8, sets the char size per font change and synthesises bold and italic', () => {
    const glyphs = new FakeGlyphs();
    glyphs.missing.add(0xe9); // é
    const { bmp } = render(
      regionStyle({ bold: true, italic: true }),
      region([str('é'), { type: 'fontSize', fontSize: 40 }, str('A')]),
      glyphs,
    );
    expect(inked(bmp).x0).toBe(0); // é was one (missing) character, not two
    expect(glyphs.calls).toContain('size 0 40');
    expect(glyphs.calls).toContain('embolden');
    expect(glyphs.calls).toContain('oblique');
  });
});

function renderWith(style: TextStRegionStyle, r: TextStDialogRegion, opts: Partial<TextStRenderOptions> = {}, glyphs = new FakeGlyphs()) {
  const bmp: TextStBitmap = { mem: new Uint8Array(300 * 100), width: 300, height: 100, stride: 300 };
  const ok = textStRender(glyphs, bmp, style, r, { additions: true, charCode: 1, ...opts });
  return { bmp, ok, glyphs };
}

const bytes = (...b: number[]): TextStData => ({ type: 'string', bytes: Uint8Array.from(b) });

describe('textStRender additions', () => {
  const outlined = regionStyle({ textHalign: 2, outlineBorder: true, outlineColor: 7, outlineThickness: 2 });

  it('draws the outline in outline_color around the fill', () => {
    const { bmp, glyphs } = renderWith(outlined, region([str('A')]));
    // "A" centred: x = (300 - 12) / 2 - 1 = 143, glyph rows 1..20; the medium stroke is 2 px wider on every side
    expect(bmp.mem[5 * 300 + 143]).toBe(5); // fill
    expect(bmp.mem[5 * 300 + 141]).toBe(7); // outline left of the fill
    expect(bmp.mem[5 * 300 + 154]).toBe(7); // outline right of the fill (143 + 10 + 1)
    expect(bmp.mem[0 * 300 + 145]).toBe(7); // outline above
    expect(bmp.mem[5 * 300 + 140]).toBe(0);
    expect(glyphs.calls).toContain('stroke 2');
    expect(glyphs.calls).toContain('render');
  });

  it.each([[1, 1], [2, 2], [3, 3]])('outline thickness %i strokes %i px', (outlineThickness, r) => {
    const { glyphs } = renderWith(regionStyle({ outlineBorder: true, outlineThickness }), region([str('A')]));
    expect(glyphs.calls).toContain(`stroke ${r}`);
  });

  it('an inline font style turns the outline on and changes its colour', () => {
    const { bmp } = renderWith(regionStyle({ textHalign: 2 }), region([
      str('A'),
      { type: 'fontStyle', bold: false, italic: false, outlineBorder: true, outlineColor: 9, outlineThickness: 1 },
      str('B'),
    ]));
    // "AB" centred at 137: A's fill at 137, B's at 149 with its thin outline at 148 (left of the fill, past A's box)
    expect(bmp.mem[5 * 300 + 136]).toBe(0); // A has no outline
    expect(bmp.mem[5 * 300 + 148]).toBe(9);
    expect(bmp.mem[5 * 300 + 149]).toBe(5);
  });

  it('italic loads the outline, obliques it and renders it', () => {
    const { glyphs } = renderWith(regionStyle({ italic: true }), region([str('A')]));
    const draw = glyphs.calls.slice(glyphs.calls.lastIndexOf('size 0 32'));
    expect(draw).toEqual(['size 0 32', 'oblique', 'render']);
  });

  it('decodes Shift-JIS into code points', () => {
    // "Αβ" in Shift-JIS: 0x83 0x9F, 0x83 0xC0
    const { glyphs } = renderWith(regionStyle(), region([bytes(0x83, 0x9f, 0x83, 0xc0)]), { charCode: 3 });
    expect(glyphs.loads).toEqual([0x391, 0x3b2, 0x391, 0x3b2]); // measured, then drawn
  });

  it.each([
    [2, [0x00, 0x41, 0x04, 0x10], [0x41, 0x410]],
    [4, [0xb0, 0xa1], [0xac00]],
    [5, [0x81, 0x30, 0x81, 0x30], [0x80]],
    [6, [0xb0, 0xa1], [0x554a]],
    [7, [0xa4, 0x40], [0x4e00]],
  ])('char code %i decodes', (charCode, b, cps) => {
    const { glyphs } = renderWith(regionStyle(), region([bytes(...b)]), { charCode });
    expect(glyphs.loads).toEqual([...cps, ...cps]);
  });

  it('a string the decoder rejects draws nothing and counts an error', () => {
    let errors = 0;
    const { bmp, glyphs } = renderWith(regionStyle(), region([bytes(0x83), str('A')]), { charCode: 3, onError: () => errors++ });
    expect(errors).toBe(1);
    expect(glyphs.loads).toEqual([0x41, 0x41]);
    expect(inked(bmp).x0).toBe(0);
  });

  it('with additions off: no outline, italic obliques the rendered bitmap, every string is UTF-8', () => {
    const off = (style: TextStRegionStyle, r: TextStDialogRegion, charCode = 1) => renderWith(style, r, { additions: false, charCode });
    const o = off(outlined, region([str('A')]));
    expect(o.bmp.mem.includes(7)).toBe(false);
    expect(o.glyphs.calls).not.toContain('stroke 2');
    const i = off(regionStyle({ italic: true }), region([str('A')]));
    expect(i.glyphs.calls).not.toContain('render');
    const j = off(regionStyle(), region([bytes(0x83, 0x9f)]), 3);
    expect(j.glyphs.loads).toEqual([0x83, 0x9f, 0x83, 0x9f]);
  });
});

/** A palette whose entry i has alpha i, so a plane pixel's alpha reads back its palette index. */
const INDEX_PALETTE = Array.from({ length: 256 }, (_, i) => ({ y: 16, cr: 128, cb: 128, t: i }));
const indexAt = (plane: OverlayPlane, x: number, y: number): number => plane.rgba({ x, y, w: 1, h: 1 })[3]!;

/** Expands RLE rows by drawing them on an overlay plane (its RLE decode), as palette indexes. */
function expand(img: readonly RleElem[], w: number, h: number): number[] {
  const plane = new OverlayPlane(w, h);
  plane.apply({ cmd: 'draw', pts: 0, x: 0, y: 0, w, h, palette: INDEX_PALETTE, img });
  return Array.from({ length: w * h }, (_, i) => indexAt(plane, i % w, Math.floor(i / w)));
}

describe('RleEncoder (rle.c)', () => {
  it('round-trips through the overlay plane', () => {
    const w = 7, h = 3;
    const px = [1, 1, 2, 2, 2, 0, 0, 3, 3, 3, 3, 3, 3, 3, 0, 4, 0, 4, 0, 4, 0];
    const rle = new RleEncoder();
    for (let y = 0; y < h; y++) {
      rle.compressChunk(Uint8Array.from(px), y * w, w);
      rle.addEol();
    }
    const img = rle.get();
    expect(img.slice(0, 4)).toEqual([{ len: 2, color: 1 }, { len: 3, color: 2 }, { len: 2, color: 0 }, { len: 0, color: 0 }]);
    expect(expand(img, w, h)).toEqual(px);
  });

  it('joins bites of one colour and lets a zero-length bite be overwritten', () => {
    const rle = new RleEncoder();
    rle.addBite(4, 3);
    rle.addBite(4, 2);
    rle.addBite(7, 0);
    rle.addBite(8, 1);
    rle.addEol();
    expect(rle.get()).toEqual([{ len: 5, color: 4 }, { len: 1, color: 8 }, { len: 0, color: 0 }]);
  });
});

function dialogStyle(): TextStDialogStyle {
  return {
    playerStyleFlag: false, regionStyles: [regionStyle()], userStyles: [],
    palette: Array.from({ length: 256 }, () => ({ y: 0, cr: 0, cb: 0, t: 0 })), totalDialog: 3,
  };
}

const dialog = (startPts: number, endPts: number, over: Partial<TextStDialog> = {}): TextStDialog => ({
  startPts, endPts, paletteUpdate: null, paletteUpdateFull: null, regions: [region([str('A')])], ...over,
});

describe('TextStRenderer (_render_textst)', () => {
  function setup() {
    const ops: OverlayOp[] = [];
    const r = new TextStRenderer({ displayFlag: () => true, onOverlay: (op) => ops.push(op), glyphs: new FakeGlyphs(), additions: false });
    return { ops, r };
  }

  it('emits init, draw and flush at the start, then wipe, hide and flush at the end', () => {
    const { ops, r } = setup();
    r.setDialogs(dialogStyle(), [dialog(100_000, 200_000)], 1);
    expect(r.update(90_000)).toEqual({ wakeupPts: null });
    expect(ops.map((o) => o.cmd)).toEqual(['init', 'draw', 'flush', 'wipe', 'hide', 'flush']);
    expect(ops[0]).toMatchObject({ pts: -1, x: 0, y: 0, w: 1920, h: 1080 });
    expect(ops[1]).toMatchObject({ pts: 100_000, x: 100, y: 800, w: 320, h: 120 });
    expect(ops[2]!.pts).toBe(100_000);
    expect(ops[3]).toMatchObject({ pts: 200_000, x: 100, y: 800, w: 320, h: 120 });
    expect(ops[5]!.pts).toBe(200_000);

    // the region image: 10 background rows, then background 10, the box row, background 10
    const img = ops[1]!.img!;
    expect(img[0]).toEqual({ len: 320, color: 0 });
    expect(img[1]).toEqual({ len: 0, color: 0 });
    const plane = new OverlayPlane(1920, 1080);
    plane.apply({ ...ops[1]!, palette: INDEX_PALETTE });
    expect(indexAt(plane, 110, 811)).toBe(5); // text box (10, 10) + glyph top 1
    expect(indexAt(plane, 109, 811)).toBe(0);
  });

  it('skips a dialog started more than 45000 ticks ago and returns the next start as wakeupPts', () => {
    const { ops, r } = setup();
    r.setDialogs(dialogStyle(), [dialog(100_000, 400_000), dialog(500_000, 600_000)], 1);
    expect(r.update(145_001)).toEqual({ wakeupPts: 500_000 });
    expect(ops).toEqual([]);
    // the second, once within a second
    expect(r.update(410_001).wakeupPts).toBeNull();
    expect(ops.map((o) => o.cmd)).toEqual(['init', 'draw', 'flush', 'wipe', 'hide', 'flush']);
    // nothing again
    ops.length = 0;
    r.update(500_000);
    expect(ops).toEqual([]);
  });

  it('skips palette updates and ended dialogs; reset closes and starts over', () => {
    const { ops, r } = setup();
    const upd = dialog(100_000, 200_000, { paletteUpdate: [], paletteUpdateFull: [] });
    r.setDialogs(dialogStyle(), [upd, dialog(100_000, 120_000)], 1);
    r.update(130_000);
    expect(ops).toEqual([]);
    r.setDialogs(dialogStyle(), [dialog(100_000, 200_000)], 1);
    r.reset();
    r.update(100_000);
    expect(r.open).toBe(true);
    ops.length = 0;
    r.reset();
    expect(ops.map((o) => o.cmd)).toEqual(['close']);
    expect(r.open).toBe(false);
  });
});

describe('TextStRenderer additions', () => {
  function setup(additions: boolean, glyphs = new FakeGlyphs()) {
    const ops: OverlayOp[] = [];
    const r = new TextStRenderer({ displayFlag: () => true, onOverlay: (op) => ops.push(op), glyphs, additions });
    return { ops, r, glyphs };
  }
  const joined = (): TextStDialogRegion => ({ ...region([str('A')]), continuousPresent: true });

  it('a continuous dialog keeps the region: no clear between the joined dialogs', () => {
    const { ops, r } = setup(true);
    r.setDialogs(dialogStyle(), [dialog(100_000, 150_000), dialog(150_000, 180_000, { regions: [joined()] })], 1);
    r.update(100_000);
    expect(ops.map((o) => `${o.cmd} ${o.pts}`)).toEqual([
      'init -1', 'draw 100000', 'flush 100000', 'draw 150000', 'flush 150000', 'wipe 180000', 'hide 0', 'flush 180000',
    ]);
  });

  it('a continuous dialog that does not start at the end of the one before is drawn as any dialog', () => {
    const { ops, r } = setup(true);
    r.setDialogs(dialogStyle(), [dialog(100_000, 150_000), dialog(150_001, 180_000, { regions: [joined()] })], 1);
    r.update(100_000);
    expect(ops.map((o) => o.cmd)).toEqual(['init', 'draw', 'flush', 'wipe', 'hide', 'flush', 'draw', 'flush', 'wipe', 'hide', 'flush']);
  });

  it('a palette update overrides the listed entries for that dialog only', () => {
    const { ops, r } = setup(true);
    const style = dialogStyle();
    const update = [{ id: 5, y: 235, cr: 128, cb: 128, t: 77 }];
    r.setDialogs(style, [dialog(100_000, 200_000, { paletteUpdate: update, paletteUpdateFull: [] }), dialog(300_000, 400_000)], 1);
    r.update(100_000);
    const draw = ops.find((o) => o.cmd === 'draw')!;
    expect(draw.palette![5]).toEqual({ y: 235, cr: 128, cb: 128, t: 77 });
    expect(draw.palette![4]).toEqual(style.palette[4]);
    expect(style.palette[5]).toEqual({ y: 0, cr: 0, cb: 0, t: 0 });
    ops.length = 0;
    r.update(300_000);
    expect(ops.find((o) => o.cmd === 'draw')!.palette).toBe(style.palette);
  });

  function userStyled(additions: boolean, pick: number | null) {
    const s = setup(additions);
    const style: TextStDialogStyle = {
      ...dialogStyle(),
      userStyles: [
        { userStyleId: 0, regionHposDelta: 0, regionVposDelta: 0, textBoxHposDelta: 0, textBoxVposDelta: 0, textBoxWidthDelta: 0, textBoxHeightDelta: 0, fontSizeDelta: 12, lineSpaceDelta: 0 },
        { userStyleId: 1, regionHposDelta: 0, regionVposDelta: -100, textBoxHposDelta: 0, textBoxVposDelta: 0, textBoxWidthDelta: 0, textBoxHeightDelta: 0, fontSizeDelta: 0, lineSpaceDelta: 0 },
        { userStyleId: 2, regionHposDelta: 5000, regionVposDelta: -5000, textBoxHposDelta: -50, textBoxVposDelta: 0, textBoxWidthDelta: 900, textBoxHeightDelta: 0, fontSizeDelta: 0, lineSpaceDelta: 0 },
      ],
    };
    s.r.setDialogs(style, [dialog(100_000, 200_000)], 1);
    s.r.selectUserStyle(pick);
    s.r.update(100_000);
    return { draw: s.ops.find((o) => o.cmd === 'draw')!, wipe: s.ops.find((o) => o.cmd === 'wipe')!, glyphs: s.glyphs };
  }

  it('user style +12 font size draws larger', () => {
    expect(userStyled(true, 0).glyphs.calls).toContain('size 0 44');
  });

  it('user style -100 region y moves the region up, and its clear with it', () => {
    const { draw, wipe } = userStyled(true, 1);
    expect(draw).toMatchObject({ x: 100, y: 700, w: 320, h: 120 });
    expect(wipe).toMatchObject({ x: 100, y: 700, w: 320, h: 120 });
  });

  it('user style deltas are clamped to the plane and the text box to the region', () => {
    const { draw } = userStyled(true, 2);
    expect(draw).toMatchObject({ x: 1920 - 320, y: 0, w: 320, h: 120 });
    // the text box: x 10 - 50 clamped to 0, width 300 + 900 clamped to the region's 320; rows are background, box, background
    expect(draw.img![0]).toEqual({ len: 320, color: 0 });
  });

  it('with additions off: palette updates are skipped, continuous dialogs clear, user styles are only recorded', () => {
    const a = setup(false);
    a.r.setDialogs(dialogStyle(), [dialog(100_000, 200_000, { paletteUpdate: [], paletteUpdateFull: [] })], 1);
    a.r.update(100_000);
    expect(a.ops).toEqual([]);

    const b = setup(false);
    b.r.setDialogs(dialogStyle(), [dialog(100_000, 150_000), dialog(150_000, 180_000, { regions: [joined()] })], 1);
    b.r.update(100_000);
    expect(b.ops.map((o) => o.cmd)).toEqual(['init', 'draw', 'flush', 'wipe', 'hide', 'flush', 'draw', 'flush', 'wipe', 'hide', 'flush']);

    const c = userStyled(false, 1);
    expect(c.draw).toMatchObject({ y: 800 });
    expect(userStyled(false, 0).glyphs.calls).not.toContain('size 0 44');
  });
});
