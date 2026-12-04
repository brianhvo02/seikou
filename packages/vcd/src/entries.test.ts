// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildEntries } from '../../../tests/helpers/vcd-builders';
import { parseEntries } from './entries';
import { VcdParseError } from './error';

describe('parseEntries', () => {
  it('reads the measured table: tracks and disc addresses, the 150-sector lead taken off', () => {
    const bytes = buildEntries([[2, 3450], [3, 4052], [4, 6688], [4, 40_000]]);
    // 3450 sectors on, with the lead, is 00:48:00
    expect([...bytes.subarray(12, 16)]).toEqual([0x02, 0x00, 0x48, 0x00]);
    expect(parseEntries(bytes)).toEqual([{ track: 2, lba: 3450 }, { track: 3, lba: 4052 }, { track: 4, lba: 6688 }, { track: 4, lba: 40_000 }]);
  });

  it('drops an entry out of order, one naming track 0, one before the disc starts and one that is not decimal', () => {
    const bytes = buildEntries([[2, 3450], [2, 3000], [0, 5000], [3, 6000], [2, 7000], [3, 8000]]);
    bytes.set([0x03, 0x00, 0x01, 0x00], 12 + 6 * 4); // 00:01:00 is before address 0
    bytes.set([0x03, 0x0a, 0x10, 0x00], 12 + 7 * 4); // a minute that is no decimal digit pair
    bytes[11] = 8;
    expect(parseEntries(bytes)).toEqual([{ track: 2, lba: 3450 }, { track: 3, lba: 6000 }, { track: 3, lba: 8000 }]);
  });

  it('reads at most 500 entries', () => {
    const many = new Uint8Array(12 + 600 * 4);
    many.set(buildEntries([]).subarray(0, 12));
    many.set([0x02, 0x58], 10);
    for (let i = 0; i < 600; i++) many.set([0x02, 0x10, 0x00, 0x00], 12 + i * 4);
    expect(parseEntries(many).length).toBe(500);
  });

  it('refuses another identifier and a table shorter than its count', () => {
    const bytes = buildEntries([[2, 3450], [3, 4052]]);
    expect(() => parseEntries(bytes.subarray(0, 18))).toThrow(VcdParseError);
    expect(() => parseEntries(bytes.subarray(0, 8))).toThrow(VcdParseError);
    bytes[0] = 0x58;
    expect(() => parseEntries(bytes)).toThrow(VcdParseError);
  });

  it('takes an empty table', () => {
    expect(parseEntries(buildEntries([]))).toEqual([]);
  });
});
