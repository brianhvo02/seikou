// SPDX-License-Identifier: LGPL-3.0-or-later
// Builders for HD DVD structures as packages/hddvd/FORMAT.md records them, for tests and the synthetic disc.

/** One unit of a time map: its size in packs, its duration in video fields, and the first-reference field. */
export interface BuiltUnit {
  readonly packs: number;
  readonly fields: number;
  readonly firstRef?: number;
}

/** A `.MAP` file for `units`, naming `vti`, padded to a whole number of 2048-byte sectors as on disc. */
export function buildTimeMap(units: readonly BuiltUnit[], vti = 'HVA00001.VTI', clipNumber = 1): Uint8Array {
  const start = 0x1a0;
  const out = new Uint8Array(Math.ceil((start + units.length * 4 + 4) / 2048) * 2048);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode('HDDVD_TMAP00'));
  out.set(new TextEncoder().encode(vti), 0x72);
  view.setUint32(0x180, start);
  view.setUint16(0x184, clipNumber);
  view.setUint16(0x186, units.length);
  units.forEach((unit, i) => {
    view.setUint32(start + i * 4, (((unit.firstRef ?? 1) & 0x7ff) << 21) | ((unit.fields & 0xff) << 13) | (unit.packs & 0x1fff));
  });
  return out;
}
