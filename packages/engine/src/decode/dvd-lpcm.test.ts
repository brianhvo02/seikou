// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodingType } from '@seikou/bdmv/stream-types';
import { CODING_DVD_LPCM } from '@seikou/dvd/model';
import { PsReader, type DvdLpcmHeader } from '@seikou/dvd/ps/ps-reader';
import { loadNodeAudioWasm } from '../../../../tests/helpers/audio-wasm';
import { createAudioDecoderFactory, type AudioUnit } from './audio-decoder';
import { UnsupportedCodecError } from './decoder';
import { dvdLpcmDecoder, dvdLpcmLayout } from './dvd-lpcm';
import type { PcmChunk } from './lpcm';

const dir = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd/VIDEO_TS');

/** The audio units of one substream of a fixture VOB, joined as the DVD pipeline joins them (a unit with no PTS carries on the one before). */
async function vobAudio(name: string, substream: number): Promise<AudioUnit[]> {
  const bytes = new Uint8Array(readFileSync(resolve(dir, name)));
  const reader = new PsReader(async (_p, o, l) => bytes.slice(o, o + l), [{ path: name, size: bytes.length }]);
  const out: Array<{ parts: Uint8Array[]; ptsUs: number; dvdLpcm?: DvdLpcmHeader }> = [];
  for await (const u of reader.units(0, bytes.length / 2048 - 1)) {
    if (u.kind !== 'audio' || u.substream !== substream) continue;
    if (u.pts === undefined) {
      out.at(-1)?.parts.push(u.data);
      continue;
    }
    out.push({ parts: [u.data], ptsUs: Math.round((u.pts * 1000) / 90), ...(u.lpcm ? { dvdLpcm: u.lpcm } : {}) });
  }
  return out.map(({ parts, ptsUs, dvdLpcm }) => {
    const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      data.set(p, at);
      at += p.length;
    }
    return { data, ptsUs, ...(dvdLpcm ? { dvdLpcm } : {}) };
  });
}

/** The left channel of decoded chunks, end to end. */
function leftOf(chunks: readonly PcmChunk[]): Float32Array {
  const total = chunks.reduce((n, c) => n + c.frames, 0);
  const out = new Float32Array(total);
  let at = 0;
  for (const c of chunks) {
    const n = c.channels.length;
    for (let i = 0; i < c.frames; i++) out[at++] = c.samples[i * n]!;
  }
  return out;
}

/** The frequency of a tone, from its rising crossings (with a little hysteresis, so coding noise near zero isn't counted). */
function frequency(samples: Float32Array, rate: number): number {
  const crossings: number[] = [];
  let low = false;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i]! < -0.01) low = true;
    else if (low && samples[i]! > 0.01) {
      crossings.push(i);
      low = false;
    }
  }
  return ((crossings.length - 1) * rate) / (crossings.at(-1)! - crossings[0]!);
}

const header = (h: Partial<DvdLpcmHeader> = {}): DvdLpcmHeader => ({ frames: 1, firstAccessUnit: 4, quantization: 16, sampleRate: 48_000, channels: 2, ...h });

describe('dvdLpcmDecoder', () => {
  it('decodes the fixture title 2 16-bit stereo LPCM to its 1 kHz tone', async () => {
    const units = await vobAudio('VTS_02_1.VOB', 0xa0);
    expect(units.length).toBeGreaterThan(100);
    const d = dvdLpcmDecoder();
    const chunks: PcmChunk[] = [];
    for (const u of units) {
      const r = d.decode(u);
      expect(r.failedFrames).toBe(0);
      chunks.push(...r.chunks);
    }
    expect(chunks.every((c) => c.sampleRate === 48_000 && c.channels.join() === 'FL,FR')).toBe(true);
    const left = leftOf(chunks);
    const bytes = units.reduce((n, u) => n + u.data.length, 0);
    expect(left.length).toBe(bytes / 4);
    expect(frequency(left, 48_000)).toBeCloseTo(1000, 0);
    expect(Math.max(...left.subarray(0, 4800))).toBeGreaterThan(0.05);
    // every packet starts with a frame (its pointer says 4) and holds whole blocks, so each chunk keeps its unit's time
    expect(chunks.map((c) => c.ptsUs)).toEqual(units.map((u) => u.ptsUs));
    expect(d.decoding?.()).toEqual({ part: 'plain', channels: ['FL', 'FR'] });
  });

  it('LPCM across pack boundaries: a frame split over two units loses and repeats no samples', () => {
    const frames = 300;
    const data = new Uint8Array(frames * 4);
    const view = new DataView(data.buffer);
    for (let i = 0; i < frames; i++) {
      view.setInt16(i * 4, i * 10, false);
      view.setInt16(i * 4 + 2, -i * 10, false);
    }
    const split = 401; // inside a block (4 bytes for 16-bit stereo)
    const d = dvdLpcmDecoder();
    const a = d.decode({ data: data.subarray(0, split), ptsUs: 1_000_000, dvdLpcm: header() });
    // the second unit's first frame starts 3 bytes in (the rest of the split block)
    const b = d.decode({ data: data.subarray(split), ptsUs: 1_000_000 + Math.round((101 * 1e6) / 48_000), dvdLpcm: header({ firstAccessUnit: 4 + 3 }) });
    const chunks = [...a.chunks, ...b.chunks];
    expect(chunks.reduce((n, c) => n + c.frames, 0)).toBe(frames);
    const left = leftOf(chunks);
    for (let i = 0; i < frames; i++) expect(Math.round(left[i]! * 32768)).toBe(i * 10);
    expect(a.chunks[0]!.frames).toBe(100);
    // the second chunk starts with the split frame, 100 frames in
    expect(Math.abs(b.chunks[0]!.ptsUs - (1_000_000 + (100 * 1e6) / 48_000))).toBeLessThan(1);
  });

  it('decodes 24-bit grouped samples to known values', () => {
    // stereo: one group of 4 samples (L0 R0 L1 R1): their top 16 bits, then their low bytes
    const values = [0x123456, -0x123456, 0x7fffff, -0x800000];
    const block = new Uint8Array(12);
    values.forEach((v, i) => {
      const u = v & 0xffffff;
      block[i * 2] = u >> 16;
      block[i * 2 + 1] = (u >> 8) & 0xff;
      block[8 + i] = u & 0xff;
    });
    const r = dvdLpcmDecoder().decode({ data: block, ptsUs: 0, dvdLpcm: header({ quantization: 24 }) });
    expect(r.chunks).toHaveLength(1);
    expect(r.chunks[0]!.frames).toBe(2);
    expect([...r.chunks[0]!.samples].map((s) => Math.round(s * 0x800000))).toEqual(values);
  });

  it('decodes 20-bit and mono 24-bit grouped samples', () => {
    // 20-bit stereo: 4 top words, then two bytes of nibbles (high nibble the first sample's)
    const v20 = [0x12345, -0x12345, 0x7ffff, -0x80000];
    const b20 = new Uint8Array(10);
    v20.forEach((v, i) => {
      const u = v & 0xfffff;
      b20[i * 2] = u >> 12;
      b20[i * 2 + 1] = (u >> 4) & 0xff;
      b20[8 + (i >> 1)]! |= (u & 0xf) << (i & 1 ? 0 : 4);
    });
    const r20 = dvdLpcmDecoder().decode({ data: b20, ptsUs: 0, dvdLpcm: header({ quantization: 20 }) });
    expect([...r20.chunks[0]!.samples].map((s) => Math.round(s * 0x80000))).toEqual(v20);
    // mono 24-bit: two pairs, each two top words then their two low bytes
    const vm = [1, -2, 0x400000, -0x400001];
    const bm = new Uint8Array(12);
    vm.forEach((v, i) => {
      const u = v & 0xffffff;
      const base = (i >> 1) * 6;
      bm[base + (i & 1) * 2] = u >> 16;
      bm[base + (i & 1) * 2 + 1] = (u >> 8) & 0xff;
      bm[base + 4 + (i & 1)] = u & 0xff;
    });
    const rm = dvdLpcmDecoder().decode({ data: bm, ptsUs: 0, dvdLpcm: header({ quantization: 24, channels: 1 }) });
    expect(rm.chunks[0]!.channels).toEqual(['FC']);
    expect([...rm.chunks[0]!.samples].map((s) => Math.round(s * 0x800000))).toEqual(vm);
  });

  it('decodes 6-channel 24-bit blocks of six groups, in FFmpeg default 5.1 order', () => {
    const frames = 4;
    const values = Array.from({ length: frames * 6 }, (_, i) => (i + 1) * 1000 * (i % 2 ? -1 : 1));
    const block = new Uint8Array(4 * 6 * 3);
    for (let g = 0; g < 6; g++) {
      for (let k = 0; k < 4; k++) {
        const u = values[g * 4 + k]! & 0xffffff;
        block[g * 12 + k * 2] = u >> 16;
        block[g * 12 + k * 2 + 1] = (u >> 8) & 0xff;
        block[g * 12 + 8 + k] = u & 0xff;
      }
    }
    const r = dvdLpcmDecoder().decode({ data: block, ptsUs: 0, dvdLpcm: header({ quantization: 24, channels: 6 }) });
    expect(r.chunks[0]!.frames).toBe(4);
    expect(r.chunks[0]!.channels).toEqual(['FL', 'FR', 'FC', 'LFE', 'BL', 'BR']);
    expect([...r.chunks[0]!.samples].map((s) => Math.round(s * 0x800000))).toEqual(values);
  });

  it('keeps 96 kHz for the decimator and refuses a reserved sample size', () => {
    const r = dvdLpcmDecoder().decode({ data: new Uint8Array(40), ptsUs: 0, dvdLpcm: header({ sampleRate: 96_000 }) });
    expect(r.chunks[0]!.sampleRate).toBe(96_000);
    expect(() => dvdLpcmDecoder().decode({ data: new Uint8Array(40), ptsUs: 0, dvdLpcm: header({ quantization: null }) })).toThrow(UnsupportedCodecError);
    expect(() => dvdLpcmDecoder().decode({ data: new Uint8Array(40), ptsUs: 0, dvdLpcm: header({ sampleRate: 44_100 }) })).toThrow(UnsupportedCodecError);
  });

  it('after a reset, starts at the first frame the unit points at', () => {
    const d = dvdLpcmDecoder();
    d.decode({ data: new Uint8Array(6), ptsUs: 0, dvdLpcm: header() }); // leaves 2 bytes over
    d.reset();
    const data = new Uint8Array(10);
    new DataView(data.buffer).setInt16(2, 16384, false);
    const r = d.decode({ data, ptsUs: 500_000, dvdLpcm: header({ firstAccessUnit: 4 + 2 }) });
    expect(r.chunks[0]!.frames).toBe(2);
    expect(r.chunks[0]!.ptsUs).toBe(500_000);
    expect(r.chunks[0]!.samples[0]).toBe(0.5);
  });

  it('counts a unit without its packet header as failed', () => {
    expect(dvdLpcmDecoder().decode({ data: new Uint8Array(8), ptsUs: 0 })).toEqual({ chunks: [], failedFrames: 1 });
  });

  it('maps channel counts to FFmpeg default layouts', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((n) => dvdLpcmLayout(n).join(' '))).toEqual([
      'FC',
      'FL FR',
      'FL FR LFE',
      'FL FR FC BC',
      'FL FR FC BL BR',
      'FL FR FC LFE BL BR',
      'FL FR FC LFE BC SL SR',
      'FL FR FC LFE BL BR SL SR',
    ]);
  });
});

describe('createAudioDecoderFactory with DVD audio', () => {
  it('makes a DVD LPCM decoder without loading the WASM', async () => {
    let loads = 0;
    const factory = createAudioDecoderFactory(() => {
      loads++;
      return loadNodeAudioWasm();
    });
    const d = await factory(CODING_DVD_LPCM);
    const units = await vobAudio('VTS_01_1.VOB', 0xa0);
    const r = d.decode(units[0]!);
    expect(r.failedFrames).toBe(0);
    expect(r.chunks[0]!.frames).toBe(units[0]!.data.length / 4);
    expect(loads).toBe(0);
  });

  it('decodes the fixture title 1 AC-3 substream through the existing path', async () => {
    const d = await createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.AC3);
    const chunks: PcmChunk[] = [];
    for (const u of await vobAudio('VTS_01_1.VOB', 0x80)) {
      const r = d.decode(u);
      expect(r.failedFrames).toBe(0);
      chunks.push(...r.chunks);
    }
    expect(chunks.length).toBeGreaterThan(50);
    expect(Math.abs(frequency(leftOf(chunks), 48_000) - 440)).toBeLessThan(4.4); // within 1%: its two cells meet with a phase jump
  });
});
