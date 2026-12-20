// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { watchedDiscs } from './watched';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lineup-watched-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function place(person: string, key: string, atS: number): void {
  const folder = join(dir, 'users', person, 'playback');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${key}.json`), '{}');
  utimesSync(join(folder, `${key}.json`), atS, atS);
}

const FINGERPRINT = 'A'.repeat(32);
const library = { evidence: () => [{ discId: '1111111111111111', fingerprint: FINGERPRINT }, { discId: '2222222222222222', fingerprint: FINGERPRINT }, { discId: '3333333333333333', fingerprint: 'B'.repeat(32) }] };

describe('watchedDiscs', () => {
  it('gives each disc the latest time anybody saved a place on it, by either kind of key', () => {
    place('p1', `f.${FINGERPRINT}`, 100);
    place('p2', `f.${FINGERPRINT}`, 300);
    place('p1', 'd.4444444444444444', 200);
    place('p1', 'e.anilist-1.3', 900); // an encode: no disc
    place('p1', 'junk', 950);
    expect([...watchedDiscs(dir, library)].sort()).toEqual([['1111111111111111', 300_000], ['2222222222222222', 300_000], ['4444444444444444', 200_000]]);
  });

  it('is empty with nobody yet', () => {
    expect(watchedDiscs(dir, library).size).toBe(0);
  });
});
