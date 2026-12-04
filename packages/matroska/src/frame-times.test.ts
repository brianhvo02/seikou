// SPDX-License-Identifier: LGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findAll, parseMkv } from './ebml-reader';
import { Id } from './ids';
import type { RangeReader } from './io';
import { openMatroska, type MatroskaFile } from './playback';
import { MkvReadError } from './reader';
import { memoryReader, memorySink } from './test-io';
import { writeMatroska, type MkvSubtitleTrack } from './writer';

const enc = new TextEncoder();

async function* packets(n: number, bytes: number): AsyncGenerator<{ index: number; keyframe: boolean; data: Uint8Array }> {
  for (let i = 0; i < n; i++) yield { index: i, keyframe: i % 24 === 0, data: new Uint8Array(bytes).fill(i & 0xff) };
}

async function* of<T>(items: T[]): AsyncGenerator<T> {
  for (const i of items) yield i;
}

const SUBTITLES: MkvSubtitleTrack[] = [
  {
    name: 'English',
    language: 'eng',
    isDefault: true,
    codecId: 'S_TEXT/ASS',
    codecPrivate: enc.encode('[Script Info]\n'),
    blocks: [
      { timeMs: 500, durationMs: 800, data: enc.encode('0,0,Default,,0,0,0,,The wanderer wakes') },
      { timeMs: 2000, durationMs: 800, data: enc.encode('1,0,Default,,0,0,0,,and walks on') },
    ],
  },
];

/** `frames` video packets at 24000/1001 with a key frame every 24, an audio track (2) and a subtitle track (3). */
async function written(frames = 240, bytes = 300): Promise<Uint8Array> {
  const sink = memorySink();
  await writeMatroska(sink, {
    title: 'Starfall Wanderer 01',
    video: { width: 64, height: 48, fpsNum: 24000, fpsDen: 1001, codecPrivate: new Uint8Array([0x81, 0, 0, 0]), name: 'Video', language: 'und', isDefault: true },
    videoPackets: packets(frames, bytes),
    audio: [
      {
        name: 'Japanese',
        language: 'jpn',
        isDefault: true,
        channels: 2,
        sampleRate: 48000,
        codecPrivate: enc.encode('OpusHead'),
        codecDelayNs: 6_500_000n,
        seekPreRollNs: 80_000_000n,
        packets: of(Array.from({ length: Math.ceil((frames * 1001 * 48) / 24 / 960) }, (_, i) => ({ data: new Uint8Array([0xa0, i & 0xff]), pts48: i * 960, durationSamples: 960 }))),
        end: Promise.resolve({ discardPadding48: 0 }),
      },
    ],
    subtitles: SUBTITLES,
    attachments: [],
    chapters: [],
    tags: {},
  });
  return sink.bytes();
}

/** What reading every block gives for one track. */
async function reference(mkv: MatroskaFile, track: number): Promise<{ timesMs: number[]; keyframes: number[] }> {
  const timesMs: number[] = [];
  const keyframes: number[] = [];
  for await (const b of mkv.blocksFrom(0)) {
    if (b.track !== track || (b.frameIndex ?? 0) > 0) continue;
    timesMs.push(b.timeMs);
    keyframes.push(b.keyframe ? 1 : 0);
  }
  return { timesMs, keyframes };
}

async function listed(mkv: MatroskaFile, track: number): Promise<{ timesMs: number[]; keyframes: number[] }> {
  const got = await mkv.frameTimes(track);
  return { timesMs: [...got.timesMs], keyframes: [...got.keyframes] };
}

function countingReader(bytes: Uint8Array): RangeReader & { total: number; reads: number } {
  const inner = memoryReader(bytes);
  const r = {
    size: inner.size,
    total: 0,
    reads: 0,
    async read(offset: number, length: number, signal?: AbortSignal) {
      const got = await inner.read(offset, length, signal);
      r.total += got.length;
      r.reads++;
      return got;
    },
  };
  return r;
}

/** Overwrites the id of the first element `id` with an id nothing uses. */
function breakId(bytes: Uint8Array, id: number): Uint8Array {
  const out = bytes.slice();
  const node = findAll(parseMkv(bytes), id)[0]!;
  out.set([0x1b, 0x53, 0xbb, 0x6c], node.offset);
  return out;
}

describe('frameTimes', () => {
  it('lists the same times and key frames as reading every block, for every track', async () => {
    const mkv = await openMatroska(memoryReader(await written()));
    const video = await listed(mkv, 1);
    expect(video.timesMs).toHaveLength(240);
    expect(video.keyframes.reduce((a, b) => a + b, 0)).toBe(10);
    for (const track of [1, 2, 3]) expect(await listed(mkv, track)).toEqual(await reference(mkv, track));
  });

  it('reads block headers and skips the frame data', async () => {
    const reader = countingReader(await written(240, 64 * 1024));
    const mkv = await openMatroska(reader);
    const before = reader.total;
    const got = await mkv.frameTimes(1);
    expect(got.timesMs).toHaveLength(240);
    expect(reader.total - before).toBeLessThan(0.05 * reader.size);
  });

  it('reads frames of an ordinary size many at a time, not one read each', async () => {
    // 10 KB a frame is a 2 Mbit/s video. One read per frame is 170,000 reads for a two-hour film.
    const reader = countingReader(await written(240, 10_000));
    const mkv = await openMatroska(reader);
    const before = reader.reads;
    const got = await mkv.frameTimes(1);
    expect(got.timesMs).toHaveLength(240);
    expect(reader.reads - before).toBeLessThan(80);
  });

  it('lists a file without Cues, and one without a SeekHead', async () => {
    const bytes = await written();
    const want = await reference(await openMatroska(memoryReader(bytes)), 1);
    expect(await listed(await openMatroska(memoryReader(breakId(bytes, Id.Cues))), 1)).toEqual(want);
    expect(await listed(await openMatroska(memoryReader(breakId(bytes, Id.SeekHead))), 1)).toEqual(want);
  });

  it('a BlockGroup with a ReferenceBlock is not a key frame', async () => {
    const bytes = (await written()).slice();
    // The subtitle blocks are BlockGroups with a BlockDuration; turn the first one's BlockDuration into a ReferenceBlock.
    const duration = findAll(parseMkv(bytes), Id.BlockDuration)[0]!;
    bytes[duration.offset] = Id.ReferenceBlock;
    const mkv = await openMatroska(memoryReader(bytes));
    expect((await listed(mkv, 3)).keyframes).toEqual([0, 1]);
    expect(await listed(mkv, 3)).toEqual(await reference(mkv, 3));
  });

  it('gives an empty list for a track number the file does not have', async () => {
    const mkv = await openMatroska(memoryReader(await written(24)));
    const got = await mkv.frameTimes(9);
    expect([got.timesMs.length, got.keyframes.length]).toEqual([0, 0]);
  });

  it('reports progress to the end and stops when aborted', async () => {
    const bytes = await written();
    const mkv = await openMatroska(memoryReader(bytes));
    const seen: [number, number][] = [];
    await mkv.frameTimes(1, { onProgress: (read, total) => seen.push([read, total]) });
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.at(-1)).toEqual([bytes.length, bytes.length]);
    expect(seen.every(([read], i) => i === 0 || read >= seen[i - 1]![0])).toBe(true);
    const stop = new AbortController();
    await expect(mkv.frameTimes(1, { signal: stop.signal, onProgress: () => stop.abort(new Error('stopped by the test')) })).rejects.toThrow('stopped by the test');
  });

  it('rejects a cluster cut short with MkvReadError, naming the source', async () => {
    const bytes = await written();
    const second = findAll(parseMkv(bytes), Id.Cluster)[1]!;
    // The data ends 40 bytes into the second cluster; everything outside that cluster still reads.
    const from = second.offset + second.headerLength + 40;
    const to = second.offset + second.headerLength + second.size;
    const inner = memoryReader(bytes);
    const reader: RangeReader = {
      name: '/discs/Starfall/ep01.mkv',
      size: bytes.length,
      read: async (offset, length) => {
        const got = await inner.read(offset, length);
        if (offset >= to || offset + got.length <= from) return got;
        return got.subarray(0, Math.max(0, from - offset));
      },
    };
    const mkv = await openMatroska(reader);
    const failure = await mkv.frameTimes(1).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(MkvReadError);
    expect((failure as Error).message).toContain('ep01.mkv');
  });

  const ENCODES = join(__dirname, '../../../fixtures/encodes');
  const files = (() => {
    try {
      return readdirSync(ENCODES, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.mkv'));
    } catch {
      return [];
    }
  })();
  for (const file of files) {
    it(`lists ${file} as reading every block does`, async () => {
      const mkv = await openMatroska(memoryReader(new Uint8Array(readFileSync(join(ENCODES, file)))));
      for (const t of mkv.tracks) expect(await listed(mkv, t.number)).toEqual(await reference(mkv, t.number));
    });
  }
});
