// SPDX-License-Identifier: LGPL-3.0-or-later
// A CD image (a cue sheet and its binary files) as tracks of sectors. Original code, written from the measured
// discs (FORMAT.md) and the sector layout of ECMA-130 with the CD-ROM XA subheader.
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { parseCue } from './cue';
import { VcdMissingFileError, VcdParseError } from './error';

/**
 * One track of an image.
 * @internal
 */
export interface CdTrack {
  readonly number: number;
  /** The path of the track's file in the source (for a missing file, where it was looked for). */
  readonly path: string;
  /** True when the track's file is not there: the track has no sectors, and the tracks after it lie at unknown addresses. */
  readonly missing?: true;
  /** The cue sheet's mode. */
  readonly mode: string;
  /** The track's sectors in its file, its pregap there included: sector 0 is the first of them. */
  readonly sectors: number;
  /** The sector of the track where it proper starts (index 1): 150 where the pregap is in the file, else 0. */
  readonly index1: number;
  /** The disc address of index 1, in sectors from the disc's first (address 0 is time 00:02:00). */
  readonly startLba: number;
}

/**
 * The data of one sector.
 * @internal
 */
export interface CdSector {
  /** 1: 2048 bytes of data with error correction after them; 2: 2324 bytes. */
  readonly form: 1 | 2;
  /** The subheader's submode byte; 0 for a mode 1 sector, which has none. */
  readonly submode: number;
  /** The sector's data: a view of the bytes read. */
  readonly data: Uint8Array;
}

/**
 * An open image.
 * @internal
 */
export interface CdImage {
  readonly tracks: readonly CdTrack[];
  /**
   * The data of `count` sectors of track number `track` from its sector `sector`, in one read of the source; fewer
   * at the track's end, none past it. Throws `RangeError` for a track the image has not, `VcdParseError` for an
   * audio track.
   */
  readData(track: number, sector: number, count: number, signal?: AbortSignal): Promise<CdSector[]>;
  /** The track a disc address lies in and the sector of that track; null for an address in no track's file. */
  discSector(lba: number): { track: number; sector: number } | null;
}

/** Where a mode's sectors keep their data: the sector's size, the subheader's offset (−1 for none), the data's offset. */
const LAYOUTS: Record<string, { readonly size: number; readonly subheader: number; readonly data: number } | undefined> = {
  'MODE2/2352': { size: 2352, subheader: 16, data: 24 },
  'MODE2/2336': { size: 2336, subheader: 0, data: 8 },
  'MODE1/2352': { size: 2352, subheader: -1, data: 16 },
  'MODE1/2048': { size: 2048, subheader: -1, data: 0 },
  AUDIO: { size: 2352, subheader: -1, data: 0 },
};

interface Placed extends CdTrack {
  /** The track's first sector in its file. */
  readonly fileStart: number;
  /** The disc address of the track's sector 0. */
  readonly firstLba: number;
}

/**
 * Opens the image a cue sheet describes. Each `FILE` is looked for beside the cue sheet by its base name, without
 * case; a cue sheet that names one file that is not there takes the folder's only `.bin`. A later track whose file
 * is not there is kept as `missing`, with no sectors. Throws `VcdMissingFileError` naming the first track's file when
 * that cannot be found, `VcdParseError` for a cue sheet that is none or a mode it does not know.
 * @internal
 */
export async function openCdImage(source: ByteSource, cuePath: string): Promise<CdImage> {
  const cue = parseCue(await source.read(cuePath, 0, source.size(cuePath)));
  const slash = cuePath.lastIndexOf('/');
  const dir = slash < 0 ? '' : cuePath.slice(0, slash);
  const beside = (name: string): string => (dir === '' ? name : `${dir}/${name}`);
  const names = [...new Set(cue.tracks.map((t) => t.file))];
  const paths = new Map<string, string>();
  for (const name of names) {
    if (source.exists(beside(name))) {
      paths.set(name, beside(name));
      continue;
    }
    const bins = source.list(dir).filter((n) => /\.bin$/i.test(n));
    if (names.length === 1 && bins.length === 1) paths.set(name, beside(bins[0]));
    else if (name === cue.tracks[0]!.file) throw new VcdMissingFileError(name);
  }

  const placed: Placed[] = [];
  let lba = 0;
  cue.tracks.forEach((t, i) => {
    const layout = LAYOUTS[t.mode];
    if (!layout) throw new VcdParseError(`The cue sheet has a track of a mode that is not read: ${t.mode.slice(0, 20)}.`);
    const path = paths.get(t.file);
    if (path === undefined) {
      placed.push({ number: t.number, path: beside(t.file), mode: t.mode, sectors: 0, index1: 0, startLba: lba, fileStart: 0, firstLba: lba, missing: true });
      return;
    }
    const fileSectors = Math.floor(source.size(path) / layout.size);
    const fileStart = Math.min(t.index0 ?? t.index1, fileSectors);
    const next = cue.tracks[i + 1];
    // the track ends where the next one in the same file starts, or with its file
    const end = next && next.file === t.file ? Math.min(Math.max(next.index0 ?? next.index1, fileStart), fileSectors) : fileSectors;
    const index1 = Math.max(0, Math.min(t.index1, fileSectors) - fileStart);
    lba += t.pregap;
    placed.push({ number: t.number, path, mode: t.mode, sectors: end - fileStart, index1, startLba: lba + index1, fileStart, firstLba: lba });
    lba += end - fileStart;
  });

  return {
    tracks: placed.map(({ number, path, mode, sectors, index1, startLba, missing }) => ({ number, path, mode, sectors, index1, startLba, ...(missing ? { missing } : {}) })),
    async readData(track, sector, count, signal) {
      const t = placed.find((p) => p.number === track);
      if (!t) throw new RangeError(`the image has no track ${track}`);
      if (t.mode === 'AUDIO') throw new VcdParseError(`Track ${track} is an audio track, which holds no data sectors.`);
      const layout = LAYOUTS[t.mode]!;
      if (!Number.isInteger(sector) || sector < 0) throw new RangeError(`invalid sector ${sector}`);
      const n = Math.min(count, t.sectors - sector);
      if (n <= 0) return [];
      const bytes = await source.read(t.path, (t.fileStart + sector) * layout.size, n * layout.size, signal);
      const out: CdSector[] = [];
      for (let at = 0; at + layout.size <= bytes.length; at += layout.size) {
        const submode = layout.subheader < 0 ? 0 : bytes[at + layout.subheader + 2];
        const form = (submode & 0x20) !== 0 ? 2 : 1;
        out.push({ form, submode, data: bytes.subarray(at + layout.data, at + layout.data + (form === 2 ? 2324 : 2048)) });
      }
      return out;
    },
    discSector(address) {
      for (const t of placed) {
        if (address >= t.firstLba && address < t.firstLba + t.sectors) return { track: t.number, sector: address - t.firstLba };
      }
      return null;
    },
  };
}
