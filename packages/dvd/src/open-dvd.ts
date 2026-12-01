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
  /** The title sets (`VTS_01_0.IFO` onward), indexed by title set number minus one. */
  readonly titleSets: readonly Vts[];
}

/** Reads and parses `name` under `VIDEO_TS/`, and its `.BUP` when the `.IFO` can't be read or doesn't parse. */
async function readIfo<T>(read: DvdReadFile, name: string, parse: (bytes: Uint8Array) => T): Promise<T> {
  let first: unknown;
  try {
    return parse(await read(`VIDEO_TS/${name}.IFO`));
  } catch (error) {
    first = error;
  }
  try {
    return parse(await read(`VIDEO_TS/${name}.BUP`));
  } catch (error) {
    const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));
    throw new DvdParseError(`${name}: neither the .IFO (${why(first)}) nor the .BUP (${why(error)}) could be read`);
  }
}

/**
 * Opens a DVD: reads `VIDEO_TS/VIDEO_TS.IFO` and then each `VIDEO_TS/VTS_nn_0.IFO` the VMG counts, through `read`. An
 * IFO that can't be read or doesn't parse is read again from its `.BUP` backup; when both fail it rejects with
 * `DvdParseError`.
 * @example ../examples/open-dvd.ts
 */
export async function openDvd(read: DvdReadFile): Promise<DvdInfo> {
  const vmg = await readIfo(read, 'VIDEO_TS', parseVmg);
  if (vmg.titleSetCount < 1 || vmg.titleSetCount > 99) throw new DvdParseError(`the VMG counts ${vmg.titleSetCount} title sets`);
  const titleSets: Vts[] = [];
  for (let n = 1; n <= vmg.titleSetCount; n++) {
    titleSets.push(await readIfo(read, `VTS_${String(n).padStart(2, '0')}_0`, parseVts));
  }
  return { vmg, titleSets };
}
