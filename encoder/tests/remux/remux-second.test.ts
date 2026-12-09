// SPDX-License-Identifier: LGPL-3.0-or-later
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { discKeyOfFolder } from '../../src/disc/disc-key';
import { loadPlaylist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { encodeEpisodes, type EncodeEvent, type EncodeOptions } from '../../src/encode';
import { readMkv } from '../../src/mux/mkv-file';
import { selectAudio } from '../../src/plan/audio-streams';
import { DiscLabelStore } from '../../src/plan/disc-label';
import { EpisodeInfoStore, type EpisodeTitle } from '../../src/plan/episode-info';
import { parseEpisodeSpec, planEpisodes } from '../../src/plan/episodes';
import { remuxPlan } from '../../src/remux/remux';
import { LineUpError } from '../../src/second/lineup';
import { haveRemuxTools, remuxToolPaths } from '../helpers/tools';
import { fx } from '../paths';

// disc-pair-jp: two 300 s episodes (chapters 1-2 and 3-4), AC-3 jpn main and commentary, PG jpn. disc-pair-us: the same
// episodes, episode 1 after a 72-frame logo, episode 2 missing the JP episode's first 12 frames (lead 501 ms); AC-3 eng
// and jpn; PG eng full (0x1200) and signs (0x1201). disc-pair-us-cut: as disc-pair-us, 96 frames cut from episode 2
// (scripts/make-remux-pair-discs.ts).

const JP = fx('../fixtures/synthetic/disc-pair-jp');
const US = fx('../fixtures/synthetic/disc-pair-us');
const CUT = fx('../fixtures/synthetic/disc-pair-us-cut');
const CACHE = fx('../.cache/bestsource');
const TAIL = '{res}.BluRay.Remux.{audio}.{video}-grp';
const ANILIST = 990_123;
const title = (episode: number): EpisodeTitle => ({ title: { source: 'anilist', anilistId: ANILIST }, episode, name: null });

/** A data folder in which the JP disc is labelled `JPBD`, `discs` are labelled `USBD`, and every disc's episodes are titled alike. */
async function dataFolder(discs: readonly string[]): Promise<{ dataDir: string; keys: Map<string, string> }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'remux-second-data-'));
  const labels = new DiscLabelStore(dataDir);
  const info = new EpisodeInfoStore(dataDir);
  const keys = new Map<string, string>();
  for (const disc of [JP, ...discs]) {
    const key = (await discKeyOfFolder(disc)).key;
    keys.set(key, disc);
    await labels.save(key, disc === JP ? 'JPBD' : 'USBD');
    const chapterNames: Record<string, string> = disc === JP ? { '1': 'Opening', '3': 'Opening' } : {};
    await info.save(key, '00000', { chapterNames, titles: { '1': title(1), '3': title(2) }, groups: '1-2,3-4' });
  }
  return { dataDir, keys };
}

function options(dataDir: string, out: string, extra: Partial<EncodeOptions> = {}): EncodeOptions {
  return {
    discDir: JP,
    playlistId: '00000',
    episodes: '1-2,3-4',
    outDir: out,
    namePattern: 'ignored-{n}',
    crf: 0,
    preset: 0,
    filmGrain: 0,
    extraSvtArgs: [],
    cacheDir: CACHE,
    tools: remuxToolPaths()!,
    dataDir,
    noSubtitles: false,
    noPgs: false,
    record: null,
    remux: { base: 'Lantern.Road.S01', tail: TAIL, extras: {} },
    ...extra,
  };
}

/** Each track's codec, name, language and flags, and the time of its first block. */
async function trackList(path: string): Promise<{ tracks: [string, string, string, boolean, boolean][]; firstMs: Map<number, number> }> {
  const mkv = await readMkv(path);
  const firstMs = new Map<number, number>();
  for await (const b of mkv.blocks()) if (!firstMs.has(b.track)) firstMs.set(b.track, b.timeMs);
  return { tracks: mkv.tracks.map((t) => [t.codecId, t.name, t.language, t.isDefault, t.isForced]), firstMs };
}

describe.skipIf(!haveRemuxTools)('a remux with a second disc', () => {
  it("writes the US disc's English dub and PGS beside the JP disc's tracks, lined up to the picture", async () => {
    const { dataDir, keys } = await dataFolder([US]);
    const out = mkdtempSync(join(tmpdir(), 'remux-second-out-'));
    const events: EncodeEvent[] = [];
    const paths = await encodeEpisodes(options(dataDir, out, { second: { folderOf: async (key) => keys.get(key) ?? null } }), (e) => events.push(e));
    const folder = 'Lantern.Road.S01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp';
    expect(paths.map((p) => relative(out, p))).toEqual([
      join(folder, 'Lantern.Road.S01E01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp.mkv'),
      join(folder, 'Lantern.Road.S01E02.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp.mkv'),
    ]);
    const lined = events.filter((e) => e.kind === 'second-lined-up');
    expect(lined.map((e) => [e.episode, e.leadMs, e.trimmedStartMs])).toEqual([
      [1, 0, 3003],
      [2, 501, 0],
    ]);
    for (const [i, path] of paths.entries()) {
      const { tracks, firstMs } = await trackList(path);
      expect(tracks).toEqual([
        ['V_MPEG4/ISO/AVC', '[JPBD] Video', 'und', true, false],
        ['A_AC3', '[JPBD] Original Audio', 'jpn', true, false],
        ['A_AC3', '[USBD] English Dub', 'eng', false, false],
        ['A_AC3', '[JPBD] Cast Commentary', 'jpn', false, false],
        ['S_HDMV/PGS', '[USBD] Full Subtitles', 'eng', false, false],
        ['S_HDMV/PGS', '[USBD] Signs & Songs', 'eng', false, true],
        ['S_HDMV/PGS', '[JPBD] Subtitles', 'jpn', false, false],
      ]);
      expect(firstMs.get(2)!).toBeLessThan(32);
      // The dub is copied in whole AC-3 frames (32 ms): its first is the first that starts inside the US stretch, at
      // most a frame after the lead (0 ms for episode 1, 501 ms for episode 2).
      const lead = i === 0 ? 0 : 501;
      expect(firstMs.get(3)!).toBeGreaterThanOrEqual(lead);
      expect(firstMs.get(3)!).toBeLessThan(lead + 32);
    }
    // Each line-up is kept in the data folder, so a rerun fingerprints nothing.
    expect(readdirSync(join(dataDir, 'lineups'))).toHaveLength(2);
  }, 900_000);

  it('fails the episode the US disc differs in, and keeps the one before it', async () => {
    const { dataDir } = await dataFolder([CUT]);
    const out = mkdtempSync(join(tmpdir(), 'remux-second-cut-'));
    const folder = join(out, 'Lantern.Road.S01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp');
    let error: unknown;
    try {
      await encodeEpisodes(options(dataDir, out, { second: { named: { discDir: CUT } } }), () => {});
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(LineUpError);
    expect((error as LineUpError).message).toMatch(/^The USBD episode differs from the JPBD one around \d+:\d\d\.$/);
    expect(existsSync(join(folder, 'Lantern.Road.S01E01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp.mkv'))).toBe(true);
    expect(existsSync(join(folder, 'Lantern.Road.S01E02.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp.mkv'))).toBe(false);
  }, 900_000);

  it('without a second disc keeps the labelled names and writes no dub', async () => {
    const { dataDir } = await dataFolder([US]);
    const out = mkdtempSync(join(tmpdir(), 'remux-second-none-'));
    const [path] = await encodeEpisodes(options(dataDir, out, { second: null, onlyEpisodes: [1] }), () => {});
    expect(relative(out, path!)).toBe(join('Lantern.Road.S01.1080p.BluRay.Remux.DD2.0.H.264-grp', 'Lantern.Road.S01E01.1080p.BluRay.Remux.DD2.0.H.264-grp.mkv'));
    expect((await trackList(path!)).tracks.map((t) => t[1])).toEqual(['[JPBD] Video', '[JPBD] Original Audio', '[JPBD] Cast Commentary', '[JPBD] Subtitles']);
  }, 600_000);

  it('refuses a run in which some episodes have a second disc and others do not, before writing anything', async () => {
    const { dataDir, keys } = await dataFolder([US]);
    const usKey = [...keys].find(([, disc]) => disc === US)![0];
    await new EpisodeInfoStore(dataDir).save(usKey, '00000', { chapterNames: {}, titles: { '1': title(1) }, groups: '1-2,3-4' });
    const out = mkdtempSync(join(tmpdir(), 'remux-second-mixed-'));
    await expect(encodeEpisodes(options(dataDir, out, { second: { folderOf: async (key) => keys.get(key) ?? null } }), () => {})).rejects.toThrow(/Episode 2 has no second disc/);
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);

  it('refuses an episode whose second disc it cannot open, rather than writing it without the dub', async () => {
    const { dataDir } = await dataFolder([US]);
    const out = mkdtempSync(join(tmpdir(), 'remux-second-closed-'));
    await expect(encodeEpisodes(options(dataDir, out), () => {})).rejects.toThrow(/USBD.*--second/);
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);
});

// No pair fixture has LPCM: the second disc's LPCM goes to FLAC here, with a fixed lead and no line-up, through
// remuxPlan's second tracks directly. disc1 is the first disc (two 4 s clips, LPCM), disc3 the second (LPCM 0x1100).
describe.skipIf(!haveRemuxTools)("a second disc's LPCM", () => {
  let first: Awaited<ReturnType<typeof planned>>;
  let second: Awaited<ReturnType<typeof planned>>;
  async function planned(disc: string, spec: string) {
    const playlist = await loadPlaylist(fx(disc), '00000');
    const probes = new Map<string, ClipProbe>();
    for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
    const audio = selectAudio(playlist, null, 1).slice(0, 1);
    const [plan] = planEpisodes(playlist, probes, parseEpisodeSpec(spec, playlist.chapters.length), audio, await readPlaylistPmts(playlist));
    return { playlist, plan: plan!, audio };
  }
  beforeAll(async () => {
    first = await planned('fixtures/disc1', '1-2');
    second = await planned('fixtures/disc3', '1-');
  });

  it('is encoded to FLAC and starts at the lead', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'remux-second-lpcm-')), 'episode.mkv');
    const endMs = Number(first.plan.durationNs / 1_000_000n);
    await remuxPlan(
      {
        plan: first.plan,
        audio: first.audio,
        outPath: out,
        cacheDir: CACHE,
        tools: remuxToolPaths()!,
        firstFramePlaylistUs: 0,
        second: {
          plan: second.plan,
          audio: [{ ...second.audio[0]!, name: '[USBD] English Dub', language: 'eng', isDefault: false }],
          pgs: [],
          leadMs: 500,
          endMs,
          label: 'USBD',
        },
      },
      () => {},
    );
    const mkv = await readMkv(out);
    expect(mkv.tracks.map((t) => [t.codecId, t.name])).toEqual([
      ['V_MPEG4/ISO/AVC', 'Video'],
      ['A_FLAC', 'English'],
      ['A_FLAC', '[USBD] English Dub'],
    ]);
    const times: number[] = [];
    for await (const b of mkv.blocks()) if (b.track === 3) times.push(b.timeMs);
    expect(times[0]).toBe(500);
    expect(Math.max(...times)).toBeLessThan(endMs);
  }, 600_000);
});
