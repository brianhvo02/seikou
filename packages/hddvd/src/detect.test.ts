// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { detectHdDvd } from './detect';

const disc = (files: Record<string, string[]>) => {
  const calls: string[] = [];
  const list = (dir: string): string[] => {
    calls.push(dir);
    return files[dir] ?? [];
  };
  return { list, calls };
};

describe('detectHdDvd', () => {
  it('picks the highest-numbered playlist', () => {
    const { list } = disc({ ADV_OBJ: ['VPLST000.XPL', 'VPLST002.XPL', 'VPLST001.XPL', 'menus.aca'], HVDVD_TS: ['A.EVO'] });
    expect(detectHdDvd(list)).toEqual({ kind: 'advanced', playlist: 'ADV_OBJ/VPLST002.XPL' });
  });

  it('ignores a backup and matches the name in any case, keeping the name as it is on disc', () => {
    const { list } = disc({ ADV_OBJ: ['vplst000.xpl', 'VPLST001.BAK', 'VPLST9.XPL', 'XVPLST005.XPL'], HVDVD_TS: ['A.EVO'] });
    expect(detectHdDvd(list)).toEqual({ kind: 'advanced', playlist: 'ADV_OBJ/vplst000.xpl' });
  });

  it('calls a disc with streams and no playlist standard content', () => {
    const { list } = disc({ HVDVD_TS: ['HV000I01.IFO', 'HV001M01.EVO'] });
    expect(detectHdDvd(list)).toEqual({ kind: 'standard' });
  });

  it('answers null for a disc that is not an HD DVD, after one directory check', () => {
    const { list, calls } = disc({ BDMV: ['index.bdmv'], VIDEO_TS: ['VIDEO_TS.IFO'] });
    expect(detectHdDvd(list)).toBeNull();
    expect(calls).toEqual(['HVDVD_TS']);
  });
});
