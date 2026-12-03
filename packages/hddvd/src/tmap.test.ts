// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildTimeMap } from '../../../tests/helpers/hddvd-builders';
import { HdDvdParseError } from './error';
import { parseTimeMap, unitAt, unitAtTime } from './tmap';

const FIELD_US = 1_001_000 / 60;

describe('parseTimeMap', () => {
  const map = parseTimeMap(
    buildTimeMap([
      { packs: 84, fields: 32, firstRef: 7 },
      { packs: 95, fields: 35, firstRef: 0x7ff },
      { packs: 98, fields: 35 },
    ]),
  );

  it('gives each unit its first pack and its start time from the sizes and durations before it', () => {
    expect(map.units.map((u) => [u.pack, u.packs])).toEqual([[0, 84], [84, 95], [179, 98]]);
    expect(map.units.map((u) => u.startUs)).toEqual([0, Math.round(32 * FIELD_US), Math.round(67 * FIELD_US)]);
    expect(map.units[1]!.durationUs).toBe(Math.round(67 * FIELD_US) - Math.round(32 * FIELD_US));
    expect(map.packs).toBe(277);
    expect(map.durationUs).toBe(Math.round(102 * FIELD_US));
    expect(map.vti).toBe('HVA00001.VTI');
  });

  it('reads sizes of 13 bits and durations of 8, whatever the first-reference bits hold', () => {
    const big = parseTimeMap(buildTimeMap([{ packs: 8191, fields: 255, firstRef: 0x7ff }, { packs: 1, fields: 1, firstRef: 0 }]));
    expect(big.units.map((u) => u.packs)).toEqual([8191, 1]);
    expect(big.units[1]!.startUs).toBe(Math.round(255 * FIELD_US));
  });

  it('keeps start times exact over a long clip (no drift from rounding each unit)', () => {
    const long = parseTimeMap(buildTimeMap(Array.from({ length: 9000 }, () => ({ packs: 700, fields: 35 }))));
    expect(long.units[8999]!.startUs).toBe(Math.round(8999 * 35 * FIELD_US));
  });

  it.each([
    ['a file shorter than its header', (b: Uint8Array) => b.subarray(0, 100)],
    ['a wrong identifier', (b: Uint8Array) => b.fill(0x20, 0, 4)],
    ['entries that run past the end', (b: Uint8Array) => b.subarray(0, 0x1a0 + 6)],
    ['an entry offset inside the header', (b: Uint8Array) => (new DataView(b.buffer).setUint32(0x180, 4), b)],
  ])('throws HdDvdParseError for %s', (_, damage) => {
    const bytes = buildTimeMap([{ packs: 84, fields: 32 }, { packs: 95, fields: 35 }]);
    expect(() => parseTimeMap(damage(bytes))).toThrow(HdDvdParseError);
  });

  it('accepts a map with no units', () => {
    expect(parseTimeMap(buildTimeMap([])).units).toEqual([]);
  });
});

describe('unitAt and unitAtTime', () => {
  const map = parseTimeMap(buildTimeMap([{ packs: 84, fields: 32 }, { packs: 95, fields: 35 }, { packs: 98, fields: 35 }]));

  it('finds the unit holding a pack', () => {
    expect([0, 83, 84, 178, 179, 276].map((pack) => unitAt(map, pack))).toEqual([0, 0, 1, 1, 2, 2]);
  });

  it('clamps a pack outside the file', () => {
    expect(unitAt(map, -5)).toBe(0);
    expect(unitAt(map, 5000)).toBe(2);
  });

  it('finds the unit playing at a time, clamped to the clip', () => {
    const second = map.units[1]!.startUs;
    expect([-1, 0, second - 1, second, map.durationUs - 1, map.durationUs + 5e6].map((us) => unitAtTime(map, us))).toEqual([0, 0, 0, 1, 2, 2]);
  });

  it('answers -1 for a map with no units', () => {
    const empty = parseTimeMap(buildTimeMap([]));
    expect(unitAt(empty, 0)).toBe(-1);
    expect(unitAtTime(empty, 0)).toBe(-1);
  });
});
