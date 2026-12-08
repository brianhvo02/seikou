// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { AudioFramer, type FramerKind } from '@seikou/bdmv/codecs/audio-frames';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import type { MkvAudioPacket } from '@seikou/matroska';
import { openClip } from '../../src/disc/clip-range';
import { loadPlaylist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { copyAudio, dropOverlaps, type PlacedFrame } from '../../src/remux/audio-copy';
import { fx } from '../paths';

// disc3: one 12 s H.264 clip with LPCM 0x1100, AC-3 0x1101, TrueHD 0x1102 and DTS 0x1103, all at 48 kHz. Its audio
// streams start with the first video frame but end at 12.000 s, 12 ms before the video's last frame ends.

const AC3 = { pid: 0x1101, sampleRate: 48_000 };
const DTS = { pid: 0x1103, sampleRate: 48_000 };

async function disc3Plans(spec: string): Promise<EpisodePlan[]> {
  const playlist = await loadPlaylist(fx('fixtures/disc3'), '00000');
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  const pmts = await readPlaylistPmts(playlist);
  return planEpisodes(playlist, probes, parseEpisodeSpec(spec, playlist.chapters.length), [AC3, DTS], pmts);
}

type TimedPacket = MkvAudioPacket & { timeMs: number; durationNs: bigint };

async function collect(packets: AsyncIterable<MkvAudioPacket>): Promise<TimedPacket[]> {
  const out: TimedPacket[] = [];
  for await (const p of packets) {
    if (!('timeMs' in p)) throw new Error('packet without timeMs');
    out.push(p);
  }
  return out;
}

const durationMs = (plan: EpisodePlan): number => Number(plan.durationNs) / 1e6;

/** Where a one-clip plan's stream `pid` ends, in ms from the clip's first video frame, read from the whole clip. */
async function streamEndMs(plan: EpisodePlan, pid: number, kind: FramerKind): Promise<number> {
  const { item, videoFirstPts90 } = plan.segments[0]!;
  const clip = await openClip(item.m2tsPath);
  const framer = new AudioFramer(kind);
  let endUs = 0;
  try {
    const reader = new M2tsReader({ source: clip.source, path: item.m2tsPath, startSpn: 0, endSpn: item.clpi.numSourcePackets, pids: new Set([pid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const pes of batch) for (const f of framer.push(pes.payload, ((pes.pts! - videoFirstPts90) * 1000) / 90)) endUs = f.ptsUs + (f.samples * 1e6) / 48_000;
    }
  } finally {
    await clip.close();
  }
  return endUs / 1000;
}

/**
 * `out` lies inside the episode, in order, one frame per packet, starting within a frame of 0 and ending within a frame
 * of the episode's end, or at the stream's own end (`streamEnd`) when that comes first.
 */
function expectInside(out: TimedPacket[], plan: EpisodePlan, frameMs: number, samples: number, streamEnd = Infinity): void {
  const total = durationMs(plan);
  expect(out.length).toBeGreaterThan(0);
  for (const p of out) {
    expect(p.timeMs).toBeGreaterThanOrEqual(0);
    expect(p.timeMs).toBeLessThan(total);
    expect(p.durationNs).toBeGreaterThanOrEqual(BigInt(Math.floor((samples * 1e9) / 48_000)));
    expect(p.durationNs).toBeLessThanOrEqual(BigInt(Math.ceil((samples * 1e9) / 48_000)));
  }
  for (let i = 1; i < out.length; i++) expect(out[i]!.timeMs).toBeGreaterThan(out[i - 1]!.timeMs);
  expect(out[0]!.timeMs).toBeLessThanOrEqual(frameMs);
  const last = out.at(-1)!;
  const endMs = last.timeMs + Number(last.durationNs) / 1e6;
  if (streamEnd < total) expect(Math.abs(endMs - streamEnd)).toBeLessThanOrEqual(0.5);
  else expect(Math.abs(endMs - total)).toBeLessThanOrEqual(frameMs);
}

describe('copyAudio', () => {
  it('copies AC-3 frames inside the episode', async () => {
    for (const plan of await disc3Plans('1-')) {
      const { codecId, packets } = await copyAudio(plan, 0, 0x81);
      expect(codecId).toBe('A_AC3');
      const out = await collect(packets);
      expectInside(out, plan, 32, 1536, await streamEndMs(plan, AC3.pid, 'ac3'));
      // The stream's first frame is muxed before the clip's first EP entry and still copied.
      expect(out[0]!.timeMs).toBe(0);
      // Every packet is one AC-3 frame: it starts with the sync word.
      for (const p of out) expect([p.data[0], p.data[1]]).toEqual([0x0b, 0x77]);
    }
  });

  it('copies DTS frames inside the episode', async () => {
    for (const plan of await disc3Plans('1-')) {
      const { codecId, packets } = await copyAudio(plan, 1, 0x82);
      expect(codecId).toBe('A_DTS');
      const out = await collect(packets);
      expectInside(out, plan, 11, 512, await streamEndMs(plan, DTS.pid, 'dts'));
      expect(out[0]!.timeMs).toBe(0);
      for (const p of out) expect([...p.data.subarray(0, 4)]).toEqual([0x7f, 0xfe, 0x80, 0x01]);
    }
  });

  it('cuts each episode of a split clip inside its own span', async () => {
    const plans = await disc3Plans('1,2-');
    expect(plans).toHaveLength(2);
    // The first episode ends inside the stream, so its last frame ends within a frame of the episode's end.
    expectInside(await collect((await copyAudio(plans[0]!, 0, 0x81)).packets), plans[0]!, 32, 1536);
    // The second starts within a frame of its own 0.
    const second = await collect((await copyAudio(plans[1]!, 0, 0x81)).packets);
    expect(second[0]!.timeMs).toBeLessThanOrEqual(32);
  });

  it('drops an overlapping frame at a clip boundary', async () => {
    // One clip split into two segments, the second starting a few frames early: its first frames repeat audio the first
    // segment already ran past its end, as a later clip's audio can. Some of these shifts put a frame inside the last
    // frame of the first segment.
    const [plan] = await disc3Plans('1-');
    const [segment] = plan!.segments;
    const [start, end] = segment!.videoFrames;
    const mid = start + Math.floor((end - start) / 2);
    const whole = await collect((await copyAudio(plan!, 0, 0x81)).packets);
    for (let shift = 1; shift <= 4; shift++) {
      const split: EpisodePlan = {
        ...plan!,
        segments: [
          { ...segment!, videoFrames: [start, mid] },
          { ...segment!, videoFrames: [mid - shift, end] },
        ],
      };
      const out = await collect((await copyAudio(split, 0, 0x81)).packets);
      for (let i = 1; i < out.length; i++) {
        const prevEnd = out[i - 1]!.timeMs + Number(out[i - 1]!.durationNs) / 1e6;
        expect(out[i]!.timeMs).toBeGreaterThanOrEqual(Math.floor(prevEnd));
      }
      // The second segment adds at most the frames its repeated span holds beyond the dropped one.
      expect(out.length).toBeLessThanOrEqual(whole.length + Math.ceil((shift * 1001) / 24 / 32));
    }
  });

  it('refuses a coding type it does not copy', async () => {
    const [plan] = await disc3Plans('1-');
    await expect(copyAudio(plan!, 0, 0x83)).rejects.toThrow(/not copied/);
    await expect(copyAudio(plan!, 5, 0x81)).rejects.toThrow(/no audio stream 5/);
  });
});

describe('dropOverlaps', () => {
  async function* frames(list: PlacedFrame[]): AsyncGenerator<PlacedFrame> {
    yield* list;
  }
  const f = (startMs: number, samples = 1536): PlacedFrame => ({ data: new Uint8Array(0), startMs, samples });

  it('drops a frame that starts before the last kept frame ends, and keeps a gap', async () => {
    // Clip 1's frames end at 96 ms; clip 2's first frame starts at 80 ms (overlapping), its next at 112 ms.
    const out: number[] = [];
    for await (const kept of dropOverlaps(frames([f(0), f(32), f(64), f(80), f(112), f(150)]))) out.push(kept.startMs);
    expect(out).toEqual([0, 32, 64, 112, 150]);
  });

  it('keeps frames that touch within a microsecond', async () => {
    const out: number[] = [];
    for await (const kept of dropOverlaps(frames([f(0, 512), f(10.6666, 512), f(21.3333, 512)]))) out.push(kept.startMs);
    expect(out).toHaveLength(3);
  });
});
