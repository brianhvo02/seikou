// SPDX-License-Identifier: LGPL-3.0-or-later
// Program-specific information for synthetic clips, written from ISO/IEC 13818-1 §2.4.4: a Program Association Table
// on PID 0 naming one program, and that program's Program Map Table, as a Blu-ray clip carries them.

import type { MuxUnit } from './ts-muxer';

/** The PID of the Program Association Table. */
const PAT_PID = 0x0000;
/** The PMT PID and program number Blu-ray clips use. */
export const PMT_PID = 0x0100;
const PROGRAM_NUMBER = 1;
/** Repeat the tables every 100 ms of multiplex time (90 kHz ticks). */
const PSI_INTERVAL_90K = 9000;

/** One elementary stream of a PMT: its PID and `stream_type` (Blu-ray uses the CLPI coding types). */
export interface PmtEntry {
  pid: number;
  streamType: number;
}

/** CRC_32 of ISO/IEC 13818-1 Annex A (polynomial 0x04C11DB7, initial value all ones, no reflection). */
function crc32Mpeg(data: readonly number[]): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte << 24;
    for (let k = 0; k < 8; k++) crc = crc & 0x80000000 ? (crc << 1) ^ 0x04c11db7 : crc << 1;
    crc >>>= 0;
  }
  return crc >>> 0;
}

/** A long-form section (`section_syntax_indicator` 1, version 0, current, section 0 of 0) with its CRC_32. */
function section(tableId: number, idExtension: number, body: readonly number[]): number[] {
  const length = 5 + body.length + 4; // after section_length: id extension (2), version (1), section numbers (2), body, CRC
  const head = [tableId, 0xb0 | ((length >> 8) & 0x0f), length & 0xff, idExtension >> 8, idExtension & 0xff, 0xc1, 0x00, 0x00];
  const bytes = [...head, ...body];
  const crc = crc32Mpeg(bytes);
  return [...bytes, crc >>> 24, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff];
}

/** The PAT: program 1 on PMT_PID. */
export function patSection(): Uint8Array {
  return Uint8Array.from(section(0x00, 1, [PROGRAM_NUMBER >> 8, PROGRAM_NUMBER & 0xff, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]));
}

/**
 * The PMT of program 1: `PCR_PID`, a registration descriptor with format identifier "HDMV" (as Blu-ray PMTs carry),
 * then each stream with no descriptors.
 */
export function pmtSection(streams: readonly PmtEntry[], pcrPid: number): Uint8Array {
  const registration = [0x05, 4, 0x48, 0x44, 0x4d, 0x56]; // registration_descriptor, "HDMV"
  const body = [0xe0 | (pcrPid >> 8), pcrPid & 0xff, 0xf0 | (registration.length >> 8), registration.length & 0xff, ...registration];
  for (const s of streams) body.push(s.streamType, 0xe0 | (s.pid >> 8), s.pid & 0xff, 0xf0, 0x00);
  return Uint8Array.from(section(0x02, PROGRAM_NUMBER, body));
}

/**
 * `units` (in multiplex order) with a PAT and PMT before the first and again before the first unit at least 100 ms
 * of `muxTime` after the last pair, as a disc repeats them. Each table is one unit with a raw payload (pointer field
 * and section), so each starts a packet of its own.
 */
export function withPsi<T extends MuxUnit>(units: readonly T[], streams: readonly PmtEntry[], pcrPid: number, muxTime: (u: T) => number): Array<T | MuxUnit> {
  const raw = (s: Uint8Array): Uint8Array => {
    const out = new Uint8Array(1 + s.length); // pointer_field 0, then the section
    out.set(s, 1);
    return out;
  };
  const pat: MuxUnit = { pid: PAT_PID, streamId: 0, pts: 0, payload: new Uint8Array(0), raw: raw(patSection()) };
  const pmt: MuxUnit = { pid: PMT_PID, streamId: 0, pts: 0, payload: new Uint8Array(0), raw: raw(pmtSection(streams, pcrPid)) };
  const out: Array<T | MuxUnit> = [];
  let last = -Infinity;
  for (const u of units) {
    if (muxTime(u) - last >= PSI_INTERVAL_90K) {
      out.push(pat, pmt);
      last = muxTime(u);
    }
    out.push(u);
  }
  if (units.length === 0) out.push(pat, pmt);
  return out;
}
