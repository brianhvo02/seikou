import { describe, expect, it } from 'vitest';
import { TextStDecoder } from './textst-decoder';
import { dialogPresentationSegment, dialogStyleSegment, textStPes } from '../test/textst-builders';

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const rect = (xpos: number, ypos: number, width: number, height: number) => ({ xpos, ypos, width, height });

function styled(totalDialog = 10): TextStDecoder {
  const d = new TextStDecoder();
  d.push(dialogStyleSegment({ regionStyles: [{ id: 0, region: rect(0, 0, 10, 10), textBox: rect(0, 0, 10, 10) }], totalDialog }));
  return d;
}

describe('TextStDecoder', () => {
  it('decodes a dialog style field for field', () => {
    const d = new TextStDecoder();
    d.push(dialogStyleSegment({
      playerStyleFlag: true,
      regionStyles: [
        {
          id: 1, region: rect(100, 800, 1720, 200), backgroundColor: 3, textBox: rect(10, 20, 1700, 160), textFlow: 1,
          textHalign: 2, textValign: 3, lineSpace: 60, fontIdRef: 7, fontStyle: 5, fontSize: 48, fontColor: 9,
          outlineColor: 4, outlineThickness: 2,
        },
        { id: 2, region: rect(1, 2, 3, 4), textBox: rect(5, 6, 7, 8) },
      ],
      userStyles: [
        { id: 1, regionHpos: -20, regionVpos: 30, textBoxHpos: 1, textBoxVpos: -2, textBoxWidth: 300, textBoxHeight: -400, fontSize: -4, lineSpace: 8 },
        { id: 2 },
      ],
      palette: [{ id: 3, y: 16, cr: 128, cb: 128, t: 0 }, { id: 9, y: 235, cr: 120, cb: 130, t: 255 }],
      totalDialog: 12,
    }));
    const s = d.style!;
    expect(d.errors).toBe(0);
    expect(s.playerStyleFlag).toBe(true);
    expect(s.totalDialog).toBe(12);
    expect(s.regionStyles).toHaveLength(2);
    expect(s.regionStyles[0]).toEqual({
      regionStyleId: 1, region: rect(100, 800, 1720, 200), backgroundColor: 3, textBox: rect(10, 20, 1700, 160),
      textFlow: 1, textHalign: 2, textValign: 3, lineSpace: 60, fontIdRef: 7, bold: true, italic: false, outlineBorder: true,
      fontSize: 48, fontColor: 9, outlineColor: 4, outlineThickness: 2,
    });
    expect(s.regionStyles[1].region).toEqual(rect(1, 2, 3, 4));
    expect(s.userStyles[0]).toEqual({
      userStyleId: 1, regionHposDelta: -20, regionVposDelta: 30, textBoxHposDelta: 1, textBoxVposDelta: -2,
      textBoxWidthDelta: 300, textBoxHeightDelta: -400, fontSizeDelta: -4, lineSpaceDelta: 8,
    });
    expect(s.userStyles[1].regionHposDelta).toBe(0);
    expect(s.palette).toHaveLength(256);
    expect(s.palette[9]).toEqual({ y: 235, cr: 120, cb: 130, t: 255 });
    expect(s.palette[0]).toEqual({ y: 0, cr: 0, cb: 0, t: 0 });
  });

  it('decodes a dialog with text, newline, size, colour, style and reset', () => {
    const d = styled();
    d.push(dialogPresentationSegment({
      startPts: 2 ** 32 + 5, endPts: 2 ** 32 + 90000,
      regions: [{
        continuousPresent: true, forcedOn: false, regionStyleIdRef: 0, elems: [
          { type: 'fontId', id: 2 },
          { type: 'fontSize', size: 40 },
          { type: 'fontColor', color: 6 },
          { type: 'fontStyle', bold: true, italic: true, outlineColor: 1, outlineThickness: 3 },
          { type: 'string', bytes: enc('Hello') },
          { type: 'newline' },
          { type: 'string', bytes: enc('World') },
          { type: 'resetStyle' },
        ],
      }],
    }));
    expect(d.errors).toBe(0);
    const dlg = d.dialogs[0];
    expect(dlg.startPts).toBe(2 ** 32 + 5);
    expect(dlg.endPts).toBe(2 ** 32 + 90000);
    expect(dlg.paletteUpdate).toBeNull();
    const r = dlg.regions[0];
    expect(r.continuousPresent).toBe(true);
    expect(r.forcedOn).toBe(false);
    expect(r.regionStyleIdRef).toBe(0);
    expect(r.lineCount).toBe(2);
    expect(r.elems).toEqual([
      { type: 'fontId', fontIdRef: 2 },
      { type: 'fontSize', fontSize: 40 },
      { type: 'fontColor', fontColor: 6 },
      { type: 'fontStyle', bold: true, italic: true, outlineBorder: false, outlineColor: 1, outlineThickness: 3 },
      { type: 'string', bytes: enc('Hello') },
      { type: 'newline' },
      { type: 'string', bytes: enc('World') },
      { type: 'resetStyle' },
    ]);
  });

  it('keeps only the listed entries of a palette update, and libbluray\'s zero-filled table beside them', () => {
    const d = styled();
    d.push(dialogPresentationSegment({
      startPts: 0, endPts: 1, paletteUpdate: [{ id: 4, y: 1, cr: 2, cb: 3, t: 4 }, { id: 200, y: 5, cr: 6, cb: 7, t: 8 }], regions: [],
    }));
    const dlg = d.dialogs[0];
    expect(dlg.paletteUpdate).toEqual([{ id: 4, y: 1, cr: 2, cb: 3, t: 4 }, { id: 200, y: 5, cr: 6, cb: 7, t: 8 }]);
    expect(dlg.paletteUpdateFull).toHaveLength(256);
    expect(dlg.paletteUpdateFull![200]).toEqual({ y: 5, cr: 6, cb: 7, t: 8 });
    expect(dlg.paletteUpdateFull![0]).toEqual({ y: 0, cr: 0, cb: 0, t: 0 });
    expect(dlg.regions).toHaveLength(0);
  });

  it('decodes two regions and refuses three', () => {
    const d = styled();
    const region = (id: number) => ({ regionStyleIdRef: id, elems: [{ type: 'string' as const, bytes: enc('x') }] });
    d.push(dialogPresentationSegment({ startPts: 0, endPts: 1, regions: [region(0), region(1)] }));
    expect(d.dialogs[0].regions.map((r) => r.regionStyleIdRef)).toEqual([0, 1]);
    d.push(dialogPresentationSegment({ startPts: 0, endPts: 1, regions: [region(0), region(1), region(2)] }));
    expect(d.dialogs).toHaveLength(1);
    expect(d.errors).toBe(1);
  });

  it('skips a byte with no escape and an unknown marker', () => {
    const d = styled();
    d.push(dialogPresentationSegment({
      startPts: 0, endPts: 1, regions: [{
        regionStyleIdRef: 0, elems: [
          { type: 'raw', bytes: Uint8Array.of(0x41) },
          { type: 'unknown', marker: 0x77, body: Uint8Array.of(1, 2, 3) },
          { type: 'string', bytes: enc('ok') },
        ],
      }],
    }));
    expect(d.errors).toBe(0);
    expect(d.dialogs[0].regions[0].elems).toEqual([{ type: 'string', bytes: enc('ok') }]);
  });

  it('clears earlier dialogs when a new style arrives, and refuses dialogs without room or a style', () => {
    const d = new TextStDecoder();
    d.push(dialogPresentationSegment({ startPts: 0, endPts: 1, regions: [] }));
    expect(d.errors).toBe(1);
    d.push(dialogStyleSegment({ regionStyles: [], totalDialog: 1 }));
    d.push(dialogPresentationSegment({ startPts: 0, endPts: 1, regions: [] }));
    d.push(dialogPresentationSegment({ startPts: 2, endPts: 3, regions: [] }));
    expect(d.dialogs).toHaveLength(1);
    expect(d.errors).toBe(2);
    d.push(dialogStyleSegment({ regionStyles: [], totalDialog: 3 }));
    expect(d.dialogs).toHaveLength(0);
    d.reset();
    expect(d.style).toBeNull();
  });

  it('counts a truncated segment as an error and a PES payload starts at byte 6', () => {
    const d = new TextStDecoder();
    const seg = dialogStyleSegment({ regionStyles: [], totalDialog: 2 });
    d.push(seg.subarray(0, seg.length - 3));
    expect(d.errors).toBe(1);
    expect(d.style).toBeNull();
    d.push(textStPes(seg).subarray(6));
    expect(d.style?.totalDialog).toBe(2);
  });
});
