import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadNodeAudioWasm } from '../../../../tests/helpers/audio-wasm';
import { lpcmPayload } from '../../../../tests/helpers/synthetic-disc';
import { CodingType } from '@seikou/bdmv/stream-types';
import { AudioFramer } from '@seikou/bdmv/codecs/audio-frames';
import { FramedWasmDecoder, LosslessDecoder, SacdAudioDecoder, dtsHdPart, createAudioDecoderFactory, type AudioDecodeResult, type AudioDecoder, type AudioUnit } from './audio-decoder';
import { AudioFrameError, WasmCodec, WasmFrameDecoder, type DecodedFrame } from './wasm-audio';
import { UnsupportedCodecError } from './decoder';
import type { PcmChunk } from './lpcm';
import { SURROUND_51, mixMatrix, outputLayout } from '../audio/channel-map';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import type { SacdArea } from '@seikou/sacd/area';
import { SECTOR } from '@seikou/sacd/image';
import { openSacd } from '@seikou/sacd/model';
import { SoundReader, type SacdFrame } from '@seikou/sacd/sound';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';

const AC3 = readFileSync(fileURLToPath(new URL('../../../../fixtures/synthetic/audio/tone-ac3-stereo.ac3', import.meta.url)));

describe('createAudioDecoderFactory', () => {
  it('decodes LPCM without loading the WASM and counts a corrupt unit as one failed frame', async () => {
    let loads = 0;
    const factory = createAudioDecoderFactory(() => {
      loads++;
      return loadNodeAudioWasm();
    });
    const d = await factory(CodingType.LPCM);
    const ok = d.decode({ data: lpcmPayload(240, 0), ptsUs: 5_000 });
    expect(ok.failedFrames).toBe(0);
    expect(ok.chunks.map((c) => [c.ptsUs, c.frames, c.sampleRate])).toEqual([[5_000, 240, 48_000]]);
    const bad = lpcmPayload(240, 0);
    bad[2] = 0x30; // reserved sample-rate code
    expect(d.decode({ data: bad, ptsUs: 0 })).toEqual({ chunks: [], failedFrames: 1 });
    expect(loads).toBe(0);
  });

  it('decodes AC-3 through the WASM and loads it once for several decoders', async () => {
    let loads = 0;
    const factory = createAudioDecoderFactory(() => {
      loads++;
      return loadNodeAudioWasm();
    });
    const d = await factory(CodingType.AC3);
    await factory(CodingType.DTS);
    const r = d.decode({ data: AC3.subarray(0, 3 * 768), ptsUs: 1_000_000 }); // 192 kb/s → 768-byte frames
    expect(r.failedFrames).toBe(0);
    expect(r.chunks.map((c) => [c.ptsUs, c.frames])).toEqual([
      [1_000_000, 1536],
      [1_032_000, 1536],
      [1_064_000, 1536],
    ]);
    expect(loads).toBe(1);
    d.close();
  });

  it('plays only the AC-3 core of a TrueHD stream', async () => {
    const d = await createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.TRUEHD);
    expect(d.decode({ data: new Uint8Array(400).fill(0xf8), ptsUs: 0, streamIdExtension: 0x72 })).toEqual({ chunks: [], failedFrames: 0 });
    const r = d.decode({ data: AC3.subarray(0, 768), ptsUs: 0, streamIdExtension: 0x76 });
    expect(r.chunks).toHaveLength(1);
    d.close();
  });

  it('decodes MPEG Layer II at the stream\'s own rate, 44.1 kHz included', async () => {
    const factory = createAudioDecoderFactory(loadNodeAudioWasm);
    for (const [coding, file, rate] of [[CodingType.MPEG1_AUDIO, 'tone-mp2-441.mp2', 44_100], [CodingType.MPEG2_AUDIO, 'tone-mp2-48.mp2', 48_000]] as const) {
      const d = await factory(coding);
      const bytes = readFileSync(fileURLToPath(new URL(`../../../../fixtures/synthetic/audio/${file}`, import.meta.url)));
      const chunks = d.decode({ data: bytes, ptsUs: 500_000 }).chunks;
      expect(chunks.length).toBeGreaterThan(30);
      expect(chunks.every((c) => c.sampleRate === rate && c.frames === 1152 && c.channels.join() === 'FL,FR')).toBe(true);
      expect(chunks[0].ptsUs).toBe(500_000);
      expect(chunks[1].ptsUs).toBeCloseTo(500_000 + (1152 * 1e6) / rate, 6);
      d.close();
    }
  });

  it('retries a failed WASM load on the next request', async () => {
    let calls = 0;
    const factory = createAudioDecoderFactory(() => (++calls === 1 ? Promise.reject(new Error('offline')) : loadNodeAudioWasm()));
    await expect(factory(CodingType.AC3)).rejects.toThrow('offline');
    await expect(factory(CodingType.AC3)).resolves.toBeDefined();
  });

  it('makes decoders for the secondary audio codecs, and rejects a coding type it does not know', async () => {
    const factory = createAudioDecoderFactory(loadNodeAudioWasm);
    for (const type of [CodingType.EAC3_SECONDARY, CodingType.DTSHD_SECONDARY]) (await factory(type)).close();
    await expect(factory(0x99)).rejects.toBeInstanceOf(UnsupportedCodecError);
  });
});

describe('FramedWasmDecoder sample-rate check', () => {
  // A 256-byte AC-3 frame (frmsizecod 8) per unit.
  const unit = (n: number): { data: Uint8Array; ptsUs: number } => {
    const f = new Uint8Array(256).fill(n);
    f.set([0x0b, 0x77, 0, 0, 8, 8 << 3]);
    return { data: f, ptsUs: n * 32_000 };
  };
  const fakeFrames = (rates: number[]): { decode: () => DecodedFrame; reset: () => void; close: () => void } => ({
    decode: () => ({ sampleRate: rates.shift() ?? 48_000, channels: ['FL', 'FR'], samples: new Float32Array(2 * 1536) }),
    reset: () => undefined,
    close: () => undefined,
  });

  it('rejects a stream whose first frame is not 48 kHz', () => {
    const d = new FramedWasmDecoder(CodingType.AC3, new AudioFramer('ac3'), fakeFrames([44_100]), null);
    expect(() => d.decode(unit(1))).toThrow(UnsupportedCodecError);
  });

  it('skips and counts an odd-rate frame once 48 kHz output exists, also after reset()', () => {
    const d = new FramedWasmDecoder(CodingType.AC3, new AudioFramer('ac3'), fakeFrames([48_000, 44_100, 48_000, 44_100]), null);
    expect(d.decode(unit(1)).chunks).toHaveLength(1);
    expect(d.decode(unit(2))).toMatchObject({ chunks: [], failedFrames: 1 });
    expect(d.decode(unit(3)).chunks).toHaveLength(1);
    d.reset();
    expect(d.decode(unit(4))).toMatchObject({ chunks: [], failedFrames: 1 });
  });
});

describe('LosslessDecoder', () => {
  const chunk = (ptsUs: number) => ({ ptsUs, sampleRate: 48_000, frames: 4800, channels: ['FL', 'FR'] as const, samples: new Float32Array(9600) });
  /** A decoder that answers each unit from a script: output, a failed frame, nothing, or a stream-level error. */
  function scripted(script: Array<'out' | 'fail' | 'none' | 'throw'>, closed: string[], name: string): AudioDecoder {
    return {
      decode(u: AudioUnit): AudioDecodeResult {
        const step = script.shift() ?? 'out';
        if (step === 'throw') throw new UnsupportedCodecError(CodingType.TRUEHD, 'odd rate');
        if (step === 'fail') return { chunks: [], failedFrames: 1 };
        return { chunks: step === 'out' ? [chunk(u.ptsUs)] : [], failedFrames: 0 };
      },
      reset: () => undefined,
      close: () => closed.push(name),
      decoding: () => ({ part: name === 'whole' ? 'full' : 'core', channels: ['FL', 'FR'] }),
    };
  }
  const u = (ptsUs: number): AudioUnit => ({ data: new Uint8Array(4), ptsUs });

  it('plays the whole stream while it decodes', () => {
    const closed: string[] = [];
    const d = new LosslessDecoder(CodingType.TRUEHD, scripted([], closed, 'whole'), () => scripted([], closed, 'core'), () => 0);
    expect(d.decode(u(0)).chunks).toHaveLength(1);
    expect(d.decoding()?.part).toBe('full');
    expect(d.fallbackReason).toBeNull();
  });

  it('falls back to the core on a stream-level error, decoding the same unit there', () => {
    const closed: string[] = [];
    const d = new LosslessDecoder(CodingType.TRUEHD, scripted(['throw'], closed, 'whole'), () => scripted([], closed, 'core'), () => 0);
    expect(d.decode(u(0)).chunks).toHaveLength(1);
    expect(d.decoding()?.part).toBe('core');
    expect(closed).toEqual(['whole']);
  });

  it('falls back when nothing has come out for 2 s of stream time', () => {
    const d = new LosslessDecoder(CodingType.TRUEHD, scripted(['none', 'none', 'none'], [], 'whole'), () => scripted([], [], 'core'), () => 0);
    expect(d.decode(u(0)).chunks).toHaveLength(0);
    expect(d.decode(u(1_000_000)).chunks).toHaveLength(0);
    expect(d.decode(u(2_000_000)).chunks).toHaveLength(1);
    expect(d.fallbackReason).toMatch(/nothing came out/);
  });

  it('falls back after 8 rejected frames in a row, and not after fewer with output between', () => {
    const fails = (n: number): Array<'fail'> => Array.from({ length: n }, () => 'fail' as const);
    const ok = new LosslessDecoder(CodingType.DTSHD_MASTER, scripted(['out', ...fails(7), 'out', ...fails(7)], [], 'whole'), () => scripted([], [], 'core'), () => 0);
    for (let i = 0; i < 16; i++) ok.decode(u(i * 1000));
    expect(ok.fallbackReason).toBeNull();
    const bad = new LosslessDecoder(CodingType.DTSHD_MASTER, scripted(['out', ...fails(8)], [], 'whole'), () => scripted([], [], 'core'), () => 0);
    for (let i = 0; i < 9; i++) bad.decode(u(i * 1000));
    expect(bad.fallbackReason).toMatch(/8 frames/);
    expect(bad.decoding()?.part).toBe('core');
  });

  it('falls back when decoding costs more than a quarter of real time over 5 s of audio', () => {
    let now = 0;
    const slow: AudioDecoder = { ...scripted([], [], 'whole'), decode(x) { now += 30; return { chunks: [chunk(x.ptsUs)], failedFrames: 0 }; } }; // 30 ms per 100 ms
    const d = new LosslessDecoder(CodingType.TRUEHD, slow, () => scripted([], [], 'core'), () => now);
    for (let i = 0; i < 60; i++) d.decode(u(i * 100_000));
    expect(d.fallbackReason).toMatch(/30% of real time/);
    let fastNow = 0;
    const fast: AudioDecoder = { ...scripted([], [], 'whole'), decode(x) { fastNow += 5; return { chunks: [chunk(x.ptsUs)], failedFrames: 0 }; } };
    const f = new LosslessDecoder(CodingType.TRUEHD, fast, () => scripted([], [], 'core'), () => fastNow);
    for (let i = 0; i < 100; i++) f.decode(u(i * 100_000));
    expect(f.fallbackReason).toBeNull();
  });
});

describe('end of input', () => {
  /** DTS core frame with NBLKS = 15 (512 samples) and an extension substream after it. */
  function dtsHdPacket(fill: number): Uint8Array {
    const core = new Uint8Array(1008).fill(fill);
    const fsize = core.length - 1;
    core.set([0x7f, 0xfe, 0x80, 0x01, 0xfc, (15 << 2) | (fsize >> 12), (fsize >> 4) & 0xff, ((fsize & 0x0f) << 4) | 0x0f]);
    const ext = new Uint8Array(300);
    ext.set([0x64, 0x58, 0x20, 0x25, 0x00]);
    const bits = (16n << 16n) | BigInt(ext.length - 1);
    ext[5] = Number((bits >> 19n) & 0xffn);
    ext[6] = Number((bits >> 11n) & 0xffn);
    ext[7] = Number((bits >> 3n) & 0xffn);
    ext[8] = Number((bits & 0x7n) << 5n);
    const out = new Uint8Array(core.length + ext.length);
    out.set(core);
    out.set(ext, core.length);
    return out;
  }
  const frames = (seen: number[]): { decode: (f: Uint8Array) => DecodedFrame; reset: () => void; close: () => void } => ({
    decode: (f) => {
      seen.push(f[20]!);
      return { sampleRate: 48_000, channels: ['FL', 'FR'], samples: new Float32Array(2 * 512) };
    },
    reset: () => undefined,
    close: () => undefined,
  });

  it('plays the DTS-HD packet held for the next one when the input ends', () => {
    const seen: number[] = [];
    const d = new FramedWasmDecoder(CodingType.DTSHD_MASTER, new AudioFramer('dtshd'), frames(seen), null);
    expect(d.decode({ data: dtsHdPacket(1), ptsUs: 0 }).chunks).toHaveLength(0); // held: its extension could follow
    expect(d.decode({ data: dtsHdPacket(2), ptsUs: 10_667 }).chunks).toHaveLength(1);
    const last = d.end();
    expect(last.chunks.map((c) => c.ptsUs)).toEqual([10_667]);
    expect(seen).toEqual([1, 2]);
    expect(d.end().chunks).toHaveLength(0);
  });

  it('LosslessDecoder hands end() to the decoder in use', () => {
    const seen: number[] = [];
    const whole = new FramedWasmDecoder(CodingType.DTSHD_MASTER, new AudioFramer('dtshd'), frames(seen), null);
    const d = new LosslessDecoder(CodingType.DTSHD_MASTER, whole, () => whole, () => 0);
    d.decode({ data: dtsHdPacket(5), ptsUs: 0 });
    expect(d.end().chunks).toHaveLength(1);
  });
});

describe('DTS-HD: what was decoded, from the profile', () => {
  it('calls Master Audio whole only with XLL decoded, and High Resolution whole with its extensions', () => {
    const ma = dtsHdPart(CodingType.DTSHD_MASTER);
    expect([60, 61, 62, 50, 20].map(ma)).toEqual(['full', 'full', 'full', 'core', 'core']);
    const hra = dtsHdPart(CodingType.DTSHD);
    expect([50, 30, 20].map(hra)).toEqual(['full', 'core', 'core']);
  });

  it('turns the label to core when dcadec falls back quietly, and back when XLL returns', () => {
    const profiles = [60, 50, 60];
    const frames = { decode: (): DecodedFrame => ({ sampleRate: 48_000, channels: ['FL', 'FR'], samples: new Float32Array(1024), profile: profiles.shift() }), reset: () => undefined, close: () => undefined };
    const d = new FramedWasmDecoder(CodingType.DTSHD_MASTER, new AudioFramer('dts'), frames, null, new Set([48_000]), 'full', dtsHdPart(CodingType.DTSHD_MASTER));
    const core = (fill: number): Uint8Array => {
      const f = new Uint8Array(1008).fill(fill);
      const fsize = f.length - 1;
      f.set([0x7f, 0xfe, 0x80, 0x01, 0xfc, (15 << 2) | (fsize >> 12), (fsize >> 4) & 0xff, ((fsize & 0x0f) << 4) | 0x0f]);
      return f;
    };
    const parts: Array<string | undefined> = [];
    for (let i = 0; i < 3; i++) {
      d.decode({ data: core(i + 1), ptsUs: i * 10_667 });
      parts.push(d.decoding()?.part);
    }
    expect(parts).toEqual(['full', 'core', 'full']);
  });
});

describe('Super Audio CD sound (fixtures/synthetic/disc-sacd)', async () => {
  const IMAGE = 'disc-sacd.iso';
  const bytes = fixtureDiscFiles('disc-sacd').get(IMAGE)!;
  const source: ByteSource = {
    exists: (p) => p === IMAGE,
    size: () => bytes.length,
    list: () => [IMAGE],
    read: async (_p, offset, length) => bytes.subarray(offset, Math.min(bytes.length, offset + length)),
  };
  const disc = await openSacd(source, IMAGE);
  /** Every frame of an area, in order. */
  const frames = (area: SacdArea): SacdFrame[] => {
    const reader = new SoundReader(area.frameFormat === 0, area.channels);
    const out: SacdFrame[] = [];
    for (let s = area.soundStart; s <= area.soundEnd; s++) out.push(...reader.push(bytes.subarray(s * SECTOR, (s + 1) * SECTOR)));
    out.push(...reader.flush());
    return out;
  };
  const [stereo, multi] = disc.areas.map(frames);
  const unit = (f: SacdFrame): AudioUnit => ({ data: f.data, ptsUs: (f.frame * 1e6) / 75 });

  /** Decodes frames `from` to `to` (inclusive) and returns the chunks, checking each is 1176 frames at 88.2 kHz. */
  function decodeAll(d: AudioDecoder, list: readonly SacdFrame[], from: number, to: number): PcmChunk[] {
    const chunks: PcmChunk[] = [];
    for (let i = from; i <= to; i++) {
      const r = d.decode(unit(list[i]));
      expect(r.failedFrames).toBe(0);
      chunks.push(...r.chunks);
    }
    expect(chunks.every((c) => c.frames === 1176 && c.sampleRate === 88_200)).toBe(true);
    return chunks;
  }

  /** Channel `c` of the chunks, joined. */
  const plane = (chunks: readonly PcmChunk[], c: number): Float64Array => {
    const n = chunks[0].channels.length;
    const out = new Float64Array(chunks.reduce((s, k) => s + k.frames, 0));
    let at = 0;
    for (const k of chunks) for (let i = 0; i < k.frames; i++) out[at++] = k.samples[i * n + c];
    return out;
  };

  /** The level of `hz` in `x` (88.2 kHz) in dB against full scale, by a least-squares sine fit. */
  const levelDb = (x: Float64Array, hz: number): number => {
    const w = (2 * Math.PI * hz) / 88_200;
    let ss = 0, cc = 0, sc = 0, ys = 0, yc = 0;
    for (let n = 0; n < x.length; n++) {
      const s = Math.sin(w * n);
      const c = Math.cos(w * n);
      ss += s * s; cc += c * c; sc += s * c; ys += x[n] * s; yc += x[n] * c;
    }
    const det = ss * cc - sc * sc;
    const a = (ys * cc - yc * sc) / det;
    const b = (yc * ss - ys * sc) / det;
    return 20 * Math.log10(Math.hypot(a, b));
  };
  /** The level of `hz` in `x` (88.2 kHz) in dB, Hann-windowed, so a tone far from `hz` leaks little into it. */
  const windowedDb = (x: Float64Array, hz: number): number => {
    const w = (2 * Math.PI * hz) / 88_200;
    let re = 0, im = 0, sum = 0;
    for (let n = 0; n < x.length; n++) {
      const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / x.length);
      re += h * x[n] * Math.cos(w * n);
      im -= h * x[n] * Math.sin(w * n);
      sum += h;
    }
    return 20 * Math.log10((2 * Math.hypot(re, im)) / sum);
  };
  const TONES = [55, 220, 330, 440, 660, 880, 1760];
  /** The tone of TONES that is loudest in `x`, after checking it stands 40 dB over every other. */
  const toneOf = (x: Float64Array): number => {
    const levels = TONES.map((hz) => windowedDb(x, hz));
    const best = levels.indexOf(Math.max(...levels));
    for (let i = 0; i < levels.length; i++) if (i !== best) expect(levels[best] - levels[i]).toBeGreaterThan(40);
    return TONES[best];
  };

  it('decodes a plain DSD stereo frame to 1176 samples a channel at 88.2 kHz, the 440 Hz tone at -12 dB', async () => {
    const d = await createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.SACD_DSD, { streamChannels: 2 });
    const chunks = decodeAll(d, stereo, 30, 45);
    expect(chunks[0].ptsUs).toBe((30 * 1e6) / 75);
    expect(chunks[0].channels).toEqual(['FL', 'FR']);
    expect(d.decoding?.()).toEqual({ part: 'plain', channels: ['FL', 'FR'] });
    const settled = chunks.slice(2);
    for (const c of [0, 1]) {
      const x = plane(settled, c);
      expect(toneOf(x)).toBe(440);
      expect(Math.abs(levelDb(x, 440) + 12)).toBeLessThan(0.1);
    }
    d.close();
  });

  it('decodes the 5.1 area\'s DST frames (not coded) to six planes in the order FL, FR, C, LFE, SL, SR, as the 5.1 output takes them', async () => {
    const d = await createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.SACD_DST, { streamChannels: 6, outputChannels: 6 });
    const chunks = decodeAll(d, multi, 30, 45);
    expect(chunks[0].channels).toEqual(['FL', 'FR', 'FC', 'LFE', 'SL', 'SR']);
    const settled = chunks.slice(2);
    expect([0, 1, 2, 3, 4, 5].map((c) => toneOf(plane(settled, c)))).toEqual([220, 330, 440, 55, 660, 880]);
    for (const [c, hz] of [[0, 220], [1, 330], [2, 440], [3, 55], [4, 660], [5, 880]] as const) expect(Math.abs(levelDb(plane(settled, c), hz) + 12)).toBeLessThan(0.1);
    // the 5.1 output takes these channels as they are, each to its own speaker
    const m = mixMatrix(chunks[0].channels, outputLayout(6));
    expect([...m]).toEqual([...mixMatrix(SURROUND_51, SURROUND_51)]);
    expect([0, 1, 2, 3, 4, 5].every((i) => m[i * 6 + i] === 1)).toBe(true);
    d.close();
  });

  it('keeps the lead-in\'s digital silence below -100 dB full scale', async () => {
    const d = await createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.SACD_DST, { streamChannels: 6 });
    let peak = 0;
    for (const c of decodeAll(d, multi, 0, 12)) for (const v of c.samples) peak = Math.max(peak, Math.abs(v));
    expect(20 * Math.log10(peak)).toBeLessThan(-100);
    d.close();
  });

  it('gives the same sound after reset() as from a fresh decoder', async () => {
    const factory = createAudioDecoderFactory(loadNodeAudioWasm);
    const d = await factory(CodingType.SACD_DSD, { streamChannels: 2 });
    decodeAll(d, stereo, 100, 103);
    d.reset();
    const again = decodeAll(d, stereo, 40, 41);
    const fresh = await factory(CodingType.SACD_DSD, { streamChannels: 2 });
    expect(again.map((c) => c.samples)).toEqual(decodeAll(fresh, stereo, 40, 41).map((c) => c.samples));
    d.close();
    fresh.close();
  });

  it('opens FFmpeg\'s DST decoder for 2 and 6 channels, and reports a malformed DST-coded frame as a failed frame', async () => {
    const wasm = await loadNodeAudioWasm();
    for (const channels of [2, 6]) {
      const dst = new WasmFrameDecoder(wasm, WasmCodec.DST, 2, channels);
      // DST-coded (first bit 1) but not "same segmentation": FFmpeg refuses it
      const refused = new Uint8Array(1 + channels * 4704);
      refused[0] = 0x80;
      expect(() => dst.decode(refused)).toThrow(AudioFrameError);
      expect(() => dst.decode(new Uint8Array([0x80]))).toThrow(AudioFrameError);
      // noise after a coded frame's first bit decodes to something or is refused; either way the decoder carries on
      let seed = 12345;
      const noise = Uint8Array.from({ length: 1 + channels * 4704 }, () => ((seed = (seed * 1103515245 + 12345) >>> 0) >>> 24));
      noise[0] |= 0x80;
      try {
        const out = dst.decode(noise);
        expect(out.samples.length).toBe(4704 * channels);
      } catch (err) {
        expect(err).toBeInstanceOf(AudioFrameError);
      }
      dst.close();
    }
    const d = await createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.SACD_DST, { streamChannels: 2 });
    const refused = new Uint8Array(1 + 2 * 4704);
    refused[0] = 0x80;
    expect(d.decode({ data: refused, ptsUs: 0 })).toEqual({ chunks: [], failedFrames: 1 });
    d.close();
  });

  it('counts a frame that decodes to other than 4704 samples a channel as failed, and keeps the next frame on its own time', async () => {
    const d = await createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.SACD_DST, { streamChannels: 6 });
    decodeAll(d, multi, 30, 31);
    const short = multi[32].data.subarray(0, 1 + 6 * 100); // not coded, 100 bytes a channel
    expect(d.decode({ data: short, ptsUs: 0 })).toEqual({ chunks: [], failedFrames: 1 });
    const next = decodeAll(d, multi, 33, 33);
    expect(next[0].ptsUs).toBe((33 * 1e6) / 75);
    d.close();
  });

  it('primes the DSD decoder again when a DST stream turns from coded frames back to not-coded ones, and flushes the DST decoder on the way in', () => {
    const calls: string[] = [];
    const fake = (name: string): { decode: (f: Uint8Array) => DecodedFrame; reset: () => void; close: () => void } => ({
      decode: (f) => {
        calls.push(`${name} decode ${f.length}`);
        return { sampleRate: 352_800, channels: ['FL', 'FR'], samples: new Float32Array(2 * 4704) };
      },
      reset: () => calls.push(`${name} reset`),
      close: () => undefined,
    });
    const d = new SacdAudioDecoder(CodingType.SACD_DST, 2, fake('dsd'), fake('dst'));
    const notCoded = new Uint8Array(1 + 2 * 4704);
    const coded = new Uint8Array(1 + 2 * 4704);
    coded[0] = 0x80;
    const chunks: PcmChunk[] = [];
    for (const [i, frame] of [notCoded, notCoded, coded, notCoded].entries()) chunks.push(...d.decode({ data: frame, ptsUs: i * 13_333 }).chunks);
    expect(calls).toEqual([
      'dsd decode 64', // primed when made
      'dsd decode 9408',
      'dsd decode 9408',
      'dst reset',
      'dst decode 9409',
      'dsd reset',
      'dsd decode 64', // primed again after the coded frame
      'dsd decode 9408',
    ]);
    expect(chunks.map((c) => [c.ptsUs, c.frames, c.sampleRate])).toEqual([0, 1, 2, 3].map((i) => [i * 13_333, 1176, 88_200]));
  });

  it('refuses a DSD stream with no channel count it can open', async () => {
    await expect(createAudioDecoderFactory(loadNodeAudioWasm)(CodingType.SACD_DSD, { streamChannels: 9 })).rejects.toBeInstanceOf(UnsupportedCodecError);
  });
});
