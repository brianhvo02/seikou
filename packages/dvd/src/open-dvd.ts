// SPDX-License-Identifier: LGPL-3.0-or-later
// Reads a DVD's IFO files through a host's read function, falling back to each one's backup copy.
import { DvdParseError } from './ifo/reader';
import { parseVmg, type Vmg } from './ifo/vmg';
import { parseVts, type Vts } from './ifo/vts';

/** Reads one file of the disc by its path from the disc root (`VIDEO_TS/VIDEO_TS.IFO`), rejecting when it can't. */
export type DvdReadFile = (path: string) => Promise<Uint8Array>;

/** A DVD's parsed navigation data: the video manager and every title set. */
export interface DvdInfo {
  /** The video manager (`VIDEO_TS.IFO`). */
  readonly vmg: Vmg;
  /**
   * The title sets (`VTS_01_0.IFO` onward), indexed by title set number minus one; a title set whose IFO and `.BUP`
   * are both damaged is a hole (undefined), its titles and menus left out.
   */
  readonly titleSets: readonly (Vts | undefined)[];
  /** Why title sets were left out, one line each; absent when none was. */
  readonly warnings?: readonly string[];
}

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Reads and parses `name` under `VIDEO_TS/`, and its `.BUP` when the `.IFO` can't be read or doesn't parse. Rejects with
 * `DvdParseError` when either was read and didn't parse; when neither could be read at all, with the `.IFO`'s read
 * error as it was (a source that failed, not a damaged disc).
 */
async function readIfo<T>(read: DvdReadFile, name: string, parse: (bytes: Uint8Array) => T): Promise<T> {
  const attempt = async (ext: string): Promise<{ ok: T } | { error: unknown; parsed: boolean }> => {
    let bytes: Uint8Array;
    try {
      bytes = await read(`VIDEO_TS/${name}.${ext}`);
    } catch (error) {
      return { error, parsed: false };
    }
    try {
      return { ok: parse(bytes) };
    } catch (error) {
      return { error, parsed: true };
    }
  };
  const first = await attempt('IFO');
  if ('ok' in first) return first.ok;
  const second = await attempt('BUP');
  if ('ok' in second) return second.ok;
  if (!first.parsed && !second.parsed) throw first.error;
  throw new DvdParseError(`${name}: neither the .IFO (${why(first.error)}) nor the .BUP (${why(second.error)}) could be read`);
}

/**
 * Opens a DVD: reads `VIDEO_TS/VIDEO_TS.IFO` and then each `VIDEO_TS/VTS_nn_0.IFO` the VMG counts, through `read`. An
 * IFO that can't be read or doesn't parse is read again from its `.BUP` backup. When both of the video manager's are
 * damaged it rejects with `DvdParseError`; a title set whose two are damaged is left out (a hole in `titleSets`, with
 * a line in `warnings`), so the rest of the disc plays. A read that fails (the source, not the disc) rejects with
 * that error.
 * @example ../examples/open-dvd.ts
 */
export async function openDvd(read: DvdReadFile): Promise<DvdInfo> {
  const vmg = await readIfo(read, 'VIDEO_TS', parseVmg);
  const titleSets: (Vts | undefined)[] = [];
  const warnings: string[] = [];
  for (let n = 1; n <= vmg.titleSetCount; n++) {
    try {
      titleSets.push(await readIfo(read, `VTS_${String(n).padStart(2, '0')}_0`, parseVts));
    } catch (error) {
      if (!(error instanceof DvdParseError)) throw error;
      titleSets.push(undefined);
      warnings.push(`Title set ${n} is damaged and was left out: ${error.message}`);
    }
  }
  return warnings.length > 0 ? { vmg, titleSets, warnings } : { vmg, titleSets };
}
