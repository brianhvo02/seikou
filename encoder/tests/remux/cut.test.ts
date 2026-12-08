// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { cutDecodeOrder, RemuxCutError, type CutUnit } from '../../src/remux/cut';

type Unit = CutUnit & { name: string };

/** Units from names in decode order: `I` a key frame, `P` a reference, `B` neither, then the frame number. */
function units(text: string): Unit[] {
  return text.split(' ').map((name) => ({ name, frame: Number(name.slice(1)), key: name[0] === 'I', reference: name[0] !== 'B' }));
}

async function* stream<U>(items: U[]): AsyncGenerator<U> {
  yield* items;
}

async function cut(text: string, start: number, end: number, holdTrailing = true): Promise<string> {
  const out: string[] = [];
  for await (const u of cutDecodeOrder(stream(units(text)), start, end, () => 'Chapter 2 at 0:00:02.002', holdTrailing)) out.push(u.name);
  return out.join(' ');
}

describe('cutDecodeOrder', () => {
  it('cuts a closed GOP exactly', async () => {
    expect(await cut('I0 P3 B1 B2 P6 B4 B5 I7', 0, 7)).toBe('I0 P3 B1 B2 P6 B4 B5');
  });

  it('drops leading pictures', async () => {
    expect(await cut('I3 B1 B2 P6 B4 B5', 3, 7)).toBe('I3 P6 B4 B5');
  });

  it('keeps a trailing reference a kept picture needs', async () => {
    expect(await cut('I0 P3 B1 B2 P6 B4 B5 I9', 0, 5)).toBe('I0 P3 B1 B2 P6 B4');
  });

  it('holds only reference pictures past the end', async () => {
    expect(await cut('I0 P3 B1 B2 P6 B5 B4', 0, 5)).toBe('I0 P3 B1 B2 P6 B4');
  });

  it('ends at the first trailing reference when another segment follows', async () => {
    expect(await cut('I0 P3 B1 B2 P6 B4 B5 I9', 0, 5, false)).toBe('I0 P3 B1 B2');
    expect(await cut('I0 P3 B1 B2 B5 P4 I9', 0, 5, false)).toBe('I0 P3 B1 B2 P4');
  });

  it('drops trailing pictures nothing kept needs', async () => {
    expect(await cut('I0 P3 B1 B2 P6', 0, 3)).toBe('I0 P3 B1 B2');
  });

  it('skips the units before the start', async () => {
    expect(await cut('I0 P1 P2 I3 P4', 3, 5)).toBe('I3 P4');
  });

  it('refuses a start that is not a key frame', async () => {
    await expect(cut('P0 P1', 0, 2)).rejects.toThrow(RemuxCutError);
    await expect(cut('P0 P1', 0, 2)).rejects.toThrow("Chapter 2 at 0:00:02.002 does not start on a key frame, so it can't be cut without re-encoding.");
  });

  it('refuses a start no unit has', async () => {
    await expect(cut('I0 P2 P3', 1, 3)).rejects.toThrow(RemuxCutError);
    await expect(cut('I0', 1, 3)).rejects.toThrow(RemuxCutError);
  });
});
