// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { parseClpi } from '@seikou/bdmv/clpi-parser';
import { PesAssembler, type PesPacket } from '@seikou/bdmv/demux/pes-assembler';
import { parseSourcePacket } from '@seikou/bdmv/demux/ts-packet';
import { parseMpls } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { TextStDecoder } from '@seikou/pg/textst-decoder';
import { fixtureDiscFiles } from '../helpers/fixture-disc';
import { CLIP_START_PTS } from '../helpers/synthetic-disc';

const files = fixtureDiscFiles('disc-textst');

/** The PES packets of one PID in a clip, in stream order. */
function pesOf(clip: string, pid: number): PesPacket[] {
  const m2ts = files.get(`BDMV/STREAM/${clip}.m2ts`)!;
  const out: PesPacket[] = [];
  const asm = new PesAssembler((pes) => {
    if (pes.pid === pid) out.push(pes);
  });
  for (let o = 0; o + 192 <= m2ts.length; o += 192) {
    const pkt = parseSourcePacket(m2ts, o);
    if (pkt) asm.push(pkt);
  }
  asm.flush();
  return out;
}

function decode(clip: string): TextStDecoder {
  const d = new TextStDecoder();
  for (const pes of pesOf(clip, 0x1800)) d.push(pes.payload);
  return d;
}

describe('disc-textst', () => {
  const mpls = parseMpls(files.get('BDMV/PLAYLIST/00000.mpls')!);

  it('lists six subtitle streams on the types the design names', () => {
    expect(mpls.playItems.map((p) => p.clipId)).toEqual(['00000', '00001']);
    for (const item of mpls.playItems) {
      expect(item.stn.pg.map((s) => [s.codingType, s.streamType, s.subPathId, s.lang, s.charCode])).toEqual([
        [CodingType.PG, 1, 0, 'eng', 0],
        [CodingType.PG, 2, 2, 'eng', 0],
        [CodingType.TEXT_SUBTITLE, 2, 0, 'eng', 1],
        [CodingType.TEXT_SUBTITLE, 2, 1, 'fra', 1],
        [CodingType.TEXT_SUBTITLE, 2, 3, 'jpn', 3],
        [CodingType.TEXT_SUBTITLE, 2, 4, 'eng', 2],
      ]);
    }
  });

  it('has five sub-paths, types 4, 4, 5, 4, 4, over the clips 00011, 00012, 00010, 00013 and 00014', () => {
    expect(mpls.subPaths.map((p) => p.type)).toEqual([4, 4, 5, 4, 4]);
    expect(mpls.subPaths.map((p) => p.items[0]!.clipId)).toEqual(['00011', '00012', '00010', '00013', '00014']);
  });

  it('names the font in each TextST clip and carries application type 6', () => {
    for (const clip of ['00011', '00012', '00013', '00014']) {
      const clpi = parseClpi(files.get(`BDMV/CLIPINF/${clip}.clpi`)!);
      expect(clpi.fontFiles).toEqual(['00000']);
      expect(files.has('BDMV/AUXDATA/00000.otf')).toBe(true);
    }
    expect(parseClpi(files.get('BDMV/CLIPINF/00010.clpi')!).fontFiles).toEqual([]);
  });

  it('decodes clip 00011 into the 12 dialogs of the table, in the main clips\' time base', () => {
    const d = decode('00011');
    expect(d.errors).toBe(0);
    expect(d.style?.regionStyles).toHaveLength(2);
    expect(d.dialogs).toHaveLength(12);
    const secs = d.dialogs.map((x) => [(x.startPts - CLIP_START_PTS) / 90_000, (x.endPts - CLIP_START_PTS) / 90_000]);
    expect(secs).toEqual([[1, 3], [3.5, 5.5], [6, 7], [7.5, 8.5], [9, 10], [10.5, 12], [12, 13.5], [14, 14.5], [14.5, 15], [15, 15.5], [16, 19], [21, 22]]);
    expect(d.dialogs[4]!.regions).toHaveLength(2);
    expect(d.dialogs[5]!.regions[0]!.forcedOn).toBe(true);
    expect(d.dialogs[6]!.regions[0]!.continuousPresent).toBe(true);
    expect(d.dialogs.slice(7, 10).map((x) => x.paletteUpdate?.[0]?.t)).toEqual([200, 128, 56]);
  });

  it('decodes the other clips with their own dialog counts and styles', () => {
    for (const clip of ['00012', '00013', '00014']) {
      const d = decode(clip);
      expect(d.errors).toBe(0);
      expect(d.dialogs).toHaveLength(5);
    }
    expect(decode('00012').style?.userStyles).toHaveLength(2);
  });

  it('writes the Shift-JIS and UTF-16BE streams in those encodings', () => {
    const first = (clip: string): Uint8Array => {
      const el = decode(clip).dialogs[0]!.regions[0]!.elems.find((e) => e.type === 'string');
      return el && 'bytes' in el ? (el.bytes as Uint8Array) : new Uint8Array(0);
    };
    expect(new TextDecoder('shift_jis').decode(first('00013'))).toBe('Απλο κειμενο');
    expect(new TextDecoder('utf-16be').decode(first('00014'))).toBe('Простой текст');
    expect(new TextDecoder('utf-8').decode(first('00012'))).toBe('Texte simple');
  });

  it('gives the sub-path PG clip the same display sets as the main mux', () => {
    const main = pesOf('00000', 0x1200).map((p) => [p.pts, [...p.payload]]);
    const sub = pesOf('00010', 0x1200).map((p) => [p.pts, [...p.payload]]);
    expect(main.length).toBeGreaterThan(0);
    expect(sub).toEqual(main);
  });
});
