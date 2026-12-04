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
