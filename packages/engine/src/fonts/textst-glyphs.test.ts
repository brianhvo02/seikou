/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { textStRender, type TextStBitmap } from '@seikou/pg/textst-render';
import type { TextStRegionStyle } from '@seikou/pg/textst';
import { loadFreeType } from './freetype';
import { createTextStGlyphs } from './textst-glyphs';

const read = (path: string): Uint8Array => readFileSync(fileURLToPath(new URL(path, import.meta.url)));

describe('createTextStGlyphs', () => {
  it('renders "Ag" with the bundled font into a non-empty bitmap', async () => {
    const ft = await loadFreeType(read('../../wasm/freetype/freetype.wasm'));
    const glyphs = createTextStGlyphs(ft);
    expect(glyphs.addFont(new Uint8Array([1, 2, 3]))).toBe(false);
    expect(glyphs.addFont(read('../../../ass/src/default-font.ttf'))).toBe(true);
    expect(glyphs.fontCount()).toBe(1);

    const style: TextStRegionStyle = {
      regionStyleId: 0, region: { xpos: 0, ypos: 0, width: 200, height: 60 }, backgroundColor: 1,
      textBox: { xpos: 0, ypos: 0, width: 200, height: 60 }, textFlow: 1, textHalign: 1, textValign: 1,
      lineSpace: 50, fontIdRef: 0, bold: false, italic: false, outlineBorder: false, fontSize: 40, fontColor: 7,
      outlineColor: 0, outlineThickness: 0,
    };
    const bmp: TextStBitmap = { mem: new Uint8Array(200 * 60).fill(1), width: 200, height: 60, stride: 200 };
    const elems = [{ type: 'string' as const, bytes: new TextEncoder().encode('Ag') }];
    expect(textStRender(glyphs, bmp, style, { continuousPresent: false, forcedOn: false, regionStyleIdRef: 0, elems, lineCount: 1 },
      { additions: false, charCode: 1 })).toBe(true);
    const ink = bmp.mem.filter((p) => p === 7).length;
    expect(ink).toBeGreaterThan(100);
    expect(bmp.mem.every((p) => p === 1 || p === 7)).toBe(true);

    glyphs.reset();
    expect(glyphs.fontCount()).toBe(0);
    expect(ft.memoryStats().faces).toBe(0);
  });
});
