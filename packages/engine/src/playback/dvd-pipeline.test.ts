// SPDX-License-Identifier: LGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { dvdPlaylists, openDvd, type Dvd } from '@seikou/dvd';
import { CODING_DVD_LPCM } from '@seikou/dvd/model';
import type { Dsi, Pci } from '@seikou/dvd/ps/nav';
import { Timeline } from '../nav/timeline';
import { DvdPipeline } from './dvd-pipeline';
import type { PipelineAudioUnit, PipelineSinks, PipelineUnit } from './pipeline';

const dir = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd/VIDEO_TS');
const files = new Map<string, Uint8Array>(readdirSync(dir).map((n) => [`VIDEO_TS/${n}`, new Uint8Array(readFileSync(resolve(dir, n)))]));

/** The fixture's files as a ByteSource; `reads` records every read's path and offset. */
function fixtureSource(reads: Array<[string, number]> = []): ByteSource {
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

const dvd: Dvd = await openDvd(async (p) => {
  const b = files.get(p);
  if (!b) throw new Error(`no ${p}`);
  return b;
});
const { playlists } = dvdPlaylists(dvd);

interface Recorded {
  video: PipelineUnit[];
  audio: PipelineAudioUnit[];
  pg: PipelineUnit[];
  nav: Array<{ pci: Pci; dsi: Dsi; atUs: number }>;
  items: Array<[number, number]>;
  ended: number;
  failed: unknown[];
  done: Promise<void>;
}

function sinks(opts: { full?: () => boolean; pg?: boolean } = {}): { sinks: PipelineSinks; rec: Recorded } {
  let finish!: () => void;
  const rec: Recorded = { video: [], audio: [], pg: [], nav: [], items: [], ended: 0, failed: [], done: new Promise((r) => (finish = r)) };
  const s: PipelineSinks = {
    video: (u) => rec.video.push(u),
    audio: (u) => rec.audio.push(u),
    ...(opts.pg === false ? {} : { pg: (u: PipelineUnit) => rec.pg.push(u) }),
    nav: (pci, dsi, atUs) => rec.nav.push({ pci, dsi, atUs }),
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

function pipeline(id: string, s: PipelineSinks, audioStream: number | null = 1, source: ByteSource = fixtureSource()): DvdPipeline {
  const mpls = playlists.get(id)!;
  return new DvdPipeline({ dvd, playlistId: id, playlist: mpls, timeline: new Timeline(mpls.playItems, mpls.marks), source, audioStream }, s, async () => undefined);
}

describe('DvdPipeline on the synthetic DVD', () => {
  it('delivers all of title 1 in time order across its cells, with no gap at the joins, then ends', async () => {
    const { sinks: s, rec } = sinks();
    const p = pipeline('T01', s);
    p.start(0);
    await rec.done;
    expect(rec.failed).toEqual([]);
    expect(rec.ended).toBe(1);
    expect(rec.items.map(([i]) => i)).toEqual([0, 1, 2, 3]);
    // the video's pictures cover the title from 0 to about 8 s, a frame apart, across the 4 s restart of the PTS
    const times = rec.video.map((u) => u.ptsUs).sort((a, b) => a - b);
    expect(times[0]).toBeGreaterThanOrEqual(0);
    expect(times[0]).toBeLessThan(100_000);
    expect(times.at(-1)).toBeGreaterThan(7_800_000);
    expect(times.at(-1)).toBeLessThan(8_100_000);
    let gap = 0;
    for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i]! - times[i - 1]!);
    expect(gap).toBeLessThan(200_000);
    expect(rec.video.every((u) => u.inRange)).toBe(true);
    // the audio (AC-3, stream 1) runs forward with no gap either
    expect(rec.audio.length).toBeGreaterThan(0);
    expect(rec.audio.every((u) => u.codingType === 0x81)).toBe(true);
    for (let i = 1; i < rec.audio.length; i++) {
      expect(rec.audio[i]!.ptsUs).toBeGreaterThan(rec.audio[i - 1]!.ptsUs);
      expect(rec.audio[i]!.ptsUs - rec.audio[i - 1]!.ptsUs).toBeLessThan(200_000);
    }
    expect(rec.audio.at(-1)!.ptsUs).toBeGreaterThan(7_500_000);
    // a NAV pack per VOBU, its PCI and DSI from the same pack, in time order
    expect(rec.nav.length).toBeGreaterThan(10);
    expect(rec.nav.every((n) => n.pci.navSector === n.dsi.navSector)).toBe(true);
    for (let i = 1; i < rec.nav.length; i++) expect(rec.nav[i]!.atUs).toBeGreaterThan(rec.nav[i - 1]!.atUs);
    expect(p.doneUs).toBe(new Timeline(playlists.get('T01')!.playItems).durationUs);
    expect(p.readUs).toBeGreaterThan(7_000_000);
  });

  it('seek lands at the VOBU before the time', async () => {
    const { sinks: s, rec } = sinks();
    const p = pipeline('T01', s);
    p.start(5_000_000);
    await rec.done;
    expect(rec.items[0]).toEqual([2, 5_000_000]);
    const first = rec.video[0]!.ptsUs;
    expect(first).toBeLessThanOrEqual(5_000_000);
    expect(first).toBeGreaterThan(5_000_000 - 1_100_000);
    expect(rec.nav[0]!.atUs).toBeLessThanOrEqual(5_000_000);
    expect(rec.nav[0]!.atUs).toBeGreaterThan(5_000_000 - 1_100_000);
  });

  it('the audio stream choice delivers only that substream', async () => {
    for (const [stream, coding] of [
      [1, 0x81],
      [2, CODING_DVD_LPCM],
    ] as const) {
      const { sinks: s, rec } = sinks();
      pipeline('T01', s, stream).start(0);
      await rec.done;
      expect(rec.audio.length).toBeGreaterThan(0);
      expect(new Set(rec.audio.map((u) => u.codingType))).toEqual(new Set([coding]));
    }
    const { sinks: s, rec } = sinks();
    pipeline('T01', s, null).start(0);
    await rec.done;
    expect(rec.audio).toEqual([]);
    expect(rec.video.length).toBeGreaterThan(0);
  });

  it('delivers the chosen subpicture stream to the pg sink, and none without a choice', async () => {
    const { sinks: s, rec } = sinks();
    const p = pipeline('T01', s);
    p.start(0);
    await rec.done;
    expect(rec.pg).toEqual([]);
    const { sinks: s2, rec: rec2 } = sinks();
    const p2 = pipeline('T01', s2);
    p2.setPgStream(0x20);
    p2.start(0);
    await rec2.done;
    // two timed subtitles, each shown and cleared by one unit
    expect(rec2.pg.length).toBeGreaterThanOrEqual(2);
    expect(rec2.pg[0]!.ptsUs).toBeGreaterThan(900_000);
    expect(rec2.pg[0]!.ptsUs).toBeLessThan(1_100_000);
  });

  it('title 2 plays its LPCM from the second title set, and ends', async () => {
    const reads: Array<[string, number]> = [];
    const { sinks: s, rec } = sinks();
    pipeline('T02', s, 1, fixtureSource(reads)).start(0);
    await rec.done;
    expect(rec.ended).toBe(1);
    expect(reads.every(([path]) => path.startsWith('VIDEO_TS/VTS_02_'))).toBe(true);
    expect(rec.audio.length).toBeGreaterThan(0);
    expect(rec.audio.every((u) => u.codingType === CODING_DVD_LPCM && u.dvdLpcm?.sampleRate === 48000)).toBe(true);
    expect(Math.max(...rec.video.map((u) => u.ptsUs))).toBeGreaterThan(2_800_000);
  });

  it('pauses while the sinks are full, and a stop cancels the read', async () => {
    let full = true;
    const { sinks: s, rec } = sinks({ full: () => full });
    let waits = 0;
    const mpls = playlists.get('T01')!;
    const p = new DvdPipeline({ dvd, playlistId: 'T01', playlist: mpls, timeline: new Timeline(mpls.playItems), source: fixtureSource(), audioStream: 1 }, s, async () => {
      waits++;
      await new Promise((r) => setTimeout(r, 0));
    });
    p.start(0);
    while (waits < 3) await new Promise((r) => setTimeout(r, 0));
    const delivered = rec.video.length + rec.audio.length;
    expect(delivered).toBeLessThanOrEqual(1);
    expect(p.reading?.path).toBe('VIDEO_TS/VTS_01_1.VOB');
    p.stop();
    full = false;
    await new Promise((r) => setTimeout(r, 20));
    expect(rec.video.length + rec.audio.length).toBe(delivered);
    expect(rec.ended).toBe(0);
    expect(rec.failed).toEqual([]);
  });
});
