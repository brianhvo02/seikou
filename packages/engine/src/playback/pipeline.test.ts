import { describe, expect, it } from 'vitest';
import { AUDIO_PID, CLIP_START_PTS, VIDEO_PID, buildSyntheticDisc, lpcmStream, syntheticClip, syntheticSource } from '../../../../tests/helpers/synthetic-disc';
import { endSegment, odsSegment, simpleMenuSegments } from '../../../../tests/helpers/ig-builders';
import { subtitleSegments } from '../../../../tests/helpers/pg-builders';
import { buildClpi, buildIndex, buildMpls } from '../../../../tests/helpers/bdmv-builders';
import { parseClpi } from '@seikou/bdmv/clpi-parser';
import { dependentClip as dependentClip3d, parseMpls } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { DiscError, readWhole } from '@seikou/bdmv/byte-source';
import { loadClips } from '../disc/open-disc';
import { Timeline } from '../nav/timeline';
import { PlaybackPipeline, SEAMLESS_ANGLE_MAX_WAIT_US, type PipelineAudioUnit, type PipelineConfig, type PipelineUnit } from './pipeline';

async function setup(corruptPacket?: number): Promise<PipelineConfig> {
  const files = buildSyntheticDisc({
    clips: [syntheticClip('00001', 4, { audio: CodingType.LPCM }), syntheticClip('00002', 4, { audio: CodingType.LPCM })],
    playlists: [{ id: '00000', clipIds: ['00001', '00002'] }],
  });
  const clip = files.get('BDMV/STREAM/00001.m2ts');
  if (corruptPacket !== undefined && clip) clip[corruptPacket * 192 + 4] = 0x00; // break one packet's sync byte
  const source = syntheticSource(files);
  const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
  return { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001', '00002']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: 1 };
}

interface Collected {
  video: PipelineUnit[];
  audio: PipelineAudioUnit[];
  ended: number;
  errors: unknown[];
}

function run(
  config: PipelineConfig,
  fromUs: number,
  isFull: (got: Collected) => boolean = () => false,
): { pipeline: PlaybackPipeline; got: Collected; done: Promise<void> } {
  const got: Collected = { video: [], audio: [], ended: 0, errors: [] };
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolve) => (finish = resolve));
  const pipeline = new PlaybackPipeline(config, {
    video: (u) => got.video.push(u),
    audio: (u) => got.audio.push(u),
    isFull: () => isFull(got),
    ended: () => {
      got.ended++;
      finish();
    },
    failed: (err) => {
      got.errors.push(err);
      finish();
    },
  });
  pipeline.start(fromUs);
  return { pipeline, got, done };
}

describe('PlaybackPipeline endItem', () => {
  it('stops before the play item named, as at the end of the playlist', async () => {
    const config = await setup();
    const whole = run(config, 0);
    await whole.done;
    const cut = run({ ...config, endItem: 1 }, 0);
    await cut.done;
    expect(cut.got.errors).toEqual([]);
    expect(cut.got.ended).toBe(1);
    // the first clip's four seconds only
    expect(cut.got.video.length).toBeGreaterThan(0);
    expect(cut.got.video.length).toBeLessThan(whole.got.video.length);
    expect(Math.max(...cut.got.video.map((u) => u.ptsUs))).toBeLessThan(4_000_000);
    expect(cut.pipeline.doneUs).toBe(4_000_000);
  });
});

describe('PlaybackPipeline audio on a sub-path', () => {
  /** The sub-path clip's clock starts 300 s past the main clips'. */
  const SUB_START_PTS = CLIP_START_PTS + 300 * 90_000;

  /**
   * Two play items of 4 s whose stream 1 is LPCM in the mux and stream 2 the LPCM of clip 00010 on a sub-path of
   * `type`: one sub play item for each play item, the second starting 2 s into its clip.
   */
  async function subAudioSetup(type = 5, sync = true): Promise<PipelineConfig> {
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 4, { audio: CodingType.LPCM }), syntheticClip('00002', 4, { audio: CodingType.LPCM }), syntheticClip('00010', 8, { audio: CodingType.LPCM, startPts: SUB_START_PTS })],
      playlists: [{ id: '00000', clipIds: ['00001', '00002'] }],
    });
    const source0 = syntheticSource(files);
    const built = parseMpls(await readWhole(source0, 'BDMV/PLAYLIST/00000.MPLS'));
    const sub45 = SUB_START_PTS / 2;
    files.set('BDMV/PLAYLIST/00000.mpls', buildMpls({
      playItems: built.playItems.map((p) => ({
        clipId: p.clipId, inTime: p.inTime, outTime: p.outTime, connectionCondition: p.connectionCondition,
        video: [{ pid: VIDEO_PID, codingType: CodingType.AVC }],
        audio: [{ pid: AUDIO_PID, codingType: CodingType.LPCM }, { pid: AUDIO_PID, codingType: CodingType.LPCM, streamType: 2, subPathId: 0, subClipId: 0 }],
      })),
      subPaths: [{
        type,
        items: built.playItems.map((p, n) => ({ clipId: '00010', inTime: sub45 + n * 2 * 45_000, outTime: sub45 + n * 2 * 45_000 + 4 * 45_000, syncPlayItemId: n, syncPts: sync ? p.inTime : 0 })),
      }],
    }));
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    return { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001', '00002', '00010']), videoPid: VIDEO_PID, playItems: mpls.playItems, subPaths: mpls.subPaths, audioStream: 2 };
  }

  it('reads the selected stream from its own clip, at the playlist times its sub play items place it at', async () => {
    const config = await subAudioSetup();
    const main = run({ ...config, audioStream: 1 }, 0);
    await main.done;
    const sub = run(config, 0);
    await sub.done;
    expect(sub.got.errors).toEqual([]);
    const inRange = (u: PipelineAudioUnit[]) => u.filter((x) => x.inRange).map((x) => Math.round(x.ptsUs / 1000));
    // the same eight seconds of sound, at the same playlist times as the stream in the mux
    expect(inRange(sub.got.audio)).toEqual(inRange(main.got.audio));
    expect(inRange(sub.got.audio).at(-1)).toBeGreaterThan(7_900);
    // and they are the sub-path clip's bytes: its tone's second item starts 2 s in, the mux's at its clip's start
    const bytes = (u: PipelineAudioUnit[]) => u.reduce((n, x) => n + x.data.length, 0);
    expect(bytes(sub.got.audio)).toBeGreaterThan(0);
    expect(sub.got.video.length).toBe(main.got.video.length);
  });

  it('keeps the audio in step with the video: never read far past what the main read delivered', async () => {
    const config = await subAudioSetup();
    let worst = -Infinity;
    const r = run(config, 0, (got) => {
      const video = got.video.at(-1)?.ptsUs ?? 0;
      const audio = got.audio.at(-1)?.ptsUs ?? 0;
      if (got.video.length > 0) worst = Math.max(worst, audio - video);
      return false;
    });
    await r.done;
    // half a second of lead, and the packets of one read
    expect(worst).toBeLessThan(2_000_000);
  });

  it('a seek starts the sub-path clip at its own time for the target', async () => {
    const config = await subAudioSetup();
    const r = run(config, 5_500_000); // 1.5 s into the second item: 3.5 s into the sub-path clip
    await r.done;
    const first = r.got.audio.find((u) => u.inRange)!;
    expect(first.ptsUs).toBeGreaterThanOrEqual(5_500_000);
    expect(first.ptsUs).toBeLessThan(5_600_000);
    expect(r.got.audio.filter((u) => u.inRange).at(-1)!.ptsUs).toBeGreaterThan(7_900_000);
  });

  it('gives no audio for a stream on another kind of sub-path, and without the sub-paths', async () => {
    const slideshow = run(await subAudioSetup(2), 0);
    await slideshow.done;
    expect(slideshow.got.audio).toEqual([]);
    const { subPaths: _subPaths, ...without } = await subAudioSetup();
    const none = run(without, 0);
    await none.done;
    expect(none.got.audio).toEqual([]);
    expect(none.got.errors).toEqual([]);
  });
});

/** Lets queued macrotasks and microtasks run, without relying on elapsed time. */
async function turns(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('PlaybackPipeline PG', () => {
  const subs = (x: number) => subtitleSegments({ x }).map((payload) => ({ pts: CLIP_START_PTS + 90_000, payload }));
  async function pgSetup(): Promise<PipelineConfig> {
    const files = buildSyntheticDisc({
      clips: [
        syntheticClip('00001', 2, { pgStreams: [{ pid: 0x1200, lang: 'eng', units: subs(10) }, { pid: 0x1201, lang: 'jpn', units: subs(20) }] }),
        syntheticClip('00002', 2, { pgStreams: [{ pid: 0x1201, lang: 'eng', units: subs(30) }, { pid: 0x1200, lang: 'jpn', units: subs(40) }] }),
      ],
      playlists: [{ id: '00000', clipIds: ['00001', '00002'] }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    return { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001', '00002']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: null };
  }
  /** `pidFor(item)` is what the PG stream control answers when the pipeline opens that play item. */
  async function collect(config: PipelineConfig, pidFor: (item: number) => number | null, fromUs = 0) {
    const got: PipelineUnit[] = [];
    const items: Array<[number, number]> = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p: PlaybackPipeline = new PlaybackPipeline(config, {
      video: () => undefined, audio: () => undefined, pg: (u) => got.push(u), isFull: () => false, ended: () => finish(), failed: () => finish(),
      itemStarted: (index, startUs) => {
        items.push([index, startUs]);
        p.setPgStream(pidFor(index));
      },
    });
    p.start(fromUs);
    await done;
    return { got, items };
  }

  it('delivers units of the selected PID only, asking for it as each play item opens', async () => {
    const { got, items } = await collect(await pgSetup(), (i) => (i === 0 ? 0x1200 : 0x1201));
    expect(items).toEqual([[0, 0], [1, 2_000_000]]);
    const n = subtitleSegments({}).length;
    expect(got).toHaveLength(2 * n);
    expect(got[0]!.ptsUs).toBe(1_000_000);
    expect(got[n]!.ptsUs).toBe(3_000_000);
    // the PCS carries the object position: x 10 in item 1, x 30 in item 2
    const x = (u: PipelineUnit) => (u.data[3 + 11 + 4]! << 8) | u.data[3 + 11 + 5]!;
    expect([x(got[0]!), x(got[n]!)]).toEqual([10, 30]);
  });

  it('with a sink for every stream, hands over each in-mux PG stream of the item by PID, whatever is selected', async () => {
    const config = await pgSetup();
    const got: Array<[number, number]> = [];
    const selected: PipelineUnit[] = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p = new PlaybackPipeline(config, {
      video: () => undefined, audio: () => undefined, pg: (u) => selected.push(u), pgStreams: (pid, u) => got.push([pid, u.ptsUs]),
      isFull: () => false, ended: () => finish(), failed: () => finish(),
    });
    p.start(0);
    await done;
    const n = subtitleSegments({}).length;
    // nothing is selected (no setPgStream), and both streams of both items arrive; the one-stream sink gets none
    expect(selected).toEqual([]);
    expect(got.filter(([pid]) => pid === 0x1200).map(([, us]) => us)).toEqual([...Array<number>(n).fill(1_000_000), ...Array<number>(n).fill(3_000_000)]);
    expect(got.filter(([pid]) => pid === 0x1201)).toHaveLength(2 * n);
  });

  it('with a sink for every stream, a seek\'s lead read brings every stream\'s earlier subtitle', async () => {
    const early = (x: number) => subtitleSegments({ x }).map((payload) => ({ pts: CLIP_START_PTS + 45_000, payload }));
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 6, { audio: CodingType.LPCM, pgStreams: [{ pid: 0x1200, lang: 'eng', units: early(70) }, { pid: 0x1201, lang: 'jpn', units: early(90) }] })],
      playlists: [{ id: '00000', clipIds: ['00001'] }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: 1 };
    const got: Array<[number, number]> = [];
    const video: PipelineUnit[] = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p = new PlaybackPipeline(config, {
      video: (u) => video.push(u), audio: () => undefined, pgStreams: (pid, u) => got.push([pid, u.ptsUs]), isFull: () => false, ended: () => finish(), failed: () => finish(),
    });
    p.start(3_500_000);
    await done;
    const n = subtitleSegments({}).length;
    expect(got.filter(([pid, us]) => pid === 0x1200 && us === 500_000)).toHaveLength(n);
    expect(got.filter(([pid, us]) => pid === 0x1201 && us === 500_000)).toHaveLength(n);
    expect(video[0]!.ptsUs).toBe(3_000_000);
  });

  it('reads no PG for a null PID or without a sink', async () => {
    const config = await pgSetup();
    expect((await collect(config, () => null)).got).toEqual([]);
    const { got, done } = run(config, 0);
    await done;
    expect(got.ended).toBe(1);
  });

  it('reports the play item a seek starts in with the seek target', async () => {
    const { items } = await collect(await pgSetup(), () => 0x1200, 2_500_000);
    expect(items).toEqual([[1, 2_500_000]]);
  });

  it('after a seek reads PG from a few seconds before the keyframe, so the subtitle on screen at the target is decoded; video and audio still start at the keyframe', async () => {
    // a subtitle at 0.5 s (muxed well before the keyframe at 3 s that a seek to 3.5 s starts at)
    const early = subtitleSegments({ x: 70 }).map((payload) => ({ pts: CLIP_START_PTS + 45_000, payload }));
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 6, { audio: CodingType.LPCM, pgStreams: [{ pid: 0x1200, lang: 'eng', units: early }] })],
      playlists: [{ id: '00000', clipIds: ['00001'] }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: 1 };
    const got: { pg: PipelineUnit[]; video: PipelineUnit[]; audio: PipelineUnit[] } = { pg: [], video: [], audio: [] };
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p: PlaybackPipeline = new PlaybackPipeline(config, {
      video: (u) => got.video.push(u), audio: (u) => got.audio.push(u), pg: (u) => got.pg.push(u), isFull: () => false, ended: () => finish(), failed: () => finish(),
      itemStarted: () => p.setPgStream(0x1200),
    });
    p.start(3_500_000);
    await done;
    expect(got.pg).toHaveLength(subtitleSegments({}).length);
    expect(got.pg[0]!.ptsUs).toBe(500_000);
    expect(got.video[0]!.ptsUs).toBe(3_000_000);
    expect(got.audio.every((u) => u.ptsUs >= 3_000_000 - 100_000)).toBe(true);
  });

  it('reads PG from before the keyframe only within the play item the seek lands in', async () => {
    // item 1 has its subtitle at 1 s of playlist time; a seek to 2.5 s (item 2, keyframe at 2 s) must not bring it back
    const { got } = await collect(await pgSetup(), () => 0x1200, 2_500_000);
    expect(got.every((u) => u.ptsUs >= 2_000_000)).toBe(true);
  });
});

describe('PlaybackPipeline IG', () => {
  const menu = (state: 'epochStart' | 'normal' = 'epochStart'): Array<{ pts: number; payload: Uint8Array }> =>
    simpleMenuSegments({ compositionState: state }).map((payload) => ({ pts: CLIP_START_PTS + 90_000, payload }));
  async function igSetup(): Promise<PipelineConfig> {
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 2, { igStreams: [{ pid: 0x1400, units: menu() }, { pid: 0x1401, units: menu('normal') }] }), syntheticClip('00002', 2, { igStreams: [{ pid: 0x1401, units: menu() }, { pid: 0x1400, units: menu('normal') }] })],
      playlists: [{ id: '00000', clipIds: ['00001', '00002'] }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    return { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001', '00002']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: null };
  }
  async function collect(config: PipelineConfig, setStream?: number | null): Promise<PipelineUnit[]> {
    const got: PipelineUnit[] = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p = new PlaybackPipeline(config, { video: () => undefined, audio: () => undefined, ig: (u) => got.push(u), isFull: () => false, ended: () => finish(), failed: () => finish() });
    if (setStream !== undefined) p.setIgStream(setStream);
    p.start(0);
    await done;
    return got;
  }

  it('delivers units of the selected IG stream only, resolving its PID per play item', async () => {
    const units = await collect(await igSetup(), 1);
    // item 1: stream 1 is PID 0x1400 (epoch start); item 2: stream 1 is PID 0x1401 (epoch start)
    expect(units).toHaveLength(2 * simpleMenuSegments().length);
    expect(units.every((u) => u.inRange)).toBe(true);
    const stream2 = await collect(await igSetup(), 2);
    expect(stream2).toHaveLength(2 * simpleMenuSegments().length); // the 'normal' sets
    expect(units[0]!.data).not.toEqual(stream2[0]!.data); // epoch-start ICS vs normal ICS
  });

  it('reads no IG without a stream number or a sink, and for a number the play item does not have', async () => {
    const config = await igSetup();
    expect(await collect(config)).toEqual([]);
    expect(await collect(config, null)).toEqual([]);
    expect(await collect(config, 3)).toEqual([]);
    const { got, done } = run({ ...config, igStream: 1 }, 0); // no ig sink
    await done;
    expect(got.ended).toBe(1);
  });

  it('reads a play item started from its beginning from packet 0, so graphics muxed before the first keyframe arrive (_fill_clip)', async () => {
    // a menu whose segments fill several aligned units ahead of the first IDR (the EP map's first entry)
    const big = odsSegment(500, 0, 400, 200, Array.from({ length: 200 }, (_, y) => Array.from({ length: 400 }, (_, x) => ((x * 7 + y * 13) % 250) + 1)));
    const segments = [...simpleMenuSegments().slice(0, -1), ...big, endSegment()];
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 2, { igUnits: segments.map((payload) => ({ pts: CLIP_START_PTS, payload })) })],
      playlists: [{ id: '00000', clipIds: ['00001'] }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const clips = await loadClips(source, ['00001']);
    expect(clips.get('00001')!.epMaps[0]!.entries[0]!.spn).toBeGreaterThan(64); // the IDR is past the first two aligned units
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips, videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: null };
    expect(await collect(config, 1)).toHaveLength(segments.length);
  });

  it('takes the stream number from the config', async () => {
    expect((await collect({ ...(await igSetup()), igStream: 1 })).length).toBeGreaterThan(0);
  });
});

describe('PlaybackPipeline: a first play item whose IN time lies inside its clip', () => {
  // an 8 s clip with an IDR every second, an IG menu at its first packet and LPCM throughout; the playlist starts 5.5 s in
  async function midClipSetup(inSeconds = 5.5): Promise<PipelineConfig> {
    const igUnits = simpleMenuSegments().map((payload) => ({ pts: CLIP_START_PTS, payload }));
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 8, { audio: CodingType.LPCM, igUnits })],
      playlists: [{ id: '00000', clipIds: ['00001'], inSeconds: { 0: inSeconds } }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    return { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: 1, igStream: 1 };
  }
  async function collectAll(config: PipelineConfig): Promise<{ video: PipelineUnit[]; audio: PipelineAudioUnit[]; ig: PipelineUnit[] }> {
    const got = { video: [] as PipelineUnit[], audio: [] as PipelineAudioUnit[], ig: [] as PipelineUnit[] };
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p = new PlaybackPipeline(config, { video: (u) => got.video.push(u), audio: (u) => got.audio.push(u), ig: (u) => got.ig.push(u), isFull: () => false, ended: () => finish(), failed: () => finish() });
    p.start(0);
    await done;
    return got;
  }

  it('hands the video sink nothing before the keyframe at or before the IN time, still reading IG and audio from the first packet', async () => {
    const got = await collectAll(await midClipSetup());
    // the IDR at 5 s in the clip is 0.5 s before the playlist's start: the first video unit, and nothing earlier
    expect(got.video[0]!.ptsUs).toBe(-500_000);
    expect(got.video.every((u) => u.ptsUs >= -500_000)).toBe(true);
    expect(got.video).toHaveLength(3 * 24); // 5 s to 8 s
    // IG muxed at the clip's start still arrives (_fill_clip), and audio from the first packet too, marked out of range
    expect(got.ig).toHaveLength(simpleMenuSegments().length);
    expect(got.audio[0]!.ptsUs).toBe(-5_500_000);
    expect(got.audio.filter((u) => u.inRange).every((u) => u.ptsUs >= 0)).toBe(true);
    expect(got.audio.filter((u) => u.ptsUs < 0).every((u) => !u.inRange)).toBe(true);
  });

  it('PG at the clip start still arrives for a mid-clip first item', async () => {
    const units = subtitleSegments({ x: 10 }).map((payload) => ({ pts: CLIP_START_PTS, payload }));
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 8, { pgStreams: [{ pid: 0x1200, lang: 'eng', units }] })],
      playlists: [{ id: '00000', clipIds: ['00001'], inSeconds: { 0: 5.5 } }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: null };
    const pg: PipelineUnit[] = [];
    const video: PipelineUnit[] = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p = new PlaybackPipeline(config, { video: (u) => video.push(u), audio: () => undefined, pg: (u) => pg.push(u), isFull: () => false, ended: () => finish(), failed: () => finish() });
    p.setPgStream(0x1200);
    p.start(0);
    await done;
    expect(pg).toHaveLength(units.length);
    expect(pg[0]!.ptsUs).toBe(-5_500_000);
    // video from the keyframe's aligned unit (the IDR at -0.5 s), as on a seek: a picture or two muxed in the same unit
    // ahead of it may come too, nothing earlier
    expect(video.every((u) => u.ptsUs >= -1_000_000)).toBe(true);
    expect(video.some((u) => u.ptsUs === -500_000)).toBe(true);
  });

  it('past the head, reads only the head\'s graphics, then PG from 5 s before the IN time, then everything from its keyframe', async () => {
    // a 40 s clip: IG at its first packet, PG at its start and at 33 s, LPCM throughout; the playlist starts 35.5 s in
    const igUnits = simpleMenuSegments().map((payload) => ({ pts: CLIP_START_PTS, payload }));
    const pgUnits = [...subtitleSegments({ x: 10 }).map((payload) => ({ pts: CLIP_START_PTS, payload })), ...subtitleSegments({ x: 20 }).map((payload) => ({ pts: CLIP_START_PTS + 33 * 90_000, payload }))];
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 40, { audio: CodingType.LPCM, igUnits, pgStreams: [{ pid: 0x1200, lang: 'eng', units: pgUnits }] })],
      playlists: [{ id: '00000', clipIds: ['00001'], inSeconds: { 0: 35.5 } }],
    });
    const base = syntheticSource(files);
    const reads: Array<[number, number]> = [];
    const source = Object.assign(Object.create(base) as typeof base, {
      read: (path: string, offset: number, length: number, signal?: AbortSignal) => {
        if (path.endsWith('.m2ts')) reads.push([offset / 192, (offset + length) / 192]);
        return base.read(path, offset, length, signal);
      },
    });
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const clips = await loadClips(source, ['00001']);
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips, videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: 1, igStream: 1, midClipHeadBytes: 64 * 1024 };
    const got = { video: [] as PipelineUnit[], audio: [] as PipelineAudioUnit[], ig: [] as PipelineUnit[], pg: [] as PipelineUnit[] };
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p = new PlaybackPipeline(config, { video: (u) => got.video.push(u), audio: (u) => got.audio.push(u), ig: (u) => got.ig.push(u), pg: (u) => got.pg.push(u), isFull: () => false, ended: () => finish(), failed: () => finish() });
    p.setPgStream(0x1200);
    p.start(0);
    await done;
    // the menu at the clip start and both subtitles arrive
    expect(got.ig).toHaveLength(simpleMenuSegments().length);
    expect(got.pg.filter((u) => u.ptsUs === -35_500_000)).toHaveLength(subtitleSegments({ x: 10 }).length);
    expect(got.pg.filter((u) => u.ptsUs === -2_500_000)).toHaveLength(subtitleSegments({ x: 20 }).length);
    // video from the keyframe at 35 s, audio from about there: nothing from the skipped middle of the clip
    expect(got.video[0]!.ptsUs).toBe(-500_000);
    expect(got.video).toHaveLength(Math.round(5 * 24));
    expect(got.audio.every((u) => u.ptsUs >= -1_500_000)).toBe(true);
    expect(got.audio.some((u) => u.inRange && u.ptsUs === 0)).toBe(true);
    // the reads: the head, then from the PG lead's keyframe (30 s) on; the clip's 1 s to 30 s is never read
    const ep = clips.get('00001')!.epMaps[0]!.entries;
    const at = (s: number): number => ep.find((e) => e.pts === CLIP_START_PTS / 2 + s * 45_000)!.spn;
    expect(reads.every(([from, to]) => to <= at(1) || from >= Math.floor(at(30) / 32) * 32)).toBe(true);
  });

  it("a seamless item's video before its first EP entry is not cut", async () => {
    // the second clip (connection condition 5) opens with a second of pictures continuing the first clip's GOP: its first
    // EP entry is the IDR one second in, after its IN time, and nothing is at or before it
    const second = syntheticClip('00002', 4, { keyEvery: 24 });
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 2), { ...second, keyIndices: second.keyIndices.filter((k) => k > 0) }],
      playlists: [{ id: '00000', clipIds: ['00001', '00002'] }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    expect(mpls.playItems[1]!.connectionCondition).toBe(5);
    const clips = await loadClips(source, ['00001', '00002']);
    expect(clips.get('00002')!.epMaps[0]!.entries[0]!.spn).toBeGreaterThanOrEqual(32); // the first IDR is past the first aligned unit
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips, videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: null };
    const { got, done } = run(config, 0);
    await done;
    expect(got.video).toHaveLength(6 * 24);
    expect(got.video[48]!.ptsUs).toBe(2_000_000);
  });

  it('reads as before when the IN time is at the clip start', async () => {
    const got = await collectAll(await midClipSetup(0));
    expect(got.video[0]!.ptsUs).toBe(0);
    expect(got.video).toHaveLength(8 * 24);
    expect(got.ig).toHaveLength(simpleMenuSegments().length);
  });
});

describe('PlaybackPipeline', () => {
  it.each([
    ['1 MB/s', 33_000],
    ['0.5 MB/s', 12_800],
  ])('paced on what it delivered, keeps the audio ahead of the clock with the video dropped (%s, R10)', async (_rate, frameBytes) => {
    // LPCM (192 kB/s) and video of `frameBytes` a frame at 24 fps, video PID dropped. The player's rule: reading waits
    // while max(audio PTS delivered, readUs) is 2 s or more ahead of the clock; the clock starts once reading first waits
    // and runs in real time while it waits (reads take no time here).
    const seconds = 30;
    const files = buildSyntheticDisc({ clips: [syntheticClip('00001', seconds, { audio: CodingType.LPCM, frameBytes })], playlists: [{ id: '00000', clipIds: ['00001'] }] });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001']), videoPid: VIDEO_PID, readVideo: false, playItems: mpls.playItems, audioStream: 1 };
    let clockUs: number | null = null;
    let audioUs = -Infinity;
    let minLead = Infinity;
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    let pipeline!: PlaybackPipeline;
    pipeline = new PlaybackPipeline(
      config,
      {
        video: () => undefined,
        audio: (u) => (audioUs = Math.max(audioUs, u.ptsUs)),
        isFull: () => {
          const blocked = Math.max(audioUs, pipeline.readUs ?? -Infinity) - (clockUs ?? 0) >= 2_000_000;
          if (blocked) clockUs ??= 0;
          // the audio still to come is behind the clock: an underrun (the last 0.1 s, where the clip ends, aside)
          if (clockUs !== null && clockUs < (seconds - 0.1) * 1e6) minLead = Math.min(minLead, audioUs - clockUs);
          return blocked;
        },
        ended: () => finish(),
        failed: () => finish(),
      },
      async (ms) => {
        if (clockUs !== null) clockUs += ms * 1000;
      },
    );
    pipeline.start(0);
    await done;
    expect(clockUs).not.toBeNull();
    expect(minLead).toBeGreaterThan(0);
  });

  it.each([
    ['at the clip start: paced by the recording rate', 0, true],
    ['2 s into the clip: unknown, so not paced', 2, false],
  ])('without an EP map, an item whose IN time is %s', async (_what, inSeconds, paced) => {
    const files = buildSyntheticDisc({ clips: [syntheticClip('00001', 4)], playlists: [{ id: '00000', clipIds: ['00001'] }] });
    const video = [{ pid: VIDEO_PID, codingType: CodingType.AVC }];
    const start = CLIP_START_PTS / 2;
    const end = start + 4 * 45_000;
    const m2ts = files.get('BDMV/STREAM/00001.m2ts')!;
    files.set('BDMV/CLIPINF/00001.clpi', buildClpi({ numSourcePackets: m2ts.length / 192, streams: video, presentationStart: start, presentationEnd: end, epMaps: [] }));
    files.set('BDMV/PLAYLIST/00000.mpls', buildMpls({ playItems: [{ clipId: '00001', inTime: start + inSeconds * 45_000, outTime: end, video }] }));
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001']), videoPid: VIDEO_PID, readVideo: false, playItems: mpls.playItems, audioStream: null };
    const seen: Array<number | null> = [];
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    let pipeline!: PlaybackPipeline;
    pipeline = new PlaybackPipeline(config, {
      video: () => undefined,
      audio: () => undefined,
      isFull: () => {
        seen.push(pipeline.readUs);
        return false;
      },
      ended: () => finish(),
      failed: () => finish(),
    });
    pipeline.start(0);
    await done;
    expect(seen.length).toBeGreaterThan(0);
    if (paced) expect(seen.every((us) => us !== null && us >= 0)).toBe(true);
    else expect(seen.every((us) => us === null)).toBe(true);
    // the item was read to its end: delivered up to its OUT time
    expect(pipeline.doneUs).toBe((4 - inSeconds) * 1_000_000);
  });

  it('counts a clip cut short as delivered only as far as it is known, not to its OUT time', async () => {
    const files = buildSyntheticDisc({ clips: [syntheticClip('00001', 4, { frameBytes: 20_000 })], playlists: [{ id: '00000', clipIds: ['00001'] }] });
    const m2ts = files.get('BDMV/STREAM/00001.m2ts')!;
    files.set('BDMV/STREAM/00001.m2ts', m2ts.slice(0, Math.floor(m2ts.length / 2 / 6144) * 6144));
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001']), videoPid: VIDEO_PID, readVideo: false, playItems: mpls.playItems, audioStream: null };
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    const pipeline = new PlaybackPipeline(config, { video: () => undefined, audio: () => undefined, isFull: () => false, ended: () => finish(), failed: () => finish() });
    pipeline.start(0);
    await done;
    // the EP entry at or before where the file ends (about 2 s in), far short of the 4 s OUT time
    expect(pipeline.doneUs).toBeGreaterThan(900_000);
    expect(pipeline.doneUs).toBeLessThan(2_500_000);
  });

  it('reports how far into the playlist the source has been read, from the EP map, so reading can be paced on a clock', async () => {
    // 10 s of 100 kB frames (~2.4 MB a second, an EP entry every second), no audio: nothing but the video PID, dropped
    const files = buildSyntheticDisc({ clips: [syntheticClip('00001', 10, { frameBytes: 100_000 })], playlists: [{ id: '00000', clipIds: ['00001'] }] });
    const inner = syntheticSource(files);
    let furthest = 0;
    const source = {
      exists: (p: string) => inner.exists(p),
      size: (p: string) => inner.size(p),
      list: (d: string) => inner.list(d),
      read: (p: string, offset: number, length: number, signal?: AbortSignal) => {
        if (p.toUpperCase().endsWith('00001.M2TS')) furthest = Math.max(furthest, offset + length);
        return inner.read(p, offset, length, signal);
      },
    };
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const clips = await loadClips(source, ['00001']);
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips, videoPid: VIDEO_PID, readVideo: false, playItems: mpls.playItems, audioStream: null };
    const clock = { us: 0 };
    let pipeline!: PlaybackPipeline;
    const readUs: number[] = [];
    let ended = false;
    pipeline = new PlaybackPipeline(config, {
      video: () => undefined,
      audio: () => undefined,
      isFull: () => {
        const at = pipeline.readUs;
        if (at !== null) readUs.push(at);
        return at !== null && at - clock.us >= 2_000_000;
      },
      ended: () => (ended = true),
      failed: (err) => {
        throw err;
      },
    });
    pipeline.start(0);
    await turns(20);
    const size = inner.size('BDMV/STREAM/00001.m2ts');
    expect(ended).toBe(false);
    expect(pipeline.readUs).toBeGreaterThanOrEqual(2_000_000);
    // 2 s ahead of a stopped clock, one ~2 MB chunk past the keyframe that told it so, and the reader's prefetch
    expect(furthest).toBeLessThan(size * 0.55);
    const held = furthest;
    clock.us = 4_000_000;
    await turns(20);
    expect(furthest).toBeGreaterThan(held);
    // what was delivered reaches 2 s past the clock (a lower bound), plus up to a GOP and the reader's prefetch
    expect(furthest).toBeLessThan(size * 0.9);
    clock.us = 20_000_000;
    await turns(40);
    expect(ended).toBe(true);
    expect(readUs.every((us, i) => i === 0 || us >= readUs[i - 1]!)).toBe(true); // it only moves forward
    expect(Math.max(...readUs)).toBeLessThanOrEqual(10_000_000);
  });

  it('drops the video PID when nothing decodes it, still reading the audio from the EP map position', async () => {
    const config = { ...(await setup()), readVideo: false };
    const { got, done } = run(config, 3_000_000);
    await done;
    expect(got.video).toEqual([]);
    expect(got.audio.length).toBeGreaterThan(0);
    expect(got.audio[0]!.ptsUs).toBeLessThanOrEqual(3_000_000);
    expect(got.audio[0]!.ptsUs).toBeGreaterThan(2_000_000);
    expect(got.ended).toBe(1);
  });

  it('reads both play items in order on one continuous timeline', async () => {
    const { got, done } = run(await setup(), 0);
    await done;
    expect(got.ended).toBe(1);
    expect(got.video).toHaveLength(192);
    const times = got.video.map((u) => u.ptsUs);
    expect(times[0]).toBe(0);
    expect(times[96]).toBe(4_000_000);
    expect(times.every((t, i) => i === 0 || t > times[i - 1])).toBe(true);
    expect(got.video.every((u) => u.inRange)).toBe(true);
    expect(got.audio.length).toBeGreaterThan(1500);
  });

  it('resolves the audio PID per play item from the stream number', async () => {
    const files = buildSyntheticDisc({
      clips: [
        syntheticClip('00001', 2, { audioStreams: [lpcmStream(0x1100, 2)] }),
        syntheticClip('00002', 2, { audioStreams: [lpcmStream(0x1101, 2)] }),
        syntheticClip('00003', 2, {}),
      ],
      playlists: [{ id: '00000', clipIds: ['00001', '00002', '00003'] }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = {
      source,
      timeline: new Timeline(mpls.playItems),
      clips: await loadClips(source, ['00001', '00002', '00003']),
      videoPid: VIDEO_PID,
      playItems: mpls.playItems,
      audioStream: 1,
    };
    const { got, done } = run(config, 0);
    await done;
    const inItem = (from: number, to: number) => got.audio.filter((u) => u.ptsUs >= from && u.ptsUs < to);
    expect(inItem(0, 2_000_000).length).toBeGreaterThan(300);
    expect(inItem(2_000_000, 4_000_000).length).toBeGreaterThan(300);
    expect(inItem(4_000_000, 6_000_000)).toEqual([]); // the third item has no audio stream
    expect(new Set(got.audio.map((u) => u.codingType))).toEqual(new Set([CodingType.LPCM]));
  });

  it('reads no audio when the stream number is null, and follows setAudioStream on the next start', async () => {
    const config = { ...(await setup()), audioStream: null };
    const silent = run(config, 0);
    await silent.done;
    expect(silent.got.audio).toEqual([]);

    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const got: PipelineAudioUnit[] = [];
    const p = new PlaybackPipeline(config, { video: () => undefined, audio: (u) => got.push(u), isFull: () => false, ended: () => finish(), failed: () => finish() });
    p.setAudioStream(1);
    p.start(0);
    await done;
    expect(got.length).toBeGreaterThan(0);
  });

  it('starts from the keyframe before a seek target inside the second item', async () => {
    const { got, done } = run(await setup(), 5_500_000);
    await done;
    expect(got.video[0].ptsUs).toBe(5_000_000);
    expect(got.video.every((u) => u.ptsUs >= 5_000_000)).toBe(true);
  });

  it('waits while the sinks are full and stops cleanly', async () => {
    let blocking = true;
    // Each clip fits in one 2 MB read, so blocking after the first batch pauses between play items.
    let reachedFull: () => void = () => undefined;
    const full = new Promise<void>((resolve) => (reachedFull = resolve));
    const { pipeline, got } = run(await setup(), 0, (g) => {
      const isFull = blocking && g.video.length > 0;
      if (isFull) reachedFull();
      return isFull;
    });
    await full;
    const paused = got.video.length;
    expect(paused).toBeGreaterThan(0);
    expect(paused).toBeLessThan(192);
    expect(got.ended).toBe(0);
    pipeline.stop();
    blocking = false;
    await turns(10);
    expect(got.video.length).toBe(paused);
    expect(got.ended).toBe(0);
  });

  it('stops delivering units when stop() is called from inside a sink', async () => {
    const config = await setup();
    const got: Collected = { video: [], audio: [], ended: 0, errors: [] };
    let audioAtStop = -1;
    let calls = 0;
    const pipeline: PlaybackPipeline = new PlaybackPipeline(config, {
      video: (u) => {
        calls++;
        got.video.push(u);
        if (got.video.length === 1) {
          audioAtStop = got.audio.length;
          pipeline.stop();
        }
      },
      audio: (u) => {
        calls++;
        got.audio.push(u);
      },
      isFull: () => false,
      ended: () => got.ended++,
      failed: (err) => got.errors.push(err),
    });
    pipeline.start(0);
    await turns(20);
    expect(got.video).toHaveLength(1);
    expect(got.audio).toHaveLength(audioAtStop);
    expect(calls).toBe(1 + audioAtStop);
    expect(got.ended).toBe(0);
    expect(got.errors).toEqual([]);
  });

  it('abandons the old run when start() is called again mid-batch', async () => {
    const config = await setup();
    const got: Collected = { video: [], audio: [], ended: 0, errors: [] };
    let restarted = false;
    const afterRestart: PipelineUnit[] = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const pipeline: PlaybackPipeline = new PlaybackPipeline(config, {
      video: (u) => {
        got.video.push(u);
        if (restarted) afterRestart.push(u);
        else {
          restarted = true;
          pipeline.start(5_000_000);
        }
      },
      audio: (u) => {
        got.audio.push(u);
      },
      isFull: () => false,
      ended: () => {
        got.ended++;
        finish();
      },
      failed: (err) => {
        got.errors.push(err);
        finish();
      },
    });
    pipeline.start(0);
    await done;
    await turns(20);
    expect(got.errors).toEqual([]);
    expect(got.ended).toBe(1);
    expect(afterRestart.length).toBeGreaterThan(0);
    expect(afterRestart.every((u) => u.ptsUs >= 5_000_000)).toBe(true);
    expect(afterRestart[0].ptsUs).toBe(5_000_000);
  });

  it('reports a missing clip through failed()', async () => {
    const config = await setup();
    const first = config.clips.get('00001');
    if (!first) throw new Error('fixture is missing clip 00001');
    const { got, done } = run({ ...config, clips: new Map([['00001', first]]) }, 5_000_000);
    await done;
    expect(got.errors[0]).toBeInstanceOf(DiscError);
  });

  it('reads each play item from its own STC sequence when PTS restarts inside one clip', async () => {
    // Clip 00003 = clip A then clip B back to back; B's PTS restart (a second STC sequence at SPN = A's size).
    // A and B frames differ in size by one byte, so we can tell which half was read.
    const parts = buildSyntheticDisc({
      clips: [syntheticClip('00001', 4, { frameBytes: 300 }), syntheticClip('00002', 4, { frameBytes: 301 })],
      playlists: [],
    });
    const part = (path: string): Uint8Array<ArrayBuffer> => {
      const bytes = parts.get(path);
      if (!bytes) throw new Error(`fixture is missing ${path}`);
      return bytes;
    };
    const a = part('BDMV/STREAM/00001.m2ts');
    const b = part('BDMV/STREAM/00002.m2ts');
    const aPackets = a.length / 192;
    const merged = new Uint8Array(a.length + b.length);
    merged.set(a);
    merged.set(b, a.length);
    const ca = parseClpi(part('BDMV/CLIPINF/00001.clpi'));
    const cb = parseClpi(part('BDMV/CLIPINF/00002.clpi'));
    const { presentationStart, presentationEnd } = ca.atcSequences[0].stc[0];
    const entries = [...ca.epMaps[0].entries, ...cb.epMaps[0].entries.map((e) => ({ pts: e.pts, spn: e.spn + aPackets }))];
    const video = [{ pid: VIDEO_PID, codingType: CodingType.AVC }];
    const files = new Map<string, Uint8Array<ArrayBuffer>>([
      ['BDMV/index.bdmv', buildIndex({ firstPlay: { kind: 'hdmv', movieObjectId: 0 }, topMenu: { kind: 'hdmv', movieObjectId: 1 }, titles: [] })],
      ['BDMV/STREAM/00003.m2ts', merged],
      [
        'BDMV/CLIPINF/00003.clpi',
        buildClpi({
          numSourcePackets: merged.length / 192,
          streams: video,
          presentationStart,
          presentationEnd,
          epMaps: [{ pid: VIDEO_PID, entries }],
          stcSequences: [
            { spnStcStart: 0, presentationStart, presentationEnd },
            { spnStcStart: aPackets, presentationStart, presentationEnd },
          ],
        }),
      ],
      [
        'BDMV/PLAYLIST/00000.mpls',
        buildMpls({
          playItems: [
            { clipId: '00003', inTime: presentationStart, outTime: presentationEnd, stcId: 0, video },
            { clipId: '00003', inTime: presentationStart, outTime: presentationEnd, stcId: 1, video },
          ],
        }),
      ],
    ]);
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const config: PipelineConfig = { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00003']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: null };
    const frameLength = (u: PipelineUnit): number => u.data.length;

    const all = run(config, 0);
    await all.done;
    const lengths = (from: number, to: number): Set<number> => new Set(all.got.video.filter((u) => u.ptsUs >= from && u.ptsUs < to).map(frameLength));
    const first = lengths(0, 4_000_000);
    const second = lengths(4_000_000, 8_000_000);
    expect(all.got.video).toHaveLength(192); // no duplicated or missing frames
    expect([...first].every((l) => !second.has(l))).toBe(true); // item 1 read only half A, item 2 only half B

    const seek = run(config, 5_000_000);
    await seek.done;
    // Reading starts at the aligned unit before item 2's 5 s entry point: inside item 2, from half B.
    expect(seek.got.video[0].ptsUs).toBeGreaterThanOrEqual(4_000_000);
    expect(seek.got.video[0].ptsUs).toBeLessThanOrEqual(5_000_000);
    expect(seek.got.video.every((u) => second.has(frameLength(u)))).toBe(true);
  });

  it('keeps packet-error counts from a read that was stopped part-way (e.g. by a seek)', async () => {
    let blocking = true;
    const { pipeline, got } = run(await setup(3), 0, (g) => blocking && g.video.length > 0);
    await new Promise((r) => setTimeout(r, 30)); // first clip read, paused before the second
    pipeline.stop();
    blocking = false;
    expect(got.video.length).toBeGreaterThan(0);
    expect(pipeline.stats.corruptPackets).toBe(1);
  });

  it('stop() aborts the reads still in flight', async () => {
    const config = await setup();
    const signals: AbortSignal[] = [];
    const inner = config.source;
    const source = { exists: inner.exists.bind(inner), size: inner.size.bind(inner), list: inner.list.bind(inner),
      read: (path: string, offset: number, length: number, signal?: AbortSignal) => {
        if (signal) signals.push(signal);
        return inner.read(path, offset, length, signal);
      },
    };
    const { pipeline, got } = run({ ...config, source }, 0, (g) => g.video.length > 0); // parks after the first chunk, its prefetch in flight
    await turns(5);
    expect(signals.length).toBeGreaterThan(0);
    pipeline.stop();
    expect(signals.every((s) => s.aborted)).toBe(true);
    await turns(5);
    expect(got.errors).toEqual([]);
  });
});

describe('PlaybackPipeline angles', () => {
  // item 0: one clip; item 1: two angles (frames of 300 and 500 bytes tell them apart); item 2: one clip
  const A = 300;
  const B = 500;
  async function angleSetup(opts: { seamless?: boolean; seconds?: number } = {}): Promise<PipelineConfig> {
    const seconds = opts.seconds ?? 4;
    const files = buildSyntheticDisc({
      clips: [
        syntheticClip('00001', 2, { audio: CodingType.LPCM }),
        syntheticClip('00002', seconds, { audio: CodingType.LPCM, frameBytes: A, angleChangePoints: true }),
        syntheticClip('00003', seconds, { audio: CodingType.LPCM, frameBytes: B, angleChangePoints: true }),
        syntheticClip('00004', 2, { audio: CodingType.LPCM }),
      ],
      playlists: [{ id: '00000', clipIds: ['00001', '00002', '00004'], angles: { 1: { clipIds: ['00003'], seamless: opts.seamless ?? true } } }],
    });
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    return { source, timeline: new Timeline(mpls.playItems), clips: await loadClips(source, ['00001', '00002', '00003', '00004']), videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: 1 };
  }
  const ITEM1_US = 2_000_000;
  /** The frame sizes of the multi-angle item's video, in order, as [size, count] runs. */
  function runs(video: PipelineUnit[], seconds = 4): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    for (const u of video.filter((v) => v.ptsUs >= ITEM1_US - 1 && v.ptsUs < ITEM1_US + seconds * 1e6 - 1)) {
      const size = u.data.length >= B ? B : A;
      const last = out[out.length - 1];
      if (last && last[0] === size) last[1]++;
      else out.push([size, 1]);
    }
    return out;
  }
  /** Runs from 0, calling `look` with the pipeline at each back-pressure check (before each chunk is read). */
  function watch(config: PipelineConfig, look: (p: PlaybackPipeline) => void): { got: Collected; done: Promise<void> } {
    const got: Collected = { video: [], audio: [], ended: 0, errors: [] };
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (finish = resolve));
    const p: PlaybackPipeline = new PlaybackPipeline(config, {
      video: (u) => got.video.push(u),
      audio: (u) => got.audio.push(u),
      isFull: () => {
        look(p);
        return false;
      },
      ended: () => {
        got.ended++;
        finish();
      },
      failed: (err) => {
        got.errors.push(err);
        finish();
      },
    });
    p.start(0);
    return { got, done };
  }
  const increasing = (units: PipelineUnit[]): boolean => units.every((u, i) => i === 0 || u.ptsUs > units[i - 1]!.ptsUs);

  it('reads a multi-angle item from the clip of the configured angle, and the other items from their only clip', async () => {
    const config = await angleSetup();
    const first = run(config, 0);
    await first.done;
    expect(runs(first.got.video)).toEqual([[A, 96]]);
    const second = run({ ...config, angle: 1 }, 0);
    await second.done;
    expect(second.got.errors).toEqual([]);
    expect(runs(second.got.video)).toEqual([[B, 96]]);
    expect(second.got.video).toHaveLength(first.got.video.length);
    expect(increasing(second.got.video) && increasing(second.got.audio)).toBe(true);
    // an angle no item has plays every item's first clip (_fill_clip)
    const third = run({ ...config, angle: 5 }, 0);
    await third.done;
    expect(runs(third.got.video)).toEqual([[A, 96]]);
  });

  it('setAngle before start() is read from the start, and after the end asks for a restart only when the playhead has the item ahead', async () => {
    const config = await angleSetup();
    const got: PipelineUnit[] = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((r) => (finish = r));
    const p = new PlaybackPipeline(config, { video: (u) => got.push(u), audio: () => undefined, isFull: () => false, ended: () => finish(), failed: () => finish() });
    expect(p.setAngle(1, 0)).toBe('ok');
    p.start(0);
    await done;
    expect(runs(got)).toEqual([[B, 96]]);
    expect(p.setAngle(0, 1_000_000)).toBe('restart'); // the item was read at the other angle and is still to be shown
    expect(p.setAngle(1, 1_000_000)).toBe('ok');
    expect(p.setAngle(0, 6_500_000)).toBe('ok'); // the playhead is past it
  });

  it('changes angle seamlessly at the next angle change point of the item being read', async () => {
    const config = await angleSetup();
    let asked: 'ok' | 'restart' | null = null;
    const { got, done } = watch(config, (pipeline) => {
      // the first look after item 1's reader exists and before its first chunk: the playhead is just inside the item
      if (asked === null && pipeline.reading?.path.includes('00002')) asked = pipeline.setAngle(1, ITEM1_US + 100_000);
    });
    await done;
    expect(asked).toBe('ok');
    expect(got.errors).toEqual([]);
    // the first second (to the first point after the item's start) in angle 1, the rest in angle 2: nothing lost or doubled
    expect(runs(got.video)).toEqual([[A, 24], [B, 72]]);
    expect(increasing(got.video) && increasing(got.audio)).toBe(true);
    const whole = run(config, 0);
    await whole.done;
    expect(got.video).toHaveLength(whole.got.video.length);
    expect(got.audio).toHaveLength(whole.got.audio.length);
    expect(got.ended).toBe(1);
  });

  it('a second change before the point is reached joins the angle selected last, back in the same clip too', async () => {
    const config = await angleSetup();
    let asked = false;
    const answers: string[] = [];
    const { got, done } = watch(config, (pipeline) => {
      if (!asked && pipeline.reading?.path.includes('00002')) {
        asked = true;
        answers.push(pipeline.setAngle(1, ITEM1_US), pipeline.setAngle(0, ITEM1_US));
      }
    });
    await done;
    expect(answers).toEqual(['ok', 'ok']);
    expect(got.errors).toEqual([]);
    expect(runs(got.video)).toEqual([[A, 96]]);
    expect(increasing(got.video) && increasing(got.audio)).toBe(true);
  });

  it('asks for a restart where a seamless change cannot be made', async () => {
    const ask = async (config: PipelineConfig, playheadUs: number, when: string): Promise<'ok' | 'restart' | null> => {
      let asked: 'ok' | 'restart' | null = null;
      let looks = 0;
      const { done } = watch(config, (pipeline) => {
        // 'late': the ninth look while item 1 is read, after the last of its eight one-second reads was handed out
        const now = when === 'late' ? pipeline.reading?.path.includes('00002') === true && ++looks === 9 : pipeline.reading?.path.includes(when) === true;
        if (asked === null && now) asked = pipeline.setAngle(1, playheadUs);
      });
      await done;
      return asked;
    };
    // the item does not say its angle changes are seamless
    expect(await ask(await angleSetup({ seamless: false }), ITEM1_US, '00002')).toBe('restart');
    // the change point (1 s into the item; an EP entry's time is rounded down by up to 6 ms) lies too far ahead of the picture on screen
    expect(await ask(await angleSetup(), ITEM1_US + 1_000_000 - SEAMLESS_ANGLE_MAX_WAIT_US - 10_000, '00002')).toBe('restart');
    expect(await ask(await angleSetup(), ITEM1_US + 1_000_000 - SEAMLESS_ANGLE_MAX_WAIT_US + 10_000, '00002')).toBe('ok');
    // the item was read to its end at the other angle and the playhead is still in it
    expect(await ask(await angleSetup(), ITEM1_US + 500_000, '00004')).toBe('restart');
    // the playhead has left it: nothing to do
    expect(await ask(await angleSetup(), 6_100_000, '00004')).toBe('ok');
    // no change point left in what is unread (the item's last read was handed out), and the item's end is far from the playhead
    expect(await ask(await angleSetup({ seconds: 8 }), ITEM1_US + 1_000_000, 'late')).toBe('restart');
    expect(await ask(await angleSetup({ seconds: 8 }), ITEM1_US + 4_000_000, 'late')).toBe('ok');
    // reading has not reached the item: it is read at the new angle when it comes
    expect(await ask(await angleSetup(), 0, '00001')).toBe('ok');
  });
});

describe('PlaybackPipeline: a 3D playlist', () => {
  const DEP_PID = 0x1012;
  /** A dependent clip: one unit a picture, starting with the dependent view's delimiter (NAL type 24), then the picture's number. */
  const dependentClip = (clipId: string, seconds: number) => ({
    clipId,
    videoAus: Array.from({ length: seconds * 24 }, (_, i) => new Uint8Array([0, 0, 0, 1, 0x18, i])),
    keyIndices: Array.from({ length: seconds }, (_, i) => i * 24),
    startPts: CLIP_START_PTS,
    videoPid: DEP_PID,
    videoCodingType: CodingType.MVC,
  });
  async function stereoSetup(opts: { dropDependent?: boolean; cutDependent?: boolean } = {}): Promise<PipelineConfig & { files: Map<string, Uint8Array> }> {
    const files = buildSyntheticDisc({
      clips: [syntheticClip('00001', 4, { audio: CodingType.LPCM }), dependentClip('00002', 4), syntheticClip('00003', 2, { audio: CodingType.LPCM }), dependentClip('00004', 2)],
      playlists: [{ id: '00000', clipIds: ['00001', '00003'], dependentClipIds: ['00002', '00004'] }],
    });
    if (opts.cutDependent) {
      const whole = files.get('BDMV/STREAM/00002.m2ts')!;
      files.set('BDMV/STREAM/00002.m2ts', whole.slice(0, Math.floor(whole.length / 2 / 192) * 192));
    }
    const clips = await loadClips(syntheticSource(files), ['00001', '00002', '00003', '00004']);
    if (opts.dropDependent) files.delete('BDMV/STREAM/00002.m2ts');
    const source = syntheticSource(files);
    const mpls = parseMpls(await readWhole(source, 'BDMV/PLAYLIST/00000.MPLS'));
    const dependentClips = mpls.playItems.map((_, i) => dependentClip3d(mpls, i));
    return { source, timeline: new Timeline(mpls.playItems), clips, videoPid: VIDEO_PID, playItems: mpls.playItems, audioStream: 1, dependentClips, files };
  }
  async function collect(config: PipelineConfig, fromUs = 0): Promise<{ video: PipelineUnit[]; failures: string[]; errors: unknown[] }> {
    const video: PipelineUnit[] = [];
    const failures: string[] = [];
    const errors: unknown[] = [];
    await new Promise<void>((resolve) => {
      const pipeline = new PlaybackPipeline(config, {
        video: (u) => video.push(u),
        audio: () => undefined,
        stereoFailed: (reason) => failures.push(reason),
        isFull: () => false,
        ended: resolve,
        failed: (err) => {
          errors.push(err);
          resolve();
        },
      });
      pipeline.start(fromUs);
    });
    return { video, failures, errors };
  }

  it("gives every video unit the dependent view's unit of the same picture, across play items", async () => {
    const { video, failures, errors } = await collect(await stereoSetup());
    expect(errors).toEqual([]);
    expect(failures).toEqual([]);
    expect(video).toHaveLength(6 * 24);
    video.forEach((u, i) => {
      const inItem = i < 96 ? i : i - 96;
      expect(u.dependent, `unit ${i}`).toEqual(new Uint8Array([0, 0, 0, 1, 0x18, inItem]));
    });
    expect(video.map((u) => u.ptsUs)).toEqual([...video.map((u) => u.ptsUs)].sort((a, b) => a - b));
  });

  it('after a seek pairs each unit with the dependent unit of its own time', async () => {
    const { video } = await collect(await stereoSetup(), 2_500_000);
    // the read starts at the key picture at 2 s, picture 48 of the first clip
    expect(video[0]!.dependent).toEqual(new Uint8Array([0, 0, 0, 1, 0x18, 48]));
    expect(video.slice(0, 48).map((u) => u.dependent?.[5])).toEqual(Array.from({ length: 48 }, (_, i) => 48 + i));
  });

  it('reads nothing of the dependent clips when the playlist is played in 2D', async () => {
    const config = await stereoSetup();
    const read = new Set<string>();
    const source = { ...config.source, exists: (p: string) => config.source.exists(p), size: (p: string) => config.source.size(p), list: (d: string) => config.source.list(d), read: (p: string, o: number, l: number, s?: AbortSignal) => (read.add(p.toUpperCase()), config.source.read(p, o, l, s)) };
    const { video } = await collect({ ...config, source: source as PipelineConfig['source'], dependentClips: undefined });
    expect(video).toHaveLength(6 * 24);
    expect(video.every((u) => u.dependent === undefined)).toBe(true);
    expect([...read].filter((p) => /0000[24]\.M2TS$/.test(p))).toEqual([]);
  });

  it('goes on with the base view alone, and says so once, when a dependent clip is missing', async () => {
    const { video, failures, errors } = await collect(await stereoSetup({ dropDependent: true }));
    expect(errors).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(video).toHaveLength(6 * 24);
    expect(video.every((u) => u.dependent === null)).toBe(true);
  });

  it('goes on with the base view alone, and says so once, when the dependent clip ends before the base clip', async () => {
    const { video, failures, errors } = await collect(await stereoSetup({ cutDependent: true }));
    expect(errors).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(video).toHaveLength(6 * 24);
    expect(video[0]!.dependent).toEqual(new Uint8Array([0, 0, 0, 1, 0x18, 0]));
    const firstAlone = video.findIndex((u) => u.dependent === null);
    expect(firstAlone).toBeGreaterThan(20);
    expect(video.slice(firstAlone).every((u) => u.dependent === null)).toBe(true);
  });
});
