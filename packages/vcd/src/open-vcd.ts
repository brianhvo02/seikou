// SPDX-License-Identifier: LGPL-3.0-or-later
// Opens a Video CD or Super Video CD: an image through its cue sheet, or a copied disc folder. Original code,
// written from the measured discs (FORMAT.md).
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { openCdImage, type CdImage, type CdSector } from './cd-image';
import { detectVcd } from './detect';
import { parseEntries, type VcdEntry } from './entries';
import { VcdParseError } from './error';
import { parseInfo, type VcdInfo } from './info';
import { openIso9660 } from './iso9660';
import { VcdStreamReader, packClock } from './stream';
import { parseVcdTable, type VcdTable } from './table';

/**
 * A track's picture.
 * @internal
 */
export interface VcdVideo {
  /** 0x01 MPEG-1 (a Video CD), 0x02 MPEG-2 (a Super Video CD). */
  readonly codingType: number;
  readonly width: number;
  readonly height: number;
  /** Frames a second. */
  readonly rate: number;
  readonly interlaced: boolean;
}

/**
 * One of a track's audio streams.
 * @internal
 */
export interface VcdAudio {
  /** 0xC0 or 0xC1. */
  readonly streamId: number;
  /** 0x03: MPEG-1 audio. */
  readonly codingType: number;
  readonly channels: number;
  readonly sampleRate: number;
}

/**
 * A place playback can start at in a track.
 * @internal
 */
export interface VcdTrackEntry {
  /** The sector of the track. */
  readonly sector: number;
  /** Its time from the track's start, in microseconds. */
  readonly timeUs: number;
}

/**
 * One stream track of a disc.
 * @internal
 */
export interface VcdTrackInfo {
  /** The track's number on the disc: 2 for the first stream track (`AVSEQ01`). */
  readonly number: number;
  /** False when its file is missing or holds no pack. */
  readonly playable: boolean;
  /** The file it is read from. */
  readonly path: string;
  /** The sector of the track (as `VcdDisc.read` counts them) that holds its first pack. */
  readonly firstSector: number;
  /** Sectors from the first pack to the last, both counted. */
  readonly sectors: number;
  readonly durationUs: number;
  /** True when the pack clocks run at 75 sectors a second, so a time is a sector number. */
  readonly constantRate: boolean;
  /** The first pack's clock, in 90 kHz ticks. */
  readonly firstScr: number;
  /** The first presentation time in the track (the video's, else the audio's), in 90 kHz ticks; null when none was found. */
  readonly firstPts: number | null;
  /** Null when no sequence header was found in the track's first sectors. */
  readonly video: VcdVideo | null;
  readonly audio: readonly VcdAudio[];
  /** In order; the first is always the track's start. */
  readonly entries: readonly VcdTrackEntry[];
}

/**
 * An open disc.
 * @internal
 */
export interface VcdDisc {
  readonly kind: 'vcd' | 'svcd';
  /** The format's name, with its version when the info table gives one this package knows. */
  readonly version: string;
  /** The disc has menus of its own (playback control), which this package does not run. */
  readonly playbackControl: boolean;
  /** Null for a copied folder without its info table. */
  readonly info: VcdInfo | null;
  readonly tracks: readonly VcdTrackInfo[];
  /** Problems that did not stop the open. */
  readonly warnings: readonly string[];
  /** Null for a copied folder. */
  readonly image: CdImage | null;
  /** The data of `count` sectors of track number `track` from its sector `sector`; fewer at its end. Throws `RangeError` for a track the disc has not. */
  read(track: number, sector: number, count: number, signal?: AbortSignal): Promise<CdSector[]>;
}

/** Empty sectors between a track's index 1 and its first pack on every disc measured. */
const LEAD_SECTORS = 30;
/** How far a track's first pack is looked for. */
const FIRST_PACK_SEARCH = 2048;
const CHUNK = 64;
/** Sectors read from the first pack to learn the track's streams. */
const PROBE_SECTORS = 192;
/** Sectors read back from a track's end at a time, looking for its last pack. */
const TAIL_SECTORS = 384;
const TAIL_CHUNKS = 8;
const TICKS = 90_000;
const WRAP = 2 ** 33;
/** Frames a second by the sequence header's code (ISO/IEC 11172-2). */
const FRAME_RATES = [0, 24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60];
const L2_KBIT = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384];
const AUDIO_RATES = [44_100, 48_000, 32_000];

type Read = (sector: number, count: number, signal?: AbortSignal) => Promise<CdSector[]>;

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The picture a sequence header in `data` describes; `mpeg2` when the packs are MPEG-2. */
function videoOf(data: Uint8Array, mpeg2: boolean): VcdVideo | null {
  for (let at = 0; at + 12 <= data.length; at++) {
    if (data[at] !== 0 || data[at + 1] !== 0 || data[at + 2] !== 1 || data[at + 3] !== 0xb3) continue;
    const width = (data[at + 4]! << 4) | (data[at + 5]! >> 4);
    const height = ((data[at + 5]! & 0x0f) << 8) | data[at + 6]!;
    const rate = FRAME_RATES[data[at + 7]! & 0x0f];
    if (width === 0 || height === 0 || !rate) continue;
    let interlaced = false;
    if (mpeg2) {
      // the sequence extension after the header says whether every picture is a whole frame
      for (let e = at + 12; e + 6 <= Math.min(data.length, at + 200); e++) {
        if (data[e] === 0 && data[e + 1] === 0 && data[e + 2] === 1 && data[e + 3] === 0xb5 && data[e + 4]! >> 4 === 1) {
          interlaced = (data[e + 5]! & 0x08) === 0;
          break;
        }
      }
    }
    return { codingType: mpeg2 ? 0x02 : 0x01, width, height, rate, interlaced };
  }
  return null;
}

/** The size and shape of the MPEG-1 Layer II frame whose header is at `at`; null when there is none. */
function audioHeader(data: Uint8Array, at: number): { size: number; sampleRate: number; channels: number } | null {
  if (at + 4 > data.length || data[at] !== 0xff || (data[at + 1]! & 0xfe) !== 0xfc) return null;
  const kbit = L2_KBIT[data[at + 2]! >> 4];
  const sampleRate = AUDIO_RATES[(data[at + 2]! >> 2) & 3];
  if (!kbit || !sampleRate) return null;
  return { size: Math.floor((144_000 * kbit) / sampleRate) + ((data[at + 2]! >> 1) & 1), sampleRate, channels: data[at + 3]! >> 6 === 3 ? 1 : 2 };
}

/** The first audio frame in `data` that another frame's header follows (a sync word alone turns up in audio data). */
function audioOf(data: Uint8Array): { sampleRate: number; channels: number } | null {
  for (let at = 0; at + 4 <= data.length; at++) {
    const header = audioHeader(data, at);
    if (header && audioHeader(data, at + header.size)?.sampleRate === header.sampleRate) return header;
  }
  return null;
}

/** What `scanTrack` learns of a track, less its entries. */
type Scanned = Omit<VcdTrackInfo, 'number' | 'path' | 'entries'>;

const UNPLAYABLE: Scanned = { playable: false, firstSector: 0, sectors: 0, durationUs: 0, constantRate: true, firstScr: 0, firstPts: null, video: null, audio: [] };

/** Reads a track's shape: its first and last pack, its length, and the streams in its first sectors. */
async function scanTrack(read: Read, from: number, total: number): Promise<Scanned> {
  let firstSector = -1;
  let head: CdSector[] = [];
  for (let at = from; at < Math.min(total, from + FIRST_PACK_SEARCH) && firstSector < 0; at += CHUNK) {
    const sectors = await read(at, CHUNK);
    if (sectors.length === 0) break;
    const found = sectors.findIndex((s) => s.form === 2 && packClock(s.data) !== null);
    if (found >= 0) {
      firstSector = at + found;
      head = sectors.slice(found);
    }
  }
  if (firstSector < 0) return UNPLAYABLE;
  if (head.length < PROBE_SECTORS) head = [...head, ...(await read(firstSector + head.length, PROBE_SECTORS - head.length))];
  const firstScr = packClock(head[0]!.data)!;

  let lastSector = firstSector;
  let lastScr = firstScr;
  for (let chunk = 0, end = total; chunk < TAIL_CHUNKS && end > firstSector + 1; chunk++) {
    const start = Math.max(firstSector + 1, end - TAIL_SECTORS);
    const sectors = await read(start, end - start);
    let found = -1;
    for (let i = sectors.length - 1; i >= 0 && found < 0; i--) if (sectors[i]!.form === 2 && packClock(sectors[i]!.data) !== null) found = i;
    if (found >= 0) {
      lastSector = start + found;
      lastScr = packClock(sectors[found]!.data)!;
      break;
    }
    end = start;
  }
  // No pack near the end (a copy that never finished leaves a long empty stretch): the packs end somewhere before
  // it, and halving finds where, taking the track's packs to be in one run from its first.
  if (lastSector === firstSector && total - firstSector > TAIL_SECTORS * TAIL_CHUNKS) {
    const packIn = (sectors: readonly CdSector[]): number => {
      for (let i = sectors.length - 1; i >= 0; i--) if (sectors[i]!.form === 2 && packClock(sectors[i]!.data) !== null) return i;
      return -1;
    };
    let low = firstSector;
    let high = total - TAIL_SECTORS * TAIL_CHUNKS;
    while (high - low > CHUNK) {
      const middle = low + Math.floor((high - low) / 2);
      if (packIn(await read(middle, CHUNK)) >= 0) low = middle;
      else high = middle;
    }
    const sectors = await read(low, 2 * CHUNK);
    const found = packIn(sectors);
    if (found >= 0) {
      lastSector = low + found;
      lastScr = packClock(sectors[found]!.data)!;
    }
  }

  const sectors = lastSector - firstSector + 1;
  const clockUs = (((lastScr - firstScr + WRAP) % WRAP) * 1e6) / TICKS;
  const byRateUs = ((sectors - 1) * 1e6) / 75;
  // a second of slack on a long track, less on a short one, where a second would hide a track that is not
  const constantRate = Math.abs(clockUs - byRateUs) < Math.min(1e6, 1e5 + byRateUs / 50);
  const durationUs = constantRate ? Math.round((sectors * 1e6) / 75) : Math.round(clockUs + clockUs / Math.max(1, sectors - 1));

  const packets = new VcdStreamReader().push(head, firstSector);
  const mpeg2 = (head[0]!.data[4]! & 0xc0) === 0x40;
  const videoPackets = packets.filter((p) => p.kind === 'video');
  const video = videoOf(concat(videoPackets.slice(0, 8).map((p) => p.data)), mpeg2);
  const audio: VcdAudio[] = [];
  for (const streamId of [...new Set(packets.filter((p) => p.kind === 'audio').map((p) => p.streamId))].sort((a, b) => a - b)) {
    const shape = audioOf(concat(packets.filter((p) => p.streamId === streamId).slice(0, 3).map((p) => p.data)));
    audio.push({ streamId, codingType: 0x03, channels: shape?.channels ?? 2, sampleRate: shape?.sampleRate ?? 44_100 });
  }
  const firstPts = videoPackets.find((p) => p.pts !== null)?.pts ?? packets.find((p) => p.pts !== null)?.pts ?? null;
  return { playable: true, firstSector, sectors, durationUs, constantRate, firstScr, firstPts, video, audio };
}

/** A track's entries from the table's: placed, timed, the ones outside the track dropped, the track's start always first. */
async function entriesOf(read: Read, track: Scanned, places: readonly number[]): Promise<VcdTrackEntry[]> {
  const out: VcdTrackEntry[] = [{ sector: track.firstSector, timeUs: 0 }];
  if (!track.playable) return out;
  const last = track.firstSector + track.sectors - 1;
  for (const sector of places) {
    if (sector <= out[out.length - 1]!.sector || sector > last) continue;
    let timeUs = Math.round(((sector - track.firstSector) * 1e6) / 75);
    if (!track.constantRate) {
      // the pack at the entry, or the next after it, says when it is
      const scr = (await read(sector, 8)).map((s) => (s.form === 2 ? packClock(s.data) : null)).find((c) => c !== null);
      if (scr === undefined || scr === null) continue;
      timeUs = Math.round((((scr - track.firstScr + WRAP) % WRAP) * 1e6) / TICKS);
    }
    if (timeUs > out[out.length - 1]!.timeUs) out.push({ sector, timeUs });
  }
  return out;
}

const SVCD_CHAPTERS = 'This Super Video CD\'s chapters are not read yet: each track plays from its start.';

/** Whether `table` can be `image`'s: the same stream tracks, each read from the image's file and lying inside it. */
function tableFits(table: VcdTable, image: CdImage): boolean {
  const streams = image.tracks.slice(1).filter((t) => t.mode.startsWith('MODE2'));
  if (table.tracks.length !== streams.length) return false;
  return table.tracks.every((t, i) => {
    const own = streams[i]!;
    if (t.number !== own.number || t.path.toUpperCase() !== own.path.toUpperCase()) return false;
    return own.missing ? !t.playable : t.firstSector + t.sectors <= own.sectors;
  });
}

async function openImage(source: ByteSource, cuePath: string, tableBytes?: Uint8Array): Promise<VcdDisc> {
  const image = await openCdImage(source, cuePath);
  const known = tableBytes && parseVcdTable(tableBytes);
  if (known && tableFits(known, image)) {
    const numbers = new Set(known.tracks.map((t) => t.number));
    return {
      ...known,
      image,
      async read(track, sector, count, signal) {
        if (!numbers.has(track)) throw new RangeError(`the disc has no track ${track}`);
        return image.readData(track, sector, count, signal);
      },
    };
  }
  const iso = await openIso9660(image);
  const kind = iso.find('VCD/INFO.VCD') ? 'vcd' : iso.find('SVCD/INFO.SVD') ? 'svcd' : null;
  if (!kind) throw new VcdParseError('The disc image is not a Video CD or Super Video CD: it has no info table.');
  const info = parseInfo(await iso.read(kind === 'vcd' ? 'VCD/INFO.VCD' : 'SVCD/INFO.SVD'));
  const warnings: string[] = [];
  let table: VcdEntry[] = [];
  if (kind === 'svcd') warnings.push(SVCD_CHAPTERS);
  else if (iso.find('VCD/ENTRIES.VCD')) {
    try {
      table = parseEntries(await iso.read('VCD/ENTRIES.VCD'));
    } catch (err) {
      if (!(err instanceof VcdParseError)) throw err;
      warnings.push(`The disc's chapters could not be read: ${err.message}`);
    }
  }
  const psd = iso.find('VCD/PSD.VCD') ?? iso.find('SVCD/PSD.SVD');
  const tracks: VcdTrackInfo[] = [];
  for (const t of image.tracks.slice(1)) {
    if (!t.mode.startsWith('MODE2')) continue;
    const read: Read = (sector, count, signal) => image.readData(t.number, sector, count, signal);
    if (t.missing) {
      warnings.push(`Track ${t.number} can't be played: its file is not beside the cue sheet.`);
      tracks.push({ ...UNPLAYABLE, number: t.number, path: t.path, entries: [{ sector: 0, timeUs: 0 }] });
      continue;
    }
    const scanned = await scanTrack(read, t.index1, t.sectors);
    if (!scanned.playable) warnings.push(`Track ${t.number} can't be played: no video or sound was found in it.`);
    const own = table.filter((e) => e.track === t.number);
    // An entry is placed by its disc address where that lies in this track, else by its distance from the track's
    // first entry, which is the track's index 1 on every disc measured (a track before this one may be missing).
    const places = own.map((e) => {
      const at = image.discSector(e.lba);
      return at?.track === t.number ? at.sector : t.index1 + e.lba - own[0]!.lba;
    });
    tracks.push({ ...scanned, number: t.number, path: t.path, entries: await entriesOf(read, scanned, places) });
  }
  if (tracks.length === 0) throw new VcdParseError('The disc image has no video track.');
  return {
    kind,
    version: info.version,
    playbackControl: psd !== null && psd.size > 0,
    info,
    tracks,
    warnings,
    image,
    async read(track, sector, count, signal) {
      if (!tracks.some((t) => t.number === track)) throw new RangeError(`the disc has no track ${track}`);
      return image.readData(track, sector, count, signal);
    },
  };
}

/** How a copied stream file holds its sectors: where they start, each one's size, and where its data lies. */
interface FileLayout {
  readonly offset: number;
  readonly size: number;
  readonly subheader: number;
  readonly data: number;
}

/** A copied stream file's layout from its first bytes; null when it is none this package reads. */
function fileLayout(head: Uint8Array): FileLayout | null {
  const text = (at: number): string => String.fromCharCode(...head.subarray(at, at + 4));
  // a RIFF "CDXA" file: a 44-byte header, then raw sectors
  if (head.length >= 44 && text(0) === 'RIFF' && text(8) === 'CDXA') return { offset: 44, size: 2352, subheader: 16, data: 24 };
  // raw sectors with nothing before them
  if (head.length >= 12 && head[0] === 0 && head[11] === 0 && head.subarray(1, 11).every((b) => b === 0xff)) return { offset: 0, size: 2352, subheader: 16, data: 24 };
  // the packs alone
  if (head.length >= 4 && head[0] === 0 && head[1] === 0 && head[2] === 1 && head[3] === 0xba) return { offset: 0, size: 2324, subheader: -1, data: 0 };
  return null;
}

async function openFolder(source: ByteSource, folder: 'MPEGAV' | 'MPEG2'): Promise<VcdDisc> {
  const kind = folder === 'MPEGAV' ? 'vcd' : 'svcd';
  const pattern = folder === 'MPEGAV' ? /^AVSEQ(\d+)\.DAT$/i : /^AVSEQ(\d+)\.MPG$/i;
  const warnings: string[] = [];
  const readTable = async <T>(path: string, parse: (bytes: Uint8Array) => T): Promise<T | null> => {
    if (!source.exists(path) || source.size(path) > 1024 * 1024) return null;
    try {
      return parse(await source.read(path, 0, source.size(path)));
    } catch (err) {
      if (!(err instanceof VcdParseError)) throw err;
      return null;
    }
  };
  const info = await readTable(kind === 'vcd' ? 'VCD/INFO.VCD' : 'SVCD/INFO.SVD', parseInfo);
  const table = kind === 'vcd' ? ((await readTable('VCD/ENTRIES.VCD', parseEntries)) ?? []) : [];
  if (kind === 'svcd') warnings.push(SVCD_CHAPTERS);

  const files = source
    .list(folder)
    .map((name) => ({ name, number: Number(pattern.exec(name)?.[1] ?? NaN) + 1 }))
    .filter((f) => Number.isInteger(f.number) && f.number >= 2 && f.number <= 99)
    .sort((a, b) => a.number - b.number);
  const readers = new Map<number, Read>();
  const tracks: VcdTrackInfo[] = [];
  for (const file of files) {
    if (readers.has(file.number)) continue;
    const path = `${folder}/${file.name}`;
    const layout = fileLayout(await source.read(path, 0, 44));
    const total = layout ? Math.floor((source.size(path) - layout.offset) / layout.size) : 0;
    const read: Read = async (sector, count, signal) => {
      if (!layout || !Number.isInteger(sector) || sector < 0) return [];
      const n = Math.min(count, total - sector);
      if (n <= 0) return [];
      const bytes = await source.read(path, layout.offset + sector * layout.size, n * layout.size, signal);
      const out: CdSector[] = [];
      for (let at = 0; at + layout.size <= bytes.length; at += layout.size) {
        const submode = layout.subheader < 0 ? 0x20 : bytes[at + layout.subheader + 2]!;
        const form = (submode & 0x20) !== 0 ? 2 : 1;
        out.push({ form, submode, data: bytes.subarray(at + layout.data, at + layout.data + (form === 2 ? 2324 : 2048)) });
      }
      return out;
    };
    readers.set(file.number, read);
    const scanned = layout ? await scanTrack(read, 0, total) : UNPLAYABLE;
    if (!scanned.playable) warnings.push(`Track ${file.number} can't be played: no video or sound was found in its file.`);
    // a copied file starts at the track's first pack, 30 sectors after the track's first entry
    const own = table.filter((e) => e.track === file.number);
    const places = own.map((e) => e.lba - own[0]!.lba - LEAD_SECTORS);
    tracks.push({ ...scanned, number: file.number, path, entries: await entriesOf(read, scanned, places) });
  }
  if (tracks.length === 0) throw new VcdParseError('The folder has no Video CD stream files.');
  return {
    kind,
    version: info?.version ?? (kind === 'vcd' ? 'Video CD' : 'Super Video CD'),
    playbackControl: source.exists('VCD/PSD.VCD') || source.exists('SVCD/PSD.SVD'),
    info,
    tracks,
    warnings,
    image: null,
    async read(track, sector, count, signal) {
      const read = readers.get(track);
      if (!read) throw new RangeError(`the disc has no track ${track}`);
      return read(sector, count, signal);
    },
  };
}

/**
 * Opens the Video CD or Super Video CD a source holds: the image its cue sheet describes, or a copied disc folder
 * (`MPEGAV/AVSEQnn.DAT`, `MPEG2/AVSEQnn.MPG`). Each stream track is read at its start and its end for its length,
 * its picture and its sound; a track whose file is missing or holds no stream is listed as unplayable, with a
 * warning. Throws `VcdParseError` for a source that holds no Video CD (an image of another kind of disc among
 * them) and `VcdMissingFileError` when the image's first track is not beside its cue sheet.
 *
 * `table` is the image's track table (`vcdTable`, from somebody who has opened it): when it fits the image the cue
 * sheet describes, the disc is opened from the two and nothing of the image is read; when it does not, it is passed
 * over. A copied folder has no use for one.
 * @internal
 */
export async function openVcd(source: ByteSource, table?: Uint8Array): Promise<VcdDisc> {
  const layout = detectVcd(source);
  if (!layout) throw new VcdParseError('No Video CD was found: neither a cue sheet nor an MPEGAV or MPEG2 folder.');
  return 'cue' in layout ? openImage(source, layout.cue, table) : openFolder(source, layout.folder);
}
