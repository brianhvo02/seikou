// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openMatroska } from '@seikou/matroska';
import { discKeyOfFolder } from '../../src/disc/disc-key';
import { loadPlaylist } from '../../src/disc/playlist';
import { readPlaylistPmts } from '../../src/disc/pmt';
import { probeClip, type ClipProbe } from '../../src/disc/probe';
import { checkRemuxRun, encodeEpisodes, type EncodeOptions } from '../../src/encode';
import { readMkv } from '../../src/mux/mkv-file';
import { nodeRangeReader } from '../../src/mux/node-io';
import { ChainError } from '../../src/pipeline/chain';
import type { EpisodeInfo } from '../../src/plan/episode-info';
import { parseEpisodeSpec, planEpisodes, type EpisodePlan } from '../../src/plan/episodes';
import { Id } from '@seikou/matroska/ids';
import { dolbyVisionConfig, DVCC_ID_TYPE } from '../../src/remux/dolby-vision';
import { RemuxNameError } from '../../src/remux/release';
import { RemuxUnsupportedError } from '../../src/remux/remux';
import type { SubtitleRecord } from '../../src/subs/record';
import { find, findAll, parseMkv, uintOf } from '../helpers/ebml-reader';
import { haveRemuxTools, remuxToolPaths } from '../helpers/tools';
import { wavBytes } from '../helpers/wav';
import { fx } from '../paths';

// disc1: two 4 s H.264 clips (1920x1080, 24000/1001 fps), stereo LPCM, chapters every 2 s on key frames.
// disc3: one 12 s H.264 clip with LPCM 0x1100, AC-3 0x1101, TrueHD 0x1102 and DTS 0x1103.

/**
 * A copy of disc3 in a temporary folder whose PID 0x1102 is listed as DTS Express (secondary DTS-HD, coding type 0xA2)
 * in its playlist's STN and its clip's CLPI, a stream a remux does not copy.
 */
function disc3WithDtsExpress(): string {
  const dir = mkdtempSync(join(tmpdir(), 'remux-dtsexpress-'));
  cpSync(fx('fixtures/disc3'), dir, { recursive: true, dereference: true });
  const relabel = (file: string, pattern: number[]): void => {
    const path = join(dir, 'BDMV', file);
    const bytes = readFileSync(path);
    const at = bytes.indexOf(Buffer.from(pattern));
    if (at < 0 || bytes[at + pattern.length] !== 0x83) throw new Error(`${file}: no TrueHD entry for PID 0x1102`);
    bytes[at + pattern.length] = 0xa2;
    writeFileSync(path, bytes);
  };
  // STN: stream_entry (length 9, type 1, PID 0x1102, reserved), then stream_attributes (length 5, coding type).
  relabel('PLAYLIST/00000.mpls', [0x09, 0x01, 0x11, 0x02, 0, 0, 0, 0, 0, 0, 0x05]);
  // ProgramInfo: PID 0x1102, then StreamCodingInfo (length 5, coding type).
  relabel('CLIPINF/00001.clpi', [0x11, 0x02, 0x05]);
  return dir;
}

/** The HD remux disc: HEVC HDR10 with a Dolby Vision enhancement layer, TrueHD 5.1, DTS-HD MA 5.1 and DTS 5.1. */
const HD = '../fixtures/synthetic/disc-remux-hd';

const TAIL = '{res}.BluRay.Remux.{audio}.{video}-grp';
const FOLDER = 'Lantern.Road.S01.1080p.BluRay.Remux.FLAC2.0.H.264-grp';

/** Episode info naming the episode that starts at playlist chapter 1 as episode 1 of a made-up own title. */
const INFO: EpisodeInfo = {
  chapterNames: {},
  titles: { '1': { title: { source: 'own', ownId: '00000000-0000-4000-8000-000000000001', season: 1 }, episode: 1, name: null } },
  savedAt: '2026-12-07T00:00:00Z',
};

function options(discDir: string, episodes: string, out: string, extra: Partial<EncodeOptions> = {}): EncodeOptions {
  const work = mkdtempSync(join(tmpdir(), 'remux-work-'));
  return {
    discDir,
    playlistId: '00000',
    episodes,
    outDir: out,
    namePattern: 'ignored-{n}',
    crf: 0,
    preset: 0,
    filmGrain: 0,
    extraSvtArgs: [],
    cacheDir: join(work, 'cache'),
    tools: remuxToolPaths()!,
    dataDir: join(work, 'data'),
    noSubtitles: false,
    noPgs: false,
    record: null,
    episodeInfo: INFO,
    remux: { base: 'Lantern.Road.S01', tail: TAIL, extras: {} },
    ...extra,
  };
}

/** A record for disc3 that keeps the LPCM, AC-3 and DTS streams (or `pids`, in order) and leaves the others out. */
async function disc3Record(pids: readonly number[] = [0x1100, 0x1101, 0x1103]): Promise<SubtitleRecord> {
  const { key, label } = await discKeyOfFolder(fx('fixtures/disc3'));
  return {
    disc: { key, label },
    playlist: '00000',
    episodeSpec: '1-',
    anilist: null,
    releases: [],
    fonts: [],
    episodes: [
      {
        index: 1,
        title: '',
        tracks: [],
        metadata: {
          title: '',
          video: { name: '', language: 'jpn' },
          audio: [
            { pid: 0x1100, name: 'Original', language: 'jpn', included: true },
            { pid: 0x1101, name: 'English', language: 'eng', included: true },
            { pid: 0x1103, name: 'French', language: 'fra', included: true },
          ].filter((a) => pids.includes(a.pid)),
          chapters: [],
        },
      },
    ],
    savedAt: '2026-12-07T00:00:00Z',
  };
}

/** The length in ms of a FLAC frame at 48 kHz, from its header's block size (RFC 9639 §9.1.1). */
function flacBlockMs(frame: Uint8Array): number {
  const code = frame[2]! >> 4;
  let samples: number;
  if (code === 1) samples = 192;
  else if (code >= 2 && code <= 5) samples = 576 << (code - 2);
  else if (code >= 8) samples = 256 << (code - 8);
  else {
    // The coded frame number's length is its first byte's leading ones (one byte when there are none).
    const lead = frame[4]!;
    let numberBytes = 1;
    if (lead >= 0x80) while ((lead << numberBytes) & 0x80) numberBytes++;
    const at = 4 + numberBytes;
    samples = (code === 6 ? frame[at]! : (frame[at]! << 8) | frame[at + 1]!) + 1;
  }
  return (samples * 1000) / 48_000;
}

/** disc3's playlist planned as one episode, with no audio. */
async function disc3Plans(): Promise<ReturnType<typeof planEpisodes>> {
  const playlist = await loadPlaylist(fx('fixtures/disc3'), '00000');
  const probes = new Map<string, ClipProbe>();
  for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
  return planEpisodes(playlist, probes, parseEpisodeSpec('1-', playlist.chapters.length), [], await readPlaylistPmts(playlist));
}

describe('checkRemuxRun, reading no clip', () => {
  /** `options` without tools, and a disc whose clips are hidden, so a read of one fails. */
  function checked(disc: string, episodes: string, extra: Partial<EncodeOptions> = {}): Promise<void> {
    const { tools: _tools, remux, ...rest } = options(fx(disc), episodes, mkdtempSync(join(tmpdir(), 'remux-out-')), extra);
    return checkRemuxRun({ ...rest, remux: remux!, discDir: copyWithoutClips(fx(disc)) });
  }

  it('names an episode by its spec\'s first chapter, the first playlist chapter planning gives it', async () => {
    const playlist = await loadPlaylist(fx('fixtures/disc1'), '00000');
    const probes = new Map<string, ClipProbe>();
    for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
    for (const text of ['1-2,3-', '2-3', '2,4-', '3']) {
      const specs = parseEpisodeSpec(text, playlist.chapters.length);
      const plans = planEpisodes(playlist, probes, specs, [], await readPlaylistPmts(playlist));
      expect(plans.map((p) => p.chapters[0]!.playlistChapter)).toEqual(specs.map((s) => s.from));
    }
  });

  it('passes a run it would write', async () => {
    await expect(checked('fixtures/disc1', '1-2,3-', { remux: { base: 'Lantern.Road.S01', tail: TAIL, extras: { 2: 'NCOP1' } } })).resolves.toBeUndefined();
  });

  it('refuses an episode with no number, two episodes in one file and a stream it does not copy', async () => {
    await expect(checked('fixtures/disc1', '1-2,3-')).rejects.toThrow(new RemuxNameError('Episode 2 has no episode number on the Episodes page.'));
    await expect(checked('fixtures/disc1', '1-2,3-', { remux: { base: 'Lantern.Road.S01', tail: TAIL, extras: { 1: 'NCOP1', 2: 'NCOP1' } } })).rejects.toThrow(/Episodes 1 and 2 would both be written to/);
    await expect(checked(disc3WithDtsExpress(), '1-')).rejects.toThrow(new RemuxUnsupportedError("Remux doesn't copy DTS Express audio yet (stream PID 0x1102)."));
    // disc3's own TrueHD stream is copied.
    await expect(checked('fixtures/disc3', '1-')).resolves.toBeUndefined();
  });

  it('passes HEVC with Dolby Vision, and refuses an episode whose play items have the enhancement layer only in part', async () => {
    const info: EpisodeInfo = { ...INFO, titles: { ...INFO.titles, '3': { ...INFO.titles['1']!, episode: 2 } } };
    await expect(checked(HD, '1-2,3-4', { episodeInfo: info })).resolves.toBeUndefined();
    // Playlist 00000 with its second play item on clip 00003, whose CLPI lists no layer, and no sub-path names one.
    const mixed = copyWithoutClips(fx(HD));
    const mpls = join(mixed, 'BDMV/PLAYLIST/00000.mpls');
    const bytes = readFileSync(mpls);
    const at = bytes.indexOf(Buffer.from('00002M2TS'));
    expect(at).toBeGreaterThan(0);
    bytes.write('00003', at, 'latin1');
    writeFileSync(mpls, bytes);
    const { tools: _tools, remux, ...rest } = options(mixed, '1-4', mkdtempSync(join(tmpdir(), 'remux-out-')));
    await expect(checkRemuxRun({ ...rest, remux: remux! })).rejects.toThrow(
      new RemuxUnsupportedError("Remux doesn't support episode 1 yet: some of the episode's play items have a Dolby Vision enhancement layer and others don't."),
    );
    // Episodes that each play only one kind are fine.
    await expect(checkRemuxRun({ ...rest, episodes: '1-2,3-4', episodeInfo: info, remux: remux! })).resolves.toBeUndefined();
  });

  /** A copy of disc-remux-hd's navigation files with `patch` applied to the bytes of `file` (under BDMV). */
  function patchedHd(file: string, patch: (bytes: Buffer) => void): string {
    const dir = copyWithoutClips(fx(HD));
    const path = join(dir, 'BDMV', file);
    const bytes = readFileSync(path);
    patch(bytes);
    writeFileSync(path, bytes);
    return dir;
  }
  /** Where playlist 00001's sub play item starts: its clip name, then 5 bytes of flags and STC id, IN_time, OUT_time and sync_PlayItem_id. */
  const subItemAt = (bytes: Buffer): number => {
    const at = bytes.indexOf(Buffer.from('00004M2TS'));
    expect(at).toBeGreaterThan(0);
    return at;
  };
  const checkedIn = (dir: string, playlistId: string, episodes: string): Promise<void> => {
    const { tools: _tools, remux, ...rest } = options(dir, episodes, mkdtempSync(join(tmpdir(), 'remux-out-')), { playlistId });
    return checkRemuxRun({ ...rest, remux: remux! });
  };
  const unplaced = (item: number, playlist: string): RemuxUnsupportedError =>
    new RemuxUnsupportedError(`Play item ${item} of playlist ${playlist} has a Dolby Vision enhancement layer the remux can't place.`);

  it("refuses a Dolby Vision enhancement layer it can't place on a play item, rather than writing HDR10", async () => {
    // The sub play item ends one tick before the play item does.
    const short = patchedHd('PLAYLIST/00001.mpls', (b) => b.writeUInt32BE(b.readUInt32BE(subItemAt(b) + 18) - 1, subItemAt(b) + 18));
    await expect(checkedIn(short, '00001', '1-2')).rejects.toThrow(unplaced(0, '00001'));
    // The sub play item names another play item as the one it syncs to.
    const elsewhere = patchedHd('PLAYLIST/00001.mpls', (b) => b.writeUInt16BE(1, subItemAt(b) + 22));
    await expect(checkedIn(elsewhere, '00001', '1-2')).rejects.toThrow(unplaced(0, '00001'));
    // Clip 00001's CLPI lists PID 0x1015 as H.264 (0x1b), not HEVC: PID, StreamCodingInfo length, coding type.
    const avc = patchedHd('CLIPINF/00001.clpi', (b) => {
      const at = b.indexOf(Buffer.from([0x10, 0x15]));
      expect(b[at + 3]).toBe(0x24);
      b[at + 3] = 0x1b;
    });
    await expect(checkedIn(avc, '00000', '1-2')).rejects.toThrow(unplaced(0, '00000'));
    // Unpatched, both playlists pass, and so does a disc with no layer anywhere.
    await expect(checkedIn(copyWithoutClips(fx(HD)), '00001', '1-2')).resolves.toBeUndefined();
    await expect(checkedIn(copyWithoutClips(fx(HD)), '00000', '1-2')).resolves.toBeUndefined();
    await expect(checked('fixtures/disc1', '1-2,3-', { remux: { base: 'Lantern.Road.S01', tail: TAIL, extras: { 2: 'NCOP1' } } })).resolves.toBeUndefined();
  });

  it('refuses MPEG-2 and VC-1 video', async () => {
    await expect(checked('../fixtures/synthetic/disc-mpeg2', '1-')).rejects.toThrow(new RemuxUnsupportedError("Remux doesn't support MPEG-2 video yet."));
    await expect(checked('../fixtures/synthetic/disc-vc1', '1-')).rejects.toThrow(new RemuxUnsupportedError("Remux doesn't support VC-1 video yet."));
  });
});

/** A copy of `disc`'s navigation files (BDMV, its PLAYLIST and CLIPINF), with every clip left out. */
function copyWithoutClips(disc: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'remux-noclips-'));
  for (const sub of ['', 'PLAYLIST', 'CLIPINF', 'STREAM']) mkdirSync(join(dir, 'BDMV', sub), { recursive: true });
  for (const sub of ['', 'PLAYLIST', 'CLIPINF']) {
    for (const entry of readdirSync(join(disc, 'BDMV', sub), { withFileTypes: true })) {
      if (entry.isFile()) writeFileSync(join(dir, 'BDMV', sub, entry.name), readFileSync(join(disc, 'BDMV', sub, entry.name)));
    }
  }
  return dir;
}

describe.skipIf(!haveRemuxTools)('remuxing episodes', () => {
  it('remuxes disc1 into a release folder', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const discDir = fx('fixtures/disc1');
    const paths = await encodeEpisodes(options(discDir, '1-2,3-', out, { remux: { base: 'Lantern.Road.S01', tail: TAIL, extras: { 2: 'NCOP1' } } }), () => {});
    expect(paths.map((p) => relative(out, p))).toEqual([
      join(FOLDER, 'Lantern.Road.S01E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv'),
      join(FOLDER, 'Extras', 'Lantern.Road.S01.NCOP1.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv'),
    ]);

    const playlist = await loadPlaylist(discDir, '00000');
    const probes = new Map<string, ClipProbe>();
    for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
    const plans = planEpisodes(playlist, probes, parseEpisodeSpec('1-2,3-', playlist.chapters.length), [], await readPlaylistPmts(playlist));
    const discKey = (await discKeyOfFolder(discDir)).key;
    for (const [i, path] of paths.entries()) {
      const plan = plans[i]!;
      const mkv = await readMkv(path);
      expect(mkv.tracks.map((t) => t.codecId)).toEqual(['V_MPEG4/ISO/AVC', 'A_FLAC']);
      // No record: the video track has the remux's default name.
      expect(mkv.tracks[0]!.name).toBe('Video');
      let videoBlocks = 0;
      for await (const b of mkv.blocks()) if (b.track === 1) videoBlocks += 1;
      expect(videoBlocks).toBe(plan.frameCount);
      expect(mkv.chapters.map((c) => c.startNs)).toEqual(plan.chapters.map((c) => c.startNs));
      const { tags } = await openMatroska(await nodeRangeReader(path));
      expect(tags).toMatchObject({ SEIKOU_REMUX: '1', SEIKOU_DISC_KEY: discKey });
    }
    expect(readdirSync(join(out, FOLDER), { recursive: true }).filter((n) => String(n).endsWith('.partial'))).toEqual([]);
  }, 600_000);

  it('writes a 24-bit FLAC track whose STREAMINFO gives its length and MD5, which flac -t checks', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const [path] = await encodeEpisodes(options(fx('fixtures/disc-lpcm24'), '1-2', out), () => {});
    const mkv = await readMkv(path!);
    const track = mkv.tracks.find((t) => t.codecId === 'A_FLAC')!;
    const frames: Uint8Array[] = [];
    let samples = 0;
    for await (const b of mkv.blocks()) {
      if (b.track !== track.number) continue;
      frames.push(b.data);
      samples += (flacBlockMs(b.data) * 48_000) / 1000;
    }
    // A native FLAC file: `fLaC`, STREAMINFO (the last metadata block), then the frames.
    const info = track.codecPrivate!.subarray(8);
    expect(((info[12]! >> 1) & 0x07) + 1).toBe(2);
    expect((((info[12]! & 0x01) << 4) | (info[13]! >> 4)) + 1).toBe(24);
    expect((info[13]! & 0x0f) * 2 ** 32 + Buffer.from(info).readUInt32BE(14)).toBe(samples);
    expect(info.subarray(18, 34).some((b) => b !== 0)).toBe(true);
    const file = join(out, 'extracted.flac');
    writeFileSync(file, Buffer.concat([track.codecPrivate!, ...frames]));
    const flac = remuxToolPaths()!.flac;
    execFileSync(flac, ['-t', '--silent', file]);
    // flac -t compares the MD5: a wrong one fails it.
    const wrong = Buffer.concat([track.codecPrivate!, ...frames]);
    wrong[8 + 18] = wrong[8 + 18]! ^ 0xff;
    writeFileSync(file, wrong);
    expect(() => execFileSync(flac, ['-t', '--silent', file], { stdio: 'pipe' })).toThrow(/MD5/);
  }, 600_000);

  it('copies AC-3 and DTS beside FLAC', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const [path] = await encodeEpisodes(options(fx('fixtures/disc3'), '1-', out, { record: await disc3Record() }), () => {});
    const mkv = await readMkv(path!);
    expect(mkv.tracks.map((t) => [t.codecId, t.name, t.language])).toEqual([
      ['V_MPEG4/ISO/AVC', '', 'jpn'],
      ['A_FLAC', 'Original', 'jpn'],
      ['A_AC3', 'English', 'eng'],
      ['A_DTS', 'French', 'fra'],
    ]);
    // Every track starts at the first video frame, and the tracks end together, within one video frame.
    const plan = (await disc3Plans())[0]!;
    const frameMs = (plan.video.fpsDen * 1000) / plan.video.fpsNum;
    // A block's length: one video frame, a FLAC frame's block size, 1536 samples of AC-3, 512 of DTS.
    const lengthMs = [() => frameMs, flacBlockMs, () => 32, () => 512 / 48];
    const first = new Map<number, number>();
    const end = new Map<number, number>();
    for await (const b of mkv.blocks()) {
      if (!first.has(b.track)) first.set(b.track, b.timeMs);
      end.set(b.track, Math.max(end.get(b.track) ?? -Infinity, b.timeMs + lengthMs[b.track - 1]!(b.data)));
    }
    expect([...first.values()]).toEqual([0, 0, 0, 0]);
    const ends = [...end.values()];
    expect(Math.max(...ends) - Math.min(...ends)).toBeLessThanOrEqual(frameMs);
    // The Segment lasts to the end of the last video frame.
    expect(mkv.durationMs).toBeCloseTo(end.get(1)!, 3);
    expect(mkv.durationMs).toBeCloseTo(Number(plan.durationNs) / 1e6, 0);
  }, 600_000);

  it('refuses streams a remux does not copy', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const run = encodeEpisodes(options(disc3WithDtsExpress(), '1-', out), () => {});
    await expect(run).rejects.toBeInstanceOf(RemuxUnsupportedError);
    await expect(run).rejects.toThrow("Remux doesn't copy DTS Express audio yet (stream PID 0x1102).");
    expect(readdirSync(out)).toEqual([]);
  });

  it('aborts a remux whose streams are all copied', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const controller = new AbortController();
    // A clock a second on at every reading, so a progress event follows the first video packets written.
    let clock = 0;
    const now = (): number => (clock += 1000);
    const run = encodeEpisodes(options(fx('fixtures/disc3'), '1-', out, { record: await disc3Record([0x1101, 0x1103]), signal: controller.signal, now }), (e) => {
      if (e.kind === 'progress' && e.framesDone! < e.frames!) controller.abort();
    });
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(controller.signal.aborted).toBe(true);
    expect(readdirSync(out, { recursive: true }).filter((n) => String(n).endsWith('.mkv') || String(n).endsWith('.partial'))).toEqual([]);
  }, 600_000);

  it('removes the folders a failed remux created, and only those', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const tools = { ...remuxToolPaths()!, flac: fx('tests/fake-bin/flac') };
    const extras = { base: 'Lantern.Road.S01', tail: TAIL, extras: { 1: 'NCOP1' } };
    await expect(encodeEpisodes(options(fx('fixtures/disc1'), '1-2', out, { tools, remux: extras }), () => {})).rejects.toBeInstanceOf(ChainError);
    expect(readdirSync(out)).toEqual([]);
    // A release folder that was there before stays, though the failure leaves it empty; its new Extras folder goes.
    mkdirSync(join(out, FOLDER));
    await expect(encodeEpisodes(options(fx('fixtures/disc1'), '1-2', out, { tools, remux: extras }), () => {})).rejects.toBeInstanceOf(ChainError);
    expect(readdirSync(out, { recursive: true })).toEqual([FOLDER]);
  }, 600_000);

  it('fails, and leaves no partial file, when flac ends its output cleanly but dies without reading all its input', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const bin = mkdtempSync(join(tmpdir(), 'remux-bin-'));
    // A whole Ogg FLAC stream, as a flac that dies after its last full page leaves it.
    const ogg = join(bin, 'out.oga');
    writeFileSync(ogg, execFileSync(remuxToolPaths()!.flac, ['--ogg', '--silent', '-o', '-', '-'], { input: wavBytes(2, 48000, 4800) }));
    const fake = join(bin, 'flac');
    writeFileSync(fake, `#!/bin/sh\n# Writes a whole Ogg FLAC stream without reading its input, then fails.\ncat '${ogg}'\nexit 1\n`);
    chmodSync(fake, 0o755);
    const tools = { ...remuxToolPaths()!, flac: fake };
    const run = encodeEpisodes(options(fx('fixtures/disc1'), '1-2', out, { tools }), () => {});
    await expect(run).rejects.toMatchObject({ tool: 'flac', code: 1 });
    expect(readdirSync(out, { recursive: true }).filter((n) => String(n).endsWith('.partial') || String(n).endsWith('.mkv'))).toEqual([]);
  }, 60_000);

  it('keeps an earlier remux when one fails', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const file = join(out, FOLDER, 'Lantern.Road.S01E01.1080p.BluRay.Remux.FLAC2.0.H.264-grp.mkv');
    mkdirSync(join(out, FOLDER));
    writeFileSync(file, 'an earlier remux');
    const tools = { ...remuxToolPaths()!, flac: fx('tests/fake-bin/flac') };
    const run = encodeEpisodes(options(fx('fixtures/disc1'), '1-2', out, { tools }), () => {});
    await expect(run).rejects.toBeInstanceOf(ChainError);
    await expect(run).rejects.toMatchObject({ tool: 'flac', code: 1 });
    expect(readFileSync(file, 'utf8')).toBe('an earlier remux');
    expect(existsSync(`${file}.partial`)).toBe(false);
  }, 600_000);
});

/** Tools a remux with no LPCM never starts. */
const NO_TOOLS = { vspipe: '/nonexistent/vspipe', flac: '/nonexistent/flac' };

/** The units of a block of TrueHD access units, each 1/1200 s: an access unit's first 16 bits are a check nibble and its length in 16-bit words. */
function trueHdBlockMs(data: Uint8Array): number {
  let units = 0;
  for (let at = 0; at + 2 <= data.length; units++) {
    const words = ((data[at]! & 0x0f) << 8) | data[at + 1]!;
    if (words === 0) throw new Error('a TrueHD access unit of length 0');
    at += words * 2;
  }
  return (units * 1000) / 1200;
}

describe('remuxing the HD disc', () => {
  /** Episode info numbering the episodes that start at playlist chapters 1 and 3. */
  const info: EpisodeInfo = { ...INFO, titles: { ...INFO.titles, '3': { ...INFO.titles['1']!, episode: 2 } } };
  const RELEASE = 'Lantern.Road.S01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp';

  /** Checks one remuxed episode of disc-remux-hd: its tracks, the video's Dolby Vision mapping and PQ colour, and its blocks' bounds. */
  async function expectHdEpisode(path: string, plan: EpisodePlan): Promise<void> {
    const mkv = await readMkv(path);
    expect(mkv.tracks.map((t) => t.codecId)).toEqual(['V_MPEGH/ISO/HEVC', 'A_TRUEHD', 'A_DTS', 'A_DTS']);
    const entry = findAll(parseMkv(readFileSync(path)), Id.TrackEntry)[0]!;
    const mapping = find(entry, Id.BlockAdditionMapping);
    expect(uintOf(find(mapping, Id.BlockAddIdType))).toBe(BigInt(DVCC_ID_TYPE));
    expect([...find(mapping, Id.BlockAddIdExtraData).bytes!]).toEqual([
      ...dolbyVisionConfig({ profile: 7, width: 1920, height: 1080, fpsNum: plan.video.fpsNum, fpsDen: plan.video.fpsDen, el: true }),
    ]);
    expect(uintOf(find(find(entry, Id.Colour), Id.TransferCharacteristics))).toBe(16n);

    const frameMs = (plan.video.fpsDen * 1000) / plan.video.fpsNum;
    const dtsFrameMs = 512 / 48;
    // A block's length: one video frame, its TrueHD units, 512 samples of DTS (the DTS-HD core's frame too).
    const lengthMs = [() => frameMs, trueHdBlockMs, () => dtsFrameMs, () => dtsFrameMs];
    const first = new Map<number, number>();
    const end = new Map<number, number>();
    for await (const b of mkv.blocks()) {
      if (!first.has(b.track)) first.set(b.track, b.timeMs);
      end.set(b.track, Math.max(end.get(b.track) ?? -Infinity, b.timeMs + lengthMs[b.track - 1]!(b.data)));
    }
    expect([...first.keys()].sort()).toEqual([1, 2, 3, 4]);
    for (const t of first.values()) expect(t).toBeGreaterThanOrEqual(0);
    // Each of the fixture's clips holds 2.002 s of video (48 frames at 24000/1001) but 2.000 s of audio, so the audio
    // ends up to 2 ms early in every clip the episode plays, beyond one video frame and one audio frame.
    const clipShortfallMs = 2 * plan.segments.length;
    const ends = [...end.values()];
    expect(Math.max(...ends) - Math.min(...ends)).toBeLessThanOrEqual(frameMs + dtsFrameMs + clipShortfallMs);
  }

  async function hdPlans(playlistId: string, spec: string): Promise<EpisodePlan[]> {
    const playlist = await loadPlaylist(fx(HD), playlistId);
    const probes = new Map<string, ClipProbe>();
    for (const item of playlist.items) probes.set(item.clipId, await probeClip(item));
    return planEpisodes(playlist, probes, parseEpisodeSpec(spec, playlist.chapters.length), [], await readPlaylistPmts(playlist));
  }

  it('remuxes the HD disc into a release folder', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    // Chapters 1-2 are clip 00001 and chapters 3-4 clip 00002: two episodes, each starting on its clip's IDR.
    const paths = await encodeEpisodes(options(fx(HD), '1-2,3-4', out, { tools: NO_TOOLS, episodeInfo: info }), () => {});
    expect(paths.map((p) => relative(out, p))).toEqual([
      join(RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
      join(RELEASE, 'Lantern.Road.S01E02.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'),
    ]);
    const plans = await hdPlans('00000', '1-2,3-4');
    for (const [i, path] of paths.entries()) await expectHdEpisode(path, plans[i]!);
  }, 120_000);

  it('remuxes an enhancement layer on a sub-path', async () => {
    const out = mkdtempSync(join(tmpdir(), 'remux-out-'));
    const [path] = await encodeEpisodes(options(fx(HD), '1-2', out, { playlistId: '00001', tools: NO_TOOLS }), () => {});
    expect(relative(out, path!)).toBe(join(RELEASE, 'Lantern.Road.S01E01.1080p.BluRay.Remux.TrueHD5.1.DV.HDR10.HEVC-grp.mkv'));
    await expectHdEpisode(path!, (await hdPlans('00001', '1-2'))[0]!);
    // The layer from the sub-path's clip is merged into the written blocks: a key frame's block holds, behind 4-byte
    // lengths, the base layer's NAL units, then layer units wrapped in type 63 (header 0x7e 0x01), then the RPU (62).
    let key: Uint8Array | undefined;
    for await (const b of (await readMkv(path!)).blocks()) {
      if (b.track === 1 && b.keyframe) {
        key = b.data;
        break;
      }
    }
    const nals: Uint8Array[] = [];
    for (let at = 0; at < key!.length; ) {
      const n = new DataView(key!.buffer, key!.byteOffset + at, 4).getUint32(0);
      nals.push(key!.subarray(at + 4, at + 4 + n));
      at += 4 + n;
    }
    const types = nals.map((nal) => (nal[0]! >> 1) & 0x3f);
    const wrapped = types.indexOf(63);
    expect(wrapped).toBeGreaterThan(0);
    expect([nals[wrapped]![0], nals[wrapped]![1]]).toEqual([0x7e, 0x01]);
    expect(types.indexOf(62)).toBeGreaterThan(wrapped);
  }, 120_000);
});
