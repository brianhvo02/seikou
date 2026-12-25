// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { CodingType } from '@seikou/bdmv/stream-types';
import type { SacdArea } from '@seikou/sacd/area';
import { SacdParseError } from '@seikou/sacd/error';
import { SECTOR } from '@seikou/sacd/image';
import { openSacd, sacdPlaylists } from '@seikou/sacd/model';
import { SoundReader, type SacdFrame } from '@seikou/sacd/sound';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { memorySource } from '../../../../tests/helpers/vcd-builders';
import type { PipelineAudioUnit, PipelineSinks } from './pipeline';
import { SacdPipeline, sacdAlbumEndUs, sacdPlaylistAreas, sacdStartUs } from './sacd-pipeline';

const IMAGE = 'DISC-SACD.ISO';
const files = new Map([[IMAGE, fixtureDiscFiles('disc-sacd').get('disc-sacd.iso')!]]);
const source = memorySource(files);
const disc = await openSacd(source, IMAGE);
const playlist = sacdPlaylists(disc).playlists.get('A01')!;
const [stereo, surround] = disc.areas as [SacdArea, SacdArea];

/** Every frame of an area, read straight through: what a read from any place must give, byte for byte. */
async function allFrames(area: SacdArea): Promise<Map<number, Uint8Array>> {
  const bytes = await source.read(IMAGE, area.soundStart * SECTOR, (area.soundEnd - area.soundStart + 1) * SECTOR);
  const reader = new SoundReader(area.frameFormat === 0, area.channels);
  const frames: SacdFrame[] = [];
  for (let at = 0; at < bytes.length; at += SECTOR) frames.push(...reader.push(bytes.subarray(at, at + SECTOR)));
  frames.push(...reader.flush());
  return new Map(frames.map((f) => [f.frame, f.data]));
}
const reference = { stereo: await allFrames(stereo), surround: await allFrames(surround) };

const FRAME_US = 1e6 / 75;
const END_US = Math.round((245 * 1e6) / 75);
/** The area frame a delivered unit is, from its playlist time (the first track starts at frame 16). */
const frameOf = (u: PipelineAudioUnit): number => 16 + Math.round(u.ptsUs / FRAME_US);

interface Recorded {
  audio: PipelineAudioUnit[];
  items: Array<[number, number]>;
  ended: number;
  failed: unknown[];
  done: Promise<void>;
}

function sinks(isFull: () => boolean = () => false): { sinks: PipelineSinks; rec: Recorded } {
  let finish!: () => void;
  const rec: Recorded = { audio: [], items: [], ended: 0, failed: [], done: new Promise((r) => (finish = r)) };
  return {
    rec,
    sinks: {
      video: () => {
        throw new Error('an album has no picture');
      },
      audio: (u) => rec.audio.push(u),
      itemStarted: (i, at) => rec.items.push([i, at]),
      isFull,
      ended: () => {
        rec.ended++;
        finish();
      },
      failed: (err) => {
        rec.failed.push(err);
        finish();
      },
    },
  };
}

/** The source with each read's first sector listed in `reads`. */
function watched(reads: number[]): ByteSource {
  return { ...source, read: (path, offset, length, signal) => (reads.push(offset / SECTOR), source.read(path, offset, length, signal)) };
}

async function run(stream: number | null, fromUs: number, from: ByteSource = source): Promise<{ rec: Recorded; pipeline: SacdPipeline }> {
  const { sinks: s, rec } = sinks();
  const pipeline = new SacdPipeline({ disc, source: from, playlist, audioStream: stream }, s);
  pipeline.start(fromUs);
  await rec.done;
  expect(rec.failed).toEqual([]);
  return { rec, pipeline };
}

/** The units are consecutive frames of the area, each the frame read straight through, at its playlist time. */
function expectFrames(units: readonly PipelineAudioUnit[], first: number, last: number, frames: Map<number, Uint8Array>, codingType: number): void {
  expect(units.map(frameOf)).toEqual(Array.from({ length: last - first + 1 }, (_, i) => first + i));
  units.forEach((u) => {
    expect(u.ptsUs).toBe(Math.round(((frameOf(u) - 16) * 1e6) / 75));
    expect(u.inRange).toBe(true);
    expect(u.codingType).toBe(codingType);
  });
  expect(units.every((u) => equal(u.data, frames.get(frameOf(u))!))).toBe(true);
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

describe('the areas of an album', () => {
  it("are the playlist's audio streams in order, each ending with its last track", () => {
    expect(sacdPlaylistAreas(disc, playlist)).toEqual([stereo, surround]);
    expect(sacdAlbumEndUs(stereo)).toBe(END_US);
    expect(sacdStartUs(stereo, 2_000_000)).toBe(2_000_000);
    // past an area's end, play goes to its last track's start
    const shorter: SacdArea = { ...surround, tracks: surround.tracks.map((t, i) => (i === 2 ? { ...t, frames: 30 } : t)) };
    expect(sacdAlbumEndUs(shorter)).toBe(Math.round((215 * 1e6) / 75));
    expect(sacdStartUs(shorter, 3_000_000)).toBe(Math.round((185 * 1e6) / 75));
  });
});

describe('SacdPipeline on the synthetic Super Audio CD', () => {
  it('delivers the stereo area from the first track to the last frame of the last, every frame once, across track boundaries', async () => {
    const { rec, pipeline } = await run(1, 0);
    expect(rec.items).toEqual([[0, 0]]);
    expect(rec.ended).toBe(1);
    expectFrames(rec.audio, 16, 260, reference.stereo, CodingType.SACD_DSD);
    expect(rec.audio.every((u) => u.data.length === 9408)).toBe(true);
    expect(pipeline.doneUs).toBe(END_US);
    expect(pipeline.readUs).toBeGreaterThanOrEqual(rec.audio.at(-1)!.ptsUs);
    expect(pipeline.reading).toBeNull();
  });

  it('starts plain DSD at the frame of the time, exactly', async () => {
    const { rec } = await run(1, 2_000_000);
    expect(rec.items).toEqual([[0, 2_000_000]]);
    expect(rec.audio[0]!.ptsUs).toBe(2_000_000);
    expectFrames(rec.audio, 166, 260, reference.stereo, CodingType.SACD_DSD);
  });

  it('delivers the DST area from the first track to the end', async () => {
    const { rec, pipeline } = await run(2, 0);
    expectFrames(rec.audio, 16, 260, reference.surround, CodingType.SACD_DST);
    expect(rec.audio[0]!.data.length).toBe(1 + 6 * 4704);
    expect(pipeline.doneUs).toBe(END_US);
  });

  it.each([
    ['inside track 2', 2_000_000, 166],
    ["at track 2's start", 1_200_000, 106],
    ["at track 3's start", Math.round((185 * 1e6) / 75), 201],
    ["in the area's last second", 2_400_000, 196],
    ['in the last tenth of a second', END_US - 100_000, 254],
  ])('starts DST %s at the first frame at or after the time less one frame, read from the access list', async (_name, atUs, frame) => {
    const reads: number[] = [];
    const { rec } = await run(2, atUs, watched(reads));
    expect(rec.audio[0]!.ptsUs).toBeGreaterThanOrEqual(atUs - FRAME_US);
    expect(rec.audio[0]!.ptsUs).toBeLessThanOrEqual(atUs + FRAME_US / 2);
    expectFrames(rec.audio, frame, 260, reference.surround, CodingType.SACD_DST);
    // the first read is at the access list's sector for the frame's block of sixty
    expect(reads[0]).toBe(surround.accessList![Math.floor(frame / 60)]);
  });

  it('starts at the playlist end with nothing to deliver, and ends', async () => {
    const { rec, pipeline } = await run(1, END_US + 1_000_000);
    expect(rec.items).toEqual([[0, END_US]]);
    expect(rec.audio).toEqual([]);
    expect(rec.ended).toBe(1);
    expect(pipeline.doneUs).toBe(END_US);
  });

  it('starts a time before the album at its start', async () => {
    const { rec } = await run(1, -500_000);
    expect(rec.items).toEqual([[0, 0]]);
    expectFrames(rec.audio, 16, 260, reference.stereo, CodingType.SACD_DSD);
  });

  it('delivers no sound with no stream chosen, and still reads to the end', async () => {
    const { rec, pipeline } = await run(null, 0);
    expect(rec.audio).toEqual([]);
    expect(rec.ended).toBe(1);
    expect(pipeline.doneUs).toBe(END_US);
  });

  it('takes a new stream on the next start', async () => {
    const { sinks: s, rec } = sinks();
    const pipeline = new SacdPipeline({ disc, source, playlist, audioStream: 1 }, s);
    pipeline.setAudioStream(2);
    pipeline.start(3_000_000);
    await rec.done;
    expect(rec.audio[0]!.codingType).toBe(CodingType.SACD_DST);
  });

  it('waits while the sinks are full', async () => {
    let full = true;
    const { sinks: s, rec } = sinks(() => full);
    const pipeline = new SacdPipeline({ disc, source, playlist, audioStream: 1 }, s);
    pipeline.start(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(rec.audio).toEqual([]);
    expect(rec.ended).toBe(0);
    full = false;
    await rec.done;
    expect(rec.audio).toHaveLength(245);
  });

  it('cancels the read in flight when stopped, and a new start begins afresh', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const signals: AbortSignal[] = [];
    const slow: ByteSource = {
      ...source,
      read: async (path, offset, length, signal) => {
        if (signal) signals.push(signal);
        await gate;
        return source.read(path, offset, length);
      },
    };
    const { sinks: s, rec } = sinks();
    const pipeline = new SacdPipeline({ disc, source: slow, playlist, audioStream: 1 }, s);
    pipeline.start(0);
    await new Promise((r) => setTimeout(r, 5));
    pipeline.stop();
    expect(signals[0]?.aborted).toBe(true);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect([rec.audio.length, rec.ended, rec.failed.length]).toEqual([0, 0, 0]);
    pipeline.start(2_000_000);
    await rec.done;
    expect(rec.audio[0]!.ptsUs).toBe(2_000_000);
  });

  it('reports a failed read', async () => {
    const broken: ByteSource = { ...source, read: async () => Promise.reject(new Error('the NAS went away')) };
    const { sinks: s, rec } = sinks();
    new SacdPipeline({ disc, source: broken, playlist, audioStream: 1 }, s).start(0);
    await rec.done;
    expect(rec.failed).toEqual([new Error('the NAS went away')]);
  });

  it('fails the read, as any damaged sound does, when a DST frame never ends', async () => {
    // every sector after the area's second only continues the frame under way: one packet of 2045 sound bytes
    const continuation = new Uint8Array(SECTOR);
    continuation[0] = (1 << 5) | 1;
    continuation[1] = 0x10 | (2045 >> 8);
    continuation[2] = 2045 & 0xff;
    const endless: ByteSource = {
      ...source,
      read: async (path, offset, length, signal) => {
        const bytes = (await source.read(path, offset, length, signal)).slice();
        for (let at = 0; at < bytes.length; at += SECTOR) {
          if ((offset + at) / SECTOR > surround.soundStart + 1 && (offset + at) / SECTOR <= surround.soundEnd) bytes.set(continuation, at);
        }
        return bytes;
      },
    };
    const { sinks: s, rec } = sinks();
    new SacdPipeline({ disc, source: endless, playlist, audioStream: 2 }, s).start(0);
    await rec.done;
    expect(rec.ended).toBe(0);
    expect(rec.failed).toHaveLength(1);
    expect(rec.failed[0]).toBeInstanceOf(SacdParseError);
  });

  it('counts the frames it passes over on the way to the start as read', async () => {
    // the second chunk's read never answers, so readUs shows how far the first chunk's frames, all before the start, went
    let chunks = 0;
    const stalled: ByteSource = {
      ...source,
      read: (path, offset, length, signal) => (length > SECTOR && ++chunks > 1 ? new Promise(() => {}) : source.read(path, offset, length, signal)),
    };
    const { sinks: s, rec } = sinks();
    const pipeline = new SacdPipeline({ disc, source: stalled, playlist, audioStream: 2, chunkSectors: 30 }, s);
    pipeline.start(2_000_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(rec.audio).toEqual([]);
    expect(pipeline.readUs).not.toBeNull();
    expect(pipeline.readUs!).toBeLessThan(2_000_000);
    pipeline.stop();
  });

  it('names the image and its rate while reading', async () => {
    const { sinks: s, rec } = sinks(() => true);
    const pipeline = new SacdPipeline({ disc, source, playlist, audioStream: 1 }, s);
    pipeline.start(0);
    await new Promise((r) => setTimeout(r, 10));
    expect(pipeline.reading).toEqual({ path: IMAGE, recordingRate: expect.closeTo((14 / 3) * 75 * SECTOR, 0) as unknown as number });
    pipeline.stop();
    expect(rec.ended).toBe(0);
  });
});
