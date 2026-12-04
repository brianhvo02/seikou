// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The developer's own Video CDs, read where they are: `VCD_DISC_A` and `VCD_DISC_B` each name a folder holding one
 * or more images (a cue sheet with its track files, in the folder or in a folder of their own inside it; every image
 * is tried), or `ssh:<host>:<folder>` for one on another machine (read through `dd`, nothing copied to disk). Without them the tests skip. Nothing a disc names
 * (file names, the album id) is printed: images and tracks go by number.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { createAudioDecoderFactory } from '@seikou/engine/decode/audio-decoder';
import { WasmPictureDecoder, loadVideoWasm, wasmVideoCodecFor, type VideoWasm } from '@seikou/engine/decode/wasm-video';
import { Timeline } from '@seikou/engine/nav/timeline';
import type { PipelineAudioUnit, PipelineSinks, PipelineUnit } from '@seikou/engine/playback/pipeline';
import { VcdPipeline } from '@seikou/engine/playback/vcd-pipeline';
import { vcdPlaylists, vcdTitleId } from '@seikou/vcd/model';
import { openVcd, type VcdDisc, type VcdTrackInfo } from '@seikou/vcd/open-vcd';
import { VcdStreamReader, packClock } from '@seikou/vcd/stream';
import { loadNodeAudioWasm } from '../helpers/audio-wasm';

const exec = promisify(execFile);
/** Runs a command; a failure names no folder or file of the disc. */
const run = ((file: string, args: readonly string[], options: object) =>
  exec(file, args, options).catch((err: unknown) => {
    if ((err as { name?: string }).name === 'AbortError') throw err;
    throw new Error(`${file} failed (code ${String((err as { code?: unknown }).code)})`);
  })) as typeof exec;
/** The numbers each test reports go to the file `VCD_REPORT` names, when set (the runner hides console output). */
const report = (line: string): void => {
  if (process.env.VCD_REPORT) appendFileSync(process.env.VCD_REPORT, `${line}\n`);
};
const TARGETS = (['VCD_DISC_A', 'VCD_DISC_B'] as const).flatMap((name) => (process.env[name] ? [{ name, target: process.env[name]! }] : []));
/** Reads of about 4 MiB, so a disc on another machine costs few round trips. */
const CHUNK_SECTORS = 1800;
const TICKS = 90_000;

const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

interface Files {
  readonly files: ReadonlyMap<string, { real: string; size: number }>;
  read(path: string, offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
}

/** The cue sheets and `.bin` files of a folder and of the folders in it, here or over ssh, by upper-case path. */
async function filesOf(target: string): Promise<Files> {
  const remote = /^ssh:([^:]+):(.+)$/.exec(target);
  const files = new Map<string, { real: string; size: number }>();
  if (remote) {
    const [, host, root] = remote as unknown as [string, string, string];
    const { stdout } = await run('ssh', ['-o', 'BatchMode=yes', host, `cd ${quote(root)} && find . -maxdepth 2 -type f -printf '%s\\t%P\\n'`], { maxBuffer: 16 << 20 });
    for (const line of stdout.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab > 0 && /\.(cue|bin)$/i.test(line)) files.set(line.slice(tab + 1).toUpperCase(), { real: `${root}/${line.slice(tab + 1)}`, size: Number(line.slice(0, tab)) });
    }
    return {
      files,
      read: async (path, offset, length, signal) => {
        const file = files.get(path.toUpperCase());
        if (!file) throw new Error('no such file');
        const command = `dd if=${quote(file.real)} bs=1M iflag=skip_bytes,count_bytes skip=${offset} count=${length} status=none`;
        const { stdout: bytes } = await run('ssh', ['-o', 'BatchMode=yes', host, command], { encoding: 'buffer', maxBuffer: 64 << 20, signal });
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      },
    };
  }
  const add = (dir: string, prefix: string, deeper: boolean): void => {
    for (const name of readdirSync(dir)) {
      const real = join(dir, name);
      const st = statSync(real);
      if (st.isFile() && /\.(cue|bin)$/i.test(name)) files.set(`${prefix}${name}`.toUpperCase(), { real, size: st.size });
      else if (st.isDirectory() && deeper) add(real, `${name}/`, false);
    }
  };
  add(target, '', true);
  return {
    files,
    read: async (path, offset, length) => {
      const file = files.get(path.toUpperCase());
      if (!file) throw new Error('no such file');
      const fd = openSync(file.real, 'r');
      try {
        const out = new Uint8Array(Math.max(0, Math.min(length, file.size - offset)));
        return out.subarray(0, readSync(fd, out, 0, out.length, offset));
      } finally {
        closeSync(fd);
      }
    },
  };
}

interface Opened {
  readonly disc: VcdDisc;
  /** The longest playable track. */
  readonly film: VcdTrackInfo;
}

/** Every image of a target's folder, opened once: each cue sheet with the folder's track files. */
const opened = new Map<string, Promise<Opened[]>>();
function open(target: string): Promise<Opened[]> {
  let discs = opened.get(target);
  if (!discs) {
    discs = (async () => {
      const all = await filesOf(target);
      const cues = [...all.files.keys()].filter((n) => n.endsWith('.CUE')).sort();
      const out: Opened[] = [];
      for (const cue of cues) {
        // the image's own folder as the source's root: its cue sheet and the track files beside it
        const dir = cue.slice(0, cue.lastIndexOf('/') + 1);
        const beside = (n: string): boolean => n.startsWith(dir) && !n.slice(dir.length).includes('/');
        const names = [cue, ...[...all.files.keys()].filter((n) => n.endsWith('.BIN') && beside(n))].map((n) => n.slice(dir.length));
        const source: ByteSource = {
          exists: (p) => names.includes(p.toUpperCase()),
          size: (p) => all.files.get(`${dir}${p.toUpperCase()}`)?.size ?? 0,
          list: (at) => (at === '' ? [...names].sort() : []),
          read: (p, offset, length, signal) => all.read(`${dir}${p}`, offset, length, signal),
        };
        const disc = await openVcd(source);
        const film = [...disc.tracks].filter((t) => t.playable).sort((a, b) => b.durationUs - a.durationUs)[0];
        if (!film) throw new Error('no playable track');
        out.push({ disc, film });
      }
      if (out.length === 0) throw new Error('no cue sheet in the folder');
      return out;
    })();
    opened.set(target, discs);
  }
  return discs;
}

interface Played {
  readonly video: PipelineUnit[];
  readonly audio: PipelineAudioUnit[];
  readonly failed: unknown[];
}

/** Reads track `track` from `fromUs` until `enough` says so (asked after every unit), the track ends, or a read fails. */
async function play(o: Opened, track: VcdTrackInfo, fromUs: number, enough: (p: Played) => boolean): Promise<Played> {
  const id = vcdTitleId(track.number);
  const mpls = vcdPlaylists(o.disc).playlists.get(id)!;
  const played: Played = { video: [], audio: [], failed: [] };
  let finish!: () => void;
  const done = new Promise<void>((resolve) => (finish = resolve));
  let pipeline: VcdPipeline | null = null;
  const check = (): void => {
    if (!enough(played)) return;
    pipeline?.stop();
    finish();
  };
  const sinks: PipelineSinks = {
    video: (u) => (played.video.push(u), check()),
    audio: (u) => (played.audio.push(u), check()),
    pg: () => {},
    itemStarted: () => {},
    isFull: () => false,
    ended: finish,
    failed: (err) => (played.failed.push(err), finish()),
  };
  pipeline = new VcdPipeline({ disc: o.disc, playlistId: id, playlist: mpls, timeline: new Timeline(mpls.playItems, mpls.marks), audioStream: track.audio.length > 0 ? 1 : null, chunkSectors: CHUNK_SECTORS }, sinks);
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

/** Decodes a stretch of video with the player's own decoder and returns its pictures' times. */
async function decodeVideo(codingType: number, units: readonly PipelineUnit[]): Promise<number[]> {
  expect(units.length, 'video units').toBeGreaterThan(0);
  const codec = wasmVideoCodecFor(codingType);
  if (codec === null) throw new Error(`no decoder for coding 0x${codingType.toString(16)}`);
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

/** Whether a sequence header starts in `data` with no picture starting before it. */
function startsGroup(data: Uint8Array): boolean {
  for (let i = 0; i + 3 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 1) continue;
    if (data[i + 3] === 0xb3) return true;
    if (data[i + 3] === 0x00) return false;
  }
  return false;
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

describe.skipIf(TARGETS.length === 0)('local Video CDs', () => {
  for (const { name, target } of TARGETS) {
    it(`${name} opens with nothing to warn about, and every track's length by sectors agrees with its pack clocks`, async () => {
      const discs = await open(target);
      for (const [d, { disc, film }] of discs.entries()) {
        expect(disc.warnings, `image ${d + 1}`).toEqual([]);
        for (const track of disc.tracks) {
          if (!track.playable) continue;
          expect(track.constantRate, `image ${d + 1} track ${track.number}: constant rate`).toBe(true);
          const last = (await disc.read(track.number, track.firstSector + track.sectors - 1, 1))[0]!;
          const clock = packClock(last.data);
          expect(clock, `image ${d + 1} track ${track.number}: the last sector is a pack`).not.toBeNull();
          const byClockUs = ((clock! - track.firstScr) * 1e6) / TICKS;
          const bySectorsUs = ((track.sectors - 1) * 1e6) / 75;
          expect(Math.abs(byClockUs - bySectorsUs), `image ${d + 1} track ${track.number}: clock against sectors, in µs`).toBeLessThan(15_000);
        }
        const v = film.video;
        report(`${name} image ${d + 1}: ${disc.version}, ${disc.tracks.length} tracks (${disc.tracks.filter((t) => t.playable).length} playable), playback control ${disc.playbackControl}, film track ${film.number} ${(film.durationUs / 6e7).toFixed(1)} min ${v?.width}x${v?.height} at ${v?.rate.toFixed(3)}, ${film.audio.length} audio, ${film.entries.length} entries`);
      }
    }, 300_000);

    it(`${name}: the film track plays from its start, its middle and its last minute`, async () => {
      for (const [d, o] of (await open(target)).entries()) {
        const { film } = o;
        const coding = film.video!.codingType;
        const stretches = [
          { what: 'the start', fromUs: 0, forUs: 10e6 },
          { what: 'the middle', fromUs: Math.floor(film.durationUs / 2), forUs: 8e6 },
          { what: 'the last minute', fromUs: film.durationUs - 60e6, forUs: 8e6 },
        ];
        for (const s of stretches) {
          const until = Math.min(s.fromUs + s.forUs, film.durationUs - 2e6);
          const p = await play(o, film, s.fromUs, (x) => (x.video.at(-1)?.ptsUs ?? 0) >= until + 1e6 && (x.audio.at(-1)?.ptsUs ?? 0) >= until);
          expect(p.failed, `image ${d + 1} ${s.what}`).toEqual([]);
          // the first second after a seek is left out: the pictures of the group read first that come before the asked time
          const from = s.fromUs === 0 ? 500_000 : s.fromUs + 1e6;
          const video = (await decodeVideo(coding, p.video)).filter((t) => t >= from && t < until);
          const audio = p.audio.map((u) => u.ptsUs).filter((t) => t >= from && t < until);
          const span = (until - from) / 1e6;
          expect(video.length, `image ${d + 1} ${s.what}: pictures`).toBeGreaterThan(span * 20);
          expect(longestGap(video), `image ${d + 1} ${s.what}: longest gap between pictures`).toBeLessThan(130_000);
          // the sound's stamps are its packets': one holds up to four frames of 26.1 ms, so they lie up to 104.5 ms apart
          expect(longestGap(audio), `image ${d + 1} ${s.what}: longest gap between the sound's stamps`).toBeLessThan(110_000);
          const sound = await decodeAudio(p.audio);
          expect(sound.failed, `image ${d + 1} ${s.what}: audio frames that failed`).toBe(0);
          expect(sound.seconds, `image ${d + 1} ${s.what}: seconds of sound`).toBeGreaterThan(span - 1);
          report(`${name} image ${d + 1} ${s.what}: ${video.length} pictures in ${span.toFixed(1)} s, longest gap ${(longestGap(video) / 1000).toFixed(0)} ms picture, ${(longestGap(audio) / 1000).toFixed(0)} ms sound, ${sound.seconds.toFixed(1)} s decoded`);
        }
      }
    }, 900_000);

    it(`${name}: every entry point starts at a sequence header within 150 sectors`, async () => {
      for (const [d, { disc }] of (await open(target)).entries()) {
        let worst = 0;
        let entries = 0;
        for (const track of disc.tracks) {
          if (!track.playable) continue;
          for (const [e, entry] of track.entries.entries()) {
            const sectors = await disc.read(track.number, entry.sector, 150);
            const packets = new VcdStreamReader().push(sectors, entry.sector).filter((p) => p.kind === 'video');
            // a stamped packet in which a sequence header comes before any picture: where the player starts a read
            const at = packets.findIndex((p) => p.pts !== null && startsGroup(p.data));
            expect(at, `image ${d + 1} track ${track.number} entry ${e + 1}: a sequence header within 150 sectors`).toBeGreaterThanOrEqual(0);
            worst = Math.max(worst, packets[at]!.sector - entry.sector);
            entries++;
          }
        }
        report(`${name} image ${d + 1}: ${entries} entry points, the furthest sequence header ${worst} sectors after its entry`);
      }
    }, 600_000);

    it(`${name}: twenty seeks in the film track each start within a second of the asked time`, async () => {
      for (const [d, o] of (await open(target)).entries()) {
        const random = seeded(20261203);
        let worstBefore = 0;
        for (let n = 0; n < 20; n++) {
          const asked = Math.floor(random() * (o.film.durationUs - 20e6));
          const p = await play(o, o.film, asked, (x) => x.video.length >= 1 && x.audio.length >= 1);
          expect(p.failed, `image ${d + 1} seek ${n + 1}`).toEqual([]);
          const first = Math.min(...p.video.map((u) => u.ptsUs));
          // playback starts at the picture group holding the asked time: never after it, and less than a second before
          expect(first, `image ${d + 1} seek ${n + 1}: the first picture is not after the asked time`).toBeLessThanOrEqual(asked + 45_000);
          expect(asked - first, `image ${d + 1} seek ${n + 1}: the first picture is within a second`).toBeLessThan(1_000_000);
          worstBefore = Math.max(worstBefore, asked - first);
        }
        report(`${name} image ${d + 1}: 20 seeks, the furthest start ${(worstBefore / 1e6).toFixed(2)} s before the asked time`);
      }
    }, 900_000);
  }
});
