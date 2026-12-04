// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { DiscError, type ByteSource } from '@seikou/bdmv/byte-source';
import { hddvdPlaylists } from '@seikou/hddvd/model';
import { openHdDvd, type HdDvd } from '@seikou/hddvd/open-hddvd';
import { decodeSubpicture } from '@seikou/hddvd/subpicture';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { Timeline } from '../nav/timeline';
import { HdDvdPipeline } from './hddvd-pipeline';
import type { PipelineAudioUnit, PipelineSinks, PipelineUnit } from './pipeline';

const fixture = fixtureDiscFiles('disc-hddvd');
const FRAME_US = 1_001_000 / 30;

/** Disc files as a ByteSource; `reads` records every read's path and offset. */
function sourceOf(files: ReadonlyMap<string, Uint8Array>, reads: Array<[string, number]> = []): ByteSource {
  return {
    exists: (p) => files.has(p),
    size: (p) => files.get(p)?.length ?? 0,
    list: (d) => [...files.keys()].filter((p) => p.startsWith(`${d}/`)).map((p) => p.slice(d.length + 1)),
    read: async (p, offset, length) => {
      reads.push([p, offset]);
      const b = files.get(p);
      if (!b) throw new Error(`no ${p}`);
      return b.slice(offset, offset + length);
    },
  };
}

const disc: HdDvd = await openHdDvd(sourceOf(fixture));

interface Recorded {
  video: PipelineUnit[];
  audio: PipelineAudioUnit[];
  pg: PipelineUnit[];
  items: Array<[number, number]>;
  ended: number;
  failed: unknown[];
  done: Promise<void>;
}

function sinks(opts: { full?: () => boolean } = {}): { sinks: PipelineSinks; rec: Recorded } {
  let finish!: () => void;
  const rec: Recorded = { video: [], audio: [], pg: [], items: [], ended: 0, failed: [], done: new Promise((r) => (finish = r)) };
  const s: PipelineSinks = {
    video: (u) => rec.video.push(u),
    audio: (u) => rec.audio.push(u),
    pg: (u) => rec.pg.push(u),
    itemStarted: (i, at) => rec.items.push([i, at]),
    isFull: () => opts.full?.() ?? false,
    ended: () => {
      rec.ended++;
      finish();
    },
    failed: (err) => {
      rec.failed.push(err);
      finish();
    },
  };
  return { sinks: s, rec };
}

function pipeline(id: string, s: PipelineSinks, opts: { audioStream?: number | null; source?: ByteSource; disc?: HdDvd; chunkPacks?: number } = {}): HdDvdPipeline {
  const from = opts.disc ?? disc;
  const mpls = hddvdPlaylists(from).playlists.get(id)!;
  const config = { disc: from, playlistId: id, playlist: mpls, timeline: new Timeline(mpls.playItems, mpls.marks), source: opts.source ?? sourceOf(fixture), audioStream: opts.audioStream === undefined ? 1 : opts.audioStream };
  return new HdDvdPipeline({ ...config, ...(opts.chunkPacks ? { chunkPacks: opts.chunkPacks } : {}) }, s, async () => undefined);
}

/** The AC-3 frame size code of a unit's first frame: 96 kbit/s stereo and 192 kbit/s 5.1 differ. */
const frameSizeCode = (u: PipelineAudioUnit): number => u.data[4]! & 0x3f;

describe('HdDvdPipeline on the synthetic HD DVD', () => {
  it('delivers a two-clip title in order with continuous times across the seamless join, then ends', async () => {
    const { sinks: s, rec } = sinks();
    const p = pipeline('T01', s);
    p.start(0);
    await rec.done;
    expect(rec.failed).toEqual([]);
    expect(rec.ended).toBe(1);
    expect(rec.items).toEqual([[0, 0], [1, 4_004_000]]);
    // 240 pictures, one access unit each, a frame apart from 0 to 8.008 s
    expect(rec.video).toHaveLength(240);
    rec.video.forEach((u, i) => expect(Math.abs(u.ptsUs - i * FRAME_US)).toBeLessThanOrEqual(1));
    expect(rec.video.every((u) => u.inRange && u.data[4] === 0x09)).toBe(true);
    // audio 1 (AC-3 as Dolby Digital Plus in the stream table), a frame apart, no gap at the join
    expect(rec.audio.every((u) => u.codingType === 0x84 && u.data[0] === 0x0b && u.data[1] === 0x77)).toBe(true);
    expect(rec.audio[0]!.ptsUs).toBe(0);
    for (let i = 1; i < rec.audio.length; i++) {
      expect(rec.audio[i]!.ptsUs).toBeGreaterThan(rec.audio[i - 1]!.ptsUs);
      expect(rec.audio[i]!.ptsUs - rec.audio[i - 1]!.ptsUs).toBeLessThan(700_000);
    }
    expect(rec.audio.at(-1)!.ptsUs).toBeGreaterThan(7_400_000);
    expect(rec.pg).toEqual([]);
    expect(p.doneUs).toBe(8_008_000);
    expect(p.readUs).toBe(7_507_500);
    expect(p.reading).toBeNull();
  });

  it('starts a seek at the unit holding the time: at 0, in the last unit, and past the join', async () => {
    const second = disc.clips.get('FEATURE_2')!;
    for (const [at, item, path, unit] of [
      [0, 0, 'HVDVD_TS/FEATURE_1.EVO', 0],
      [7_900_000, 1, 'HVDVD_TS/FEATURE_2.EVO', 7],
      [4_100_000, 1, 'HVDVD_TS/FEATURE_2.EVO', 0],
      [3_600_000, 0, 'HVDVD_TS/FEATURE_1.EVO', 7],
    ] as const) {
      const reads: Array<[string, number]> = [];
      const { sinks: s, rec } = sinks();
      pipeline('T01', s, { source: sourceOf(fixture, reads) }).start(at);
      await rec.done;
      expect(rec.items[0]).toEqual([item, at]);
      const map = disc.clips.get(path.slice(9, -4))!.timeMap;
      expect(reads[0]).toEqual([path, map.units[unit]!.pack * 2048]);
      // the first picture is the unit's first, at or before the time
      const unitStartUs = (item === 1 ? 4_004_000 : 0) + map.units[unit]!.startUs;
      expect(Math.abs(rec.video[0]!.ptsUs - unitStartUs)).toBeLessThanOrEqual(1);
      expect(rec.video[0]!.ptsUs).toBeLessThanOrEqual(at);
      expect(rec.failed).toEqual([]);
    }
    expect(second.startPts).toBeGreaterThan(disc.clips.get('FEATURE_1')!.startPts);
  });

  it('plays the audio stream chosen, and the new one from the next start', async () => {
    const { sinks: s, rec } = sinks();
    const p = pipeline('T01', s);
    p.start(0);
    await rec.done;
    const stereo = frameSizeCode(rec.audio[0]!);
    expect(new Set(rec.audio.map(frameSizeCode)).size).toBe(1);
    const again = sinks();
    const q = pipeline('T01', again.sinks);
    q.setAudioStream(2);
    q.start(2_000_000);
    await again.rec.done;
    expect(again.rec.audio.length).toBeGreaterThan(0);
    expect(again.rec.audio.every((u) => frameSizeCode(u) !== stereo)).toBe(true);
    expect(again.rec.audio[0]!.ptsUs).toBeLessThanOrEqual(2_000_000);
    expect(again.rec.audio[0]!.ptsUs).toBeGreaterThan(1_400_000);
  });

  it('plays a title whose audio stream is not one it knows, without sound', async () => {
    const files = new Map(fixture);
    files.set('ADV_OBJ/VPLST000.XPL', new TextEncoder().encode(new TextDecoder().decode(fixture.get('ADV_OBJ/VPLST000.XPL')!).replace('codec="DD+"', 'codec="DTS-HD"')));
    const other = await openHdDvd(sourceOf(files));
    expect(hddvdPlaylists(other).playlists.get('T01')!.playItems[0]!.stn.audio.map((a) => a.pid)).toEqual([0, 0]);
    const { sinks: s, rec } = sinks();
    pipeline('T01', s, { disc: other }).start(0);
    await rec.done;
    expect(rec.failed).toEqual([]);
    expect(rec.audio).toEqual([]);
    expect(rec.video).toHaveLength(240);
  });

  it('delivers the chosen subtitle stream whole unit by whole unit, and none without a choice', async () => {
    const { sinks: s, rec } = sinks();
    const p = pipeline('T01', s);
    p.setPgStream(0x20);
    p.start(0);
    await rec.done;
    expect(rec.pg.map((u) => [u.ptsUs, u.inRange, decodeSubpicture(u.data)?.width])).toEqual([
      [1_000_000, true, 200],
      [5_000_000, true, 120],
    ]);
    const other = sinks();
    const q = pipeline('T01', other.sinks);
    q.setPgStream(0x21);
    q.start(0);
    await other.rec.done;
    expect(other.rec.pg).toEqual([]);
  });

  it('plays the MPEG-2 title: its pictures joined time stamp to time stamp', async () => {
    const { sinks: s, rec } = sinks();
    const p = pipeline('T02', s);
    p.start(0);
    await rec.done;
    expect(rec.failed).toEqual([]);
    expect(rec.video).toHaveLength(90);
    rec.video.forEach((u, i) => expect(Math.abs(u.ptsUs - i * FRAME_US)).toBeLessThanOrEqual(1));
    // a key picture's unit starts with its sequence header, the others with a picture start code
    expect([...rec.video[0]!.data.subarray(0, 4)]).toEqual([0, 0, 1, 0xb3]);
    expect([...rec.video[1]!.data.subarray(0, 4)]).toEqual([0, 0, 1, 0x00]);
    expect(p.doneUs).toBe(3_003_000);
  });

  it('reads the same in small chunks as in one', async () => {
    const whole = sinks();
    pipeline('T01', whole.sinks).start(0);
    await whole.rec.done;
    const { sinks: s, rec } = sinks();
    pipeline('T01', s, { chunkPacks: 7 }).start(0);
    await rec.done;
    expect(rec.video.map((u) => [u.ptsUs, u.data.length])).toEqual(whole.rec.video.map((u) => [u.ptsUs, u.data.length]));
    expect(rec.audio.map((u) => [u.ptsUs, u.data.length])).toEqual(whole.rec.audio.map((u) => [u.ptsUs, u.data.length]));
  });

  it('pauses while the sinks are full, and a stop cancels the read', async () => {
    let full = true;
    let waits = 0;
    const { sinks: s, rec } = sinks({ full: () => full });
    const mpls = hddvdPlaylists(disc).playlists.get('T01')!;
    const p = new HdDvdPipeline({ disc, playlistId: 'T01', playlist: mpls, timeline: new Timeline(mpls.playItems, mpls.marks), source: sourceOf(fixture), audioStream: 1 }, s, async () => {
      if (++waits === 3) full = false;
      if (waits === 6) p.stop();
    });
    p.start(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(waits).toBe(3);
    expect(rec.ended).toBe(1);
    const stopped = sinks({ full: () => true });
    let n = 0;
    const q = new HdDvdPipeline({ disc, playlistId: 'T01', playlist: mpls, timeline: new Timeline(mpls.playItems, mpls.marks), source: sourceOf(fixture), audioStream: 1 }, stopped.sinks, async () => {
      if (++n === 2) q.stop();
    });
    q.start(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(stopped.rec.ended).toBe(0);
    expect(stopped.rec.failed).toEqual([]);
    expect(stopped.rec.video).toEqual([]);
  });

  it('fails with the missing file for a title whose clip the disc lacks, and with the read error for a failed read', async () => {
    const files = new Map(fixture);
    files.delete('HVDVD_TS/FEATURE_2.EVO');
    const lacking = await openHdDvd(sourceOf(files));
    const { sinks: s, rec } = sinks();
    pipeline('T01', s, { disc: lacking, source: sourceOf(files) }).start(0);
    await rec.done;
    expect(rec.failed[0]).toBeInstanceOf(DiscError);
    expect((rec.failed[0] as DiscError).paths).toEqual(['HVDVD_TS/FEATURE_2.EVO']);
    // the first clip was delivered before the failure
    expect(rec.video.length).toBe(120);

    const broken = sourceOf(fixture);
    const failing: ByteSource = { ...broken, read: async () => Promise.reject(new Error('network down')) };
    const other = sinks();
    pipeline('T01', other.sinks, { source: failing }).start(0);
    await other.rec.done;
    expect(String(other.rec.failed[0])).toContain('network down');
  });

  it('ends early, done as far as it was read, when a stream file is shorter than its time map says', async () => {
    const files = new Map(fixture);
    const evo = fixture.get('HVDVD_TS/EXTRA.EVO')!;
    const cut = disc.clips.get('EXTRA')!.timeMap.units[3]!.pack * 2048;
    const short: ByteSource = { ...sourceOf(files), read: async (p, offset, length) => (p.endsWith('EXTRA.EVO') ? evo.slice(offset, Math.min(cut, offset + length)) : files.get(p)!.slice(offset, offset + length)) };
    const { sinks: s, rec } = sinks();
    const p = pipeline('T02', s, { source: short });
    p.start(0);
    await rec.done;
    expect(rec.failed).toEqual([]);
    expect(rec.ended).toBe(1);
    expect(rec.video).toHaveLength(45);
    expect(p.doneUs).toBe(1_001_000);
  });
});
