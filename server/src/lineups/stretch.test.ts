// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { folderDiscSource } from '../levels/level-discs';
import { loadDisc } from '../levels/level-version';
import { stretchPieces } from './stretch';

const disc = async (name: string) => loadDisc(name, folderDiscSource(`fixtures/synthetic/${name}`, { id: name, name }));

describe('stretchPieces', () => {
  it('gives a whole playlist one piece per play item, each from its clip start to its end', async () => {
    const s = stretchPieces(await disc('disc1'), { discId: 'disc1', playlistId: '00000' });
    expect(s.pieces.map((p) => [p.clipPath, p.fromByte, p.toByte, p.inPts90, p.outPts90])).toEqual([
      ['BDMV/STREAM/00001.M2TS', 0, null, 900_000, 1_260_000],
      ['BDMV/STREAM/00002.M2TS', 0, null, 900_000, 1_260_000],
    ]);
    expect([s.fpsNum, s.fpsDen, s.durationS]).toEqual([24000, 1001, 8]);
  });

  it('cuts a stretch inside the second play item to that item, with its own in and out times', async () => {
    const s = stretchPieces(await disc('disc1'), { discId: 'disc1', playlistId: '00000', startS: 5, endS: 6 });
    expect(s.pieces).toHaveLength(1);
    expect([s.pieces[0]!.clipPath, s.pieces[0]!.inPts90, s.pieces[0]!.outPts90]).toEqual(['BDMV/STREAM/00002.M2TS', 990_000, 1_080_000]);
    expect(s.durationS).toBe(1);
  });

  it('starts a stretch deep in a long clip at an entry point before it and ends past it, on packet boundaries', async () => {
    const s = stretchPieces(await disc('disc-pair-jp'), { discId: 'disc-pair-jp', playlistId: '00000', startS: 300, endS: 600 });
    const [piece] = s.pieces;
    expect(piece!.inPts90).toBe(900_000 + 300 * 90_000);
    expect(piece!.fromByte).toBeGreaterThan(5_000_000);
    expect(piece!.fromByte).toBeLessThan(6_500_000);
    expect(piece!.fromByte % 192).toBe(0);
    expect(piece!.toByte).toBeNull();
  });

  it('crosses play items when the stretch does', async () => {
    const s = stretchPieces(await disc('disc1'), { discId: 'disc1', playlistId: '00000', startS: 3, endS: 5 });
    expect(s.pieces.map((p) => [p.inPts90, p.outPts90])).toEqual([[1_170_000, 1_260_000], [900_000, 990_000]]);
  });

  it('throws for a playlist the disc does not have, and for a stretch outside it', async () => {
    const info = await disc('disc1');
    expect(() => stretchPieces(info, { discId: 'disc1', playlistId: '00009' })).toThrow(/playlist/);
    expect(() => stretchPieces(info, { discId: 'disc1', playlistId: '00000', startS: 9, endS: 10 })).toThrow(/stretch/);
  });
});
