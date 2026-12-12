// Internal to @seikou/bdmv: not part of its public API; importable through the package's subpath for Seikou's own use.

/**
 * Splits an Annex B byte stream (ITU-T H.264 and H.265 Annex B) into NAL units, each starting with its NAL unit
 * header: start codes removed, trailing zero bytes trimmed, empty units dropped. The units are views into `data`.
 */
export function splitAnnexB(data: Uint8Array): Uint8Array[] {
  const nals: Uint8Array[] = [];
  let start = -1;
  // a start code ends in 0x01: indexOf finds each 0x01 in native code, which matters where JavaScript runs without a JIT
  for (let one = data.indexOf(1, 2); one >= 0; one = data.indexOf(1, one + 1)) {
    if (data[one - 1] !== 0 || data[one - 2] !== 0) continue;
    if (start >= 0) nals.push(trimTrailingZeros(data.subarray(start, one - 2)));
    start = one + 1;
  }
  if (start >= 0 && start < data.length) nals.push(trimTrailingZeros(data.subarray(start)));
  return nals.filter((n) => n.length > 0);
}

function trimTrailingZeros(nal: Uint8Array): Uint8Array {
  let end = nal.length;
  while (end > 0 && nal[end - 1] === 0) end--;
  return nal.subarray(0, end);
}

/**
 * Removes emulation prevention bytes (a 0x03 after two zero bytes; `emulation_prevention_three_byte`, H.264 §7.4.1
 * and H.265 §7.4.2), turning a NAL unit's bytes into its raw byte sequence payload (callers that want the RBSP alone
 * pass the bytes after the NAL unit header). Returns a new array.
 */
export function unescapeRbsp(nal: Uint8Array): Uint8Array {
  const out = new Uint8Array(nal.length);
  let n = 0;
  let zeros = 0;
  for (const b of nal) {
    if (zeros >= 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out[n++] = b;
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, n);
}

/** Joins NAL units into one Annex B byte stream, each behind a 4-byte start code (00 00 00 01). Returns a new array. */
export function joinAnnexB(nals: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(nals.reduce((sum, n) => sum + 4 + n.length, 0));
  let at = 0;
  for (const nal of nals) {
    out.set([0, 0, 0, 1], at);
    out.set(nal, at + 4);
    at += 4 + nal.length;
  }
  return out;
}
