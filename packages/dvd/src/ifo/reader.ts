// SPDX-License-Identifier: LGPL-3.0-or-later
// Bounds-checked big-endian reads over an IFO file. Original code.

/** The size of a DVD sector, the unit IFO tables point in. */
export const SECTOR = 2048;

/**
 * IFO bytes that do not parse: a missing identifier, a table that runs past the end of the file, or a count that
 * cannot fit. Every IFO parser throws it, never a `RangeError` or a crash on a short table.
 * @example ../../examples/dvd-parse-error.ts#construct
 */
export class DvdParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DvdParseError';
  }
}

/**
 * Reads big-endian integers at absolute offsets of one IFO file, throwing `DvdParseError` for any read past its end.
 * `what` names the table being read, so the error says where the file fell short.
 * @internal
 */
export class IfoBytes {
  constructor(readonly bytes: Uint8Array) {}

  /** The file's length in bytes. */
  get length(): number {
    return this.bytes.length;
  }

  /** Throws unless `n` bytes from `at` lie within the file. */
  need(at: number, n: number, what: string): void {
    if (!Number.isInteger(at) || at < 0 || n < 0 || at + n > this.bytes.length) {
      throw new DvdParseError(`${what}: bytes ${at}..${at + n} lie outside the ${this.bytes.length}-byte file`);
    }
  }

  /** One unsigned byte. */
  u8(at: number, what: string): number {
    this.need(at, 1, what);
    return this.bytes[at]!;
  }

  /** An unsigned 16-bit big-endian integer. */
  u16(at: number, what: string): number {
    this.need(at, 2, what);
    return (this.bytes[at]! << 8) | this.bytes[at + 1]!;
  }

  /** An unsigned 32-bit big-endian integer. */
  u32(at: number, what: string): number {
    this.need(at, 4, what);
    return ((this.bytes[at]! << 24) >>> 0) + ((this.bytes[at + 1]! << 16) | (this.bytes[at + 2]! << 8) | this.bytes[at + 3]!);
  }

  /** A copy of `n` bytes from `at`. */
  slice(at: number, n: number, what: string): Uint8Array {
    this.need(at, n, what);
    return this.bytes.slice(at, at + n);
  }

  /** `n` bytes from `at` as Latin-1 text. */
  ascii(at: number, n: number, what: string): string {
    return String.fromCharCode(...this.slice(at, n, what));
  }
}
