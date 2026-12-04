// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The developer's own HD DVDs, read where they are: `HDDVD_DISC_A` and `HDDVD_DISC_B` each name a disc folder, or
 * `ssh:<host>:<folder>` for one on another machine (read through `dd`, nothing copied to disk). Without them the
 * tests skip. Nothing a disc names (titles, chapters, tracks, file names) is printed: clips and tracks go by number.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { analyzeAvc } from '@seikou/bdmv/codecs/h264';
import { CodingType } from '@seikou/bdmv/stream-types';
import { createAudioDecoderFactory } from '@seikou/engine/decode/audio-decoder';
import { WasmPictureDecoder, loadVideoWasm, wasmVideoCodecFor, type VideoWasm } from '@seikou/engine/decode/wasm-video';
import { Timeline } from '@seikou/engine/nav/timeline';
import { HdDvdPipeline } from '@seikou/engine/playback/hddvd-pipeline';
import type { PipelineAudioUnit, PipelineSinks, PipelineUnit } from '@seikou/engine/playback/pipeline';
import { EVO_PACK } from '@seikou/hddvd/evo';
import { hddvdPlaylists } from '@seikou/hddvd/model';
import { openHdDvd, type HdDvd } from '@seikou/hddvd/open-hddvd';
import { decodeSubpicture } from '@seikou/hddvd/subpicture';
import { unitAtTime } from '@seikou/hddvd/tmap';
import { loadNodeAudioWasm } from '../helpers/audio-wasm';

const exec = promisify(execFile);
/** Runs a command; a failure names no folder or file of the disc. */
const run = ((file: string, args: readonly string[], options: object) =>
  exec(file, args, options).catch((err: unknown) => {
    if ((err as { name?: string }).name === 'AbortError') throw err;
    throw new Error(`${file} failed (code ${String((err as { code?: unknown }).code)})`);
  })) as typeof exec;
/** The numbers each test reports go to the file `HDDVD_REPORT` names, when set (the runner hides console output). */
const report = (line: string): void => {
  if (process.env.HDDVD_REPORT) appendFileSync(process.env.HDDVD_REPORT, `${line}\n`);
};
const DISCS = (['HDDVD_DISC_A', 'HDDVD_DISC_B'] as const).flatMap((name) => (process.env[name] ? [{ name, target: process.env[name]! }] : []));
/** Reads of 4 MiB, so a disc on another machine costs few round trips. */
const CHUNK_PACKS = 2048;

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** The disc's `HVDVD_TS` and `ADV_OBJ` files as a ByteSource, from a folder here or over ssh. */
async function sourceOf(target: string): Promise<ByteSource> {
  const remote = /^ssh:([^:]+):(.+)$/.exec(target);
  const files = new Map<string, { real: string; size: number }>();
  if (remote) {
    const [, host, root] = remote as unknown as [string, string, string];
    const { stdout } = await run('ssh', ['-o', 'BatchMode=yes', host, `cd ${quote(root)} && find . -maxdepth 2 -type f -printf '%s\\t%P\\n'`], { maxBuffer: 16 << 20 });
    for (const line of stdout.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab > 0) files.set(line.slice(tab + 1).toUpperCase(), { real: `${root}/${line.slice(tab + 1)}`, size: Number(line.slice(0, tab)) });
    }
    const read = async (path: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> => {
      const file = files.get(path);
      if (!file) throw new Error(`no ${path}`);
      const command = `dd if=${quote(file.real)} bs=1M iflag=skip_bytes,count_bytes skip=${offset} count=${length} status=none`;
      const { stdout: bytes } = await run('ssh', ['-o', 'BatchMode=yes', host, command], { encoding: 'buffer', maxBuffer: 64 << 20, signal });
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    };
    return { exists: (p) => files.has(p), size: (p) => files.get(p)?.size ?? 0, list: (d) => listOf(files, d), read };
  }
  for (const dir of readdirSync(target)) {
    if (!/^(HVDVD_TS|ADV_OBJ)$/i.test(dir)) continue;
    for (const name of readdirSync(join(target, dir))) {
      const real = join(target, dir, name);
      const st = statSync(real);
      if (st.isFile()) files.set(`${dir}/${name}`.toUpperCase(), { real, size: st.size });
    }
  }
  return {
    exists: (p) => files.has(p),
    size: (p) => files.get(p)?.size ?? 0,
    list: (d) => listOf(files, d),
    read: async (path, offset, length) => {
      const file = files.get(path);
      if (!file) throw new Error(`no ${path}`);
      const fd = openSync(file.real, 'r');
      try {
        const out = new Uint8Array(length);
        return out.subarray(0, readSync(fd, out, 0, length, offset));
      } finally {
        closeSync(fd);
      }
    },
  };
}

function listOf(files: ReadonlyMap<string, unknown>, dir: string): string[] {
  return [...files.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)).sort();
}

interface Opened {
  readonly source: ByteSource;
  readonly disc: HdDvd;
  /** The longest title every clip of which is on the disc. */
  readonly main: { readonly id: string; readonly durationUs: number };
}

const opened = new Map<string, Promise<Opened>>();
function open(target: string): Promise<Opened> {
  let disc = opened.get(target);
  if (!disc) {
    disc = (async () => {
      const source = await sourceOf(target);
      const hd = await openHdDvd(source);
      const main = hddvdPlaylists(hd).summaries.find((s) => s.playable);
      if (!main) throw new Error('no playable title');
      return { source, disc: hd, main };
    })();
    opened.set(target, disc);
  }
  return disc;
}

interface Played {
  readonly video: PipelineUnit[];
  readonly audio: PipelineAudioUnit[];
  readonly pg: PipelineUnit[];
  readonly items: number[];
  readonly failed: unknown[];
}

/**
 * Reads title `id` from `fromUs` until `enough` says so (asked after every unit), the title ends, or a read fails.
 * `audio` is the audio stream (1 on), `pg` a subtitle sub-stream id.
 */
async function play(o: Opened, id: string, fromUs: number, enough: (p: Played) => boolean, opts: { audio?: number | null; pg?: number; video?: boolean } = {}): Promise<Played> {
  const mpls = hddvdPlaylists(o.disc).playlists.get(id)!;
  const played: Played = { video: [], audio: [], pg: [], items: [], failed: [] };
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  let pipeline: HdDvdPipeline | null = null;
  const check = (): void => {
    if (!enough(played)) return;
    pipeline?.stop();
    finish();
  };
  const sinks: PipelineSinks = {
    video: (u) => (played.video.push(u), check()),
    audio: (u) => (played.audio.push(u), check()),
    pg: (u) => (played.pg.push(u), check()),
    itemStarted: (i) => void played.items.push(i),
    isFull: () => false,
    ended: finish,
    failed: (err) => (played.failed.push(err), finish()),
  };
  pipeline = new HdDvdPipeline(
    { disc: o.disc, playlistId: id, playlist: mpls, timeline: new Timeline(mpls.playItems, mpls.marks), source: o.source, audioStream: opts.audio === undefined ? 1 : opts.audio, readVideo: opts.video ?? true, chunkPacks: CHUNK_PACKS },
    sinks,
  );
  if (opts.pg !== undefined) pipeline.setPgStream(opts.pg);
  pipeline.start(fromUs);
  await done;
  return played;
}

let videoWasm: Promise<VideoWasm> | null = null;
const audioDecoders = createAudioDecoderFactory(loadNodeAudioWasm);

/** Decodes the audio units; returns the seconds of sound and the frames that failed. */
async function decodeAudio(units: readonly PipelineAudioUnit[]): Promise<{ seconds: number; failed: number }> {
  if (units.length === 0) return { seconds: 0, failed: 0 };
  const decoder = await audioDecoders(units[0]!.codingType, { lossless: false, outputChannels: 2 });
  let seconds = 0;
  let failed = 0;
  for (const u of units) {
    const r = decoder.decode({ data: u.data, ptsUs: u.ptsUs });
    failed += r.failedFrames;
    for (const c of r.chunks) seconds += c.frames / c.sampleRate;
  }
  decoder.close();
  return { seconds, failed };
}

/**
 * Checks a stretch of video and returns its pictures' times. VC-1 and MPEG-2 are decoded by the player's own decoder:
 * a disc may stamp one time on a whole group of pictures, which then arrives as one unit, so the pictures are the
 * decoder's. H.264, which only a browser decodes, must start at a unit with parameter sets; its units are its pictures.
 */
async function checkVideo(codingType: number, units: readonly PipelineUnit[]): Promise<number[]> {
  expect(units.length, 'video units').toBeGreaterThan(0);
  const codec = wasmVideoCodecFor(codingType);
  if (codec === null) {
    expect(codingType).toBe(CodingType.AVC);
    const first = analyzeAvc(units[0]!.data);
    expect(first.sps, 'the first unit carries a sequence parameter set').not.toBeNull();
    for (const u of units) expect(u.data[4]! & 0x1f, 'each unit starts at an access unit delimiter').toBe(9);
    return units.map((u) => u.ptsUs);
  }
  videoWasm ??= loadVideoWasm(readFileSync(fileURLToPath(new URL('../../packages/engine/wasm/video/video.wasm', import.meta.url))));
  const decoder = new WasmPictureDecoder(await videoWasm, codec);
  const pictures: number[] = [];
  for (const u of units) {
    decoder.push(u.data, u.ptsUs);
    for (const picture of decoder.drain()) pictures.push(picture.ptsUs);
  }
  decoder.close();
  return pictures;
}

/** The longest gap between neighbouring presentation times, in microseconds. */
function longestGap(of: readonly number[]): number {
  const times = [...of].sort((a, b) => a - b);
  let gap = 0;
  for (let i = 1; i < times.length; i++) gap = Math.max(gap, times[i]! - times[i - 1]!);
  return gap;
}

/** A small repeatable generator, so the same seeks are tried every run. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe.skipIf(DISCS.length === 0)('local HD DVDs', () => {
  for (const { name, target } of DISCS) {
    it(`${name} opens, and every clip's time map gives its stream file's length`, async () => {
      const { disc, source, main } = await open(target);
      expect(disc.warnings).toEqual([]);
      expect(disc.playlist.titles.length).toBeGreaterThan(0);
      const maps = new Set(disc.playlist.titles.flatMap((t) => t.clips.map((c) => c.map)));
      expect(disc.clips.size).toBeGreaterThanOrEqual(maps.size);
      for (const clip of disc.clips.values()) expect(source.size(clip.evo), `clip ${[...disc.clips.keys()].indexOf(clip.id) + 1}`).toBe(clip.timeMap.packs * EVO_PACK);
      const { summaries } = hddvdPlaylists(disc);
      report(`${name}: ${summaries.length} titles (${summaries.filter((s) => s.playable).length} playable), ${disc.clips.size} clips, main title ${(main.durationUs / 6e7).toFixed(1)} min`);
    }, 120_000);

    it(`${name}: the main title plays from its start, from the middle of each clip and across each join`, async () => {
      const o = await open(target);
      const mpls = hddvdPlaylists(o.disc).playlists.get(o.main.id)!;
      const timeline = new Timeline(mpls.playItems, mpls.marks);
      const coding = mpls.playItems[0]!.stn.video[0]!.codingType;
      const starts: number[] = [];
      let at = 0;
      for (const item of mpls.playItems) {
        starts.push(at);
        at += ((item.outTime - item.inTime) / 45_000) * 1e6;
      }
      const stretches: { what: string; fromUs: number; forUs: number; join?: number }[] = [{ what: 'the start', fromUs: 0, forUs: 10e6 }];
      starts.forEach((start, i) => {
        const length = (i + 1 < starts.length ? starts[i + 1]! : timeline.durationUs) - start;
        if (length > 30e6) stretches.push({ what: `the middle of clip ${i + 1}`, fromUs: start + length / 2, forUs: 6e6 });
        if (i > 0 && start > 4e6) stretches.push({ what: `the join into clip ${i + 1}`, fromUs: start - 3e6, forUs: 6e6, join: i });
      });
      for (const s of stretches) {
        const until = Math.min(s.fromUs + s.forUs, timeline.durationUs - 1e6);
        const p = await play(o, o.main.id, s.fromUs, (x) => (x.video.at(-1)?.ptsUs ?? 0) >= until + 1e6 && (x.audio.at(-1)?.ptsUs ?? 0) >= until);
        expect(p.failed, s.what).toEqual([]);
        // the first second after a seek is left out: the pictures of the unit read first that come before the asked time
        const from = s.fromUs === 0 ? 0 : s.fromUs + 1e6;
        const video = (await checkVideo(coding, p.video)).filter((t) => t >= from && t < until);
        const audio = p.audio.map((u) => u.ptsUs).filter((t) => t >= from && t < until);
        const span = (until - from) / 1e6;
        // a picture at least every 1/20 s on average, none missing for longer than three film frames
        expect(video.length, `${s.what}: pictures`).toBeGreaterThan(span * 20);
        expect(longestGap(video), `${s.what}: longest gap between pictures`).toBeLessThan(130_000);
        expect(longestGap(audio), `${s.what}: longest gap in the sound`).toBeLessThan(100_000);
        if (s.join !== undefined) expect(p.items, s.what).toContain(s.join);
        const sound = await decodeAudio(p.audio);
        expect(sound.failed, `${s.what}: audio frames that failed`).toBe(0);
        expect(sound.seconds, `${s.what}: seconds of sound`).toBeGreaterThan(span - 1);
      }
      report(`${name}: main title ${mpls.playItems.length} clips, video coding 0x${coding.toString(16)}, ${stretches.length} stretches played`);
    }, 900_000);

    it(`${name}: every audio track of the main title decodes, and its subtitle tracks' captions decode`, async () => {
      const o = await open(target);
      const mpls = hddvdPlaylists(o.disc).playlists.get(o.main.id)!;
      const stn = mpls.playItems[0]!.stn;
      for (const [i, entry] of stn.audio.entries()) {
        if (entry.codingType === 0) {
          report(`${name}: audio ${i + 1} is of a coding the player doesn't decode`);
          continue;
        }
        const p = await play(o, o.main.id, 60e6, (x) => (x.audio.at(-1)?.ptsUs ?? 0) >= 66e6, { audio: i + 1, video: false });
        expect(p.failed).toEqual([]);
        const sound = await decodeAudio(p.audio);
        report(`${name}: audio ${i + 1} coding 0x${entry.codingType.toString(16)} ${entry.lang}: ${sound.seconds.toFixed(1)} s decoded, ${sound.failed} failed`);
        expect(sound.failed, `audio ${i + 1}`).toBe(0);
        expect(sound.seconds, `audio ${i + 1}`).toBeGreaterThan(4);
      }
      for (const [i, entry] of stn.pg.entries()) {
        if (entry.codingType === 0) continue;
        // from a third of the way in, for up to three minutes or four captions
        const fromUs = Math.floor(o.main.durationUs / 3);
        const p = await play(o, o.main.id, fromUs, (x) => x.pg.length >= 4 || (x.audio.at(-1)?.ptsUs ?? 0) >= fromUs + 180e6, { pg: entry.pid, video: false });
        expect(p.failed).toEqual([]);
        const decoded = p.pg.map((u) => decodeSubpicture(u.data));
        report(`${name}: subtitles ${i + 1} ${entry.lang}: ${p.pg.length} captions in the stretch read, ${decoded.filter((d) => d !== null).length} decoded`);
        expect(decoded.every((d) => d !== null), `subtitles ${i + 1}: every caption decodes`).toBe(true);
        for (const d of decoded) {
          if (!d) continue;
          expect(d.width).toBeGreaterThan(0);
          expect(d.height).toBeGreaterThan(0);
        }
      }
    }, 900_000);

    it(`${name}: twenty seeks each start reading at the unit holding the asked time`, async () => {
      const o = await open(target);
      const mpls = hddvdPlaylists(o.disc).playlists.get(o.main.id)!;
      const timeline = new Timeline(mpls.playItems, mpls.marks);
      const random = seeded(20261203);
      let worst = 0;
      for (let n = 0; n < 20; n++) {
        const asked = Math.floor(random() * (timeline.durationUs - 20e6));
        const p = await play(o, o.main.id, asked, (x) => x.video.length >= 1 && x.audio.length >= 1, { video: true });
        expect(p.failed, `seek ${n + 1}`).toEqual([]);
        // where the asked time falls: its clip, and that clip's unit
        const position = timeline.locate(asked);
        const clip = o.disc.clips.get(position.item.clipId)!;
        const unit = clip.timeMap.units[unitAtTime(clip.timeMap, (position.clipTime45 / 45_000) * 1e6)]!;
        const first = Math.min(...p.video.map((u) => u.ptsUs));
        // the first video delivered is that unit's: stamped within three film frames of the unit's start (a unit may open
        // with pictures shown before its first stamped one), so never more than the unit's length before the asked time
        const unitStart = asked - ((position.clipTime45 / 45_000) * 1e6 - unit.startUs);
        expect(first - unitStart, `seek ${n + 1}: first video after its unit's start`).toBeGreaterThanOrEqual(-23); // two ticks of 90 kHz: the map's fields and the stamps round apart
        expect(first - unitStart, `seek ${n + 1}: first video after its unit's start`).toBeLessThan(130_000);
        expect(asked - unitStart, `seek ${n + 1}: the unit holds the asked time`).toBeLessThan(unit.durationUs + 1);
        worst = Math.max(worst, asked - first);
      }
      report(`${name}: 20 seeks, the furthest start ${(worst / 1e6).toFixed(2)} s before the asked time`);
    }, 900_000);
  }
});
