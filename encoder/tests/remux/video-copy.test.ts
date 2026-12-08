// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { MkvVideoPacket } from '@seikou/matroska';
import { loadPlaylist, type Playlist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { firstFramePlaylistUs, parseEpisodeSpec, planEpisodes, planRanges, type EpisodePlan } from '../../src/plan/episodes';
import { videoMs } from '../../src/plan/timing';
import { RemuxCutError } from '../../src/remux/cut';
import { copyH264 } from '../../src/remux/video-copy';
import { fx } from '../paths';

// disc1: two 4 s H.264 clips (1920x1080, 24000/1001 fps, a key frame every 24 frames), chapters every 2 s, so every
// chapter mark falls on a key frame.

async function disc1(): Promise<{ playlist: Playlist; probes: Map<string, ClipProbe>; pmts: Awaited<ReturnType<typeof readPlaylistPmts>> }> {
  const playlist = await loadPlaylist(fx('fixtures/disc1'), '00000');
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  return { playlist, probes, pmts: await readPlaylistPmts(playlist) };
}

async function collect(packets: AsyncIterable<MkvVideoPacket>): Promise<MkvVideoPacket[]> {
  const out: MkvVideoPacket[] = [];
  for await (const p of packets) out.push(p);
  return out;
}

describe('copyH264', () => {
  // Exact counts and the whole grid hold because disc1 is I and P pictures only, with chapters on key frames; disc2
  // below has B pictures and open GOPs.
  it('copies every planned frame on the planned grid', async () => {
    const { playlist, probes, pmts } = await disc1();
    const plans: EpisodePlan[] = planEpisodes(playlist, probes, parseEpisodeSpec('1-2,3-', playlist.chapters.length), [], pmts);
    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      const { track, packets } = await copyH264(plan, firstFramePlaylistUs(playlist, plan));
      expect(track.codecId).toBe('V_MPEG4/ISO/AVC');
      expect([track.width, track.height, track.fpsNum, track.fpsDen]).toEqual([1920, 1080, 24000, 1001]);
      expect(track.codecPrivate[0]).toBe(1);
      expect([0x42, 0x4d, 0x64]).toContain(track.codecPrivate[1]);
      expect(track.interlaced).toBe(false);
      const out = await collect(packets);
      expect(out).toHaveLength(plan.frameCount);
      expect(out[0]!.keyframe).toBe(true);
      expect(out[0]!.timeMs).toBe(0);
      expect(out.map((p) => p.index)).toEqual(out.map((_, i) => i));
      const grid = Array.from({ length: plan.frameCount }, (_, i) => videoMs(i, plan.video));
      expect([...out.map((p) => p.timeMs!)].sort((a, b) => a - b)).toEqual(grid);
      for (const p of out) {
        // Length-prefixed NAL units, never an Annex B start code.
        const first = new DataView(p.data.buffer, p.data.byteOffset).getUint32(0);
        expect(first).toBeGreaterThan(1);
        expect(first + 4).toBeLessThanOrEqual(p.data.length);
      }
    }
  });

  it('copies B pictures and open GOPs on the grid', async () => {
    // fixtures/synthetic/disc2: one 6 s clip of I, P and B pictures (key frames at frames 0, 48 and 96, each with
    // leading pictures of the GOP before it) and chapters at those key frames. An episode ending at an open GOP loses
    // the pictures decoded after the next key frame; the next drops them as leading pictures.
    const playlist = await loadPlaylist(fx('../fixtures/synthetic/disc2'), '00000');
    const probes = new Map([[playlist.items[0]!.clipId, await probeClip(playlist.items[0]!)]]);
    const plans = planEpisodes(playlist, probes, parseEpisodeSpec('1,2,3', playlist.chapters.length), [], new Map());
    for (const plan of plans) {
      const out = await collect((await copyH264(plan, firstFramePlaylistUs(playlist, plan))).packets);
      expect(out[0]!.keyframe).toBe(true);
      expect(out[0]!.timeMs).toBe(0);
      const times = out.map((p) => p.timeMs!);
      for (const t of times) expect(Number.isInteger(t) && t >= 0).toBe(true);
      const sorted = [...times].sort((a, b) => a - b);
      expect(new Set(sorted).size).toBe(sorted.length);
      const grid = new Set(Array.from({ length: plan.frameCount }, (_, i) => videoMs(i, plan.video)));
      for (const t of sorted) expect(grid.has(t)).toBe(true);
      expect(out.length).toBeLessThanOrEqual(plan.frameCount);
      expect(out.length).toBeGreaterThanOrEqual(plan.frameCount - 3);
    }
  });

  it('refuses a chapter that is not a key frame', async () => {
    const { playlist, probes, pmts } = await disc1();
    // Frame 1 of the first clip (41.7 ms); its key frames are frames 0, 24, 48 and 72.
    const [plan] = planRanges(playlist, probes, [{ startMs: 42, endMs: 2000 }], [], pmts);
    expect(plan!.segments[0]!.videoFrames[0]).toBe(1);
    const run = async (): Promise<unknown> => collect((await copyH264(plan!, firstFramePlaylistUs(playlist, plan!))).packets);
    await expect(run()).rejects.toThrow(RemuxCutError);
    await expect(run()).rejects.toThrow("Episode 1 at 0:00:00.042 does not start on a key frame, so it can't be cut without re-encoding.");
  });

  it('names the playlist chapter and the time on the playlist', async () => {
    const { playlist, probes, pmts } = await disc1();
    // The second episode starts at chapter 3, frame 0 of the second clip; moved one frame later it starts on a P picture.
    const [, second] = planEpisodes(playlist, probes, parseEpisodeSpec('1-2,3-', playlist.chapters.length), [], pmts);
    const [segment] = second!.segments;
    const plan: EpisodePlan = { ...second!, segments: [{ ...segment!, videoFrames: [segment!.videoFrames[0] + 1, segment!.videoFrames[1]] }] };
    const startUs = firstFramePlaylistUs(playlist, plan);
    expect(Math.round(startUs / 1000)).toBe(4042);
    await expect(copyH264(plan, startUs)).rejects.toThrow("Chapter 3 at 0:00:04.042 does not start on a key frame, so it can't be cut without re-encoding.");
  });
});
