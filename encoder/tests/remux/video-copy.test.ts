// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { MkvVideoPacket } from '@seikou/matroska';
import { loadPlaylist, type Playlist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { firstFramePlaylistUs, parseEpisodeSpec, planEpisodes, planRanges, type EpisodePlan } from '../../src/plan/episodes';
import { videoMs } from '../../src/plan/timing';
import { RemuxCutError } from '../../src/remux/cut';
import { hevcDecoderConfig } from '@seikou/bdmv/codecs/hvcc';
import { hevcUnitInfo } from '@seikou/bdmv/codecs/hevc';
import { copyVideo, hevcTrack } from '../../src/remux/video-copy';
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

describe('copyVideo on H.264', () => {
  // Exact counts and the whole grid hold because disc1 is I and P pictures only, with chapters on key frames; disc2
  // below has B pictures and open GOPs.
  it('copies every planned frame on the planned grid', async () => {
    const { playlist, probes, pmts } = await disc1();
    const plans: EpisodePlan[] = planEpisodes(playlist, probes, parseEpisodeSpec('1-2,3-', playlist.chapters.length), [], pmts);
    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      const { track, packets } = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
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
      const out = await collect((await copyVideo(plan, firstFramePlaylistUs(playlist, plan))).packets);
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
    const run = async (): Promise<unknown> => collect((await copyVideo(plan!, firstFramePlaylistUs(playlist, plan!))).packets);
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
    await expect(copyVideo(plan, startUs)).rejects.toThrow("Chapter 3 at 0:00:04.042 does not start on a key frame, so it can't be cut without re-encoding.");
  });
});

/** The NAL units of a length-prefixed packet, each with its header. */
function packetNals(data: Uint8Array): Uint8Array[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out: Uint8Array[] = [];
  for (let at = 0; at < data.length; ) {
    const n = view.getUint32(at);
    out.push(data.subarray(at + 4, at + 4 + n));
    at += 4 + n;
  }
  return out;
}

/** `nals` as one Annex B access unit. */
function annexB(nals: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(nals.reduce((n, nal) => n + 4 + nal.length, 0));
  let at = 0;
  for (const nal of nals) {
    out.set([0, 0, 0, 1], at);
    out.set(nal, at + 4);
    at += 4 + nal.length;
  }
  return out;
}

const nalType = (nal: Uint8Array): number => (nal[0]! >> 1) & 0x3f;

async function hevcPlans(disc: string, spec: string): Promise<{ playlist: Playlist; plans: EpisodePlan[] }> {
  const playlist = await loadPlaylist(fx(`../fixtures/synthetic/${disc}`), '00000');
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  const plans = planEpisodes(playlist, probes, parseEpisodeSpec(spec, playlist.chapters.length), [], new Map());
  return { playlist, plans };
}

// disc-hdr: one 8 s clip of HEVC Main10 in BT.2020 and PQ with HDR10 SEI (1920x1080, 24 fps, an IDR every second and
// no B pictures), chapters every 2 s. disc-hevc-sdr: 3 s of the same at 640x360 with no colour signalling, its CLPI
// saying 1920x1080.
describe('copyVideo on HEVC', () => {
  it('copies HEVC video', async () => {
    const { playlist, plans } = await hevcPlans('disc-hdr', '1-2,3-');
    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      const { track, packets } = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
      expect(track.codecId).toBe('V_MPEGH/ISO/HEVC');
      expect([track.width, track.height, track.displayWidth, track.displayHeight, track.fpsNum, track.fpsDen]).toEqual([1920, 1080, 1920, 1080, plan.video.fpsNum, plan.video.fpsDen]);
      expect(track.interlaced).toBe(false);
      const out = await collect(packets);
      expect(out).toHaveLength(plan.frameCount);
      expect(out[0]!.keyframe).toBe(true);
      expect(out[0]!.timeMs).toBe(0);
      const grid = Array.from({ length: plan.frameCount }, (_, i) => videoMs(i, plan.video));
      expect(out.map((p) => p.timeMs!)).toEqual(grid);
      for (const p of out) {
        const nals = packetNals(p.data);
        expect(nals.reduce((n, nal) => n + 4 + nal.length, 0)).toBe(p.data.length);
        for (const nal of nals) expect(nalType(nal)).not.toBe(35);
      }
      const first = packetNals(out[0]!.data);
      const of = (type: number): Uint8Array[] => first.filter((nal) => nalType(nal) === type);
      expect(of(33)).toHaveLength(1);
      // x265's prefix SEI: content light level (144), mastering display (137) and its own user data (5), each in a NAL
      // of its own; hvcC takes only the two declarative HDR ones.
      expect(of(39).map((nal) => nal[2])).toEqual([144, 137, 5]);
      expect([...track.codecPrivate]).toEqual([...hevcDecoderConfig(of(32), of(33), of(34), of(39).slice(0, 2))]);
    }
  });

  it('gives hvcC only the prefix SEI NAL units whose every payload is mastering display, content light level or alternative transfer', async () => {
    const { playlist, plans } = await hevcPlans('disc-hdr', '1-');
    const plan = plans[0]!;
    const [head] = await collect((await copyVideo(plan, firstFramePlaylistUs(playlist, plan))).packets);
    const unit = hevcUnitInfo(annexB(packetNals(head!.data)));
    const [light, mastering, userData] = unit.prefixSei;
    // Mastering display with a user data payload after it, in one NAL unit: the trailing bits moved to the end.
    const mixed = new Uint8Array([...mastering!.subarray(0, -1), 0x05, 0x01, 0x55, 0x80]);
    // Alternative transfer characteristics (147), preferred transfer 18 (HLG).
    const transfer = new Uint8Array([0x4e, 0x01, 147, 0x01, 18, 0x80]);
    const { track } = hevcTrack({ ...unit, prefixSei: [light!, mixed, userData!, transfer] }, plan.video);
    expect([...track.codecPrivate]).toEqual([...hevcDecoderConfig([unit.vps!], [unit.sps!], unit.pps, [light!, transfer])]);
    // The colour is still read from every prefix SEI.
    expect(track.colour!.mastering?.maxLuminance).toBe(1000);
  });

  it('tags HDR10 from the VUI', async () => {
    const { playlist, plans } = await hevcPlans('disc-hdr', '1-');
    const plan = plans[0]!;
    const video = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
    await video.packets[Symbol.asyncIterator]().return!();
    expect(video.hdr).toBe('hdr10');
    const colour = video.track.colour!;
    expect([colour.primaries, colour.transferCharacteristics, colour.matrixCoefficients, colour.range]).toEqual([9, 16, 9, 1]);
    // The fixture's x265 master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1), max-cll=1000,400.
    expect(colour.mastering).toEqual({
      primaries: { rx: 0.68, ry: 0.32, gx: 0.265, gy: 0.69, bx: 0.15, by: 0.06, wx: 0.3127, wy: 0.329 },
      maxLuminance: 1000,
      minLuminance: 0.0001,
    });
    expect([colour.maxCll, colour.maxFall]).toEqual([1000, 400]);
  });

  it('leaves out mastering it can\'t read', async () => {
    const { playlist, plans } = await hevcPlans('disc-hdr', '1-');
    const plan = plans[0]!;
    const video = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
    const [head] = await collect(video.packets);
    const bare = hevcUnitInfo(annexB(packetNals(head!.data).filter((nal) => nalType(nal) !== 39)));
    const { track, hdr } = hevcTrack(bare, plan.video);
    expect(hdr).toBe('hdr10');
    expect(track.colour!.transferCharacteristics).toBe(16);
    expect(track.colour!.mastering).toBeUndefined();
    expect(track.colour!.maxCll).toBeUndefined();
    expect(track.colour!.maxFall).toBeUndefined();
  });

  it('keeps SDR HEVC as SDR', async () => {
    const { playlist, plans } = await hevcPlans('disc-hevc-sdr', '1-');
    const plan = plans[0]!;
    const video = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
    expect(video.hdr).toBe('sdr');
    // The fixture's SPS describes no colour, so the track has none.
    expect(video.track.colour).toBeUndefined();
    // Its CLPI says 1920x1080; the size comes from the SPS.
    expect([video.track.width, video.track.height, video.track.displayWidth, video.track.displayHeight]).toEqual([640, 360, 640, 360]);
    expect(await collect(video.packets)).toHaveLength(plan.frameCount);
  });
});
