// SPDX-License-Identifier: LGPL-3.0-or-later
// A Super Audio CD area table (stereo or multichannel) and the opening of an image's tables. Original code,
// written from the measurements in FORMAT.md.
import { SacdParseError } from './error';
import { SECTOR, readSectors, type SacdRead } from './image';
import { MAX_TABLE_SECTORS, parseMaster, type AreaRef, type SacdMaster } from './master';
import { KNOWN_CHARSET, albumTitle } from './text';

/**
 * One track of an area.
 */
export interface SacdTrack {
  /** The frame the track starts at, in 1/75 seconds from the area's start. */
  readonly startFrame: number;
  /** The track's own length in frames: not the distance to the next track, since a pause can lie between. */
  readonly frames: number;
  /** The image sector holding the track's first frame. */
  readonly startSector: number;
  /** The track's title, null when it has none or its character set is not one the format has established. */
  readonly title: string | null;
}

/**
 * An area table.
 */
export interface SacdArea {
  /** Stereo or multichannel. */
  readonly kind: 'stereo' | 'multichannel';
  /** The frame format: 0 DST, 2 plain DSD; 3 is a code seen on no image. */
  readonly frameFormat: 0 | 2 | 3;
  /** The number of channels. */
  readonly channels: number;
  /** The sampling rate code (4 is 2.8224 MHz). */
  readonly sampleRateCode: number;
  /** The area's playing time in frames (75 to a second). */
  readonly frames: number;
  /** The first sound sector. */
  readonly soundStart: number;
  /** The last sound sector. */
  readonly soundEnd: number;
  /** The tracks, in order. */
  readonly tracks: readonly SacdTrack[];
  /**
   * The access list of a DST area: entry i is the sector holding the first byte of frame `i * 60`. Null when the
   * area has none (plain DSD).
   */
  readonly accessList: Uint32Array | null;
}

/** The frames between two entries of an access list (measured). */
export const ACCESS_INTERVAL = 60;

const SIGNATURES = { stereo: 'TWOCHTOC', multichannel: 'MULCHTOC' } as const;

/** The offset of the second track list's durations in `SACDTRL1` and `SACDTRL2`: 8 + 4 × 255. */
const SECOND_LIST = 1028;

const ascii = (b: Uint8Array, at: number, n: number): string => String.fromCharCode(...b.subarray(at, at + n));

function u32(b: Uint8Array, at: number): number {
  return b[at] * 0x1000000 + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3];
}

/** A three-byte time (minutes, seconds, frames) as a count of frames. */
function timeFrames(b: Uint8Array, at: number): number {
  if (b[at + 1] > 59 || b[at + 2] > 74) throw new SacdParseError('A time in an area table is not a time.');
  return (b[at] * 60 + b[at + 1]) * 75 + b[at + 2];
}

/**
 * The access list the area table points at (bytes 132-133, in sectors from the table's start): the entries' sector
 * numbers (bytes 2 to 4 of each five-byte entry). Null when the area names none, the list is not a 60-frame one, or
 * it runs outside its table (a seek then finds its sector without it).
 */
function readAccessList(bytes: Uint8Array): Uint32Array | null {
  const sector = (bytes[132] << 8) | bytes[133];
  if (sector === 0) return null;
  const at = sector * SECTOR;
  if (at + 16 > bytes.length || ascii(bytes, at, 8) !== 'SACD_ACC') return null;
  if (bytes[at + 10] !== ACCESS_INTERVAL) return null;
  const count = (bytes[at + 8] << 8) | bytes[at + 9];
  if (at + 16 + count * 5 > bytes.length) return null;
  const list = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const e = at + 16 + 5 * i;
    list[i] = (bytes[e + 2] << 16) | (bytes[e + 3] << 8) | bytes[e + 4];
  }
  return list;
}

/**
 * The item of type 1 of the track text at `at` (counted from `base`): its title. Null when it has none, or when the
 * text runs outside its table or does not end there: one damaged text costs only that track's title.
 */
function trackTitle(bytes: Uint8Array, base: number, at: number, charset: number): string | null {
  const start = base + at;
  if (start + 4 > bytes.length) return null;
  const items = bytes[start];
  let p = start + 4;
  for (let i = 0; i < items; i++) {
    if (p >= bytes.length) return null;
    const type = bytes[p];
    let stop = p + 1;
    while (stop < bytes.length && bytes[stop] !== 0) stop++;
    if (stop >= bytes.length) return null;
    if (type === 1) {
      let out = '';
      for (let k = p + 1; k < stop; k++) {
        if (bytes[k] >= 0x80) return null;
        out += String.fromCharCode(bytes[k]);
      }
      return charset === KNOWN_CHARSET ? out : null;
    }
    p = start + Math.ceil((stop + 1 - start) / 4) * 4;
  }
  return null;
}

/**
 * Parses an area table (all its sectors): the sound format, the sound range, and each track's start sector (first
 * track list), start time and own length (second track list) and title (type 1 of its text, read only in the
 * character set code the format has established, and only when the area has its text index; otherwise every title
 * is null and the tracks are still returned; a track text that runs outside the table gives that track no title).
 * The access list (DST areas) is read when the table names one; a list that runs outside the table is no list.
 * @throws {SacdParseError} for a wrong signature or kind, a table shorter than its declared length, an unknown frame
 * format, a table longer than 255 sectors, a sound range that ends before it starts, a track list without its
 * signature, a time that is not a time, or track starts out of order or at or past the area's end.
 * @internal
 */
export function parseArea(bytes: Uint8Array, kind: 'stereo' | 'multichannel'): SacdArea {
  if (bytes.length < 160 || ascii(bytes, 0, 8) !== SIGNATURES[kind]) {
    throw new SacdParseError(`The image's ${kind} area table is not a Super Audio CD's.`);
  }
  const sectors = (bytes[10] << 8) | bytes[11];
  if (sectors > MAX_TABLE_SECTORS) throw new SacdParseError('The area table declares a length no image has.');
  if (sectors < 3 || bytes.length < sectors * SECTOR) throw new SacdParseError('The area table is shorter than it says.');
  const frameFormat = bytes[21];
  if (frameFormat !== 0 && frameFormat !== 2 && frameFormat !== 3) throw new SacdParseError(`The area has a frame format (${frameFormat}) the format does not describe.`);
  const soundStart = u32(bytes, 72);
  const soundEnd = u32(bytes, 76);
  if (soundEnd < soundStart) throw new SacdParseError('The area\'s sound range ends before it starts.');
  const count = bytes[69];
  if (ascii(bytes, SECTOR, 8) !== 'SACDTRL1' || ascii(bytes, 2 * SECTOR, 8) !== 'SACDTRL2') {
    throw new SacdParseError('The area\'s track lists are missing.');
  }
  const charset = bytes[90];
  const ttxtSector = (bytes[128] << 8) | bytes[129];
  const ttxt = ttxtSector * SECTOR;
  const hasTexts = ttxtSector !== 0 && ttxt + SECTOR <= sectors * SECTOR && ascii(bytes, ttxt, 8) === 'SACDTTxt';
  const tracks: SacdTrack[] = [];
  for (let i = 0; i < count; i++) {
    const offset = hasTexts ? (bytes[ttxt + 8 + 2 * i] << 8) | bytes[ttxt + 9 + 2 * i] : 0;
    tracks.push({
      startFrame: timeFrames(bytes, 2 * SECTOR + 8 + 4 * i),
      frames: timeFrames(bytes, 2 * SECTOR + SECOND_LIST + 4 * i),
      startSector: u32(bytes, SECTOR + 8 + 4 * i),
      title: offset < 8 + 2 * count ? null : trackTitle(bytes, ttxt, offset, charset),
    });
  }
  const frames = timeFrames(bytes, 64);
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i].startFrame >= frames) throw new SacdParseError('A track starts past the end of its area.');
    if (i > 0 && tracks[i].startFrame <= tracks[i - 1].startFrame) throw new SacdParseError('The area\'s tracks do not start in order.');
  }
  return {
    kind,
    frameFormat,
    channels: bytes[32],
    sampleRateCode: bytes[20],
    frames,
    soundStart,
    soundEnd,
    tracks,
    accessList: readAccessList(bytes),
  };
}

/** Where the master table and the master text lie, then their copies. */
const MASTER_SECTORS = [510, 520, 530];
const TEXT_SECTORS = [511, 521, 531];

/**
 * What an image's tables hold.
 * @internal
 */
export interface SacdTables {
  /** The master table. */
  readonly master: SacdMaster;
  /** The stereo area, or null when there is none. */
  readonly stereo: SacdArea | null;
  /** The multichannel area, or null when there is none. */
  readonly multichannel: SacdArea | null;
  /** The album's title, null when the image has none or its text cannot be read. */
  readonly albumTitle: string | null;
}

async function firstGood<T>(read: SacdRead, size: number, sectors: readonly number[], count: number, use: (bytes: Uint8Array) => T): Promise<T> {
  let failure: unknown = new SacdParseError('The image has no readable table.');
  for (const sector of sectors) {
    if ((sector + count) * SECTOR > size) continue;
    try {
      return use(await readSectors(read, sector, count));
    } catch (e) {
      if (!(e instanceof SacdParseError)) throw e;
      failure = e;
    }
  }
  throw failure;
}

async function openArea(read: SacdRead, size: number, ref: AreaRef | null, kind: 'stereo' | 'multichannel'): Promise<SacdArea | null> {
  if (ref === null) return null;
  if ((ref.table + ref.sectors) * SECTOR > size) throw new SacdParseError('The image is cut short', 'cut-short');
  const places = ref.copy !== 0 ? [ref.table, ref.copy] : [ref.table];
  return firstGood(read, size, places, ref.sectors, (bytes) => parseArea(bytes, kind));
}

/**
 * Opens an image's tables: the master table from sector 510 (or its copy at 520, then 530, when the signature is
 * wrong), then each area's table (or its copy), and the album's title from the master text (or its copies).
 * @throws {SacdParseError} when no master table is readable, an area table and its copy both fail, or an area table
 * lies past `size` ('The image is cut short').
 * @internal
 */
export async function openTables(read: SacdRead, size: number): Promise<SacdTables> {
  const master = await firstGood(read, size, MASTER_SECTORS, 1, parseMaster);
  const stereo = await openArea(read, size, master.stereo, 'stereo');
  const multichannel = await openArea(read, size, master.multichannel, 'multichannel');
  let title: string | null = null;
  try {
    title = await firstGood(read, size, TEXT_SECTORS, 1, (bytes) => albumTitle(bytes, master.charset));
  } catch (e) {
    if (!(e instanceof SacdParseError)) throw e;
  }
  return { master, stereo, multichannel, albumTitle: title };
}
