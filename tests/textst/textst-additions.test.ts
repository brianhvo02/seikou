// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * TextST with Seikou's additions to libbluray on (outline, italic, character codes, continuous dialogs, palette updates,
 * user styles): every TextST clip of disc-textst rendered on FreeType must give the plane hashes
 * scripts/make-textst-goldens.ts committed in golden/additions.json. libbluray draws none of these, so the hashes pin
 * our own behaviour; the checks after them make sure the golden says what each case is for.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OverlayPlane } from '@seikou/pg/overlay-plane';
import { additionsCases, ROOT, type AdditionsCase } from './support';

const golden = JSON.parse(readFileSync(new URL('./golden/additions.json', import.meta.url), 'utf8')) as { cases: AdditionsCase[] };
const EMPTY = new OverlayPlane(1920, 1080).hash();
const byKey = (clip: string, userStyle: number | null): AdditionsCase =>
  golden.cases.find((c) => c.clip === clip && c.userStyle === userStyle)!;

describe('TextST additions (disc-textst)', () => {
  it('renders every clip and user style as the golden has it', async () => {
    const cases = await additionsCases(new URL('fixtures/synthetic/disc-textst/', ROOT));
    expect(cases).toEqual(golden.cases);
  }, 120_000);

  it('covers the four TextST clips in their character codes, and both user styles of clip 00012', () => {
    expect(golden.cases.map((c) => [c.clip, c.charCode, c.userStyle])).toEqual([
      ['00011', 1, null], ['00012', 1, null], ['00012', 1, 0], ['00012', 1, 1], ['00013', 3, null], ['00014', 2, null],
    ]);
    for (const c of golden.cases) {
      expect(c.errors).toBe(0);
      for (const d of c.dialogs) expect(d.shown).not.toBe(EMPTY);
    }
  });

  it('a continuous dialog is on the plane at the end of the one it continues; others clear', () => {
    const d = byKey('00011', null).dialogs;
    expect(d[5]!.ended).toBe(d[6]!.shown); // the forced caption carries on
    expect(d[7]!.ended).toBe(d[8]!.shown); // the fade
    expect(d[8]!.ended).toBe(d[9]!.shown);
    for (const i of [0, 1, 2, 3, 4, 6, 9, 10, 11]) expect(d[i]!.ended).toBe(EMPTY);
  });

  it('each step of the palette fade differs', () => {
    const d = byKey('00011', null).dialogs;
    expect(new Set([d[7]!.shown, d[8]!.shown, d[9]!.shown]).size).toBe(3);
  });

  it('each user style changes every dialog', () => {
    const plain = byKey('00012', null).dialogs;
    for (const style of [0, 1]) {
      byKey('00012', style).dialogs.forEach((d, i) => expect(d.shown).not.toBe(plain[i]!.shown));
    }
  });
});
