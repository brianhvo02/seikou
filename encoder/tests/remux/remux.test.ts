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
import { parseEpisodeSpec, planEpisodes } from '../../src/plan/episodes';
import { RemuxNameError } from '../../src/remux/release';
import { RemuxUnsupportedError } from '../../src/remux/remux';
import type { SubtitleRecord } from '../../src/subs/record';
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
