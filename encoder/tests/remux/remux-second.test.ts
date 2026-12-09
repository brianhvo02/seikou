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
      // The dub is copied in whole AC-3 frames of 32 ms, cut on their own boundaries: its first block is the first
      // frame whose PTS lies inside the US stretch, timed against the stretch's first video frame, plus the lead.
      // Episode 1 (lead 0): the stretch starts 72 frames (3003 ms) into the US disc's clip, and the next AC-3 frame
      // starts at 3008 ms (94 × 32), so 5 ms. Episode 2 (lead 501): its first AC-3 frame starts 29 ms after the
      // stretch's first video frame, so 501 + 29 = 530 ms.
      expect(Math.abs(firstMs.get(3)! - (i === 0 ? 5 : 530))).toBeLessThanOrEqual(1);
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

  it('writes an extra without a second disc beside paired episodes, in the Dual-Audio folder', async () => {
    const { dataDir, keys } = await dataFolder([US]);
    const out = mkdtempSync(join(tmpdir(), 'remux-second-extra-'));
    const paths = await encodeEpisodes(
      options(dataDir, out, { second: { folderOf: async (key) => keys.get(key) ?? null }, remux: { base: 'Lantern.Road.S01', tail: TAIL, extras: { 2: 'NCOP1' } } }),
      () => {},
    );
    const folder = 'Lantern.Road.S01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp';
    expect(paths.map((p) => relative(out, p))).toEqual([
      join(folder, 'Lantern.Road.S01E01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp.mkv'),
      join(folder, 'Extras', 'Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.DD2.0.H.264-grp.mkv'),
    ]);
    expect((await trackList(paths[0]!)).tracks.map((t) => t[1])).toContain('[USBD] English Dub');
    expect((await trackList(paths[1]!)).tracks.map((t) => t[1])).toEqual(['[JPBD] Video', '[JPBD] Original Audio', '[JPBD] Cast Commentary', '[JPBD] Subtitles']);
  }, 900_000);

  it("runs as an app job does: one episode a call, paired as the job was queued, an extra's call naming the job's Dual-Audio folder", async () => {
    const { dataDir, keys } = await dataFolder([US]);
    const usKey = [...keys].find(([, disc]) => disc === US)![0];
    const out = mkdtempSync(join(tmpdir(), 'remux-second-fixed-'));
    const fixed = { '1': { discKey: usKey, playlistId: '00000', episodeSpec: '1-2', label: 'USBD' } };
    const second = { fixed, folderOf: async (key: string) => keys.get(key) ?? null };
    const remux = { base: 'Lantern.Road.S01', tail: TAIL, extras: { 2: 'NCOP1' } };
    // the pairing is the job's: nothing in the data folder is looked up again
    const [episode] = await encodeEpisodes(options(dataDir, out, { second, remux, onlyEpisodes: [1] }), () => {});
    const [extra] = await encodeEpisodes(options(dataDir, out, { second, remux, onlyEpisodes: [2] }), () => {});
    const folder = 'Lantern.Road.S01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp';
    expect([relative(out, episode!), relative(out, extra!)]).toEqual([
      join(folder, 'Lantern.Road.S01E01.1080p.BluRay.Remux.Dual-Audio.DD2.0.H.264-grp.mkv'),
      join(folder, 'Extras', 'Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.DD2.0.H.264-grp.mkv'),
    ]);
    expect((await trackList(episode!)).tracks.map((t) => t[1])).toContain('[USBD] English Dub');
    // the disc gone: refused in the app's words, nothing written
    const gone = mkdtempSync(join(tmpdir(), 'remux-second-gone-'));
    await expect(encodeEpisodes(options(dataDir, gone, { second: { fixed, folderOf: async () => null }, remux, onlyEpisodes: [1] }), () => {})).rejects.toThrow(
      `The USBD disc can't be opened. Put it back, or turn off "Add a second release's tracks" in the profile.`,
    );
    expect(readdirSync(gone)).toEqual([]);
  }, 900_000);

  it('refuses an episode whose second disc it cannot open, rather than writing it without the dub', async () => {
    const { dataDir } = await dataFolder([US]);
    const out = mkdtempSync(join(tmpdir(), 'remux-second-closed-'));
    await expect(encodeEpisodes(options(dataDir, out), () => {})).rejects.toThrow(/USBD.*--second/);
    expect(readdirSync(out)).toEqual([]);
  }, 120_000);
});

// No pair fixture has LPCM: the second disc's LPCM goes to FLAC here, with a fixed lead and no line-up, through
// remuxPlan's second tracks directly. disc1 (two 4 s clips, LPCM) is both discs: the second's stretch is the first's
// episode, so it ends where the first does.

/** The samples in a FLAC frame at 48 kHz, from its header's block size (RFC 9639 §9.1.1). */
function flacBlockSamples(frame: Uint8Array): number {
  const code = frame[2]! >> 4;
  if (code === 1) return 192;
  if (code >= 2 && code <= 5) return 576 << (code - 2);
  if (code >= 8) return 256 << (code - 8);
  // The coded frame number's length is its first byte's leading ones (one byte when there are none).
  const lead = frame[4]!;
  let numberBytes = 1;
  if (lead >= 0x80) while ((lead << numberBytes) & 0x80) numberBytes++;
  const at = 4 + numberBytes;
  return (code === 6 ? frame[at]! : (frame[at]! << 8) | frame[at + 1]!) + 1;
}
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
    second = await planned('fixtures/disc1', '1-2');
  });

  /** Remuxes disc1's episode with disc1's same stretch as the second disc's LPCM, `leadMs` in; the second FLAC track's blocks and STREAMINFO. */
  async function remuxWithLead(leadMs: number) {
    const out = join(mkdtempSync(join(tmpdir(), 'remux-second-lpcm-')), 'episode.mkv');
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
          leadMs,
          endMs: Number(first.plan.durationNs / 1_000_000n),
          label: 'USBD',
        },
      },
      () => {},
    );
    const mkv = await readMkv(out);
    const track = mkv.tracks[2]!;
    const blocks: { timeMs: number; data: Uint8Array }[] = [];
    for await (const b of mkv.blocks()) if (b.track === track.number) blocks.push({ timeMs: b.timeMs, data: b.data });
    const info = track.codecPrivate!.subarray(8);
    const totalSamples = (info[13]! & 0x0f) * 2 ** 32 + Buffer.from(info).readUInt32BE(14);
    return { mkv, track, blocks, totalSamples, samples: blocks.reduce((n, b) => n + flacBlockSamples(b.data), 0) };
  }

  it('is encoded to FLAC, and a stretch that ends at the episode\'s end keeps its last frame', async () => {
    const whole = await remuxWithLead(0);
    expect(whole.mkv.tracks.map((t) => [t.codecId, t.name])).toEqual([
      ['V_MPEG4/ISO/AVC', 'Video'],
      ['A_FLAC', 'English'],
      ['A_FLAC', '[USBD] English Dub'],
    ]);
    expect(whole.blocks[0]!.timeMs).toBe(0);
    expect(whole.totalSamples).toBe(whole.samples);
    // A lead that puts the last FLAC frame's start exactly at the first episode's end: the frame is kept, so the
    // track still holds every sample its STREAMINFO counts (and its MD5 covers).
    const endMs = Number(first.plan.durationNs / 1_000_000n);
    const lead = endMs - whole.blocks[whole.blocks.length - 1]!.timeMs;
    const late = await remuxWithLead(lead);
    expect(late.blocks[0]!.timeMs).toBe(lead);
    expect(late.blocks).toHaveLength(whole.blocks.length);
    expect(late.totalSamples).toBe(late.samples);
  }, 600_000);
});
