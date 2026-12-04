// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { EvoReader } from '@seikou/hddvd/evo';
import { SubpictureAssembler } from '@seikou/hddvd/subpicture';
import { parseTimeMap } from '@seikou/hddvd/tmap';
import { avcAu } from './helpers/h264-units';
import { buildTimeMap, encodeSubpicture, PACK } from './helpers/hddvd-builders';
import { muxEvo, type EvoClipSpec } from './helpers/ps-muxer';

const concat = (parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

const FRAME = 3003;
const START = 3470;

function spec(): EvoClipSpec {
  // Three groups of five frames; the key frames are larger than one pack.
  const video = Array.from({ length: 15 }, (_, i) => ({ data: avcAu({ idr: i % 5 === 0, fill: i % 5 === 0 ? 5000 : 300 + i }), pts: START + i * FRAME, key: i % 5 === 0 }));
  const frame = (n: number, tag: number): Uint8Array => Uint8Array.from({ length: 768 }, (_, i) => (i === 0 ? 0x0b : i === 1 ? 0x77 : (n * 7 + i + tag) & 0xff));
  const audio = (subId: number, tag: number) => ({ subId, frames: Array.from({ length: 16 }, (_, n) => ({ pts: START + n * 2880, payload: frame(n, tag) })) });
  const pixels = new Uint8Array(64 * 8).fill(1);
  const subtitle = encodeSubpicture({ x: 10, y: 20, width: 64, height: 8, pixels, palette: new Uint8Array(768), alpha: new Uint8Array(256).fill(255), start: 0, stop: 80 });
  return {
    video: { streamId: 0xe0, fieldsPerFrame: 2, units: video },
    audio: [audio(0xc0, 0), audio(0xc1, 99)],
    subtitles: [{ subId: 0x20, units: [{ pts: START + 6 * FRAME, payload: subtitle }] }],
  };
}

describe('muxEvo', () => {
  const input = spec();
  const { evo, units, startPts } = muxEvo(input);
  const packets = new EvoReader().push(evo, 0);

  it('writes whole packs, a unit per group of pictures, each starting with a navigation pack', () => {
    expect(evo.length % PACK).toBe(0);
    expect(units.map((u) => u.fields)).toEqual([10, 10, 10]);
    expect(units.reduce((n, u) => n + u.packs, 0)).toBe(evo.length / PACK);
    const navs = packets.filter((p) => p.kind === 'nav');
    let pack = 0;
    expect(navs.map((n) => n.kind === 'nav' && [n.pack, n.startPts, n.packs])).toEqual(
      units.map((u, i) => {
        const at = pack;
        pack += u.packs;
        return [at, START + i * 5 * FRAME, u.packs];
      }),
    );
    expect(startPts).toBe(START);
    expect(navs.every((n) => n.kind === 'nav' && n.clipStartPts === START && n.clipEndPts === START + 15 * FRAME)).toBe(true);
  });

  it('gives a time map that parses to the same units', () => {
    const map = parseTimeMap(buildTimeMap(units));
    expect(map.packs).toBe(evo.length / PACK);
    expect(map.units.map((u) => u.packs)).toEqual(units.map((u) => u.packs));
  });

  it('carries the video back byte for byte, a time stamp at each access unit', () => {
    const video = packets.filter((p) => p.kind === 'video');
    expect(Buffer.from(concat(video.map((p) => (p.kind === 'video' ? p.data : new Uint8Array())))).equals(Buffer.from(concat(input.video.units.map((u) => u.data))))).toBe(true);
    expect(video.filter((p) => p.kind === 'video' && p.pts !== null).map((p) => p.kind === 'video' && p.pts)).toEqual(input.video.units.map((u) => u.pts));
    expect(video.every((p) => p.kind === 'video' && p.codec === 'avc')).toBe(true);
  });

  it('carries each audio stream back frame for frame, every frame inside the unit that plays at its time', () => {
    for (const stream of input.audio) {
      const got = packets.filter((p) => p.kind === 'audio' && p.subId === stream.subId);
      expect(Buffer.from(concat(got.map((p) => (p.kind === 'audio' ? p.data : new Uint8Array())))).equals(Buffer.from(concat(stream.frames.map((f) => f.payload))))).toBe(true);
      expect(got[0]).toMatchObject({ pts: START });
    }
    const secondUnitAt = units[0]!.packs;
    const firstInSecond = packets.find((p) => p.kind === 'audio' && p.pack >= secondUnitAt);
    expect(firstInSecond && firstInSecond.kind === 'audio' && firstInSecond.pts).toBeGreaterThanOrEqual(START + 5 * FRAME - 2880);
  });

  it('carries a subtitle unit back whole, in the unit of its time', () => {
    const assembler = new SubpictureAssembler();
    const done = packets.flatMap((p) => (p.kind === 'subpicture' ? [assembler.push(p.data, p.pts)] : [])).find((u) => u !== null);
    expect(done?.pts).toBe(START + 6 * FRAME);
    expect(Buffer.from(done!.unit).equals(Buffer.from(input.subtitles[0]!.units[0]!.payload))).toBe(true);
    const sub = packets.find((p) => p.kind === 'subpicture')!;
    expect(sub.pack).toBeGreaterThanOrEqual(units[0]!.packs);
    expect(sub.pack).toBeLessThan(units[0]!.packs + units[1]!.packs);
  });

  it('refuses a clip that does not start with a key picture', () => {
    const bad = spec();
    expect(() => muxEvo({ ...bad, video: { ...bad.video, units: bad.video.units.slice(1) } })).toThrow(/key/);
  });
});
