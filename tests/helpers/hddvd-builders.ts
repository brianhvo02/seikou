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

/** The size of a pack. */
export const PACK = 2048;

function timeStampBytes(prefix: number, ticks: number): number[] {
  const high = Math.floor(ticks / 2 ** 30) & 7;
  const low = ticks % 2 ** 30;
  return [(prefix << 4) | (high << 1) | 1, (low >> 22) & 0xff, ((low >> 14) & 0xfe) | 1, (low >> 7) & 0xff, ((low << 1) & 0xfe) | 1];
}

/** A PES packet to place in a pack. */
export interface BuiltPes {
  /** The stream id: 0xE0 to 0xEF video, 0xBD private stream 1, 0xFD the extended id, 0xBF private stream 2. */
  readonly id: number;
  /** The stream's bytes (for private stream 1, starting with the sub-id and its header). */
  readonly payload: Uint8Array;
  /** Time stamps in 90 kHz ticks. */
  readonly pts?: number;
  readonly dts?: number;
  /** The stream id extension, for id 0xFD (0x55 is the main VC-1 video). */
  readonly extension?: number;
}

/** The most payload bytes one pack can carry for a packet with these time stamps and extension. */
export function pesCapacity(pes: Omit<BuiltPes, 'payload'>): number {
  return PACK - 14 - 6 - pesHeader(pes).length;
}

function pesHeader(pes: Omit<BuiltPes, 'payload'>): number[] {
  if (pes.id === 0xbf || pes.id === 0xbb || pes.id === 0xbe) return [];
  const fields: number[] = [];
  if (pes.pts !== undefined && pes.dts !== undefined) fields.push(...timeStampBytes(3, pes.pts), ...timeStampBytes(1, pes.dts));
  else if (pes.pts !== undefined) fields.push(...timeStampBytes(2, pes.pts));
  if (pes.extension !== undefined) fields.push(0x0f, 0x81, pes.extension & 0x7f);
  const flags = (pes.pts !== undefined ? 0x80 : 0) | (pes.dts !== undefined && pes.pts !== undefined ? 0x40 : 0) | (pes.extension !== undefined ? 1 : 0);
  return [0x81, flags, fields.length, ...fields];
}

/**
 * One 2048-byte pack holding `packets`, filled to its end with a padding packet (or, when fewer than 7 bytes are
 * left, with stuffing in the last packet's header). Throws when the packets do not fit.
 */
export function evoPack(packets: readonly BuiltPes[]): Uint8Array {
  const out = new Uint8Array(PACK);
  out.set([0, 0, 1, 0xba, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x01, 0x89, 0xc3, 0xf8]);
  let at = 14;
  const sizes = packets.map((pes) => 6 + pesHeader(pes).length + pes.payload.length);
  const left = PACK - 14 - sizes.reduce((a, b) => a + b, 0);
  if (left < 0) throw new Error(`evoPack: the packets are ${-left} bytes too long for one pack`);
  packets.forEach((pes, i) => {
    const header = pesHeader(pes);
    const stuffing = i === packets.length - 1 && left > 0 && left < 7 && header.length > 0 ? left : 0;
    if (stuffing > 0) header[2] = header[2]! + stuffing;
    const length = header.length + stuffing + pes.payload.length;
    out.set([0, 0, 1, pes.id, length >> 8, length & 0xff], at);
    out.set(header, at + 6);
    out.fill(0xff, at + 6 + header.length, at + 6 + header.length + stuffing);
    out.set(pes.payload, at + 6 + header.length + stuffing);
    at += 6 + length;
  });
  const rest = PACK - at;
  if (rest >= 7) {
    out.set([0, 0, 1, 0xbe, (rest - 6) >> 8, (rest - 6) & 0xff], at);
    out.fill(0xff, at + 6);
  } else if (rest !== 0) {
    throw new Error(`evoPack: ${rest} bytes left that no padding packet fits`);
  }
  return out;
}

/** What a navigation pack says. */
export interface BuiltNav {
  /** This pack's number in the file. */
  readonly pack: number;
  /** The unit's start time, in 90 kHz ticks. */
  readonly startPts: number;
  /** The unit's size in packs. */
  readonly packs: number;
  /** The clip's first start time and its end time. */
  readonly clipStartPts: number;
  readonly clipEndPts: number;
}

/** A navigation pack: a system header and the three private stream 2 packets (sub-ids 4, 0 and 1) of FORMAT.md. */
export function navPack(nav: BuiltNav): Uint8Array {
  const system = new Uint8Array(21);
  system.set([0x80, 0xc4, 0xe1, 0x04, 0xe1, 0x7f]);
  const gci = new Uint8Array(257);
  const gciView = new DataView(gci.buffer);
  gci[0] = 0x04;
  gci[1] = 0x40;
  gciView.setUint32(3, nav.startPts);
  const pci = new Uint8Array(977);
  const dsi = new Uint8Array(755);
  const dsiView = new DataView(dsi.buffer);
  dsi[0] = 0x01;
  dsiView.setUint32(1, nav.startPts);
  dsiView.setUint32(5, nav.pack);
  dsiView.setUint32(9, nav.packs - 1);
  dsiView.setUint32(45, nav.clipStartPts);
  dsiView.setUint32(49, nav.clipEndPts);
  return evoPack([
    { id: 0xbb, payload: system },
    { id: 0xbf, payload: gci },
    { id: 0xbf, payload: pci },
    { id: 0xbf, payload: dsi },
  ]);
}

/**
 * `payload` cut into packs of one stream: the first packet carries the time stamps, and for private stream 1 every
 * packet repeats `prefix` (the sub-id and its header bytes) before its share of the payload.
 */
export function packetise(pes: BuiltPes, prefix: Uint8Array = new Uint8Array(0)): Uint8Array[] {
  const packs: Uint8Array[] = [];
  let at = 0;
  do {
    const head = at === 0 ? pes : { id: pes.id, extension: pes.extension };
    const room = pesCapacity(head) - prefix.length;
    const share = pes.payload.subarray(at, at + room);
    const body = new Uint8Array(prefix.length + share.length);
    body.set(prefix);
    body.set(share, prefix.length);
    packs.push(evoPack([{ ...head, payload: body }]));
    at += share.length;
  } while (at < pes.payload.length);
  return packs;
}

/** Packs joined into one buffer. */
export function joinPacks(packs: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(packs.length * PACK);
  packs.forEach((pack, i) => out.set(pack, i * PACK));
  return out;
}
