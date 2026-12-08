// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hevcUnitInfo } from '@seikou/bdmv/codecs/hevc';
import { M2tsReader } from '@seikou/bdmv/demux/m2ts-reader';
import { CodingType } from '@seikou/bdmv/stream-types';
import type { MkvVideoPacket } from '@seikou/matroska';
import { dolbyVisionEl, rpuNal } from '../../../tests/helpers/dolby-vision-units';
import { buildSyntheticDisc } from '../../../tests/helpers/synthetic-disc';
import { openClip } from '../../src/disc/clip-range';
import { loadPlaylist, type Playlist } from '../../src/disc/playlist';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { firstFramePlaylistUs, parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { RemuxUnsupportedError } from '../../src/remux/cut';
import { dolbyVisionConfig, mergeEnhancement } from '../../src/remux/dolby-vision';
import { remuxPlan } from '../../src/remux/remux';
import { copyVideo, type RawUnit } from '../../src/remux/video-copy';
import { fx } from '../paths';

// disc-remux-hd: 2 s clips of HEVC Main10 1920x1080 at 24 fps (HDR10, B pictures, an IDR then a CRA with RASL
// pictures at 1 s), chapters every second. Playlist 00000 plays clips 00001 and 00002, each with a Dolby Vision
// enhancement layer on PID 0x1015 of its own clip; playlist 00001 plays clip 00003, whose layer is in clip 00004 alone,
// named by a type 10 sub-path. Each layer picture is an x265 picture (an AUD, parameter sets on key pictures, one
// slice) and an RPU NAL unit (type 62).

const DISC = fx('../fixtures/synthetic/disc-remux-hd');
const DVCC = 0x64766343;

const haveX265 = ((): boolean => {
  try {
    return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).includes('libx265');
  } catch {
    return false;
  }
})();

async function plansOf(discDir: string, playlistId: string, spec: string): Promise<{ playlist: Playlist; plans: EpisodePlan[] }> {
  const playlist = await loadPlaylist(discDir, playlistId);
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  return { playlist, plans: planEpisodes(playlist, probes, parseEpisodeSpec(spec, playlist.chapters.length), [], new Map()) };
}

async function collect(packets: AsyncIterable<MkvVideoPacket>): Promise<MkvVideoPacket[]> {
  const out: MkvVideoPacket[] = [];
  for await (const p of packets) out.push(p);
  return out;
}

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

const nalType = (nal: Uint8Array): number => (nal[0]! >> 1) & 0x3f;

/** Checks every packet holds its base layer's NAL units, then the layer's wrapped in type 63, then one RPU last. */
function expectMerged(out: readonly MkvVideoPacket[]): void {
  for (const p of out) {
    const types = packetNals(p.data).map(nalType);
    const firstWrapped = types.indexOf(63);
    expect(firstWrapped).toBeGreaterThan(0);
    // Base NAL units (VCL and parameter sets, SEI) come first, and none of the layer's after them is unwrapped.
    expect(types.slice(0, firstWrapped).every((t) => t < 62)).toBe(true);
    expect(types.slice(firstWrapped, -1).every((t) => t === 63)).toBe(true);
    expect(types.at(-1)).toBe(62);
    expect(types.filter((t) => t === 62)).toHaveLength(1);
    const wrapped = packetNals(p.data).filter((nal) => nalType(nal) === 63);
    for (const nal of wrapped) {
      expect([nal[0], nal[1]]).toEqual([0x7e, 0x01]);
      // The wrapped unit is a whole layer NAL unit with its own header, never an AUD (the base layer's are dropped too).
      expect(nalType(nal.subarray(2))).toBeLessThan(41);
      expect(nalType(nal.subarray(2))).not.toBe(35);
    }
    // A picture's slice is wrapped once; a key picture also carries the layer's VPS, SPS, PPS and SEI.
    expect(wrapped.filter((nal) => nalType(nal.subarray(2)) < 32)).toHaveLength(1);
  }
}

/** Every video unit of `pid` in clip `m2ts`, in decode order. */
async function readPes(m2ts: string, pid: number): Promise<{ pts: number; dts: number; payload: Uint8Array }[]> {
  const clip = await openClip(m2ts);
  try {
    const reader = new M2tsReader({ source: clip.source, path: m2ts, startSpn: 0, endSpn: Number.MAX_SAFE_INTEGER, pids: new Set([pid]) });
    const out: { pts: number; dts: number; payload: Uint8Array }[] = [];
    for (let batch = await reader.next(); batch !== null; batch = await reader.next()) {
      for (const pes of batch) out.push({ pts: pes.pts!, dts: pes.dts ?? pes.pts!, payload: pes.payload });
    }
    return out;
  } finally {
    await clip.close();
  }
}

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A copy of disc-remux-hd in a temporary folder, with `files` (paths under the disc folder) written over it. */
async function discWith(files: ReadonlyMap<string, Uint8Array>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'seikou-dv-'));
  temps.push(dir);
  await cp(DISC, dir, { recursive: true });
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), bytes);
  }
  return dir;
}

/** `h:mm:ss.mmm` of a millisecond count. */
const clock = (ms: number): string =>
  `0:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;

/**
 * What a refusal names for a picture at `pts`, in clip 00003 (24 pictures to a chapter, the playlist starting at its
 * first frame). Frames are counted at the CLPI's rate, 23.976 fps, as the planner counts them, though the pictures
 * are 3750 ticks apart.
 */
function whereIn00003(pts: number, firstPts: number, video: EpisodePlan['video']): string {
  const frame = Math.round((pts - firstPts) / ((90_000 * video.fpsDen) / video.fpsNum));
  const ms = Math.round((frame * 1000 * video.fpsDen) / video.fpsNum);
  return `Chapter ${Math.floor(frame / 24) + 1} at ${clock(ms)}`;
}

/** disc-remux-hd with clip 00004, playlist 00001's enhancement layer, rebuilt from `dolbyVisionEl(base, o)`. */
async function brokenLayer(o: { missing?: number[]; extra?: number[] }): Promise<{ dir: string; base: { pts: number; dts: number }[] }> {
  const base = await readPes(join(DISC, 'BDMV/STREAM/00003.m2ts'), 0x1011);
  const keyIndices = base.flatMap((u, i) => (hevcUnitInfo(u.payload).key ? [i] : []));
  const units = dolbyVisionEl(base, o);
  const files = buildSyntheticDisc({ clips: [], enhancementClips: [{ clipId: '00004', units, keyIndices }], playlists: [] });
  const wanted = new Map([...files].filter(([path]) => path.includes('00004')));
  expect(wanted.size).toBe(2);
  return { dir: await discWith(wanted), base };
}

describe('dolbyVisionConfig', () => {
  it('writes a dvcC for profile 7', () => {
    // Version 1.0; profile 7, level 3 (1920x1080 at 24 fps, 49,766,400 pixels a second); RPU, EL and BL present;
    // compatibility id 6; the rest reserved zeros.
    const bytes = dolbyVisionConfig({ profile: 7, width: 1920, height: 1080, fpsNum: 24, fpsDen: 1, el: true });
    expect([...bytes]).toEqual([0x01, 0x00, 0x0e, 0x1f, 0x60, ...new Array<number>(19).fill(0)]);
  });

  it('writes a dvcC for profile 8 and takes the level by pixel rate', () => {
    expect([...dolbyVisionConfig({ profile: 8, width: 1920, height: 1080, fpsNum: 24000, fpsDen: 1001, el: false, transfer: 16 })].slice(0, 5)).toEqual([0x01, 0x00, 0x10, 0x1d, 0x10]);
    // dv_level straddles bytes 2 and 3. 3840x2160 at 24 fps is level 6, at 60 fps level 9.
    const level = (b: Uint8Array): number => ((b[2]! & 1) << 5) | (b[3]! >> 3);
    expect(level(dolbyVisionConfig({ profile: 7, width: 3840, height: 2160, fpsNum: 24, fpsDen: 1, el: true }))).toBe(6);
    expect(level(dolbyVisionConfig({ profile: 7, width: 3840, height: 2160, fpsNum: 60, fpsDen: 1, el: true }))).toBe(9);
    expect(dolbyVisionConfig({ profile: 7, width: 1280, height: 720, fpsNum: 24, fpsDen: 1, el: true })).toHaveLength(24);
    // 7680x4320 at 30 fps has level 10's rate but not its width: level 11. At 60 fps level 12, at 120 level 13.
    expect(level(dolbyVisionConfig({ profile: 8, width: 7680, height: 4320, fpsNum: 30, fpsDen: 1, el: false }))).toBe(11);
    expect(level(dolbyVisionConfig({ profile: 8, width: 7680, height: 4320, fpsNum: 60, fpsDen: 1, el: false }))).toBe(12);
    expect(level(dolbyVisionConfig({ profile: 8, width: 7680, height: 4320, fpsNum: 120, fpsDen: 1, el: false }))).toBe(13);
    expect(level(dolbyVisionConfig({ profile: 7, width: 3840, height: 2160, fpsNum: 120, fpsDen: 1, el: true }))).toBe(10);
  });

  it('takes profile 8\'s compatibility from the base layer\'s transfer', () => {
    const compatibility = (transfer?: number): number =>
      dolbyVisionConfig({ profile: 8, width: 1920, height: 1080, fpsNum: 24, fpsDen: 1, el: false, ...(transfer === undefined ? {} : { transfer }) })[4]! >> 4;
    expect(compatibility(16)).toBe(1);
    expect(compatibility(1)).toBe(2);
    expect(compatibility(18)).toBe(4);
    expect(compatibility(14)).toBe(0);
    expect(compatibility()).toBe(0);
    // Profile 7 is the Blu-ray base layer whatever its transfer.
    expect(dolbyVisionConfig({ profile: 7, width: 1920, height: 1080, fpsNum: 24, fpsDen: 1, el: true, transfer: 1 })[4]! >> 4).toBe(6);
  });
});

describe('mergeEnhancement', () => {
  const unit = (pts90: number, dts90: number): RawUnit => ({
    frame: 0, key: false, reference: true, field: null, pts90, dts90, data: Uint8Array.of(0, 0, 0, 1, 0x02, 0x01, 0xaa), sps: null, pps: [],
  });
  async function* from<T>(items: readonly T[]): AsyncGenerator<T> {
    yield* items;
  }
  const el = (pts90: number, dts90: number) => ({ pts90, dts90, data: Uint8Array.of(0, 0, 0, 1, 0x46, 0x01, 0x50, 0, 0, 1, 0x02, 0x01, 0xbb, 0, 0, 1, 0x7c, 0x01, 0x19) });

  it('appends the wrapped layer and the RPU to each base unit, ignoring layer pictures before the first', async () => {
    const out: RawUnit[] = [];
    for await (const u of mergeEnhancement(from([unit(10, 0), unit(30, 10)]), from([el(5, -10), el(10, 0), el(30, 10), el(50, 20)]), (t) => `T${t}`)) out.push(u);
    expect(out).toHaveLength(2);
    expect([...out[0]!.data]).toEqual([0, 0, 0, 1, 0x02, 0x01, 0xaa, 0, 0, 0, 1, 0x7e, 0x01, 0x02, 0x01, 0xbb, 0, 0, 0, 1, 0x7c, 0x01, 0x19]);
  });

  it('refuses a base picture with no layer picture', async () => {
    const run = async (): Promise<void> => {
      for await (const _ of mergeEnhancement(from([unit(10, 0), unit(30, 10)]), from([el(10, 0), el(50, 20)]), (t) => `T${t}`)) void _;
    };
    await expect(run()).rejects.toThrow(new RemuxUnsupportedError('Dolby Vision enhancement layer is missing a picture at T30.'));
  });

  it('refuses a layer picture with no base picture', async () => {
    const run = async (): Promise<void> => {
      for await (const _ of mergeEnhancement(from([unit(10, 0), unit(30, 10)]), from([el(10, 0), el(20, 5), el(30, 10)]), (t) => `T${t}`)) void _;
    };
    await expect(run()).rejects.toThrow(new RemuxUnsupportedError('Dolby Vision enhancement layer has a picture with no base picture at T20.'));
  });
});

describe('copyVideo with Dolby Vision', () => {
  it('finds the enhancement layer in the same clip', async () => {
    const playlist = await loadPlaylist(DISC, '00000');
    expect(playlist.items.map((i) => [i.clipId, i.enhancementLayer?.clipId, i.enhancementLayer?.pid])).toEqual([
      ['00001', '00001', 0x1015],
      ['00002', '00002', 0x1015],
    ]);
  });

  it('merges the enhancement layer into each unit', async () => {
    const { playlist, plans } = await plansOf(DISC, '00000', '1-');
    const plan = plans[0]!;
    expect(plan.segments.map((s) => s.enhancementLayer?.clipId)).toEqual(['00001', '00002']);
    const video = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
    expect(video.hdr).toBe('dv');
    expect(video.track.colour?.transferCharacteristics).toBe(16);
    expect(video.track.blockAdditionMappings).toEqual([
      { idType: DVCC, extraData: dolbyVisionConfig({ profile: 7, width: 1920, height: 1080, fpsNum: plan.video.fpsNum, fpsDen: plan.video.fpsDen, el: true }) },
    ]);
    const out = await collect(video.packets);
    expect(out).toHaveLength(plan.frameCount);
    expectMerged(out);
  });

  it('cuts the layer with its base pictures', async () => {
    // Chapter 2 starts on the CRA at 1 s: its RASL pictures show frames before the episode and are dropped, with their
    // layer pictures. The first clip's last B pictures, decoded after a reference shown past its end, are lost as on
    // any open GOP (the bounds of the H.264 B-picture test).
    const { playlist, plans } = await plansOf(DISC, '00000', '2-3');
    const plan = plans[0]!;
    const out = await collect((await copyVideo(plan, firstFramePlaylistUs(playlist, plan))).packets);
    expect(out.length).toBeLessThan(plan.frameCount);
    expect(out.length).toBeGreaterThanOrEqual(plan.frameCount - 3);
    expect(out[0]!.keyframe).toBe(true);
    expectMerged(out);
  });

  it('finds the enhancement layer on a sub-path', async () => {
    const { playlist, plans } = await plansOf(DISC, '00001', '1-');
    expect(playlist.items[0]!.enhancementLayer).toMatchObject({ clipId: '00004', pid: 0x1015 });
    expect(playlist.items[0]!.enhancementLayer!.m2tsPath).toBe(join(DISC, 'BDMV/STREAM/00004.m2ts'));
    const plan = plans[0]!;
    const video = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
    expect(video.hdr).toBe('dv');
    expect(video.track.blockAdditionMappings?.[0]?.idType).toBe(DVCC);
    const out = await collect(video.packets);
    expect(out).toHaveLength(plan.frameCount);
    expectMerged(out);
  });

  it('leaves a stream with no Dolby Vision as it was', async () => {
    const { playlist, plans } = await plansOf(fx('../fixtures/synthetic/disc-hdr'), '00000', '1-');
    expect(playlist.items[0]!.enhancementLayer).toBeNull();
    const plan = plans[0]!;
    const video = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
    expect(video.hdr).toBe('hdr10');
    expect(video.track.blockAdditionMappings).toBeUndefined();
    for (const p of await collect(video.packets)) expect(packetNals(p.data).some((nal) => nalType(nal) >= 62)).toBe(false);
  });

  it.skipIf(!haveX265)('refuses a missing enhancement unit', async () => {
    const { dir, base } = await brokenLayer({ missing: [30] });
    const { playlist, plans } = await plansOf(dir, '00001', '1-');
    const plan = plans[0]!;
    const firstPts = Math.min(...base.map((u) => u.pts));
    const run = async (): Promise<unknown> => collect((await copyVideo(plan, firstFramePlaylistUs(playlist, plan))).packets);
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemuxUnsupportedError);
    expect((err as Error).message).toBe(`Dolby Vision enhancement layer is missing a picture at ${whereIn00003(base[30]!.pts, firstPts, plan.video)}.`);
  });

  it.skipIf(!haveX265)('refuses an extra enhancement unit', async () => {
    const { dir, base } = await brokenLayer({ extra: [30] });
    const { playlist, plans } = await plansOf(dir, '00001', '1-');
    const plan = plans[0]!;
    const firstPts = Math.min(...base.map((u) => u.pts));
    const run = async (): Promise<unknown> => collect((await copyVideo(plan, firstFramePlaylistUs(playlist, plan))).packets);
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemuxUnsupportedError);
    // The extra picture is half a picture after base picture 30, so it is named at the frame it rounds to.
    expect((err as Error).message).toBe(`Dolby Vision enhancement layer has a picture with no base picture at ${whereIn00003(base[30]!.pts + 1875, firstPts, plan.video)}.`);
  });

  it.skipIf(!haveX265)('remuxPlan writes nothing for a broken enhancement layer', async () => {
    const { dir } = await brokenLayer({ missing: [30] });
    const { playlist, plans } = await plansOf(dir, '00001', '1-');
    const plan = plans[0]!;
    const out = await mkdtemp(join(tmpdir(), 'seikou-dv-out-'));
    temps.push(out);
    const run = remuxPlan(
      { plan, audio: [], outPath: join(out, 'episode.mkv'), cacheDir: out, tools: { vspipe: '/nonexistent/vspipe', flac: '/nonexistent/flac' }, firstFramePlaylistUs: firstFramePlaylistUs(playlist, plan) },
      () => {},
    );
    await expect(run).rejects.toThrow(/^Dolby Vision enhancement layer is missing a picture at /);
    await expect(run).rejects.toBeInstanceOf(RemuxUnsupportedError);
    expect(await readdir(out)).toEqual([]);
  });

  it('marks a single-layer stream profile 8', async () => {
    // Clip 00003's base layer with an RPU NAL unit at the end of each picture, and no enhancement layer.
    const base = await readPes(join(DISC, 'BDMV/STREAM/00003.m2ts'), 0x1011);
    const withRpu = base.map((u, i) => {
      const rpu = rpuNal(i);
      const out = new Uint8Array(u.payload.length + rpu.length);
      out.set(u.payload);
      out.set(rpu, u.payload.length);
      return out;
    });
    const files = buildSyntheticDisc({
      clips: [{
        clipId: '00005',
        videoAus: withRpu,
        pts: base.map((u) => u.pts),
        dts: base.map((u) => u.dts),
        keyIndices: base.flatMap((u, i) => (hevcUnitInfo(u.payload).key ? [i] : [])),
        startPts: Math.min(...base.map((u) => u.pts)),
        videoCodingType: CodingType.HEVC,
        videoDynamicRange: 1,
        videoColorSpace: 2,
      }],
      playlists: [{ id: '00002', clipIds: ['00005'], chapterEverySeconds: 1, videoCodingType: CodingType.HEVC }],
    });
    const dir = await discWith(new Map([...files].filter(([path]) => path.includes('00005') || path.includes('00002'))));
    const { playlist, plans } = await plansOf(dir, '00002', '1-');
    expect(playlist.items[0]!.enhancementLayer).toBeNull();
    const plan = plans[0]!;
    const video = await copyVideo(plan, firstFramePlaylistUs(playlist, plan));
    expect(video.hdr).toBe('dv');
    // The base layer is PQ, so the dvcC says HDR10 compatibility (8.1).
    expect(video.track.blockAdditionMappings?.[0]?.extraData[4]! >> 4).toBe(1);
    expect(video.track.blockAdditionMappings).toEqual([
      { idType: DVCC, extraData: dolbyVisionConfig({ profile: 8, width: 1920, height: 1080, fpsNum: plan.video.fpsNum, fpsDen: plan.video.fpsDen, el: false, transfer: 16 }) },
    ]);
    const out = await collect(video.packets);
    expect(out).toHaveLength(plan.frameCount);
    for (const p of out) {
      const types = packetNals(p.data).map(nalType);
      expect(types).not.toContain(63);
      expect(types.filter((t) => t === 62)).toHaveLength(1);
    }
  });
});
