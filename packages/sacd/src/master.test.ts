// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildMaster } from '../../../tests/helpers/sacd-builders';
import { SacdParseError } from './error';
import { parseMaster } from './master';

describe('parseMaster', () => {
  it('reads both areas from the offsets the format measured', () => {
    const bytes = buildMaster({
      stereo: { table: 544, copy: 9000, sectors: 40 },
      multichannel: { table: 9040, copy: 20000, sectors: 41 },
      catalogueNumber: 'LR-0001',
    });
    expect(bytes[67]).toBe(544 & 0xff);
    expect(bytes[68] * 0x1000000 + bytes[69] * 0x10000 + bytes[70] * 0x100 + bytes[71]).toBe(9000);
    expect((bytes[84] << 8) | bytes[85]).toBe(40);
    expect((bytes[86] << 8) | bytes[87]).toBe(41);
    expect(parseMaster(bytes)).toEqual({
      stereo: { table: 544, copy: 9000, sectors: 40 },
      multichannel: { table: 9040, copy: 20000, sectors: 41 },
      catalogueNumber: 'LR-0001',
      charset: 1,
    });
  });

  it('gives no multichannel area when its fields are zero, and null for a blank catalogue number', () => {
    const master = parseMaster(buildMaster({ stereo: { table: 544, copy: 9000, sectors: 8 } }));
    expect(master.multichannel).toBeNull();
    expect(master.catalogueNumber).toBeNull();
    expect(master.stereo).toEqual({ table: 544, copy: 9000, sectors: 8 });
  });

  it('gives no stereo area when its table is zero', () => {
    const master = parseMaster(buildMaster({ multichannel: { table: 600, copy: 700, sectors: 8 } }));
    expect(master.stereo).toBeNull();
    expect(master.multichannel).toEqual({ table: 600, copy: 700, sectors: 8 });
  });

  it('trims trailing spaces and zeros from the catalogue number', () => {
    const bytes = buildMaster({ stereo: { table: 544, copy: 9000, sectors: 8 }, catalogueNumber: 'AB 12' });
    bytes[24 + 10] = 0;
    expect(parseMaster(bytes).catalogueNumber).toBe('AB 12');
  });

  it('does not decode a catalogue number in a character set it does not know', () => {
    const bytes = buildMaster({ stereo: { table: 544, copy: 9000, sectors: 8 }, catalogueNumber: 'AB 12', charset: 2 });
    const master = parseMaster(bytes);
    expect(master.catalogueNumber).toBeNull();
    expect(master.charset).toBe(2);
  });

  it('throws SacdParseError for a wrong signature or a short sector', () => {
    expect(() => parseMaster(buildMaster({ signature: 'SACDXXXX' }))).toThrow(SacdParseError);
    expect(() => parseMaster(buildMaster({}).subarray(0, 100))).toThrow(SacdParseError);
  });

  it('throws when an area declares a table over 255 sectors', () => {
    expect(() => parseMaster(buildMaster({ stereo: { table: 544, copy: 9000, sectors: 256 } }))).toThrow(SacdParseError);
    expect(parseMaster(buildMaster({ stereo: { table: 544, copy: 9000, sectors: 255 } })).stereo?.sectors).toBe(255);
  });

  it('throws when an area has a table but no length', () => {
    expect(() => parseMaster(buildMaster({ stereo: { table: 544, copy: 9000, sectors: 0 } }))).toThrow(SacdParseError);
  });
});
