// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { packClock, VcdStreamReader, type VcdPacket } from '@seikou/vcd/stream';
import type { CdSector } from '@seikou/vcd/cd-image';
import { layer2Units, muxSystemStream, pictureUnits, type MuxStream } from './helpers/mpeg1-muxer';

const sectors = (packs: readonly Uint8Array[]): CdSector[] => packs.map((data) => ({ form: 2, submode: 0x62, data }));
const joined = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const bytesOf = (packets: readonly VcdPacket[], id: number): Uint8Array => joined(packets.filter((p) => p.streamId === id).map((p) => p.data));

/** Units of made-up bytes: `count` of `size` bytes, `step` ticks apart, each starting with its number. */
function units(count: number, size: number, step: number, seed: number): MuxStream['units'] {
  return Array.from({ length: count }, (_, i) => {
    const data = new Uint8Array(size).map((_, k) => (seed + i * 7 + k * 13) & 0xff);
    return { data, pts: i * step, dts: i * step };
  });
}

describe('muxSystemStream', () => {
  const video: MuxStream = { id: 0xe0, units: units(60, 3000, 3003, 1) };
  const audio: MuxStream = { id: 0xc0, units: units(77, 731, 2351, 2) };
  const second: MuxStream = { id: 0xc1, units: units(77, 731, 2351, 3) };

  it('writes packs the Video CD reader reads back with the same bytes and times', () => {
    const { packs } = muxSystemStream([video, audio, second]);
    expect(packs.every((p) => p.length === 2324)).toBe(true);
    const reader = new VcdStreamReader();
    const packets = reader.push(sectors(packs), 180);
    expect(reader.skipped).toBe(0);
    for (const stream of [video, audio, second]) {
      expect(bytesOf(packets, stream.id)).toEqual(joined(stream.units.map((u) => u.data)));
      // every packet with a time names the unit that starts in it
      const stamped = packets.filter((p) => p.streamId === stream.id && p.pts !== null).map((p) => p.pts! - 72_000);
      expect(stamped.length).toBeGreaterThan(10);
      for (const pts of stamped) expect(stream.units.some((u) => u.pts === pts)).toBe(true);
      expect(stamped[0]).toBe(0);
    }
    expect(packets[0]!.sector).toBe(180);
  });

  it('advances the pack clock 1/75 s per sector from 36,000, with empty packs where nothing is due', () => {
    const { packs } = muxSystemStream([{ id: 0xe0, units: units(30, 500, 3003, 1) }]);
    expect(packs.map((p) => packClock(p))).toEqual(packs.map((_, i) => 36_000 + i * 1200));
    // 30 small pictures over a second leave most sectors with padding only
    const empty = packs.filter((p) => new VcdStreamReader().push(sectors([p]), 0).length === 0).length;
    expect(empty).toBeGreaterThan(packs.length / 2);
    expect(packs.length).toBeGreaterThanOrEqual(74);
  });

  it('delivers every unit before its decoding time', () => {
    const { packs } = muxSystemStream([video, audio]);
    const packets = new VcdStreamReader().push(sectors(packs), 0);
    for (const p of packets) if (p.dts !== null) expect(p.scr).toBeLessThanOrEqual(p.dts);
  });

  it('refuses streams the sectors cannot carry in time', () => {
    expect(() => muxSystemStream([{ id: 0xe0, units: units(60, 20_000, 3003, 1) }])).toThrow(/late/);
  });

  it('writes MPEG-2 packs without filler for a Super Video CD: the clock jumps where nothing was due', () => {
    const { packs } = muxSystemStream([{ id: 0xe0, units: units(30, 500, 3003, 1) }, audio], { mpeg2: true, scrStep: 600, fill: false });
    expect(packs.every((p) => p.length === 2324 && (p[4]! & 0xc0) === 0x40)).toBe(true);
    const clocks = packs.map((p) => packClock(p)!);
    expect(clocks[0]).toBe(36_000);
    expect(clocks.some((c, i) => i > 0 && c - clocks[i - 1]! > 600)).toBe(true);
    const packets = new VcdStreamReader().push(sectors(packs), 0);
    expect(bytesOf(packets, 0xc0)).toEqual(joined(audio.units.map((u) => u.data)));
    expect(packets.find((p) => p.streamId === 0xe0)!.pts).toBe(72_000);
  });
});

const hasFfmpeg = spawnSync('ffprobe', ['-version']).status === 0 && spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('a muxed stream of real pictures and sound', () => {
  it('is an MPEG-1 system stream to ffprobe: mpeg1video and mp2', () => {
    const run = (args: string[]): Uint8Array => new Uint8Array(execFileSync('ffmpeg', ['-v', 'error', ...args, '-'], { maxBuffer: 1 << 26 }));
    const es = run(['-f', 'lavfi', '-i', 'testsrc2=size=352x240:rate=30000/1001', '-frames:v', '30', '-c:v', 'mpeg1video', '-b:v', '1150k', '-maxrate', '1150k', '-bufsize', '327680', '-g', '15', '-bf', '2', '-f', 'mpeg1video']);
    const mp2 = run(['-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=44100:duration=1', '-ac', '2', '-c:a', 'mp2', '-b:a', '224k', '-f', 'mp2']);
    const pictures = pictureUnits(es, 3003);
    expect(pictures).toHaveLength(30);
    // B pictures are shown before the picture they follow in the stream
    expect(pictures.some((u, i) => i > 0 && u.pts < pictures[i - 1]!.pts)).toBe(true);
    for (const u of pictures) expect(u.pts).toBeGreaterThanOrEqual(u.dts!);
    expect(new Set(pictures.map((u) => u.pts)).size).toBe(30);
    const { packs } = muxSystemStream([{ id: 0xe0, units: pictures }, { id: 0xc0, units: layer2Units(mp2) }]);
    const dir = mkdtempSync(join(tmpdir(), 'seikou-mux-'));
    try {
      const file = join(dir, 'track.mpg');
      writeFileSync(file, joined(packs));
      const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file]).toString();
      expect(probe.split(/[\s,]+/).filter(Boolean).sort()).toEqual(['mp2', 'mpeg1video']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
