// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { CodingType } from '@seikou/bdmv/stream-types';
import { vcdPlaylists } from '@seikou/vcd/model';
import { openVcd, type VcdDisc } from '@seikou/vcd/open-vcd';
import { VcdStreamReader } from '@seikou/vcd/stream';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { mpeg1Pack, sequenceHeader } from '../../../../tests/helpers/mpeg1-muxer';
import { buildVcd, memorySource } from '../../../../tests/helpers/vcd-builders';
import { Timeline } from '../nav/timeline';
import type { PipelineAudioUnit, PipelineSinks, PipelineUnit } from './pipeline';
import { VcdPipeline } from './vcd-pipeline';

const vcd = await openVcd(memorySource(fixtureDiscFiles('disc-vcd')));
const svcd = await openVcd(memorySource(fixtureDiscFiles('disc-svcd')));

interface Recorded {
  video: PipelineUnit[];
  audio: PipelineAudioUnit[];
  items: Array<[number, number]>;
  ended: number;
  failed: unknown[];
  done: Promise<void>;
}

function sinks(): { sinks: PipelineSinks; rec: Recorded } {
  let finish!: () => void;
  const rec: Recorded = { video: [], audio: [], items: [], ended: 0, failed: [], done: new Promise((r) => (finish = r)) };
  return {
    rec,
    sinks: {
      video: (u) => rec.video.push(u),
      audio: (u) => rec.audio.push(u),
      itemStarted: (i, at) => rec.items.push([i, at]),
      isFull: () => false,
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

/** A disc whose reads are listed in `reads` as [track, sector]. */
function watched(disc: VcdDisc, reads: Array<[number, number]>): VcdDisc {
  return { ...disc, read: (track, sector, count, signal) => (reads.push([track, sector]), disc.read(track, sector, count, signal)) };
}

async function run(disc: VcdDisc, id: string, fromUs: number, audioStream: number | null = 1): Promise<Recorded> {
  const playlist = vcdPlaylists(disc).playlists.get(id)!;
  const { sinks: s, rec } = sinks();
  const pipeline = new VcdPipeline({ disc, playlistId: id, playlist, timeline: new Timeline(playlist.playItems, playlist.marks), audioStream }, s);
  pipeline.start(fromUs);
  await rec.done;
  expect(rec.failed).toEqual([]);
  expect(pipeline.doneUs).toBe(disc.tracks.find((t) => `T0${t.number}` === id)!.durationUs);
  return rec;
}

const startsWithSequence = (u: PipelineUnit): boolean => u.data[0] === 0 && u.data[1] === 0 && u.data[2] === 1 && u.data[3] === 0xb3;
const rising = (units: readonly { ptsUs: number }[]): boolean => units.every((u, i) => i === 0 || u.ptsUs > units[i - 1]!.ptsUs);

describe('VcdPipeline on the synthetic Video CD', () => {
  it('delivers a track from its start: the picture from a sequence header at time 0, the sound beside it, times rising', async () => {
    const rec = await run(vcd, 'T02', 0);
    expect(rec.items).toEqual([[0, 0]]);
    expect(rec.ended).toBe(1);
    expect(startsWithSequence(rec.video[0]!)).toBe(true);
    expect(rec.video[0]!.ptsUs).toBe(0);
    // decoding order: a stamped chunk's time is its first picture's, and B pictures are shown before the picture they follow
    expect(rec.video.every((u) => u.dtsUs !== undefined)).toBe(true);
    expect(rising(rec.video.map((u) => ({ ptsUs: u.dtsUs! })))).toBe(true);
    expect(rec.video.at(-1)!.ptsUs).toBeGreaterThan(3_600_000);
    expect(rec.audio.length).toBeGreaterThan(40);
    expect(rising(rec.audio)).toBe(true);
    expect(Math.abs(rec.audio[0]!.ptsUs)).toBeLessThan(40_000);
    expect(rec.audio.every((u) => u.codingType === CodingType.MPEG1_AUDIO)).toBe(true);
    expect(rec.audio.at(-1)!.ptsUs).toBeGreaterThan(3_600_000);
  });

  it('delivers every byte of the chosen streams', async () => {
    const track = vcd.tracks[0]!;
    const packets = new VcdStreamReader().push(await vcd.read(2, track.firstSector, track.sectors), track.firstSector);
    const total = (id: number): number => packets.filter((p) => p.streamId === id).reduce((n, p) => n + p.data.length, 0);
    const rec = await run(vcd, 'T02', 0);
    expect(rec.video.reduce((n, u) => n + u.data.length, 0)).toBe(total(0xe0));
    expect(rec.audio.reduce((n, u) => n + u.data.length, 0)).toBe(total(0xc0));
  });

  it.each([
    ['its start', 0],
    ['the middle', 2_500_000],
    ['the last second', 5_200_000],
    ['the padding after the last picture', 5_950_000],
  ])('starts at %s from a sequence header no later than a second after the asked time', async (_name, fromUs) => {
    const reads: Array<[number, number]> = [];
    const rec = await run(watched(vcd, reads), 'T03', fromUs);
    expect(startsWithSequence(rec.video[0]!)).toBe(true);
    expect(rec.video[0]!.ptsUs).toBeLessThanOrEqual(fromUs + 1_000_000);
    // never from before the sector stepped back to: at most 150 sectors (two seconds) before the asked time
    expect(rec.video[0]!.ptsUs).toBeGreaterThanOrEqual(Math.max(0, fromUs - 2_100_000));
    const track = vcd.tracks[1]!;
    expect(Math.min(...reads.map(([, sector]) => sector))).toBeGreaterThanOrEqual(Math.max(track.firstSector, track.firstSector + Math.round((fromUs * 75) / 1e6) - 150));
    expect(rec.audio[0]!.ptsUs).toBeGreaterThanOrEqual(rec.video[0]!.ptsUs - 500_000);
  });

  it('delivers the second audio stream when it is chosen', async () => {
    const track = vcd.tracks[1]!;
    const packets = new VcdStreamReader().push(await vcd.read(3, track.firstSector, track.sectors), track.firstSector);
    const second = packets.filter((p) => p.streamId === 0xc1);
    const rec = await run(vcd, 'T03', 0, 2);
    expect(rec.audio.reduce((n, u) => n + u.data.length, 0)).toBe(second.reduce((n, p) => n + p.data.length, 0));
    expect([...rec.audio[0]!.data.subarray(0, 64)]).toEqual([...second[0]!.data.subarray(0, 64)]);
  });

  it('delivers no audio with none chosen and no video when nothing decodes it', async () => {
    const playlist = vcdPlaylists(vcd).playlists.get('T02')!;
    const { sinks: s, rec } = sinks();
    new VcdPipeline({ disc: vcd, playlistId: 'T02', playlist, timeline: new Timeline(playlist.playItems, playlist.marks), audioStream: null, readVideo: false }, s).start(0);
    await rec.done;
    expect([rec.video.length, rec.audio.length, rec.ended]).toEqual([0, 0, 1]);
  });

  it('reports a failed read', async () => {
    const playlist = vcdPlaylists(vcd).playlists.get('T02')!;
    const { sinks: s, rec } = sinks();
    const broken: VcdDisc = { ...vcd, read: async () => Promise.reject(new Error('the drive let go')) };
    new VcdPipeline({ disc: broken, playlistId: 'T02', playlist, timeline: new Timeline(playlist.playItems, playlist.marks), audioStream: 1 }, s).start(0);
    await rec.done;
    expect(rec.ended).toBe(0);
    expect(rec.failed).toHaveLength(1);
  });

  it('stops delivering when stopped, and a new start begins afresh', async () => {
    const playlist = vcdPlaylists(vcd).playlists.get('T03')!;
    const { sinks: s, rec } = sinks();
    const pipeline = new VcdPipeline({ disc: vcd, playlistId: 'T03', playlist, timeline: new Timeline(playlist.playItems, playlist.marks), audioStream: 1, chunkSectors: 20 }, s);
    pipeline.start(0);
    pipeline.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect([rec.video.length, rec.ended]).toEqual([0, 0]);
    pipeline.start(4_000_000);
    await rec.done;
    expect(rec.video[0]!.ptsUs).toBeGreaterThan(1_900_000);
    expect(pipeline.readUs).toBeGreaterThan(5_000_000);
  });
});

describe('VcdPipeline on the synthetic Super Video CD', () => {
  it('delivers MPEG-2 pictures and sound from the start', async () => {
    const rec = await run(svcd, 'T02', 0);
    expect(startsWithSequence(rec.video[0]!)).toBe(true);
    // a sequence extension follows an MPEG-2 sequence header
    const first = rec.video[0]!.data;
    expect(first.some((_, i) => first[i] === 0 && first[i + 1] === 0 && first[i + 2] === 1 && first[i + 3] === 0xb5)).toBe(true);
    expect(rec.video[0]!.ptsUs).toBe(0);
    expect(rec.audio.length).toBeGreaterThan(30);
  });

  it('finds a start by the pack clock in a track that is not constant rate, in at most six reads before the stream is read', async () => {
    const reads: Array<[number, number]> = [];
    const rec = await run(watched(svcd, reads), 'T02', 2_000_000);
    expect(startsWithSequence(rec.video[0]!)).toBe(true);
    expect(rec.video[0]!.ptsUs).toBeLessThanOrEqual(3_000_000);
    expect(rec.video[0]!.ptsUs).toBeGreaterThanOrEqual(1_000_000);
    // the first read that delivered is the one whose sector is the lowest read from then on
    const firstStream = reads.findIndex(([, sector], i) => reads.slice(i + 1).every(([, later]) => later > sector) && i > 0);
    expect(firstStream).toBeLessThanOrEqual(7);
  });

  it('starts at a sequence header that lies inside a packet, as the measured discs have them, and never at one a picture starts before', async () => {
    // a picture group every 30 packs whose sequence header follows 700 bytes of the picture before, in a stamped
    // packet; between them a stamped packet in which a picture starts ahead of a sequence header (its stamp is that
    // picture's, which can't be decoded alone)
    const header = [...sequenceHeader(352, 240, 4), 0, 0, 1, 0xb8, 0, 0, 0, 0, 0, 0, 1, 0x00, 0, 0x08, 0, 0];
    const fill = (n: number): number[] => new Array<number>(n).fill(0x10);
    const packs: Uint8Array[] = [];
    for (let i = 0; i < 300; i++) {
      const scr = 36_000 + i * 1200;
      const stamped = { id: 0xe0, pts: scr + 27_000, dts: scr + 24_000 };
      if (i === 0) packs.push(mpeg1Pack(scr, [{ id: 0xbb, data: new Uint8Array(12).fill(0x80) }, { ...stamped, data: new Uint8Array([...header, ...fill(2000)]) }]));
      else if (i % 30 === 5) packs.push(mpeg1Pack(scr, [{ ...stamped, data: new Uint8Array([...fill(700), ...header, ...fill(2200 - 700 - header.length)]) }]));
      else if (i % 30 === 20) packs.push(mpeg1Pack(scr, [{ ...stamped, data: new Uint8Array([0, 0, 1, 0x00, 0, 0x10, 0, 0, ...fill(400), ...header, ...fill(2200 - 408 - header.length)]) }]));
      else packs.push(mpeg1Pack(scr, [{ id: 0xe0, data: new Uint8Array(fill(2200)) }]));
    }
    const disc = await openVcd(memorySource(buildVcd({ tracks: [{ packs }] }).files));
    expect(disc.tracks[0]).toMatchObject({ playable: true, sectors: 300, constantRate: true });
    // 2.5 s is pack 187: the group before it starts in pack 185, the packet of pack 200 is no start
    for (const [fromUs, pack] of [[2_500_000, 185], [2_700_000, 185], [2_900_000, 215]] as const) {
      const rec = await run(disc, 'T02', fromUs, null);
      const first = rec.video[0]!;
      expect(startsWithSequence(first), `from ${fromUs}`).toBe(true);
      expect(first.ptsUs, `from ${fromUs}`).toBe(Math.round((pack * 1200 * 1e6) / 90_000));
      expect(rising(rec.video)).toBe(true);
    }
  });
});

