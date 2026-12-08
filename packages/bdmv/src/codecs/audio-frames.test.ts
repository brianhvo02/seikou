import { describe, expect, it } from 'vitest';
import { AudioFramer, isTrueHdMajorSync, isTrueHdPes } from './audio-frames';

const FRAME_US = (1536 * 1e6) / 48_000; // 32 000

/** AC-3 frame, 48 kHz; frmsizecod 8 → 128 words = 256 bytes. */
function ac3Frame(fill: number, frmsizecod = 8, fscod = 0): Uint8Array {
  const words = [64, 64, 80, 80, 96, 96, 112, 112, 128, 128][frmsizecod] ?? 128;
  const f = new Uint8Array(words * 2).fill(fill);
  f.set([0x0b, 0x77, 0, 0, (fscod << 6) | frmsizecod, 8 << 3]);
  return f;
}

/** E-AC-3 frame: strmtyp 0 independent / 1 dependent, 6 blocks, 48 kHz. */
function eac3Frame(strmtyp: number, bytes: number, fill: number, substreamid = 0, fscod = 0): Uint8Array {
  const frmsiz = bytes / 2 - 1;
  const f = new Uint8Array(bytes).fill(fill);
  f.set([0x0b, 0x77, (strmtyp << 6) | (substreamid << 3) | (frmsiz >> 8), frmsiz & 0xff, (fscod << 6) | (3 << 4), 16 << 3]);
  return f;
}

/** DTS core frame with NBLKS = 15 (512 samples). */
function dtsFrame(bytes: number, fill: number): Uint8Array {
  const f = new Uint8Array(bytes).fill(fill);
  const nblks = 15;
  const fsize = bytes - 1;
  f.set([0x7f, 0xfe, 0x80, 0x01, 0xfc | (nblks >> 6), ((nblks & 0x3f) << 2) | (fsize >> 12), (fsize >> 4) & 0xff, ((fsize & 0x0f) << 4) | 0x0f, 0x34]);
  return f;
}

/** DTS-HD extension substream, header size type 0: 8-bit header size, 16-bit fsize at bit 43. */
function exss(bytes: number): Uint8Array {
  const f = new Uint8Array(bytes);
  f.set([0x64, 0x58, 0x20, 0x25, 0x00]);
  const fsize = bytes - 1;
  // bits after byte 4: index(2)=0, type(1)=0, headerSize(8)=16, fsize(16)
  const bits = (0n << 25n) | (0n << 24n) | (16n << 16n) | BigInt(fsize);
  f[5] = Number((bits >> 19n) & 0xffn);
  f[6] = Number((bits >> 11n) & 0xffn);
  f[7] = Number((bits >> 3n) & 0xffn);
  f[8] = Number((bits & 0x7n) << 5n);
  return f;
}

const cat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

describe('AudioFramer', () => {
  it('splits several AC-3 frames in one PES and times them from the PES PTS', () => {
    const framer = new AudioFramer('ac3');
    const frames = framer.push(cat(ac3Frame(1), ac3Frame(2), ac3Frame(3)), 1_000_000);
    expect(frames.map((f) => [f.data.length, f.data[10], f.ptsUs, f.samples])).toEqual([
      [256, 1, 1_000_000, 1536],
      [256, 2, 1_000_000 + FRAME_US, 1536],
      [256, 3, 1_000_000 + 2 * FRAME_US, 1536],
    ]);
  });

  it('carries a frame split across PES packets; the next PTS goes to the first frame starting in that PES', () => {
    const framer = new AudioFramer('ac3');
    const a = ac3Frame(1);
    const b = ac3Frame(2);
    const c = ac3Frame(3);
    expect(framer.push(cat(a, b.subarray(0, 100)), 0).map((f) => f.ptsUs)).toEqual([0]);
    // b started in the previous PES (running PTS); c is the first frame starting here (PES PTS).
    const second = framer.push(cat(b.subarray(100), c), 64_500);
    expect(second.map((f) => [f.data[10], f.ptsUs])).toEqual([
      [2, FRAME_US],
      [3, 64_500],
    ]);
  });

  it('gives a frame that starts in one push and completes in the next the PTS of the push it started in', () => {
    const framer = new AudioFramer('ac3');
    const b = ac3Frame(2);
    const c = ac3Frame(3);
    expect(framer.push(b.subarray(0, 100), 1_000)).toEqual([]);
    const out = framer.push(cat(b.subarray(100), c), 2_000);
    expect(out.map((f) => [f.data[10], f.ptsUs])).toEqual([
      [2, 1_000],
      [3, 2_000],
    ]);
  });

  it('after reset(), a frame split across pushes still takes the PTS of the push it started in', () => {
    const framer = new AudioFramer('ac3');
    framer.push(ac3Frame(1), 0);
    framer.reset();
    const b = ac3Frame(2);
    const c = ac3Frame(3);
    expect(framer.push(cat(ac3Frame(7).subarray(40), b.subarray(0, 100)), 1_000_000)).toEqual([]);
    const out = framer.push(cat(b.subarray(100), c), 2_000_000);
    expect(out.map((f) => [f.data[10], f.ptsUs])).toEqual([
      [2, 1_000_000],
      [3, 2_000_000],
    ]);
  });

  it('skips garbage and resyncs when joining mid-frame after a seek', () => {
    const framer = new AudioFramer('ac3');
    const tail = ac3Frame(7).subarray(40); // the end of a frame we never saw the start of
    const frames = framer.push(cat(tail, ac3Frame(1)), 5_000_000);
    expect(frames.map((f) => [f.data[10], f.ptsUs])).toEqual([[1, 5_000_000]]);
  });

  it('treats a non-48 kHz AC-3 header as no sync', () => {
    const framer = new AudioFramer('ac3');
    expect(framer.push(cat(ac3Frame(9, 8, 1), ac3Frame(1)), 0).map((f) => f.data[10])).toEqual([1]);
  });

  it('groups an E-AC-3 independent frame with its dependent frames and emits the group when the next one starts', () => {
    const framer = new AudioFramer('eac3');
    expect(framer.push(cat(eac3Frame(0, 200, 1), eac3Frame(1, 100, 2)), 0)).toEqual([]);
    const out = framer.push(eac3Frame(0, 200, 3), 32_000);
    expect(out).toHaveLength(1);
    expect(out[0].data.length).toBe(300);
    expect([out[0].data[10], out[0].data[210], out[0].ptsUs, out[0].samples]).toEqual([1, 2, 0, 1536]);
  });

  it('drops a dependent E-AC-3 frame with no independent frame before it', () => {
    const framer = new AudioFramer('eac3');
    framer.push(cat(eac3Frame(1, 100, 2), eac3Frame(0, 200, 1)), 0);
    const out = framer.push(eac3Frame(0, 200, 3), 32_000);
    expect(out.map((f) => [f.data.length, f.data[10]])).toEqual([[200, 1]]);
  });

  it('treats a reduced-rate E-AC-3 header as no sync (a following valid frame is still emitted)', () => {
    const framer = new AudioFramer('eac3');
    framer.push(eac3Frame(0, 200, 1, 0, 1), 0);
    const out = framer.push(cat(eac3Frame(0, 200, 2), eac3Frame(0, 200, 3)), 0);
    expect(out.map((f) => f.data[10])).toEqual([2]);
  });

  it('reset() drops a half-built group and kept bytes, so the next PTS is the new PES PTS', () => {
    const framer = new AudioFramer('eac3');
    framer.push(cat(eac3Frame(0, 200, 1), eac3Frame(0, 200, 2).subarray(0, 50)), 0);
    framer.reset();
    framer.push(eac3Frame(0, 200, 5), 9_000_000);
    const out = framer.push(eac3Frame(0, 200, 6), 9_032_000);
    expect(out.map((f) => [f.data[10], f.ptsUs])).toEqual([[5, 9_000_000]]);
  });

  it('cuts DTS Express into its extension substream frames, each a packet of 4096 samples, and skips anything else', () => {
    const framer = new AudioFramer('dtsexpress');
    // each PES holds one frame; the second starts with stray bytes, and a third frame arrives split across two pushes
    const first = framer.push(exss(2048), 1_000_000);
    const second = framer.push(cat(new Uint8Array([1, 2, 3]), exss(2048), exss(2048).subarray(0, 1000)), 1_085_333);
    const third = framer.push(exss(2048).subarray(1000), 1_256_000);
    expect(first.map((f) => [f.data.length, f.ptsUs, f.samples])).toEqual([[2048, 1_000_000, 4096]]);
    expect(second.map((f) => [f.data.length, f.ptsUs, f.samples])).toEqual([[2048, 1_085_333, 4096]]);
    expect(third).toHaveLength(1);
    expect(third[0]!.data.length).toBe(2048);
    expect(Math.round(third[0]!.ptsUs)).toBe(1_170_666); // the frame after the second's
    expect(new AudioFramer('dtsexpress').push(dtsFrame(1006, 1), 0)).toEqual([]); // a core frame is no frame of it
  });

  it('splits DTS core frames (512 samples) and drops DTS-HD extension substreams', () => {
    const framer = new AudioFramer('dts');
    const frames = framer.push(cat(dtsFrame(1006, 1), exss(300), dtsFrame(1006, 2), exss(300)), 2_000_000);
    expect(frames.map((f) => [f.data.length, f.data[20], f.ptsUs, f.samples])).toEqual([
      [1006, 1, 2_000_000, 512],
      [1006, 2, 2_000_000 + (512 * 1e6) / 48_000, 512],
    ]);
  });

  it('joins a DTS-HD core frame and its extension substream as one packet, the core padded to 4 bytes', () => {
    const framer = new AudioFramer('dtshd');
    // 1006-byte cores leave 2 bytes before the 4-byte aligned extension substream; the stream's padding is skipped.
    const first = framer.push(cat(dtsFrame(1006, 1), new Uint8Array(2), exss(300), dtsFrame(1006, 2), exss(300)), 2_000_000);
    expect(first.map((f) => [f.data.length, f.ptsUs, f.samples])).toEqual([[1006 + 2 + 300, 2_000_000, 512]]);
    expect([...first[0].data.subarray(1008, 1012)]).toEqual([0x64, 0x58, 0x20, 0x25]);
    // The second packet comes out when the next core starts, like an E-AC-3 access unit.
    const second = framer.push(dtsFrame(1006, 3), 3_000_000);
    expect(second.map((f) => [f.data.length, f.data[20], f.ptsUs])).toEqual([[1308, 2, 2_000_000 + (512 * 1e6) / 48_000]]);
  });

  it('cuts TrueHD access units from the first major sync and times them 1/1200 s apart', () => {
    const framer = new AudioFramer('truehd');
    const frames = framer.push(cat(new Uint8Array([1, 2, 3]), mlpUnit(12, 0), mlpUnit(32, 1, true), mlpUnit(12, 2), mlpUnit(12, 3)), 1_000_000);
    expect(frames.map((f) => [f.data.length, f.data[8], f.ptsUs])).toEqual([
      [32, 1, 1_000_000],
      [12, 2, 1_000_000 + 1e6 / 1200],
      [12, 3, 1_000_000 + 1e6 / 1200 + 1e6 / 1200],
    ]);
    expect(frames.every((f) => f.samples === 40)).toBe(true);
  });

  it('carries a TrueHD unit cut by the push boundary, and after resync() waits for the next major sync', () => {
    const framer = new AudioFramer('truehd');
    const bytes = cat(mlpUnit(32, 1, true), mlpUnit(12, 2));
    expect(framer.push(bytes.subarray(0, 40), 0).map((f) => f.data[8])).toEqual([1]);
    expect(framer.push(bytes.subarray(40), 5_000).map((f) => [f.data[8], f.ptsUs])).toEqual([[2, 1e6 / 1200]]);
    framer.resync();
    expect(framer.push(cat(mlpUnit(12, 3), mlpUnit(32, 4, true)), 10_000).map((f) => [f.data[8], f.ptsUs])).toEqual([[4, 10_000]]);
  });
});

/** An MPEG-1 Layer II frame: bit rate index 11 (224 kbit/s) at 44.1 kHz is 731 bytes (732 padded), index 10 (192) at 48 kHz 576; byte 4 holds `mark`. */
function mpaFrame(mark: number, rateIndex = 0, padded = false, bitrateIndex = rateIndex === 0 ? 11 : 10): Uint8Array {
  const kbit = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384][bitrateIndex];
  const rate = [44_100, 48_000, 32_000][rateIndex];
  const f = new Uint8Array(Math.floor((144_000 * kbit) / rate) + (padded ? 1 : 0)).fill(0x55);
  f.set([0xff, 0xfd, (bitrateIndex << 4) | (rateIndex << 2) | (padded ? 2 : 0), 0x00, mark]);
  return f;
}

describe('AudioFramer for MPEG Layer II', () => {
  const FRAME_441_US = (1152 * 1e6) / 44_100;

  it('cuts 44.1 kHz frames across push boundaries and times them at 1152 samples each', () => {
    const framer = new AudioFramer('mpa');
    const bytes = cat(mpaFrame(1), mpaFrame(2, 0, true), mpaFrame(3), mpaFrame(4));
    expect(bytes.length).toBe(731 + 732 + 731 + 731);
    const out = [...framer.push(bytes.subarray(0, 100), 1_000_000), ...framer.push(bytes.subarray(100, 1500), 2_000_000), ...framer.push(bytes.subarray(1500), 3_000_000)];
    expect(out.map((f) => [f.data.length, f.data[4]])).toEqual([[731, 1], [732, 2], [731, 3], [731, 4]]);
    expect(out[0].ptsUs).toBe(1_000_000);
    // the second frame starts inside the second push and takes its time; the third follows it
    expect(out[1].ptsUs).toBe(2_000_000);
    expect(out[2].ptsUs).toBeCloseTo(2_000_000 + FRAME_441_US, 6);
    expect(out[3].ptsUs).toBe(3_000_000);
    expect(out.every((f) => f.samples === 1152)).toBe(true);
  });

  it('cuts 48 kHz frames of 576 bytes', () => {
    const framer = new AudioFramer('mpa');
    const out = framer.push(cat(mpaFrame(1, 1), mpaFrame(2, 1), mpaFrame(3, 1)), 0);
    expect(out.map((f) => [f.data.length, f.ptsUs])).toEqual([[576, 0], [576, 24_000], [576, 48_000]]);
  });

  it('skips garbage, and a sync word in it that no frame follows', () => {
    const framer = new AudioFramer('mpa');
    const garbage = new Uint8Array(900).fill(0x11);
    garbage.set([0xff, 0xfd, 0xb0, 0x00], 10); // a header's bytes, with no frame 731 bytes on
    const out = framer.push(cat(garbage, mpaFrame(1), mpaFrame(2), new Uint8Array(300).fill(0x22), mpaFrame(3), mpaFrame(4)), 0);
    expect(out.map((f) => f.data[4])).toEqual([1, 2, 3, 4]);
  });

  it('refuses the free format, a reserved rate and any layer but II', () => {
    for (const header of [[0xff, 0xfd, 0x00, 0], [0xff, 0xfd, 0xf0, 0], [0xff, 0xfd, 0xbc, 0], [0xff, 0xfb, 0xb0, 0], [0xff, 0xff, 0xb0, 0]]) {
      const framer = new AudioFramer('mpa');
      const bad = new Uint8Array(731 * 2).fill(0x55);
      bad.set(header);
      bad.set(header, 731);
      expect(framer.push(bad, 0)).toEqual([]);
    }
  });
});

/** An MLP access unit of `bytes` (a multiple of 2), optionally with TrueHD's major sync at byte 4; byte 8 holds `mark`. */
function mlpUnit(bytes: number, mark: number, majorSync = false): Uint8Array {
  const f = new Uint8Array(bytes);
  const words = bytes / 2;
  f[0] = 0xf0 | (words >> 8);
  f[1] = words & 0xff;
  if (majorSync) f.set([0xf8, 0x72, 0x6f, 0xba], 4);
  f[8] = mark;
  return f;
}

describe('TrueHD unit tests', () => {
  it('tells a unit with a major sync from one without', () => {
    expect(isTrueHdMajorSync(new Uint8Array([0x80, 0x10, 0xff, 0xd8, 0xf8, 0x72, 0x6f, 0xba]))).toBe(true);
    expect(isTrueHdMajorSync(new Uint8Array([0x80, 0x10, 0xff, 0xd8, 0xf8, 0x72, 0x6f, 0xbb]))).toBe(false);
    expect(isTrueHdMajorSync(new Uint8Array([0x80, 0x10, 0xff, 0xd8, 0xf8, 0x72]))).toBe(false);
  });

  it("tells a TrueHD PES from its PID's AC-3 PES", () => {
    const ac3 = new Uint8Array([0x0b, 0x77, 0, 0]);
    const mlp = new Uint8Array([0x80, 0x10, 0xff, 0xd8]);
    expect(isTrueHdPes({ streamIdExtension: 0x72, payload: mlp })).toBe(true);
    expect(isTrueHdPes({ streamIdExtension: 0x76, payload: ac3 })).toBe(false);
    expect(isTrueHdPes({ payload: mlp })).toBe(true);
    expect(isTrueHdPes({ payload: ac3 })).toBe(false);
  });
});
