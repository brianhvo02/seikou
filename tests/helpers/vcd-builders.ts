// SPDX-License-Identifier: LGPL-3.0-or-later
// Builders for Video CD images in tests and the synthetic disc: raw 2352-byte sectors, cue sheets and whole images
// held in memory, laid out as packages/vcd/FORMAT.md measures them.
import type { ByteSource } from '@seikou/bdmv/byte-source';

/** A number below 100 as binary coded decimal. */
export function bcd(n: number): number {
  return (Math.floor(n / 10) << 4) | (n % 10);
}

/** What one sector holds: its data (padded with zeros to the form's size) and its subheader. */
export interface SectorSpec {
  readonly data: Uint8Array;
  /** 1 (2048 bytes of data, the default) or 2 (2324). */
  readonly form?: 1 | 2;
  /** The subheader's submode byte; by default `0x08` (data) for form 1 and `0x62` (video, real time) for form 2. */
  readonly submode?: number;
  readonly coding?: number;
}

/** One raw mode 2 sector at disc address `lba`: sync, header (the address as a time, 150 on), the subheader twice, the data. */
export function rawSector(lba: number, spec: SectorSpec): Uint8Array {
  const form = spec.form ?? 1;
  const out = new Uint8Array(2352);
  out.fill(0xff, 1, 11);
  const t = lba + 150;
  out.set([bcd(Math.floor(t / 4500)), bcd(Math.floor(t / 75) % 60), bcd(t % 75), 2], 12);
  const submode = spec.submode ?? (form === 2 ? 0x62 : 0x08);
  if (((submode & 0x20) !== 0) !== (form === 2)) throw new Error('the submode\'s form bit does not match the form');
  const sub = [form === 2 ? 1 : 0, form === 2 ? 1 : 0, submode, spec.coding ?? 0];
  out.set(sub, 16);
  out.set(sub, 20);
  if (spec.data.length > (form === 2 ? 2324 : 2048)) throw new Error(`${spec.data.length} bytes do not fit a form ${form} sector`);
  out.set(spec.data, 24);
  return out;
}

/** A time `MM:SS:FF` for a sector count. */
export function msf(sectors: number): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(Math.floor(sectors / 4500))}:${two(Math.floor(sectors / 75) % 60)}:${two(sectors % 75)}`;
}

/** One track of a cue sheet being written. */
export interface CueTrackSpec {
  /** Written before the track when it differs from the previous track's (or for the first). */
  readonly file: string;
  readonly mode?: string;
  readonly index0?: number;
  readonly index1: number;
  /** A `PREGAP` line: sectors not in the file. */
  readonly pregap?: number;
  /** `INDEX 02` and later, as the measured discs carry for chapters. */
  readonly more?: readonly number[];
}

/** A cue sheet's text. */
export function buildCue(tracks: readonly CueTrackSpec[], options: { readonly newline?: string; readonly catalog?: boolean } = {}): string {
  const lines: string[] = options.catalog ? ['CATALOG 0000000000000'] : [];
  let file: string | null = null;
  tracks.forEach((t, i) => {
    if (t.file !== file) lines.push(`FILE "${t.file}" BINARY`);
    file = t.file;
    lines.push(`  TRACK ${String(i + 1).padStart(2, '0')} ${t.mode ?? 'MODE2/2352'}`);
    if (t.pregap !== undefined) lines.push(`    PREGAP ${msf(t.pregap)}`);
    if (t.index0 !== undefined) lines.push(`    INDEX 00 ${msf(t.index0)}`);
    lines.push(`    INDEX 01 ${msf(t.index1)}`);
    (t.more ?? []).forEach((at, n) => lines.push(`    INDEX ${String(n + 2).padStart(2, '0')} ${msf(at)}`));
  });
  return `${lines.join(options.newline ?? '\n')}${options.newline ?? '\n'}`;
}

/** One track of an image being built: its sectors after the pregap. */
export interface TrackSpec {
  /** Empty sectors at the file's start, before index 1 (150 on every track after the first of a measured disc). */
  readonly pregap?: number;
  readonly sectors: readonly SectorSpec[];
}

/**
 * An image as the measured discs are: `<name>.cue` and one `<name> (Track n).bin` per track, the tracks following
 * one another on the disc. Returns the files by path and each track's disc address of index 1.
 */
export function buildImage(tracks: readonly TrackSpec[], name = 'Disc'): { files: Map<string, Uint8Array>; cuePath: string; startLba: number[] } {
  const files = new Map<string, Uint8Array>();
  const cue: CueTrackSpec[] = [];
  const startLba: number[] = [];
  let lba = 0;
  tracks.forEach((track, i) => {
    const pregap = track.pregap ?? 0;
    const bytes = new Uint8Array((pregap + track.sectors.length) * 2352);
    for (let s = 0; s < pregap; s++) bytes.set(rawSector(lba + s, { data: new Uint8Array(0), form: 2, submode: 0x20 }), s * 2352);
    track.sectors.forEach((spec, s) => bytes.set(rawSector(lba + pregap + s, spec), (pregap + s) * 2352));
    const file = `${name} (Track ${i + 1}).bin`;
    files.set(file, bytes);
    cue.push(pregap > 0 ? { file, index0: 0, index1: pregap } : { file, index1: 0 });
    startLba.push(lba + pregap);
    lba += pregap + track.sectors.length;
  });
  const cuePath = `${name}.cue`;
  files.set(cuePath, new TextEncoder().encode(buildCue(cue)));
  return { files, cuePath, startLba };
}

/** A `ByteSource` over files in memory, paths without case as the engine's sources are, counting its reads. */
export function memorySource(files: ReadonlyMap<string, Uint8Array>): ByteSource & { reads: number } {
  const upper = new Map([...files].map(([path, bytes]) => [path.toUpperCase(), bytes]));
  const get = (path: string): Uint8Array => {
    const bytes = upper.get(path.toUpperCase());
    if (!bytes) throw new Error(`no file ${path}`);
    return bytes;
  };
  const source = {
    reads: 0,
    exists: (path: string) => upper.has(path.toUpperCase()),
    size: (path: string) => get(path).length,
    list: (dir: string) => {
      const prefix = dir === '' ? '' : `${dir.toUpperCase().replace(/\/$/, '')}/`;
      return [...upper.keys()].filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/')).map((p) => p.slice(prefix.length)).sort();
    },
    read: async (path: string, offset: number, length: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      source.reads++;
      return get(path).subarray(offset, offset + length);
    },
  };
  return source;
}

/** One file of a file system being built. */
export interface IsoFileSpec {
  /** Its path, folders separated by `/` (one level of folders). */
  readonly path: string;
  /** Its contents, written at `lba` in track 1 (which must be given: the measured discs put their tables at fixed sectors). */
  readonly data?: Uint8Array;
  /** The disc address of its first sector; for a stream file, the address of its track's first pack. */
  readonly lba: number;
  /** Its size in the directory when it has no `data` here (a stream file's sectors lie in another track). */
  readonly size?: number;
}

function both32(view: DataView, at: number, value: number): void {
  view.setUint32(at, value, true);
  view.setUint32(at + 4, value, false);
}

/** One directory record. */
export function isoRecord(name: string | number, lba: number, size: number, directory: boolean): Uint8Array {
  const id = typeof name === 'number' ? new Uint8Array([name]) : new TextEncoder().encode(name);
  const length = 33 + id.length + ((33 + id.length) % 2);
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  out[0] = length;
  both32(view, 2, lba);
  both32(view, 10, size);
  out[25] = directory ? 2 : 0;
  view.setUint16(28, 1, true);
  view.setUint16(30, 1, false);
  out[32] = id.length;
  out.set(id, 33);
  return out;
}

/**
 * Track 1 of a Video CD: an ISO 9660 volume with its descriptor at sector 16, the root directory at 18, one sector
 * per folder from 19, and each file's data at the sector it asks for. Returns the track's sectors.
 */
export function buildIso(files: readonly IsoFileSpec[], options: { readonly system?: string; readonly sectors?: number } = {}): SectorSpec[] {
  const folders = [...new Set(files.filter((f) => f.path.includes('/')).map((f) => f.path.split('/')[0]))].sort();
  const last = Math.max(19 + folders.length, ...files.filter((f) => f.data).map((f) => f.lba + Math.ceil(f.data!.length / 2048)));
  const sectors: Uint8Array[] = Array.from({ length: Math.max(options.sectors ?? 0, last) }, () => new Uint8Array(2048));
  const pvd = sectors[16];
  pvd.set([1, 0x43, 0x44, 0x30, 0x30, 0x31, 1]);
  pvd.set(new TextEncoder().encode((options.system ?? 'CD-RTOS CD-BRIDGE').padEnd(32, ' ')), 8);
  pvd.set(new TextEncoder().encode('SEIKOU_TEST'.padEnd(32, ' ')), 40);
  const view = new DataView(pvd.buffer);
  both32(view, 80, sectors.length);
  view.setUint16(128, 2048, true);
  view.setUint16(130, 2048, false);
  pvd.set(isoRecord(0, 18, 2048, true), 156);
  sectors[17].set([255, 0x43, 0x44, 0x30, 0x30, 0x31, 1]);
  const directory = (self: number, entries: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(2048);
    let at = 0;
    for (const record of [isoRecord(0, self, 2048, true), isoRecord(1, 18, 2048, true), ...entries]) {
      out.set(record, at);
      at += record.length;
    }
    return out;
  };
  const fileRecord = (f: IsoFileSpec): Uint8Array => isoRecord(`${f.path.split('/').pop()!};1`, f.lba, f.data ? f.data.length : (f.size ?? 0), false);
  sectors[18] = directory(18, [...folders.map((name, i) => isoRecord(name, 19 + i, 2048, true)), ...files.filter((f) => !f.path.includes('/')).map(fileRecord)]);
  folders.forEach((name, i) => {
    sectors[19 + i] = directory(19 + i, files.filter((f) => f.path.startsWith(`${name}/`)).map(fileRecord));
  });
  for (const f of files) {
    if (!f.data) continue;
    for (let at = 0; at < f.data.length; at += 2048) sectors[f.lba + at / 2048].set(f.data.subarray(at, at + 2048));
  }
  return sectors.map((data) => ({ data }));
}

/** An `INFO.VCD` (or, with `id` `SUPERVCD`, an `INFO.SVD`) of 2048 bytes. */
export function buildInfo(options: { readonly id?: string; readonly version?: number; readonly profile?: number; readonly volumes?: number; readonly volume?: number } = {}): Uint8Array {
  const out = new Uint8Array(2048);
  out.set(new TextEncoder().encode(options.id ?? 'VIDEO_CD'));
  out[8] = options.version ?? 1;
  out[9] = options.profile ?? 1;
  out.set(new TextEncoder().encode('SEIKOU TEST     '), 10);
  new DataView(out.buffer).setUint16(26, options.volumes ?? 1);
  new DataView(out.buffer).setUint16(28, options.volume ?? 1);
  return out;
}

/** An `ENTRIES.VCD` of 2048 bytes: each entry a track number and a disc address. */
export function buildEntries(entries: ReadonlyArray<readonly [track: number, lba: number]>): Uint8Array {
  const out = new Uint8Array(2048);
  out.set(new TextEncoder().encode('ENTRYVCD'));
  out.set([1, 1, entries.length >> 8, entries.length & 0xff], 8);
  entries.forEach(([track, lba], i) => {
    const t = lba + 150;
    out.set([bcd(track), bcd(Math.floor(t / 4500)), bcd(Math.floor(t / 75) % 60), bcd(t % 75)], 12 + i * 4);
  });
  return out;
}

/** One MPEG track of a disc being built. */
export interface VcdTrackSpec {
  /** The track's packs, 2324 bytes each. */
  readonly packs: readonly Uint8Array[];
  /** Places playback can start at, as pack numbers (0 is added: a track's first entry is its start). */
  readonly entries?: readonly number[];
}

/** What `buildVcd` writes. */
export interface VcdSpec {
  readonly tracks: readonly VcdTrackSpec[];
  /** `svcd` writes `SVCD/INFO.SVD` and `MPEG2/AVSEQnn.MPG` and no entry table. */
  readonly kind?: 'vcd' | 'svcd';
  readonly volume?: number;
  readonly volumes?: number;
  /** Write a `VCD/PSD.VCD`, as a disc with playback control has. */
  readonly playbackControl?: boolean;
  readonly name?: string;
  /** Leave the info table out (an image that is no Video CD). */
  readonly noInfo?: boolean;
  /** Sectors of track 1; `BUILT_TRACK1_SECTORS` unless given (at least 152: the tables lie at 150 and 151). */
  readonly track1Sectors?: number;
  /** Empty sectors after each stream track's packs; 150 as measured unless given. */
  readonly tailSectors?: number;
}

/** Sectors of track 1 in a built disc. */
export const BUILT_TRACK1_SECTORS = 300;
/** Empty sectors between a track's index 1 and its first pack, as measured. */
export const LEAD_SECTORS = 30;

/**
 * A whole Video CD image laid out as the measured discs are: track 1 the file system with the tables at sectors
 * 150 and 151, then one track per stream with 150 sectors of pregap, 30 empty sectors, the packs and 150 empty
 * sectors after them. `firstPack` is each stream track's disc address of its first pack.
 */
export function buildVcd(spec: VcdSpec): { files: Map<string, Uint8Array>; cuePath: string; firstPack: number[] } {
  const svcd = spec.kind === 'svcd';
  const firstPack: number[] = [];
  const track1 = spec.track1Sectors ?? BUILT_TRACK1_SECTORS;
  const tail = spec.tailSectors ?? 150;
  let lba = track1;
  for (const track of spec.tracks) {
    firstPack.push(lba + 150 + LEAD_SECTORS);
    lba += 150 + LEAD_SECTORS + track.packs.length + tail;
  }
  const iso: IsoFileSpec[] = [];
  if (!spec.noInfo) {
    iso.push({ path: svcd ? 'SVCD/INFO.SVD' : 'VCD/INFO.VCD', lba: 150, data: buildInfo({ id: svcd ? 'SUPERVCD' : 'VIDEO_CD', profile: svcd ? 0 : 1, volume: spec.volume, volumes: spec.volumes }) });
  }
  if (!svcd) {
    const entries = spec.tracks.flatMap((track, i) => [...new Set([0, ...(track.entries ?? [])])].sort((a, b) => a - b).map((pack) => [i + 2, pack === 0 ? firstPack[i]! - LEAD_SECTORS : firstPack[i]! + pack] as const));
    iso.push({ path: 'VCD/ENTRIES.VCD', lba: 151, data: buildEntries(entries) });
    if (spec.playbackControl) iso.push({ path: 'VCD/PSD.VCD', lba: 152, data: new Uint8Array(64).fill(1) });
  }
  spec.tracks.forEach((track, i) => {
    const n = String(i + 1).padStart(2, '0');
    iso.push({ path: svcd ? `MPEG2/AVSEQ${n}.MPG` : `MPEGAV/AVSEQ${n}.DAT`, lba: firstPack[i]!, size: track.packs.length * 2048 });
  });
  const empty = (submode: number): SectorSpec => ({ data: new Uint8Array(0), form: 2, submode });
  const built = buildImage(
    [
      { sectors: buildIso(iso, { sectors: track1 }) },
      ...spec.tracks.map((track) => ({
        pregap: 150,
        sectors: [
          ...Array.from({ length: LEAD_SECTORS }, () => empty(0x60)),
          ...track.packs.map((data): SectorSpec => ({ data, form: 2, submode: 0x62, coding: 0x0f })),
          ...Array.from({ length: tail }, () => empty(0x20)),
        ],
      })),
    ],
    spec.name ?? 'Disc',
  );
  return { ...built, firstPack };
}

/** A track's packs as a copied `AVSEQnn.DAT`: a 44-byte RIFF `CDXA` header, then the raw sectors. */
export function buildDat(packs: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(44 + packs.length * 2352);
  out.set(new TextEncoder().encode('RIFF'));
  new DataView(out.buffer).setUint32(4, out.length - 8, true);
  out.set(new TextEncoder().encode('CDXAfmt '), 8);
  new DataView(out.buffer).setUint32(16, 16, true);
  out.set(new TextEncoder().encode('data'), 36);
  new DataView(out.buffer).setUint32(40, packs.length * 2352, true);
  packs.forEach((data, i) => out.set(rawSector(1000 + i, { data, form: 2, submode: 0x62, coding: 0x0f }), 44 + i * 2352));
  return out;
}
