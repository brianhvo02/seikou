// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { buildInfo } from '../../../tests/helpers/vcd-builders';
import { VcdParseError } from './error';
import { parseInfo } from './info';

describe('parseInfo', () => {
  it('reads the measured table: Video CD 1.1, volume 1 of 2', () => {
    expect(parseInfo(buildInfo({ volumes: 2, volume: 1 }))).toEqual({ kind: 'vcd', version: 'Video CD 1.1', volume: 1, volumes: 2 });
    expect(parseInfo(buildInfo({ volumes: 2, volume: 2 }))).toMatchObject({ volume: 2, volumes: 2 });
  });

  it('names the versions it knows and leaves the others plain', () => {
    expect(parseInfo(buildInfo({ version: 2, profile: 0 })).version).toBe('Video CD 2.0');
    expect(parseInfo(buildInfo({ version: 1, profile: 0 })).version).toBe('Video CD 1.0');
    expect(parseInfo(buildInfo({ version: 7, profile: 9 })).version).toBe('Video CD');
  });

  it('knows a Super Video CD by its identifier, with the volume numbers at the same place', () => {
    expect(parseInfo(buildInfo({ id: 'SUPERVCD', version: 1, profile: 0, volumes: 3, volume: 2 }))).toEqual({ kind: 'svcd', version: 'Super Video CD', volume: 2, volumes: 3 });
    expect(parseInfo(buildInfo({ id: 'HQ-VCD  ' })).kind).toBe('svcd');
  });

  it('never returns the album id', () => {
    expect(JSON.stringify(parseInfo(buildInfo()))).not.toContain('SEIKOU');
  });

  it('makes sense of volume numbers that make none', () => {
    expect(parseInfo(buildInfo({ volumes: 0, volume: 0 }))).toMatchObject({ volume: 1, volumes: 1 });
    expect(parseInfo(buildInfo({ volumes: 2, volume: 5 }))).toMatchObject({ volume: 5, volumes: 5 });
  });

  it('refuses another identifier and a table cut short', () => {
    expect(() => parseInfo(buildInfo({ id: 'VIDEO_DVD' }))).toThrow(VcdParseError);
    expect(() => parseInfo(buildInfo().subarray(0, 20))).toThrow(VcdParseError);
    expect(() => parseInfo(new Uint8Array(0))).toThrow(VcdParseError);
  });
});
