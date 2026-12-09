// SPDX-License-Identifier: LGPL-3.0-or-later
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { MkvAudioPacket, MkvSubtitleTrack } from '@seikou/matroska';
import { episodePgsTracks } from '../../src/disc/pgs';
import { loadPlaylist, type Playlist } from '../../src/disc/playlist';
import { readPlaylistPmts, type PmtInfo } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { firstFramePlaylistUs, parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { discKeyOfFolder } from '../../src/disc/disc-key';
import { DiscLabelStore } from '../../src/plan/disc-label';
import { EpisodeInfoStore, type EpisodeInfo, type EpisodeTitle } from '../../src/plan/episode-info';
import type { EpisodeSpec } from '../../src/plan/episodes';
import {
  excusedRanges,
  secondCandidatesOf,
  SecondDiscError,
  secondDiscsOf,
  secondPgsTracks,
  shiftAudioPackets,
  shiftPgsTrack,
  type PairedEpisode,
} from '../../src/remux/second-tracks';
import { planSecond } from '../../src/second/second-plan';
import { fx } from '../paths';

async function* from<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

async function all<T>(items: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

/** A PGS block's data: a PCS with `state` (0x80 Epoch Start, 0x40 Acquisition Point, 0 Normal), then an END. */
function pcsBlock(state: number): Uint8Array {
  return new Uint8Array([0x16, 0x00, 0x0b, 0x07, 0x80, 0x04, 0x38, 0x10, 0x00, 0x01, state, 0x00, 0x00, 0x00, 0x80, 0x00, 0x00]);
}

const stateOf = (data: Uint8Array): number => data[10]! & 0xc0;

describe('shiftAudioPackets', () => {
  it('moves each packet by the lead and drops those that start at or after the end', async () => {
    const packets: MkvAudioPacket[] = [0, 32, 64, 96].map((timeMs) => ({ data: new Uint8Array([timeMs]), timeMs, durationNs: 32_000_000n }));
    const got = await all(shiftAudioPackets(from(packets), 501, 501 + 96));
    expect(got.map((p) => ('timeMs' in p ? p.timeMs : -1))).toEqual([501, 533, 565]);
  });

  it('moves a packet stamped in 48 kHz samples by the lead in samples', async () => {
    const packets: MkvAudioPacket[] = [{ data: new Uint8Array(1), pts48: 0, durationSamples: 1536 }, { data: new Uint8Array(1), pts48: 1536, durationSamples: 1536 }];
    const got = await all(shiftAudioPackets(from(packets), 501, 532));
    expect(got).toEqual([{ data: new Uint8Array(1), pts48: 501 * 48, durationSamples: 1536 }]);
  });

  it('with no lead passes the packets on as they are, up to the end', async () => {
    const packets: MkvAudioPacket[] = [0, 32].map((timeMs) => ({ data: new Uint8Array(1), timeMs, durationNs: 32_000_000n }));
    expect(await all(shiftAudioPackets(from(packets), 0, 1000))).toEqual(packets);
  });
});

describe('shiftPgsTrack', () => {
  const track = (blocks: { timeMs: number; state: number }[]): MkvSubtitleTrack => ({
    codecId: 'S_HDMV/PGS',
    name: 'Full Subtitles',
    language: 'eng',
    isDefault: false,
    blocks: blocks.map((b) => ({ timeMs: b.timeMs, data: pcsBlock(b.state) })),
  });

  it('moves each display set by the lead and drops those at or after the end', () => {
    const got = shiftPgsTrack(track([{ timeMs: 0, state: 0x80 }, { timeMs: 2000, state: 0 }, { timeMs: 4000, state: 0x80 }]), 501, 4501);
    expect(got.blocks.map((b) => b.timeMs)).toEqual([501, 2501]);
    expect(got.name).toBe('Full Subtitles');
  });

  it('pgs after trim: a track whose first display set is a Normal one starts at the next Epoch Start or Acquisition Point', () => {
    const got = shiftPgsTrack(track([{ timeMs: 0, state: 0 }, { timeMs: 2000, state: 0x40 }, { timeMs: 3000, state: 0 }]), 0, 10_000);
    expect(got.blocks.map((b) => [b.timeMs, stateOf(b.data)])).toEqual([[2000, 0x40], [3000, 0]]);
  });
});

describe('secondPgsTracks', () => {
  const pgs = (name: string, language: string, sets: number): MkvSubtitleTrack => ({
    codecId: 'S_HDMV/PGS',
    name,
    language,
    isDefault: false,
    blocks: Array.from({ length: sets }, (_, i) => ({ timeMs: i * 1000, data: pcsBlock(0x80) })),
  });

  it('names two English streams full subtitles and signs and songs by their display sets, the signs forced, and leaves out other languages', () => {
    const got = secondPgsTracks([pgs('English (disc)', 'eng', 6), pgs('Japanese (disc)', 'jpn', 100), pgs('English (disc)', 'eng', 150)], undefined, 'USBD');
    expect(got.map((t) => [t.name, t.language, t.isForced === true])).toEqual([
      ['[USBD] Signs & Songs', 'eng', true],
      ['[USBD] Full Subtitles', 'eng', false],
    ]);
  });

  it('takes the default name and the default forced flag for a choice with an empty name and no forced value', () => {
    const got = secondPgsTracks(
      [pgs('English (disc)', 'eng', 150), pgs('English (disc)', 'eng', 6), pgs('Japanese (disc)', 'jpn', 100)],
      [
        { language: 'eng', nth: 1, name: '', included: true },
        { language: 'eng', nth: 2, name: '', included: true },
        { language: 'jpn', nth: 1, name: '', included: true },
      ],
      'USBD',
    );
    expect(got.map((t) => [t.name, t.isForced === true])).toEqual([
      ['[USBD] Full Subtitles', false],
      ['[USBD] Signs & Songs', true],
      ['Japanese (disc)', false],
    ]);
  });

  it('names one English stream Subtitles', () => {
    expect(secondPgsTracks([pgs('English (disc)', 'eng', 6)], undefined, 'USBD').map((t) => t.name)).toEqual(['[USBD] Subtitles']);
  });

  it('follows the record: its names, its ticks and its forced flag, by language and position, and keeps what it does not list', () => {
    const got = secondPgsTracks(
      [pgs('English (disc)', 'eng', 150), pgs('English (disc)', 'eng', 6), pgs('Japanese (disc)', 'jpn', 100)],
      [
        { language: 'eng', nth: 1, name: 'Dialogue', included: true, forced: false },
        { language: 'jpn', nth: 1, name: 'Japanese Signs', included: true, forced: true },
      ],
      'USBD',
    );
    expect(got.map((t) => [t.name, t.language, t.isForced === true])).toEqual([
      ['Dialogue', 'eng', false],
      ['[USBD] Signs & Songs', 'eng', true],
      ['Japanese Signs', 'jpn', true],
    ]);
    const unticked = secondPgsTracks([pgs('English (disc)', 'eng', 150), pgs('English (disc)', 'eng', 6)], [{ language: 'eng', nth: 2, name: 'x', included: false }], 'USBD');
    expect(unticked.map((t) => t.name)).toEqual(['[USBD] Full Subtitles']);
  });

  it('gives a default name saved under an old label the current label, keeping a swap', () => {
    const got = secondPgsTracks(
      [pgs('English (disc)', 'eng', 150), pgs('English (disc)', 'eng', 6)],
      [
        { language: 'eng', nth: 1, name: '[OLD] Signs & Songs', included: true },
        { language: 'eng', nth: 2, name: '[OLD] Full Subtitles', included: true },
      ],
      'USBD',
    );
    expect(got.map((t) => t.name)).toEqual(['[USBD] Signs & Songs', '[USBD] Full Subtitles']);
  });
});

describe('excusedRanges', () => {
  it("is the frames of the episode's chapters named as an opening or an ending, in any case", () => {
    const plan = {
      video: { fpsNum: 24000, fpsDen: 1001 },
      frameCount: 7193,
      chapters: [
        { title: 'Avant', startNs: 0n },
        { title: 'opening', startNs: 10_010_000_000n },
        { title: 'Part A', startNs: 100_100_000_000n },
        { title: 'ED', startNs: 200_200_000_000n },
      ],
    } as unknown as EpisodePlan;
    expect(excusedRanges(plan)).toEqual([
      { fromFrame: 240, toFrame: 2400 },
      { fromFrame: 4800, toFrame: 7193 },
    ]);
  });
});

// disc-pair-us: episode 1 shows the JP picture 72 frames (3 s) later, after a logo card; its full PG stream has a
// display set at 1 s and its clear (a Normal composition) at 3 s, then one every 4 s (scripts/make-remux-pair-discs.ts).
describe('the second disc trimmed', () => {
  const audio = [{ pid: 0x1100, sampleRate: 48000 }];
  let us: { playlist: Playlist; probes: Map<string, ClipProbe>; pmts: Map<string, PmtInfo> };
  let jp: EpisodePlan[];
  let usEpisodes: EpisodePlan[];
  beforeAll(async () => {
    const load = async (disc: string) => {
      const playlist = await loadPlaylist(fx(`../fixtures/synthetic/${disc}`), '00000');
      const probes = new Map<string, ClipProbe>();
      for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
      return { playlist, probes, pmts: await readPlaylistPmts(playlist) };
    };
    const j = await load('disc-pair-jp');
    jp = planEpisodes(j.playlist, j.probes, parseEpisodeSpec('1-2,3-4', 4), audio, j.pmts);
    us = await load('disc-pair-us');
    usEpisodes = planEpisodes(us.playlist, us.probes, parseEpisodeSpec('1-2,3-4', 4), audio, us.pmts);
  });

  it('pgs after trim: when the trim cut the first display set, the track starts at the next Epoch Start', async () => {
    const { plan } = planSecond({
      first: jp[0]!,
      secondPlaylist: us.playlist,
      secondProbes: us.probes,
      secondPmts: us.pmts,
      secondEpisodeStartMs: firstFramePlaylistUs(us.playlist, usEpisodes[0]!) / 1000,
      secondFrameCount: usEpisodes[0]!.frameCount,
      offsetFrames: 72,
      audio,
    });
    const [full] = await episodePgsTracks(plan, us.playlist, () => {});
    const shifted = shiftPgsTrack(full!, 0, Number(jp[0]!.durationNs / 1_000_000n));
    const first = shifted.blocks[0]!;
    expect(stateOf(first.data)).toBe(0x80);
    // The set at 5 s on the disc, 72 frames (3.003 s) into the trimmed stretch.
    expect(Math.abs(first.timeMs - (5000 - 3003))).toBeLessThanOrEqual(1);
  });
});

describe("episodePgsTracks' saved choices", () => {
  let jp: { playlist: Playlist; plan: EpisodePlan };
  let us: { playlist: Playlist; plan: EpisodePlan };
  beforeAll(async () => {
    const load = async (disc: string) => {
      const playlist = await loadPlaylist(fx(`../fixtures/synthetic/${disc}`), '00000');
      const probes = new Map<string, ClipProbe>();
      for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
      const [plan] = planEpisodes(playlist, probes, parseEpisodeSpec('1-2,3-4', 4), [], await readPlaylistPmts(playlist));
      return { playlist, plan: plan! };
    };
    jp = await load('disc-pair-jp');
    us = await load('disc-pair-us');
  });

  it('takes the saved name of a stream by its PID', async () => {
    const tracks = await episodePgsTracks(jp.plan, jp.playlist, () => {}, [{ pid: 0x1200, name: 'Karaoke', included: true }]);
    expect(tracks.map((t) => [t.name, t.language])).toEqual([['Karaoke', 'jpn']]);
  });

  it('drops an unticked stream and keeps one the record does not list as the disc has it', async () => {
    const tracks = await episodePgsTracks(us.plan, us.playlist, () => {}, [{ pid: 0x1201, name: 'Signs', included: false }]);
    expect(tracks.map((t) => t.name)).toEqual(['English (disc)']);
    const renamed = await episodePgsTracks(us.plan, us.playlist, () => {}, [{ pid: 0x1201, name: 'Signs', included: true }]);
    expect(renamed.map((t) => t.name)).toEqual(['English (disc)', 'Signs']);
  });
});

describe('pairing a run settled when it was queued', () => {
  const JP = fx('../fixtures/synthetic/disc-pair-jp');
  const US = fx('../fixtures/synthetic/disc-pair-us');
  const title = (episode: number): EpisodeTitle => ({ title: { source: 'anilist', anilistId: 990_124 }, episode, name: null });
  let dataDir: string;
  let jpKey: string;
  let usKey: string;
  let jpInfo: EpisodeInfo | null;
  const episodes = (specs: EpisodeSpec[]): PairedEpisode[] => specs.map((spec, i) => ({ index: i + 1, spec, audioLanguages: ['jpn'] }));

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'second-fixed-'));
    jpKey = (await discKeyOfFolder(JP)).key;
    usKey = (await discKeyOfFolder(US)).key;
    const labels = new DiscLabelStore(dataDir);
    const info = new EpisodeInfoStore(dataDir);
    await labels.save(jpKey, 'JPBD');
    await labels.save(usKey, 'USBD');
    for (const key of [jpKey, usKey]) await info.save(key, '00000', { chapterNames: {}, titles: { '1': title(1), '3': title(2) }, groups: '1-2,3-4' });
    jpInfo = await info.read(jpKey, '00000');
  });

  it('lists each episode\'s candidates without refusing anything', async () => {
    const found = await secondCandidatesOf({ dataDir, discKey: jpKey, info: jpInfo, episodes: episodes(parseEpisodeSpec('1-2,3-4', 4)), second: { folderOf: async (k) => (k === usKey ? US : null) } });
    expect(found.get(1)).toEqual([{ discKey: usKey, playlistId: '00000', episodeSpec: '1-2', label: 'USBD' }]);
    expect(found.get(2)).toEqual([{ discKey: usKey, playlistId: '00000', episodeSpec: '3-4', label: 'USBD' }]);
  });

  it('takes the pairing as given, looking nothing up, and leaves out an episode it gives none', async () => {
    const fixed = { '1': { discKey: usKey, playlistId: '00000', episodeSpec: '1-2', label: 'USBD' } };
    const asked: string[] = [];
    const out = await secondDiscsOf({
      dataDir: mkdtempSync(join(tmpdir(), 'second-fixed-empty-')),
      discKey: jpKey,
      info: jpInfo,
      episodes: episodes(parseEpisodeSpec('1-2,3-4', 4)).slice(0, 1),
      second: { fixed, folderOf: async (k) => (asked.push(k), k === usKey ? US : null) },
    });
    expect(out.get(1)).toEqual({ ...fixed['1'], discDir: US });
    expect(asked).toEqual([usKey]);
  });

  it("refuses a disc given that can't be opened, in the app's words", async () => {
    const fixed = { '2': { discKey: usKey, playlistId: '00000', episodeSpec: '3-4', label: 'USBD' } };
    const refused = secondDiscsOf({ dataDir, discKey: jpKey, info: jpInfo, episodes: episodes(parseEpisodeSpec('1-2,3-4', 4)).slice(1), second: { fixed, folderOf: async () => null } });
    await expect(refused).rejects.toBeInstanceOf(SecondDiscError);
    await expect(refused).rejects.toThrow(`The USBD disc can't be opened. Put it back, or turn off "Add a second release's tracks" in the profile.`);
  });
});
