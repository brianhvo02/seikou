// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync, readdirSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Fingerprints } from '@seikou/lineup';
import { LineUpStore, pairKey } from './store';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lineups-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const prints = (frames: number, fill: number): Fingerprints => ({ fpsNum: 24000, fpsDen: 1001, frames: Array.from({ length: frames }, (_, i) => new Int8Array(2304).fill(fill + (i % 3) - 1)) });

describe('LineUpStore', () => {
  it('keeps each kind of answer and gives it back', () => {
    const store = new LineUpStore(dir, 1 << 20);
    store.put('a', { state: 'ready', offsetFrames: -12, fpsNum: 24000, fpsDen: 1001 }, 5);
    store.put('b', { state: 'refused', code: 'differs', atMs: 61_000 }, 6);
    store.put('c', { state: 'refused', code: 'failed' }, 7);
    const again = new LineUpStore(dir, 1 << 20);
    expect(again.get('a')).toEqual({ value: { state: 'ready', offsetFrames: -12, fpsNum: 24000, fpsDen: 1001 }, at: 5 });
    expect(again.get('b')).toEqual({ value: { state: 'refused', code: 'differs', atMs: 61_000 }, at: 6 });
    expect(again.get('c')).toEqual({ value: { state: 'refused', code: 'failed' }, at: 7 });
    expect(again.get('d')).toBeNull();
  });

  it('reads a file cut short, or one that is not an answer, as nothing kept', () => {
    const store = new LineUpStore(dir, 1 << 20);
    store.put('a', { state: 'ready', offsetFrames: 3, fpsNum: 24, fpsDen: 1 }, 1);
    truncateSync(join(dir, 'a.json'), 10);
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ v: 1, at: 1, value: { state: 'ready', offsetFrames: 'x' } }));
    expect(store.get('a')).toBeNull();
    expect(store.get('b')).toBeNull();
    expect(readdirSync(dir).filter((n) => n.includes('.tmp'))).toEqual([]);
  });

  it('refuses a key that is not a plain name', () => {
    expect(() => new LineUpStore(dir, 1).put('../x', { state: 'refused', code: 'failed' }, 1)).toThrow();
    expect(new LineUpStore(dir, 1).get('../x')).toBeNull();
  });

  it('keeps fingerprints bit for bit', () => {
    const store = new LineUpStore(dir, 1 << 20);
    const f = prints(7, 5);
    store.keepFingerprints('s1', f);
    expect(new LineUpStore(dir, 1 << 20).fingerprints('s1')).toEqual(f);
    expect(store.fingerprints('s2')).toBeNull();
  });

  it('reads fingerprints cut short as none', () => {
    const store = new LineUpStore(dir, 1 << 20);
    store.keepFingerprints('s1', prints(7, 5));
    truncateSync(join(dir, 'fingerprints', 's1.bin'), 5000);
    expect(store.fingerprints('s1')).toBeNull();
  });

  it('drops the oldest fingerprints past its bound, never the ones just kept', () => {
    const store = new LineUpStore(dir, 2 * (20 + 4 * 2304) + 100);
    store.keepFingerprints('old', prints(4, 1));
    utimesSync(join(dir, 'fingerprints', 'old.bin'), new Date(1000), new Date(1000));
    store.keepFingerprints('mid', prints(4, 2));
    utimesSync(join(dir, 'fingerprints', 'mid.bin'), new Date(2000), new Date(2000));
    store.keepFingerprints('new', prints(4, 3));
    expect(readdirSync(join(dir, 'fingerprints')).sort()).toEqual(['mid.bin', 'new.bin']);
    const tiny = new LineUpStore(dir, 10);
    tiny.keepFingerprints('big', prints(4, 4));
    expect(readdirSync(join(dir, 'fingerprints'))).toEqual(['big.bin']);
  });
});

describe('pairKey', () => {
  it('changes with either stamp and with the order of the sides', () => {
    const a = pairKey('s1', 's2');
    expect(a).toMatch(/^[0-9a-f]{40}$/);
    expect(pairKey('s1', 's2')).toBe(a);
    expect(new Set([a, pairKey('s1', 's3'), pairKey('s0', 's2'), pairKey('s2', 's1')]).size).toBe(4);
  });
});
