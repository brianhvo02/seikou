// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AudioFramer, type AudioFrame, type FramerKind } from '@seikou/bdmv/codecs/audio-frames';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import type { MkvAudioPacket } from '@seikou/matroska';
import { openClip } from '../../src/disc/clip-range';
import { loadPlaylist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { copyAudio, dropOverlaps, dtsHdStreamLayout, joinTrueHd, placeFrames, readAudioLayout, segmentFrames, trueHdBlocks, type PlacedFrame, type PlacingSegment } from '../../src/remux/audio-copy';
import { dtsHdUnits } from '../../../tests/helpers/dts-hd-units';
import { fx } from '../paths';

// disc3: one 12 s H.264 clip with LPCM 0x1100, AC-3 0x1101, TrueHD 0x1102 and DTS 0x1103, all at 48 kHz. Its audio
// streams start with the first video frame but end at 12.000 s, 12 ms before the video's last frame ends.

const AC3 = { pid: 0x1101, sampleRate: 48_000 };
const DTS = { pid: 0x1103, sampleRate: 48_000 };
const TRUEHD = { pid: 0x1102, sampleRate: 48_000 };
/** One TrueHD access unit lasts 1/1200 s. */
const THD_MS = 1000 / 1200;

async function disc3Plans(spec: string, audio = [AC3, DTS]): Promise<EpisodePlan[]> {
  const playlist = await loadPlaylist(fx('fixtures/disc3'), '00000');
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  const pmts = await readPlaylistPmts(playlist);
  return planEpisodes(playlist, probes, parseEpisodeSpec(spec, playlist.chapters.length), audio, pmts);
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

/** True when the TrueHD access unit carries a major sync (0xF8726FBA after its 4-byte header). */
const isMajor = (unit: Uint8Array): boolean => unit[4] === 0xf8 && unit[5] === 0x72 && unit[6] === 0x6f && unit[7] === 0xba;

/**
 * The access units of a TrueHD block, cut by their own lengths, after checking the block is whole units with no AC-3
 * frame among them, at most 24 of them (20 ms), and a major sync only as its first unit.
 */
function expectTrueHdBlock(p: TimedPacket): Uint8Array[] {
  const units: Uint8Array[] = [];
  for (let at = 0; at < p.data.length; ) {
    expect([p.data[at], p.data[at + 1]]).not.toEqual([0x0b, 0x77]);
    const size = (((p.data[at]! & 0x0f) << 8) | p.data[at + 1]!) * 2;
    expect(size).toBeGreaterThanOrEqual(4);
    units.push(p.data.subarray(at, at + size));
    at += size;
    expect(at).toBeLessThanOrEqual(p.data.length);
  }
  expect(units.length).toBeGreaterThan(0);
  expect(units.length).toBeLessThanOrEqual(24);
  expect(units.slice(1).some(isMajor)).toBe(false);
  // The block lasts its units' time, to within the nanosecond the summed durations round away.
  expect(p.durationNs).toBeGreaterThanOrEqual(BigInt(Math.floor((units.length * 40 * 1e9) / 48_000)));
  expect(p.durationNs).toBeLessThanOrEqual(BigInt(Math.ceil((units.length * 40 * 1e9) / 48_000)));
  return units;
}

/** Every TrueHD unit of a one-clip plan's stream `pid` with its start in ms from the clip's first video frame, the AC-3 PES left out. */
async function clipUnits(plan: EpisodePlan, pid: number): Promise<{ data: Uint8Array; ms: number }[]> {
  const { item, videoFirstPts90 } = plan.segments[0]!;
  const clip = await openClip(item.m2tsPath);
  const framer = new AudioFramer('truehd');
  const out: { data: Uint8Array; ms: number }[] = [];
  try {
    const reader = new M2tsReader({ source: clip.source, path: item.m2tsPath, startSpn: 0, endSpn: item.clpi.numSourcePackets, pids: new Set([pid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const pes of batch) {
        if (pes.streamIdExtension === 0x76) continue;
        for (const f of framer.push(pes.payload, ((pes.pts! - videoFirstPts90) * 1000) / 90)) out.push({ data: f.data, ms: f.ptsUs / 1000 });
      }
    }
  } finally {
    await clip.close();
  }
  return out;
}

/** Where a one-clip plan's stream `pid` ends, in ms from the clip's first video frame, read from the whole clip. */
async function streamEndMs(plan: EpisodePlan, pid: number, kind: FramerKind): Promise<number> {
  const { item, videoFirstPts90 } = plan.segments[0]!;
  const clip = await openClip(item.m2tsPath);
  const framer = new AudioFramer(kind);
  let endUs = 0;
  try {
    const reader = new M2tsReader({ source: clip.source, path: item.m2tsPath, startSpn: 0, endSpn: item.clpi.numSourcePackets, pids: new Set([pid]) });
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const pes of batch) {
        if (pes.streamIdExtension === 0x76) continue;
        for (const f of framer.push(pes.payload, ((pes.pts! - videoFirstPts90) * 1000) / 90)) endUs = f.ptsUs + (f.samples * 1e6) / 48_000;
      }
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

  it('copies TrueHD without its AC-3 stream', async () => {
    const [plan] = await disc3Plans('1-', [TRUEHD]);
    const { codecId, channels, packets } = await copyAudio(plan!, 0, 0x83);
    expect([codecId, channels]).toEqual(['A_TRUEHD', 2]);
    const out = await collect(packets);
    const units = out.map((p) => expectTrueHdBlock(p));
    // disc3's TrueHD stream starts on a major sync with the first video frame and runs to 12.000 s.
    expect(out[0]!.timeMs).toBe(0);
    expect(units.reduce((n, u) => n + u.length, 0)).toBe(14_400);
    const last = out.at(-1)!;
    expect(Math.abs(last.timeMs + Number(last.durationNs) / 1e6 - (await streamEndMs(plan!, TRUEHD.pid, 'truehd')))).toBeLessThanOrEqual(0.5);
    for (let i = 1; i < out.length; i++) expect(out[i]!.timeMs).toBeGreaterThan(out[i - 1]!.timeMs);
    // The durations add up to the units' time exactly, to the nanosecond.
    expect(out.reduce((n, p) => n + p.durationNs, 0n)).toBe(12_000_000_000n);
  });

  it('starts at the first major sync', async () => {
    const [plan] = await disc3Plans('1-', [TRUEHD]);
    const [segment] = plan!.segments;
    const [start, end] = segment!.videoFrames;
    const frame90 = (plan!.video.fpsDen * 90000) / plan!.video.fpsNum;
    // Every major sync of the clip, in ms from the clip's first video frame: one every 16 units (13.3 ms).
    const majors = (await clipUnits(plan!, TRUEHD.pid)).filter((u) => isMajor(u.data)).map((u) => u.ms);
    for (const skip of [1, 5, 7]) {
      const plannedMs = ((start + skip) * frame90) / 90;
      // These starts fall between two major syncs.
      expect(majors.some((m) => Math.abs(m - plannedMs) < 0.01)).toBe(false);
      const late: EpisodePlan = { ...plan!, segments: [{ ...segment!, videoFrames: [start + skip, end] }] };
      const out = await collect((await copyAudio(late, 0, 0x83)).packets);
      const firstMajor = majors.find((m) => m >= plannedMs)!;
      expect(isMajor(out[0]!.data)).toBe(true);
      expect(out[0]!.timeMs).toBe(Math.round(firstMajor - plannedMs));
      expect(out[0]!.timeMs).toBeGreaterThanOrEqual(0);
      expect(out[0]!.timeMs).toBeLessThan(14);
    }
  });

  it('joins two clips without dropping a major sync', async () => {
    // disc-remux-hd 00000: two 2.002 s clips, each with 2.000 s of TrueHD 5.1 (150 major syncs, 2400 units) and its
    // AC-3 stream on PID 0x1100.
    const playlist = await loadPlaylist(fx('../fixtures/synthetic/disc-remux-hd'), '00000');
    const probes = new Map<string, ClipProbe>();
    for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
    const pmts = await readPlaylistPmts(playlist);
    const [plan] = planEpisodes(playlist, probes, parseEpisodeSpec('1-', playlist.chapters.length), [{ pid: 0x1100, sampleRate: 48_000 }], pmts);
    expect(plan!.segments).toHaveLength(2);
    const { codecId, channels, packets } = await copyAudio(plan!, 0, 0x83);
    expect([codecId, channels]).toEqual(['A_TRUEHD', 6]);
    const out = await collect(packets);
    const units = out.flatMap((p) => expectTrueHdBlock(p));
    expect(units.filter(isMajor)).toHaveLength(300);
    expect(units).toHaveLength(4800);
    for (let i = 1; i < out.length; i++) expect(out[i]!.timeMs).toBeGreaterThan(out[i - 1]!.timeMs);
    // The second clip's audio starts with its own first video frame, at 2.002 s: no drift across the join.
    const secondMs = (plan!.segments[0]!.videoFrames[1] * plan!.video.fpsDen * 1000) / plan!.video.fpsNum;
    expect(out.some((p) => p.timeMs === Math.round(secondMs) && isMajor(p.data))).toBe(true);
    // The track ends where the second clip's stream does, within one unit; that is 2 ms before the video's end.
    const last = out.at(-1)!;
    const endMs = last.timeMs + Number(last.durationNs) / 1e6;
    const streamEnd = secondMs + (await streamEndMs({ ...plan!, segments: [plan!.segments[1]!] }, 0x1100, 'truehd'));
    expect(Math.abs(endMs - streamEnd)).toBeLessThanOrEqual(THD_MS);
    expect(durationMs(plan!) - endMs).toBeLessThan(2.5);
  });

  /** disc-remux-hd's playlist 00000 (two 2.002 s clips) planned as one episode with the one audio stream `pid`. */
  async function remuxHdPlan(pid: number): Promise<EpisodePlan> {
    const playlist = await loadPlaylist(fx('../fixtures/synthetic/disc-remux-hd'), '00000');
    const probes = new Map<string, ClipProbe>();
    for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
    const pmts = await readPlaylistPmts(playlist);
    return planEpisodes(playlist, probes, parseEpisodeSpec('1-', playlist.chapters.length), [{ pid, sampleRate: 48_000 }], pmts)[0]!;
  }

  const u32 = (b: Uint8Array, at: number): number => ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;

  it('copies DTS-HD MA with its extension', async () => {
    const plan = await remuxHdPlan(0x1101);
    const { codecId, channels, packets } = await copyAudio(plan, 0, 0x86);
    expect([codecId, channels]).toEqual(['A_DTS', 6]);
    // The layout comes from the extension substream's asset: 5.1 with an XLL extension, no DTS:X.
    expect(await readAudioLayout(plan, 0, 0x86)).toEqual({ channels: 6, lfe: 1, kind: 'ma', dtsx: false });
    const out = await collect(packets);
    expect(out.length).toBeGreaterThan(0);
    for (const p of out) {
      // One block is one frame: the core, then its extension substream.
      expect(u32(p.data, 0)).toBe(0x7ffe8001);
      let exss = -1;
      for (let i = 4; i + 4 <= p.data.length; i++) if (u32(p.data, i) === 0x64582025) exss = i;
      expect(exss).toBeGreaterThan(0);
      // 512 samples at 48 kHz.
      expect([10_666_666n, 10_666_667n]).toContain(p.durationNs);
    }
  });

  it('joins two clips by PTS', async () => {
    const plan = await remuxHdPlan(0x1101);
    expect(plan.segments).toHaveLength(2);
    const out = await collect((await copyAudio(plan, 0, 0x86)).packets);
    const frameMs = 512 / 48;
    for (let i = 1; i < out.length; i++) {
      expect(out[i]!.timeMs).toBeGreaterThan(out[i - 1]!.timeMs);
      const prevEnd = out[i - 1]!.timeMs + Number(out[i - 1]!.durationNs) / 1e6;
      expect(out[i]!.timeMs).toBeGreaterThanOrEqual(Math.floor(prevEnd));
    }
    // The second clip's frames sit on its own first video frame's time, 2.002 s, plus whole frames: its first frame
    // there starts before the first clip's last one ends (each clip holds 2.000 s, 188 frames), so it is dropped.
    const secondMs = (plan.segments[0]!.videoFrames[1] * plan.video.fpsDen * 1000) / plan.video.fpsNum;
    const second = out.filter((p) => p.timeMs >= secondMs);
    expect(second[0]!.timeMs).toBe(Math.round(secondMs + frameMs));
    for (const p of second) expect(Math.abs((p.timeMs - secondMs) / frameMs - Math.round((p.timeMs - secondMs) / frameMs)) * frameMs).toBeLessThanOrEqual(0.5);
    // The same placement as the core-only DTS stream beside it, frame for frame.
    const core = await collect((await copyAudio(await remuxHdPlan(0x1102), 0, 0x82)).packets);
    expect(out.map((p) => [p.timeMs, p.durationNs])).toEqual(core.map((p) => [p.timeMs, p.durationNs]));
    // Each clip holds 2.000 s of audio, so the track ends within one frame of the video's end.
    const last = out.at(-1)!;
    const endMs = last.timeMs + Number(last.durationNs) / 1e6;
    expect(Math.abs(durationMs(plan) - endMs)).toBeLessThanOrEqual(frameMs);
  });

  describe('TrueHD at a join', () => {
    /** disc3's one clip split into `[0, mid)` and `[from, end)`, the second joined by `connectionCondition`. */
    async function split(mid: number, from: number, connectionCondition: number): Promise<{ plan: EpisodePlan; units: { data: Uint8Array; ms: number }[]; frameMs: number }> {
      const [plan] = await disc3Plans('1-', [TRUEHD]);
      const [segment] = plan!.segments;
      const end = segment!.videoFrames[1];
      const frameMs = (plan!.video.fpsDen * 1000) / plan!.video.fpsNum;
      const joined: EpisodePlan = {
        ...plan!,
        segments: [
          { ...segment!, videoFrames: [0, mid] },
          { ...segment!, item: { ...segment!.item, connectionCondition }, videoFrames: [from, end] },
        ],
      };
      return { plan: joined, units: await clipUnits(plan!, TRUEHD.pid), frameMs };
    }
    const bytes = async (plan: EpisodePlan): Promise<Buffer> => Buffer.concat((await collect((await copyAudio(plan, 0, 0x83)).packets)).map((p) => p.data));
    const join = (units: { data: Uint8Array }[]): Buffer => Buffer.concat(units.map((u) => u.data));
    /** The unit straddling `ms`, or starting at it: the last unit starting at or before it. */
    const straddling = (units: { ms: number }[], ms: number): number => units.findLastIndex((u) => u.ms <= ms + 0.001);

    it('restarts at a major sync after a plain join', async () => {
      const mid = 130;
      const { plan, units, frameMs } = await split(mid, mid, 1);
      const midMs = mid * frameMs;
      const firstInSpan = units.findIndex((u) => u.ms >= midMs - 0.001);
      // The second segment's first unit in its span is a minor one.
      expect(isMajor(units[firstInSpan]!.data)).toBe(false);
      const restart = units.findIndex((u, i) => i >= firstInSpan && isMajor(u.data));
      const out = await collect((await copyAudio(plan, 0, 0x83)).packets);
      // The first segment whole, then the second from its first major sync: no minor unit before it.
      expect(Buffer.concat(out.map((p) => p.data)).equals(join([...units.slice(0, firstInSpan), ...units.slice(restart)]))).toBe(true);
      const resumed = out.find((p) => p.timeMs >= Math.round(midMs) && isMajor(p.data))!;
      expect(resumed.timeMs).toBe(Math.round(units[restart]!.ms));
      // At a seamless join the same split runs on: every unit of the clip, once.
      expect((await bytes((await split(mid, mid, 5)).plan)).equals(join(units))).toBe(true);
    });

    it("restarts at the next clip's first major sync before its start at a seamless join, and drops the earlier units it overlaps", async () => {
      const { units, frameMs } = await split(1, 1, 5);
      // A second segment whose start a major sync straddles, after a first segment whose last unit is minor.
      const from = Array.from({ length: 140 }, (_, i) => i + 140).find((k) => {
        const i = straddling(units, k * frameMs);
        return isMajor(units[i]!.data) && units[i]!.ms < k * frameMs - 0.05;
      })!;
      const mid = Array.from({ length: 100 }, (_, i) => i + 20).find((k) => !isMajor(units[straddling(units, k * frameMs)]!.data))!;
      const { plan } = await split(mid, from, 5);
      const midMs = mid * frameMs;
      const fromMs = from * frameMs;
      /** A unit of the second segment's place on the episode. */
      const onEpisode = (i: number): number => midMs + units[i]!.ms - fromMs;
      // The window: from the first segment's end, or 22 units before the second segment's start when that is earlier.
      const firstEnd = units.filter((u) => u.ms < midMs - 0.001).at(-1)!.ms + THD_MS;
      const windowMs = Math.min(firstEnd, midMs - 22 * THD_MS);
      const restart = units.findIndex((u, i) => isMajor(u.data) && u.ms < fromMs && onEpisode(i) >= windowMs - 0.001);
      // The first major sync in the window comes at or before the one straddling the start.
      expect(restart).toBeGreaterThanOrEqual(0);
      expect(restart).toBeLessThanOrEqual(straddling(units, fromMs));
      const restartAt = onEpisode(restart);
      expect(restartAt).toBeLessThan(midMs);
      // The first segment's units that start before its end, less those at its end that the major sync overlaps.
      const first = units.filter((u) => u.ms < midMs - 0.001);
      while (first.at(-1)!.ms + THD_MS > restartAt + 0.001) first.pop();
      expect(first.length).toBeLessThan(units.filter((u) => u.ms < midMs - 0.001).length);
      const out = await collect((await copyAudio(plan, 0, 0x83)).packets);
      expect(Buffer.concat(out.map((p) => p.data)).equals(join([...first, ...units.slice(restart)]))).toBe(true);
      // Its block starts with it, at its own time.
      const kept = out.find((p) => p.timeMs === Math.round(restartAt))!;
      expect(Buffer.from(kept.data.subarray(0, units[restart]!.data.length)).equals(Buffer.from(units[restart]!.data))).toBe(true);
      expect(isMajor(kept.data)).toBe(true);
      for (let i = 1; i < out.length; i++) expect(out[i]!.timeMs).toBeGreaterThan(out[i - 1]!.timeMs);
    });
  });

  it('refuses a coding type it does not copy', async () => {
    const [plan] = await disc3Plans('1-');
    await expect(copyAudio(plan!, 0, 0xa2)).rejects.toThrow(/not copied/);
    await expect(copyAudio(plan!, 5, 0x81)).rejects.toThrow(/no audio stream 5/);
  });
});

describe('dtsHdStreamLayout', () => {
  /** Three DTS-HD MA 7.1 frames over the committed DTS tone's cores, `marked[i]` saying whether frame i carries the DTS:X word. */
  function frames(marked: readonly boolean[]): AudioFrame[] {
    const cores = new AudioFramer('dts').push(new Uint8Array(readFileSync(fx('../fixtures/synthetic/audio/tone-dts-51.dts'))), 0).map((f) => f.data);
    return marked.map((dtsx, i) => ({ data: dtsHdUnits([cores[i]!], { lossless: true, channels: 8, lfe: true, dtsx })[0]!, ptsUs: i * 10_667, samples: 512 }));
  }

  it('names DTS:X when each of three frames carries the word', () => {
    expect(dtsHdStreamLayout(frames([true, true, true]))).toEqual({ channels: 8, lfe: 1, kind: 'ma', dtsx: true });
  });

  it('names no DTS:X when one frame lacks the word', () => {
    for (const marked of [[false, true, true], [true, false, true], [true, true, false]]) expect(dtsHdStreamLayout(frames(marked)).dtsx).toBe(false);
  });

  it('judges fewer than three frames on what there is', () => {
    expect(dtsHdStreamLayout(frames([true]))).toEqual({ channels: 8, lfe: 1, kind: 'ma', dtsx: true });
    expect(dtsHdStreamLayout(frames([true, false])).dtsx).toBe(false);
  });

  it('counts a later frame it cannot read as not DTS:X, and reads the layout from the first', () => {
    const [a, b] = frames([true, true]);
    const coreOnly = { ...b!, data: b!.data.subarray(0, 1024) };
    expect(dtsHdStreamLayout([a!, coreOnly])).toEqual({ channels: 8, lfe: 1, kind: 'ma', dtsx: false });
    expect(() => dtsHdStreamLayout([coreOnly, a!])).toThrow(/extension substream/);
  });
});

describe('joinTrueHd', () => {
  async function* frames(list: PlacedFrame[]): AsyncGenerator<PlacedFrame> {
    yield* list;
  }
  /** A unit of `segment` starting at `startMs`, 40 samples (5/6 ms) long; `major` when it carries a major sync. */
  const u = (startMs: number, segment: number, major = false): PlacedFrame => ({ data: new Uint8Array(0), startMs, samples: 40, segment, major });
  const kept = async (list: PlacedFrame[]): Promise<string[]> => {
    const out: string[] = [];
    for await (const f of joinTrueHd(frames(list))) out.push(`${f.segment}@${f.startMs.toFixed(3)}${f.major ? '*' : ''}`);
    return out;
  };
  const unit = 1000 / 1200;

  it("drops the earlier clip's minor unit that overlaps the next clip's first unit", async () => {
    // Segment 0 runs to 4 units; segment 1 starts half a unit before that.
    const list = [u(0, 0, true), u(unit, 0), u(2 * unit, 0), u(3 * unit, 0), u(3.5 * unit, 1), u(4.5 * unit, 1, true)];
    expect(await kept(list)).toEqual(['0@0.000*', '0@0.833', '0@1.667', '1@2.917', '1@3.750*']);
  });

  it("keeps the earlier clip's major sync and drops the next clip's overlapping minor unit instead", async () => {
    const list = [u(0, 0), u(unit, 0), u(2 * unit, 0, true), u(2.5 * unit, 1), u(3.5 * unit, 1), u(4.5 * unit, 1, true)];
    expect(await kept(list)).toEqual(['0@0.000', '0@0.833', '0@1.667*', '1@2.917', '1@3.750*']);
  });

  it("keeps the next clip's major sync over an earlier one that overlaps it", async () => {
    const list = [u(0, 0, true), u(unit, 0, true), u(1.5 * unit, 1, true), u(2.5 * unit, 1)];
    expect(await kept(list)).toEqual(['0@0.000*', '1@1.250*', '1@2.083']);
  });

  it("drops a segment's units up to its next major sync when an overlap longer than the held units drops one", async () => {
    // Segment 0 runs 30 units; segment 1 starts at unit 2 with a major sync, then minor units, then a major sync at
    // unit 40. Only 24 units are held, so the major sync at unit 2 overlaps a unit already given out and is dropped.
    const list = [...Array.from({ length: 30 }, (_, i) => u(i * unit, 0, i === 0)), ...Array.from({ length: 40 }, (_, i) => u((i + 2) * unit, 1, i === 0 || i === 38))];
    const out = await kept(list);
    expect(out.slice(0, 6)).toEqual(['0@0.000*', '0@0.833', '0@1.667', '0@2.500', '0@3.333', '0@4.167']);
    // Every minor unit after the dropped major sync goes too, though from unit 6 on they overlap nothing.
    expect(out.slice(6)).toEqual(['1@33.333*', '1@34.167']);
  });

  it('keeps a gap and every unit of one segment', async () => {
    const list = [u(0, 0, true), u(unit, 0), u(5 * unit, 1, true), u(6 * unit, 1)];
    expect(await kept(list)).toHaveLength(4);
  });
});

describe('placeFrames with joinTrueHd at a seamless join', () => {
  const unit = 1000 / 1200;
  /** A TrueHD unit tagged `tag` in its first two bytes, carrying a major sync (bytes 4 to 7) when `major`. */
  const thd = (tag: number, major: boolean): Uint8Array => new Uint8Array([tag >> 8, tag & 0xff, 0, 0, ...(major ? [0xf8, 0x72, 0x6f, 0xba] : [0, 0, 0, 0])]);
  /** Units `from` to `to` (exclusive, in units from the segment's first video frame) tagged `base + i`, a major sync where `majors` says. */
  function units(base: number, from: number, to: number, majors: (i: number) => boolean): { data: Uint8Array; ptsUs: number; samples: number; relMs: number }[] {
    return Array.from({ length: to - from }, (_, k) => {
      const i = from + k;
      return { data: thd(base + k, majors(i)), ptsUs: i * unit * 1000, samples: 40, relMs: i * unit };
    });
  }
  const segment = (startMs: number, spanMs: number, list: ReturnType<typeof units>): PlacingSegment => ({
    startMs,
    spanMs,
    seamless: true,
    frames: async function* () {
      yield* list;
    },
  });
  /** The units of `segments` as the copy writes them: tag, segment and time, a block break before each `|`. */
  async function written(segments: PlacingSegment[]): Promise<{ tag: number; segment: number; startMs: number; major: boolean; blockStart: boolean }[]> {
    const out: { tag: number; segment: number; startMs: number; major: boolean; blockStart: boolean }[] = [];
    for await (const block of trueHdBlocks(joinTrueHd(placeFrames(segments, true)))) {
      for (const [i, f] of block.entries()) out.push({ tag: (f.data[0]! << 8) | f.data[1]!, segment: f.segment, startMs: f.startMs, major: f.major === true, blockStart: i === 0 });
    }
    return out;
  }
  // Segment 0: 120 units (100 ms), a major sync every 16. Segment 1 starts at 100 ms.
  const spanMs = 120 * unit;
  const first = units(0, 0, 120, (i) => i % 16 === 0);

  it("keeps the next clip's own major sync before its first video frame, and drops the earlier clip's tail it overlaps", async () => {
    // Clip 2 is an independent stream: its audio starts 6 units before its first video frame, on its own major sync.
    const second = units(1000, -6, 60, (i) => (i + 6) % 16 === 0);
    const out = await written([segment(0, spanMs, first), segment(spanMs, 60 * unit, second)]);
    const fromSecond = out.filter((u) => u.segment === 1);
    // Clip 2's major sync is written, and no unit of clip 2 comes before it.
    expect(fromSecond[0]!.tag).toBe(1000);
    expect(fromSecond[0]!.major).toBe(true);
    expect(fromSecond[0]!.blockStart).toBe(true);
    expect(fromSecond[0]!.startMs).toBeCloseTo(spanMs - 6 * unit, 6);
    // Clip 1 ends where clip 2's major sync starts: its last 6 units, which that overlaps, are gone.
    const fromFirst = out.filter((u) => u.segment === 0);
    expect(fromFirst.map((u) => u.tag)).toEqual(Array.from({ length: 114 }, (_, i) => i));
    // Every unit of clip 2 follows, in order, on its own time.
    expect(fromSecond.map((u) => u.tag)).toEqual(Array.from({ length: 66 }, (_, i) => 1000 + i));
    for (let i = 1; i < out.length; i++) expect(out[i]!.startMs).toBeCloseTo(out[i - 1]!.startMs + unit, 6);
    // A block starts at every major sync.
    for (const u of out) if (u.major) expect(u.blockStart).toBe(true);
  });

  it('runs on through the unit that straddles the start when the next clip has no major sync before it', async () => {
    // One stream cut in two: clip 2's units before its first frame are clip 1's own, and its next major sync is after the start.
    const straddle = units(2000, -5, 40, (i) => i === 11);
    const second = straddle.map((f) => ({ ...f, relMs: f.relMs - unit / 2, ptsUs: f.ptsUs - (unit / 2) * 1000 }));
    const out = await written([segment(0, spanMs, first), segment(spanMs, 40 * unit, second)]);
    const fromSecond = out.filter((u) => u.segment === 1);
    // Only the straddling unit of those before the start is let through, minor as it is.
    expect(fromSecond[0]!.tag).toBe(2005);
    expect(fromSecond[0]!.major).toBe(false);
    expect(fromSecond[0]!.startMs).toBeCloseTo(spanMs - unit / 2, 6);
    expect(fromSecond.map((u) => u.tag)).toEqual(Array.from({ length: 40 }, (_, i) => 2005 + i));
    // Clip 1 loses only its last unit, which the straddling one overlaps.
    expect(out.filter((u) => u.segment === 0).map((u) => u.tag)).toEqual(Array.from({ length: 119 }, (_, i) => i));
  });
});

describe('dropOverlaps', () => {
  async function* frames(list: PlacedFrame[]): AsyncGenerator<PlacedFrame> {
    yield* list;
  }
  const f = (startMs: number, segment: number, samples = 1536): PlacedFrame => ({ data: new Uint8Array(0), startMs, samples, segment });
  const starts = async (list: PlacedFrame[]): Promise<number[]> => {
    const out: number[] = [];
    for await (const kept of dropOverlaps(frames(list))) out.push(kept.startMs);
    return out;
  };

  it('drops a frame of the next segment that starts before the last kept frame ends, and keeps a gap', async () => {
    // Segment 0's frames end at 96 ms; segment 1's first frame starts at 80 ms (overlapping), its next at 112 ms.
    expect(await starts([f(0, 0), f(32, 0), f(64, 0), f(80, 1), f(112, 1), f(150, 1)])).toEqual([0, 32, 64, 112, 150]);
  });

  it('keeps every frame within one segment', async () => {
    expect(await starts([f(0, 0), f(20, 0), f(52, 0)])).toEqual([0, 20, 52]);
  });

  it('keeps frames that touch within a microsecond', async () => {
    expect(await starts([f(0, 0, 512), f(10.6666, 1, 512), f(21.3333, 2, 512)])).toHaveLength(3);
  });
});

describe('segmentFrames', () => {
  /** E-AC-3 frame: strmtyp 0 independent / 1 dependent, 6 blocks (1536 samples), 48 kHz. */
  function eac3Frame(strmtyp: number, bytes: number, fill: number): Uint8Array {
    const frmsiz = bytes / 2 - 1;
    const frame = new Uint8Array(bytes).fill(fill);
    frame.set([0x0b, 0x77, (strmtyp << 6) | (frmsiz >> 8), frmsiz & 0xff, 3 << 4, 16 << 3]);
    return frame;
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

  it('copies an E-AC-3 access unit, independent and dependent substreams, as one frame timed from the first video frame', async () => {
    const video = 2 ** 33 - 1800; // the segment's first frame, 20 ms before the PTS wraps
    async function* pes(): AsyncGenerator<{ pts?: number; payload: Uint8Array }> {
      yield { pts: video, payload: cat(eac3Frame(0, 200, 1), eac3Frame(1, 100, 2)) };
      yield { pts: video + 2880 - 2 ** 33, payload: cat(eac3Frame(0, 200, 3), eac3Frame(1, 100, 4)) };
    }
    const out = [];
    for await (const frame of segmentFrames(pes(), 'eac3', video, 'test')) out.push(frame);
    expect(out.map((frame) => [frame.relMs, frame.samples, frame.data.length])).toEqual([
      [0, 1536, 300],
      [32, 1536, 300],
    ]);
    for (const [i, frame] of out.entries()) {
      // The independent substream, then the dependent one (strmtyp 1) right after it.
      expect([frame.data[0], frame.data[1], frame.data[2]! >> 6, frame.data[199]]).toEqual([0x0b, 0x77, 0, 2 * i + 1]);
      expect([frame.data[200], frame.data[201], frame.data[202]! >> 6, frame.data[299]]).toEqual([0x0b, 0x77, 1, 2 * i + 2]);
    }
  });

  it('refuses a PES without a PTS', async () => {
    async function* pes(): AsyncGenerator<{ pts?: number; payload: Uint8Array }> {
      yield { payload: new Uint8Array(4) };
    }
    await expect(segmentFrames(pes(), 'ac3', 0, 'Clip 00001, PID 0x1101').next()).rejects.toThrow(/Clip 00001, PID 0x1101: an audio PES has no PTS/);
  });
});
