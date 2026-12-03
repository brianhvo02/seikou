// SPDX-License-Identifier: LGPL-3.0-or-later
// The HD DVD time map (HVDVD_TS/<NAME>.MAP): each unit's size and duration, so its place in the EVO and its time in
// the clip. Original code, written from the layout measured on two discs (FORMAT.md).
import { HdDvdParseError } from './error';

const IDENTIFIER = 'HDDVD_TMAP00';
const HEADER_END = 0x1a0;

/** One video field of the 59.94 Hz clock the durations count, in microseconds: 1001/60000 s. */
const FIELD_US_NUMERATOR = 1_001_000;
const FIELD_US_DENOMINATOR = 60;

/**
 * One unit (EVOBU) of a clip: where it lies in the EVO and when it plays.
 * @internal
 */
export interface TimeMapUnit {
  /** The unit's first 2048-byte pack, counted from the start of the EVO. */
  readonly pack: number;
  /** Its size in packs. */
  readonly packs: number;
  /** When it starts, in microseconds from the clip's start. */
  readonly startUs: number;
  /** How long it plays. */
  readonly durationUs: number;
}

/**
 * A parsed time map.
 * @internal
 */
export interface TimeMap {
  /** The title set information file the map names, as written. */
  readonly vti: string | null;
  /** The units in file order. */
  readonly units: readonly TimeMapUnit[];
  /** The clip's length in packs: what its EVO's size must be. */
  readonly packs: number;
  /** The clip's duration. */
  readonly durationUs: number;
}

const fieldsToUs = (fields: number): number => Math.round((fields * FIELD_US_NUMERATOR) / FIELD_US_DENOMINATOR);

/**
 * Parses a `.MAP` file. Start times come from the running count of fields, so they do not drift over a long clip.
 * Throws `HdDvdParseError` for a file that is not a time map or whose entries run past its end.
 * @internal
 */
export function parseTimeMap(bytes: Uint8Array): TimeMap {
  if (bytes.length < HEADER_END) throw new HdDvdParseError(`time map: ${bytes.length} bytes is shorter than its header`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < IDENTIFIER.length; i++) {
    if (bytes[i] !== IDENTIFIER.charCodeAt(i)) throw new HdDvdParseError('time map: no HDDVD_TMAP00 identifier');
  }
  const start = view.getUint32(0x180);
  const count = view.getUint16(0x186);
  if (start < HEADER_END || start + count * 4 > bytes.length) {
    throw new HdDvdParseError(`time map: ${count} entries from ${start} lie outside the ${bytes.length}-byte file`);
  }
  let name = '';
  for (let i = 0x72; i < 0x180 && bytes[i] !== 0; i++) name += String.fromCharCode(bytes[i]!);

  const units: TimeMapUnit[] = [];
  let pack = 0;
  let fields = 0;
  for (let i = 0; i < count; i++) {
    const entry = view.getUint32(start + i * 4);
    const packs = entry & 0x1fff;
    const duration = (entry >>> 13) & 0xff;
    const startUs = fieldsToUs(fields);
    units.push({ pack, packs, startUs, durationUs: fieldsToUs(fields + duration) - startUs });
    pack += packs;
    fields += duration;
  }
  return { vti: name || null, units, packs: pack, durationUs: fieldsToUs(fields) };
}

function search(units: readonly TimeMapUnit[], after: (unit: TimeMapUnit) => boolean): number {
  let low = 0;
  let high = units.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (after(units[middle]!)) high = middle - 1;
    else low = middle;
  }
  return high;
}

/**
 * The index of the unit holding `pack`, the first or last unit for a pack outside the file, −1 for an empty map.
 * @internal
 */
export function unitAt(map: TimeMap, pack: number): number {
  return search(map.units, (unit) => unit.pack > pack);
}

/**
 * The index of the unit playing at `timeUs` of the clip, clamped to the clip; −1 for an empty map.
 * @internal
 */
export function unitAtTime(map: TimeMap, timeUs: number): number {
  return search(map.units, (unit) => unit.startUs > timeUs);
}
