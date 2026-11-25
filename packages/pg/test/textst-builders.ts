import { ByteWriter } from '../../../tests/helpers/byte-writer';

// TextST segment payloads as they appear in a TextST PES packet: type, 16-bit length, body.

export interface TextStRectSpec { xpos: number; ypos: number; width: number; height: number }
export interface TextStPaletteSpec { id: number; y: number; cr: number; cb: number; t: number }
export interface TextStRegionStyleSpec {
  id: number; region: TextStRectSpec; backgroundColor?: number; textBox: TextStRectSpec; textFlow?: number;
  textHalign?: number; textValign?: number; lineSpace?: number; fontIdRef?: number; fontStyle?: number;
  fontSize?: number; fontColor?: number; outlineColor?: number; outlineThickness?: number;
}
export interface TextStUserStyleSpec {
  id: number; regionHpos?: number; regionVpos?: number; textBoxHpos?: number; textBoxVpos?: number;
  textBoxWidth?: number; textBoxHeight?: number; fontSize?: number; lineSpace?: number;
}
export interface DialogStyleSpec {
  playerStyleFlag?: boolean; regionStyles: TextStRegionStyleSpec[]; userStyles?: TextStUserStyleSpec[];
  palette?: TextStPaletteSpec[]; totalDialog?: number;
}
/** An element of a dialog region's data; `raw` writes its bytes as they are (to test a missing escape). */
export type DialogElemSpec =
  | { type: 'string'; bytes: Uint8Array }
  | { type: 'fontId'; id: number }
  | { type: 'fontStyle'; bold?: boolean; italic?: boolean; outlineBorder?: boolean; outlineColor: number; outlineThickness: number }
  | { type: 'fontSize'; size: number }
  | { type: 'fontColor'; color: number }
  | { type: 'newline' }
  | { type: 'resetStyle' }
  | { type: 'unknown'; marker: number; body: Uint8Array }
  | { type: 'raw'; bytes: Uint8Array };
export interface DialogRegionSpec { continuousPresent?: boolean; forcedOn?: boolean; regionStyleIdRef: number; elems: DialogElemSpec[] }
export interface DialogPresentationSpec {
  startPts: number; endPts: number; paletteUpdate?: TextStPaletteSpec[]; regions: DialogRegionSpec[];
}

function segment(type: number, body: Uint8Array): Uint8Array {
  return new ByteWriter().u8(type).u16(body.length).bytes(body).toBytes();
}

/** A sign-magnitude value of `n` bits in total. */
function signMag(w: ByteWriter, n: number, v: number): void {
  w.bits(1, v < 0 ? 1 : 0).bits(n - 1, Math.abs(v));
}

function rect(w: ByteWriter, r: TextStRectSpec): void {
  w.u16(r.xpos).u16(r.ypos).u16(r.width).u16(r.height);
}

function palette(w: ByteWriter, entries: TextStPaletteSpec[]): void {
  w.u16(entries.length * 5);
  for (const e of entries) w.u8(e.id).u8(e.y).u8(e.cr).u8(e.cb).u8(e.t);
}

function pts(w: ByteWriter, v: number): void {
  w.bits(7, 0).bits(1, Math.floor(v / 2 ** 32) & 1).u32(v % 2 ** 32);
}

function elem(e: DialogElemSpec): Uint8Array {
  const w = new ByteWriter();
  if (e.type === 'raw') return w.bytes(e.bytes).toBytes();
  w.u8(0x1b);
  switch (e.type) {
    case 'string': w.u8(1).u8(e.bytes.length).bytes(e.bytes); break;
    case 'fontId': w.u8(2).u8(1).u8(e.id); break;
    case 'fontStyle':
      w.u8(3).u8(3).u8((e.bold ? 1 : 0) | (e.italic ? 2 : 0) | (e.outlineBorder ? 4 : 0)).u8(e.outlineColor).u8(e.outlineThickness);
      break;
    case 'fontSize': w.u8(4).u8(1).u8(e.size); break;
    case 'fontColor': w.u8(5).u8(1).u8(e.color); break;
    case 'newline': w.u8(0x0a).u8(0); break;
    case 'resetStyle': w.u8(0x0b).u8(0); break;
    case 'unknown': w.u8(e.marker).u8(e.body.length).bytes(e.body); break;
  }
  return w.toBytes();
}

/** A dialog style segment (0x81): the styles, the palette and the number of dialogs that follow (default 100). */
export function dialogStyleSegment(spec: DialogStyleSpec): Uint8Array {
  const userStyles = spec.userStyles ?? [];
  const w = new ByteWriter()
    .bits(1, spec.playerStyleFlag ? 1 : 0).bits(15, 0)
    .u8(spec.regionStyles.length).u8(userStyles.length);
  for (const s of spec.regionStyles) {
    w.u8(s.id);
    rect(w, s.region);
    w.u8(s.backgroundColor ?? 0).u8(0);
    rect(w, s.textBox);
    w.u8(s.textFlow ?? 1).u8(s.textHalign ?? 2).u8(s.textValign ?? 3).u8(s.lineSpace ?? 0).u8(s.fontIdRef ?? 0)
      .u8(s.fontStyle ?? 0).u8(s.fontSize ?? 0).u8(s.fontColor ?? 0).u8(s.outlineColor ?? 0).u8(s.outlineThickness ?? 0);
  }
  for (const u of userStyles) {
    w.u8(u.id);
    signMag(w, 16, u.regionHpos ?? 0); signMag(w, 16, u.regionVpos ?? 0);
    signMag(w, 16, u.textBoxHpos ?? 0); signMag(w, 16, u.textBoxVpos ?? 0);
    signMag(w, 16, u.textBoxWidth ?? 0); signMag(w, 16, u.textBoxHeight ?? 0);
    signMag(w, 8, u.fontSize ?? 0); signMag(w, 8, u.lineSpace ?? 0);
  }
  palette(w, spec.palette ?? []);
  w.u16(spec.totalDialog ?? 100);
  return segment(0x81, w.toBytes());
}

/** A dialog presentation segment (0x82). */
export function dialogPresentationSegment(spec: DialogPresentationSpec): Uint8Array {
  const w = new ByteWriter();
  pts(w, spec.startPts);
  pts(w, spec.endPts);
  w.bits(1, spec.paletteUpdate ? 1 : 0).bits(7, 0);
  if (spec.paletteUpdate) palette(w, spec.paletteUpdate);
  w.u8(spec.regions.length);
  for (const r of spec.regions) {
    const data = r.elems.map(elem);
    const length = data.reduce((n, d) => n + d.length, 0);
    w.bits(1, r.continuousPresent ? 1 : 0).bits(1, r.forcedOn ? 1 : 0).bits(6, 0).u8(r.regionStyleIdRef).u16(length);
    for (const d of data) w.bytes(d);
  }
  return segment(0x82, w.toBytes());
}

/** A TextST PES packet for one segment: stream id 0xBF (private stream 2), no header extension, so the payload starts at byte 6. */
export function textStPes(segmentBytes: Uint8Array): Uint8Array {
  return new ByteWriter().u8(0).u8(0).u8(1).u8(0xbf).u16(segmentBytes.length).bytes(segmentBytes).toBytes();
}
