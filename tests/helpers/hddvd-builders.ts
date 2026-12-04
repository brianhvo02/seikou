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

/** A subtitle bitmap to encode as an `8bitRLC` unit. */
export interface BuiltSubpicture {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** One palette index per pixel, row by row. */
  readonly pixels: Uint8Array;
  /** 256 entries of Y, Cr, Cb. */
  readonly palette: Uint8Array;
  /** 256 opacities, 0 transparent to 255 opaque. */
  readonly alpha: Uint8Array;
  /** Start and stop delays in the unit's own date units (1024/90000 s); no stop command when `stop` is absent. */
  readonly start: number;
  readonly stop?: number;
  /** Adds the command (0x00) that marks the bitmap as forced. */
  readonly forced?: boolean;
}

class BitWriter {
  private readonly bytes: number[] = [];
  private current = 0;
  private used = 0;
  put(value: number, bits: number): void {
    for (let i = bits - 1; i >= 0; i--) {
      this.current = (this.current << 1) | ((value >> i) & 1);
      if (++this.used === 8) this.align();
    }
  }
  align(): void {
    if (this.used === 0) return;
    this.bytes.push((this.current << (8 - this.used)) & 0xff);
    this.current = 0;
    this.used = 0;
  }
  done(): number[] {
    this.align();
    return this.bytes;
  }
}

/** The rows `first`, `first + 2`, … of the bitmap as 8-bit run lengths, each row byte-aligned. */
function encodeField(sub: BuiltSubpicture, first: number): number[] {
  const bits = new BitWriter();
  for (let row = first; row < sub.height; row += 2) {
    let x = 0;
    while (x < sub.width) {
      const color = sub.pixels[row * sub.width + x]!;
      let run = 1;
      while (x + run < sub.width && sub.pixels[row * sub.width + x + run] === color) run++;
      const toEnd = x + run === sub.width && run > 1;
      const length = toEnd ? run : Math.min(run, 136);
      bits.put(length > 1 ? 1 : 0, 1);
      if (color < 4) bits.put(color, 3);
      else bits.put(0x100 | color, 9);
      if (toEnd) bits.put(0x80, 8); // a long run of length 0: to the end of the row
      else if (length >= 10) bits.put(0x80 | (length - 9), 8);
      else if (length > 1) bits.put(length - 2, 4);
      x += length;
    }
    bits.align();
  }
  return bits.done();
}

/** An `8bitRLC` subtitle unit as FORMAT.md describes it: 4-byte offsets, a palette, alphas, a rectangle, two fields. */
export function encodeSubpicture(sub: BuiltSubpicture): Uint8Array {
  const top = encodeField(sub, 0);
  const bottom = encodeField(sub, 1);
  const commandsAt = 10 + top.length + bottom.length;
  const u16 = (v: number): number[] => [(v >> 8) & 0xff, v & 0xff];
  const u32 = (v: number): number[] => [(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
  const x2 = sub.x + sub.width - 1;
  const y2 = sub.y + sub.height - 1;
  const first = [
    ...(sub.forced ? [0x00] : []),
    0x83, ...sub.palette,
    0x84, ...Array.from(sub.alpha, (a) => 0xff - a),
    0x85, sub.x >> 4, ((sub.x & 0xf) << 4) | (x2 >> 8), x2 & 0xff, sub.y >> 4, ((sub.y & 0xf) << 4) | (y2 >> 8), y2 & 0xff,
    0x86, ...u32(10), ...u32(10 + top.length),
    0x01, 0xff,
  ];
  const secondAt = commandsAt + 6 + first.length;
  const withStop = sub.stop !== undefined;
  const sequences = [
    ...u16(sub.start), ...u32(withStop ? secondAt : commandsAt), ...first,
    ...(withStop ? [...u16(sub.stop!), ...u32(secondAt), 0x02, 0xff] : []),
  ];
  // Two bytes of padding, since the decoder stops reading command sequences 6 bytes before the unit's end.
  const size = commandsAt + sequences.length + 6;
  return new Uint8Array([0, 0, ...u32(size), ...u32(commandsAt), ...top, ...bottom, ...sequences, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
}

/** A clip of a built disc: its base name, its units, and its first start time. */
export interface BuiltClip {
  readonly name: string;
  readonly units: readonly BuiltUnit[];
  readonly startPts?: number;
}

/**
 * The time map and the first pack of the EVO (a navigation pack) of each clip, by disc path: what opening a disc
 * reads besides the playlist. The EVO is as long as its time map says, zero-filled after the first pack.
 */
export function clipFiles(clips: readonly BuiltClip[]): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  for (const clip of clips) {
    const packs = clip.units.reduce((n, unit) => n + unit.packs, 0);
    const fields = clip.units.reduce((n, unit) => n + unit.fields, 0);
    const startPts = clip.startPts ?? 3470;
    const evo = new Uint8Array(packs * PACK);
    evo.set(navPack({ pack: 0, startPts, packs: clip.units[0]?.packs ?? 1, clipStartPts: startPts, clipEndPts: startPts + Math.round(fields * 1501.5) }));
    files[`HVDVD_TS/${clip.name}.MAP`] = buildTimeMap(clip.units);
    files[`HVDVD_TS/${clip.name}.EVO`] = evo;
  }
  return files;
}
