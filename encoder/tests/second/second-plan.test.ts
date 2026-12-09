// SPDX-License-Identifier: LGPL-3.0-or-later
import { beforeAll, describe, expect, it } from 'vitest';
import { loadPlaylist, type Playlist } from '../../src/disc/playlist';
import { readPlaylistPmts, type PmtInfo } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { firstFramePlaylistUs, parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { planSecond } from '../../src/second/second-plan';
import { fx } from '../paths';

// disc-pair-jp holds two 300 s episodes; on disc-pair-us episode 1 shows the JP picture 72 frames later and episode 2
// 12 frames earlier (scripts/make-remux-pair-discs.ts).

const audio = [{ pid: 0x1100, sampleRate: 48000 }];

async function load(disc: string): Promise<{ playlist: Playlist; probes: Map<string, ClipProbe>; pmts: Map<string, PmtInfo> }> {
  const playlist = await loadPlaylist(fx(`../fixtures/synthetic/${disc}`), '00000');
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  return { playlist, probes, pmts: await readPlaylistPmts(playlist) };
}

let jp: EpisodePlan[];
let us: Awaited<ReturnType<typeof load>>;
let usEpisodes: EpisodePlan[];
beforeAll(async () => {
  const j = await load('disc-pair-jp');
  jp = planEpisodes(j.playlist, j.probes, parseEpisodeSpec('1-2,3-4', 4), audio, j.pmts);
  us = await load('disc-pair-us');
  usEpisodes = planEpisodes(us.playlist, us.probes, parseEpisodeSpec('1-2,3-4', 4), audio, us.pmts);
});

const second = (n: number, offsetFrames: number, secondFrameCount = usEpisodes[n]!.frameCount, startShiftMs = 0) =>
  planSecond({
    first: jp[n]!,
    secondPlaylist: us.playlist,
    secondProbes: us.probes,
    secondPmts: us.pmts,
    secondEpisodeStartMs: firstFramePlaylistUs(us.playlist, usEpisodes[n]!) / 1000 + startShiftMs,
    secondFrameCount,
    offsetFrames,
    audio,
  });

describe('planSecond', () => {
  it('starts into the second episode when its picture is later', () => {
    const { plan, leadMs } = second(0, 72);
    const start = usEpisodes[0]!.segments[0]!.videoFrames[0];
    expect(plan.segments[0]!.videoFrames[0]).toBe(start + 72);
    expect(plan.segments[0]!.videoFrames[1]).toBe(start + usEpisodes[0]!.frameCount);
    expect(plan.frameCount).toBe(usEpisodes[0]!.frameCount - 72);
    expect(leadMs).toBe(0);
  });

  it('lead', () => {
    const { plan, leadMs } = second(1, -12);
    const { fpsNum, fpsDen } = plan.video;
    expect(leadMs).toBe(Math.round((12 * fpsDen * 1000) / fpsNum));
    expect(plan.segments[0]!.videoFrames[0]).toBe(usEpisodes[1]!.segments[0]!.videoFrames[0]);
    expect(plan.frameCount).toBe(jp[1]!.frameCount - 12);
    expect(plan.frameCount).toBeLessThanOrEqual(jp[1]!.frameCount);
  });

  it('stops at the end of the second episode and never exceeds the first', () => {
    expect(second(0, 0, 1000).plan.frameCount).toBe(1000);
    expect(second(0, 0).plan.frameCount).toBeLessThanOrEqual(jp[0]!.frameCount);
  });

  it('refuses a frame count longer than the episode instead of cutting it short', () => {
    expect(() => second(1, 100, usEpisodes[1]!.frameCount + 500)).toThrow(/frame-exactly/);
  });

  it('refuses a start that falls half a frame off the grid', () => {
    const frameMs = (usEpisodes[0]!.video.fpsDen * 1000) / usEpisodes[0]!.video.fpsNum;
    expect(() => second(0, 72, undefined, frameMs / 2 + 1)).toThrow(/frame-exactly/);
    expect(() => second(0, 72, undefined, -(frameMs / 2 + 1))).toThrow(/frame-exactly/);
  });

  it('refuses episodes that share no frame', () => {
    expect(() => second(0, 100_000)).toThrow(RangeError);
  });
});
