// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The developer's three Super Audio CD images, read where they lie on the NAS (`scripts/sacd-nas.ts`: over ssh, inside
 * the server's container, at `nice -n 19`, read-only, nothing copied): `SACD_IMAGE_A` (DST), `SACD_IMAGE_B1` and
 * `SACD_IMAGE_B2`. Runs only with `LOCAL_DISCS=1` and when the NAS answers. For each image: the tables open, every
 * track starts inside its area's sound, 100 frames from each of the start, the middle and the end of every area (300
 * an area) decode through the player's own decoder, and ten seeks over every area start at the frame asked for,
 * checked against the frame found from the sectors' own frame stamps. It reports counts and numbers only: never a path,
 * a title or any text from an image.
 */
import { appendFileSync } from 'node:fs';
import { describe, expect, it, type TestContext } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { CodingType } from '@seikou/bdmv/stream-types';
import { createAudioDecoderFactory } from '@seikou/engine/decode/audio-decoder';
import type { PipelineAudioUnit, PipelineSinks } from '@seikou/engine/playback/pipeline';
import { SacdPipeline, sacdAlbumEndUs, sacdPlaylistAreas } from '@seikou/engine/playback/sacd-pipeline';
import type { SacdArea } from '@seikou/sacd/area';
import { SacdParseError } from '@seikou/sacd/error';
import { SECTOR } from '@seikou/sacd/image';
import { albumTimeToFrame, frameToAlbumTime, openSacd, sacdPlaylists, type SacdDisc } from '@seikou/sacd/model';
import { DSD_FRAME_BYTES, frameTimes, SoundReader } from '@seikou/sacd/sound';
import type { Mpls } from '@seikou/bdmv/mpls-parser';
import { NasReadError, nasSacdImage, type NasSacdImage } from '../../scripts/sacd-nas';
import { loadNodeAudioWasm } from '../helpers/audio-wasm';

/** The numbers each test reports go to stdout and, when set, to the file `SACD_REPORT` names. */
const report = (line: string): void => {
  console.log(line);
  if (process.env.SACD_REPORT) appendFileSync(process.env.SACD_REPORT, `${line}\n`);
};

const IMAGES = ['SACD_IMAGE_A', 'SACD_IMAGE_B1', 'SACD_IMAGE_B2'] as const;
/** The image's name inside the source: a made-up one (the real name never leaves the NAS). */
const IMAGE = 'IMAGE.ISO';
/** Frames decoded at each of an area's start, middle and end. */
const FRAMES_EACH = 100;
/** Seeks checked over each area. */
const SEEKS = 10;
/** Samples per round of the sector search for a frame. */
const SEARCH_SAMPLES = 16;
/** Samples a decoded frame has a channel (1/75 s at 88.2 kHz). */
const SAMPLES_A_FRAME = 1176;

/** The NAS's images, or null when the run is not asked for or the NAS does not answer. */
function reachImages(): NasSacdImage[] | null {
  if (process.env.LOCAL_DISCS !== '1') return null;
  try {
    return IMAGES.map((_, n) => nasSacdImage(n));
  } catch {
    // written past the runner, which keeps no console output from collection when every test skips
    process.stderr.write('NAS not reachable: skipped\n');
    if (process.env.SACD_REPORT) appendFileSync(process.env.SACD_REPORT, 'NAS not reachable: skipped\n');
    return null;
  }
}

/** The most sectors the last read of the search for a frame may take: past this the search stopped narrowing. */
const MAX_FINAL_SECTORS = 256;

/** A failure of this test's own checks: its message holds only numbers and words this file wrote. */
class LocalCheckError extends Error {
  override readonly name = 'LocalCheckError';
}

/**
 * The package's error messages, numbers aside: the only ones passed on as they are. Each is a fixed string or holds
 * only numbers and the package's own words (checked in packages/sacd/src and the pipeline: none holds text from an
 * image).
 */
const SAFE_MESSAGES: readonly RegExp[] = [
  /^A time in an area table is not a time\.$/,
  /^The access list runs outside its table\.$/,
  /^A track text lies outside its table\.$/,
  /^A track text does not end\.$/,
  /^The image's (stereo|multichannel) area table is not a Super Audio CD's\.$/,
  /^The area table declares a length no image has\.$/,
  /^The area table is shorter than it says\.$/,
  /^The area has a frame format \(\d+\) the format does not describe\.$/,
  /^The area's sound range ends before it starts\.$/,
  /^The area's track lists are missing\.$/,
  /^The image has no readable table\.$/,
  /^The image is cut short$/,
  /^The image ends inside sectors \d+ to \d+\.$/,
  /^The master table gives an area a table length no image has\.$/,
  /^The image's master table is not a Super Audio CD's\.$/,
  /^A text in the image does not end\.$/,
  /^The image's master text is not a Super Audio CD's\.$/,
  /^A master text offset lies inside the offset table\.$/,
  /^The image has no audio area\.$/,
  /^A sound sector is \d+ bytes, not \d+\.$/,
  /^A sound sector says (plain DSD|DST) in a (DST|plain DSD) area\.$/,
  /^A sound sector holds no packets\.$/,
  /^A sound sector ends inside its header\.$/,
  /^A sound sector counts frame starts that its packets do not flag\.$/,
  /^A packet runs past the end of its sector\.$/,
  /^A plain DSD frame cannot have \d+ channels\.$/,
  /^The tables pack is cut short\.$/,
  /^The album has no area to play\.$/,
];

/**
 * What of a failure may be shown: the test's own checks and assertions as they are; a `SacdParseError` with its
 * message when that is one of the package's known ones; anything else by its class name alone.
 */
function shown(err: unknown): unknown {
  if (err instanceof LocalCheckError || (err instanceof Error && err.name === 'AssertionError')) return err;
  if (err instanceof SacdParseError) return new Error(`SacdParseError: ${SAFE_MESSAGES.some((m) => m.test(err.message)) ? err.message : '(message withheld)'}`);
  return new Error(err instanceof Error ? err.constructor.name : typeof err);
}

/** Set once a read of the NAS has failed: the tests after it skip rather than wait on the NAS again. */
let lost = false;

/**
 * A test body run so that a lost NAS skips it and every test after it (said once), and any other failure shows only
 * what `shown` lets through.
 */
const guarded =
  (body: () => Promise<void>) =>
  async (ctx: TestContext): Promise<void> => {
    if (lost) return ctx.skip();
    try {
      await body();
    } catch (err) {
      if (err instanceof NasReadError) {
        lost = true;
        report(`${err.message}: the remaining tests skip`);
        return ctx.skip();
      }
      throw shown(err);
    }
  };
const images = reachImages();

interface Counted {
  readonly source: ByteSource;
  /** Bytes read so far. */
  bytes(): number;
  /** Several ranges in one round trip, counted. */
  readMany(ranges: readonly (readonly [number, number])[]): Uint8Array[];
}

/** A source holding one file, the image, whose reads go to the NAS as they are asked for, nothing more. */
function sourceOf(image: NasSacdImage): Counted {
  let bytes = 0;
  const readMany = (ranges: readonly (readonly [number, number])[]): Uint8Array[] => {
    const out = image.read(ranges);
    for (const b of out) bytes += b.length;
    return out;
  };
  const source: ByteSource = {
    exists: (p) => p.toUpperCase() === IMAGE,
    size: (p) => {
      if (p.toUpperCase() !== IMAGE) throw new Error('no such file');
      return image.size;
    },
    list: (dir) => (dir === '' ? [IMAGE] : []),
    read: async (p, offset, length, signal) => {
      signal?.throwIfAborted();
      if (p.toUpperCase() !== IMAGE) throw new Error('no such file');
      return readMany([[offset, Math.max(0, Math.min(length, image.size - offset))]])[0]!;
    },
  };
  return { source, bytes: () => bytes, readMany };
}

/** Each playlist of the album with the areas it plays, as the player gives them streams (1-based). */
function areasOf(disc: SacdDisc): { id: string; playlist: Mpls; area: SacdArea; stream: number }[] {
  const out: { id: string; playlist: Mpls; area: SacdArea; stream: number }[] = [];
  for (const [id, playlist] of sacdPlaylists(disc).playlists) {
    sacdPlaylistAreas(disc, playlist).forEach((area, i) => out.push({ id, playlist, area, stream: i + 1 }));
  }
  return out;
}

/** Reads an area from album time `fromUs` through the player's pipeline until `count` frames have come, or it ends. */
async function readFrames(disc: SacdDisc, source: ByteSource, playlist: Mpls, stream: number, fromUs: number, count: number, chunkSectors: number): Promise<PipelineAudioUnit[]> {
  const units: PipelineAudioUnit[] = [];
  let pipeline: SacdPipeline | null = null;
  let failure: unknown = null;
  await new Promise<void>((resolve) => {
    const sinks: PipelineSinks = {
      video: () => {
        throw new Error('an album has no picture');
      },
      audio: (u) => {
        units.push(u);
        if (units.length >= count) {
          pipeline?.stop();
          resolve();
        }
      },
      itemStarted: () => {},
      isFull: () => false,
      ended: resolve,
      failed: (err) => {
        failure = err;
        resolve();
      },
    };
    pipeline = new SacdPipeline({ disc, source, playlist, audioStream: stream, chunkSectors }, sinks);
    pipeline.start(fromUs);
  });
  if (failure) throw failure;
  return units;
}

/**
 * Frame `frame` of an area as the sectors themselves give it, found without the player's locating code: a search over
 * sectors by the frame stamps their headers carry (a few sectors a round, one round trip each), then the frame put
 * together from the sector it starts in.
 */
function referenceFrame(counted: Counted, area: SacdArea, frame: number): Uint8Array {
  const dst = area.frameFormat === 0;
  const first = (b: Uint8Array): number | null => frameTimes(b, dst)[0] ?? null;
  let lo = area.soundStart;
  let hi = area.soundEnd;
  // a DST frame can span over a dozen sectors, and a sector inside one carries no stamp: where a round finds none
  // that narrows the search, the next samples four times as densely
  let samples = SEARCH_SAMPLES;
  while (hi - lo > samples) {
    const at = Array.from({ length: samples + 1 }, (_, i) => lo + Math.round(((hi - lo) * i) / samples));
    const sectors = counted.readMany(at.map((s) => [s * SECTOR, SECTOR] as const));
    const times = sectors.map(first);
    let newLo = lo;
    let newHi = hi;
    times.forEach((t, i) => {
      if (t !== null && t <= frame) newLo = at[i]!;
    });
    for (let i = 0; i < at.length; i++) {
      if (at[i]! > newLo && times[i] !== null && times[i]! > frame) {
        newHi = at[i]!;
        break;
      }
    }
    if (newLo === lo && newHi === hi) {
      if (samples > SEARCH_SAMPLES) break;
      samples = SEARCH_SAMPLES * 4;
      continue;
    }
    samples = SEARCH_SAMPLES;
    lo = newLo;
    hi = newHi;
  }
  if (hi - lo > MAX_FINAL_SECTORS) throw new LocalCheckError(`the search for frame ${frame} stopped narrowing at ${hi - lo} sectors`);
  const span = Math.ceil(DSD_FRAME_BYTES(area.channels) / SECTOR) + 4;
  const last = Math.min(area.soundEnd, hi + span);
  const [run] = counted.readMany([[lo * SECTOR, (last - lo + 1) * SECTOR]]);
  let start = -1;
  for (let s = 0; s <= hi - lo && start < 0; s++) if (frameTimes(run!.subarray(s * SECTOR, (s + 1) * SECTOR), dst).includes(frame)) start = s;
  if (start < 0) throw new LocalCheckError(`frame ${frame} starts in no sector found`);
  const reader = new SoundReader(dst, area.channels);
  const frames = [];
  for (let at = start * SECTOR; at + SECTOR <= run!.length; at += SECTOR) frames.push(...reader.push(run!.subarray(at, at + SECTOR)));
  // a DST frame is whole once the next one starts, or at the area's end
  if (last === area.soundEnd) frames.push(...reader.flush());
  const found = frames.find((f) => f.frame === frame) ?? null;
  if (!found) throw new LocalCheckError(`frame ${frame} is not whole in the sectors read`);
  return found.data;
}

const decoders = createAudioDecoderFactory(loadNodeAudioWasm);

describe.skipIf(images === null)('local Super Audio CD images, on the NAS', () => {
  describe.each(IMAGES.map((name, n) => ({ name, n })))('$name', ({ name, n }) => {
    // made when a test runs: the describe's body is collected even when it is skipped
    let source: Counted | null = null;
    const counted = (): Counted => (source ??= sourceOf(images![n]!));
    let disc: SacdDisc | null = null;
    const opened = async (): Promise<SacdDisc> => (disc ??= await openSacd(counted().source, IMAGE));

    it('opens its tables', guarded(async () => {
      const d = await opened();
      expect(d.areas.length).toBeGreaterThan(0);
      // image A is the DST one: the names cannot drift onto other images
      if (name === 'SACD_IMAGE_A') expect(d.areas.some((a) => a.frameFormat === 0), 'image A has a DST area').toBe(true);
      for (const a of d.areas) {
        report(`${name}: ${a.kind} area, ${a.channels} channels, frame format ${a.frameFormat}, ${a.tracks.length} tracks, ${a.frames} frames, sound sectors ${a.soundEnd - a.soundStart + 1}, access list ${a.accessList ? a.accessList.length : 'none'}`);
      }
      report(`${name}: ${d.areas.length} areas, aligned ${d.aligned}, ${sacdPlaylists(d).playlists.size} playlists, ${d.warnings.length} warnings; ${counted().bytes()} bytes read so far`);
    }), 120_000);

    it('starts every track inside its area\'s sound', guarded(async () => {
      const d = await opened();
      for (const a of d.areas) {
        const outside = a.tracks.filter((t) => t.startSector < a.soundStart || t.startSector > a.soundEnd).length;
        report(`${name}: ${a.kind}: ${a.tracks.length - outside} of ${a.tracks.length} track starts inside the sound`);
        expect(outside).toBe(0);
      }
    }), 120_000);

    it('decodes frames from the start, the middle and the end of every area', guarded(async () => {
      const d = await opened();
      const before = counted().bytes();
      for (const { playlist, area, stream } of areasOf(d)) {
        const endUs = sacdAlbumEndUs(area);
        const frameUs = 1e6 / 75;
        const places = [0, endUs / 2, Math.max(0, endUs - (FRAMES_EACH + 1) * frameUs)];
        let decoded = 0;
        let failed = 0;
        let wrongLength = 0;
        let coded = 0;
        let notCoded = 0;
        for (const fromUs of places) {
          const units = await readFrames(d, counted().source, playlist, stream, fromUs, FRAMES_EACH, 96);
          expect(units.length).toBe(FRAMES_EACH);
          const decoder = await decoders(units[0]!.codingType, { streamChannels: area.channels });
          for (const u of units) {
            if (u.codingType === CodingType.SACD_DST) {
              if ((u.data[0]! & 0x80) !== 0) coded++;
              else notCoded++;
            }
            const r = decoder.decode({ data: u.data, ptsUs: u.ptsUs });
            failed += r.failedFrames;
            for (const c of r.chunks) {
              decoded++;
              if (c.frames !== SAMPLES_A_FRAME || c.channels.length !== area.channels) wrongLength++;
            }
          }
          decoder.close();
        }
        report(`${name}: ${area.kind}: ${decoded} of ${places.length * FRAMES_EACH} frames decoded, ${failed} failed, ${wrongLength} not ${SAMPLES_A_FRAME} samples a channel` + (area.frameFormat === 0 ? `; DST frames coded ${coded}, not coded ${notCoded}` : ''));
        expect(failed).toBe(0);
        expect(wrongLength).toBe(0);
        expect(decoded).toBe(places.length * FRAMES_EACH);
      }
      report(`${name}: ${counted().bytes() - before} bytes read to decode`);
    }), 1_200_000);

    it('starts a seek at the frame of the time asked for', guarded(async () => {
      const d = await opened();
      const before = counted().bytes();
      for (const { playlist, area, stream } of areasOf(d)) {
        const endUs = sacdAlbumEndUs(area);
        let passed = 0;
        for (let k = 0; k < SEEKS; k++) {
          const atUs = Math.round(((k + 0.5) * endUs) / SEEKS);
          const frame = albumTimeToFrame(area, atUs);
          const [unit] = await readFrames(d, counted().source, playlist, stream, atUs, 1, 24);
          const same = unit !== undefined && Math.abs(unit.ptsUs - frameToAlbumTime(area, frame)) < 1 && Buffer.from(unit.data).equals(Buffer.from(referenceFrame(counted(), area, frame)));
          if (same) passed++;
        }
        report(`${name}: ${area.kind}: ${passed} of ${SEEKS} seeks start at the frame asked for`);
        expect(passed).toBe(SEEKS);
      }
      report(`${name}: ${counted().bytes() - before} bytes read for the seeks; ${counted().bytes()} in all`);
    }), 1_200_000);
  });
});
