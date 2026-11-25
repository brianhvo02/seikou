// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * What the TextST tests share: reading a TextST clip's segments, decoding them, loading its CLPI fonts into a FreeType
 * glyph set, a buffered PG plane whose hash is taken again only when its visible pixels changed, and the rendering with
 * Seikou's additions on that scripts/make-textst-goldens.ts writes and tests/textst/textst-additions.test.ts checks.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseClpi } from '@seikou/bdmv/clpi-parser';
import { parseMpls } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { PesAssembler } from '@seikou/bdmv/demux/pes-assembler';
import { parseSourcePacket } from '@seikou/bdmv/demux/ts-packet';
import { loadFreeType, type FreeType } from '@seikou/engine/fonts/freetype';
import { createTextStGlyphs } from '@seikou/engine/fonts/textst-glyphs';
import { OverlayPlane, type OverlayOp } from '@seikou/pg/overlay-plane';
import type { TextStDialog, TextStDialogStyle } from '@seikou/pg/textst';
import { TextStDecoder } from '@seikou/pg/textst-decoder';
import type { TextStGlyphs } from '@seikou/pg/textst-render';
import { TextStRenderer } from '@seikou/pg/textst-renderer';

/** The repository root. */
export const ROOT = new URL('../../', import.meta.url);

const TEXTST_PID = 0x1800;
const SOURCE_PACKET = 192;

/** The segments of the clip's PID 0x1800, in order. */
export function textStSegments(m2ts: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  const pes = new PesAssembler((p) => { if (p.pid === TEXTST_PID) out.push(p.payload); });
  for (let o = 0; o + SOURCE_PACKET <= m2ts.length; o += SOURCE_PACKET) {
    const packet = parseSourcePacket(m2ts, o);
    if (packet && packet.pid === TEXTST_PID) pes.push(packet);
  }
  pes.flush();
  return out;
}

/** A TextST clip of a disc folder, decoded: its dialog style and dialogs. */
export function decodeClip(disc: URL, clip: string): { style: TextStDialogStyle; dialogs: readonly TextStDialog[] } {
  const decoder = new TextStDecoder();
  for (const segment of textStSegments(readFileSync(new URL(`BDMV/STREAM/${clip}.m2ts`, disc)))) decoder.push(segment);
  if (!decoder.style) throw new Error(`no TextST style in ${clip}`);
  return { style: decoder.style, dialogs: decoder.dialogs };
}

let freeType: Promise<FreeType> | null = null;

/** The repository's freetype.wasm, loaded once. */
export function sharedFreeType(): Promise<FreeType> {
  freeType ??= loadFreeType(readFileSync(new URL('packages/engine/wasm/freetype/freetype.wasm', ROOT)));
  return freeType;
}

/** A glyph set holding the fonts the clip's CLPI names, from the disc's AUXDATA, as the engine adds them. */
export async function clipGlyphs(disc: URL, clip: string): Promise<TextStGlyphs> {
  const glyphs = createTextStGlyphs(await sharedFreeType());
  for (const font of parseClpi(readFileSync(new URL(`BDMV/CLIPINF/${clip}.clpi`, disc))).fontFiles) {
    const path = new URL(`BDMV/AUXDATA/${font}.otf`, disc);
    if (existsSync(path)) glyphs.addFont(readFileSync(path));
  }
  return glyphs;
}

/** A buffered 1920×1080 PG plane and its hash, hashed again only when its visible pixels changed (hashing the plane is slow in JS). */
export function hashedPlane(): { plane: OverlayPlane; hash: () => string } {
  const plane = new OverlayPlane(1920, 1080, { buffered: true });
  let lastHash = plane.hash();
  plane.takeDirty();
  return {
    plane,
    hash(): string {
      if (plane.takeDirty()) lastHash = plane.hash();
      return lastHash;
    },
  };
}

/** One clip rendered with the additions on, under one user style (or the disc's own), for the additions goldens. */
export interface AdditionsCase {
  readonly clip: string;
  readonly charCode: number;
  readonly userStyle: number | null;
  /** Strings the character code's decoder rejected. */
  readonly errors: number;
  /** Each dialog with the plane's hash once it is shown (at its start) and once it is over (at its end). */
  readonly dialogs: readonly { readonly startPts: number; readonly endPts: number; readonly shown: string; readonly ended: string }[];
}

/** The TextST streams of playlist 00000's first play item: each text subtitle entry's clip and character code. */
export function textStClips(disc: URL): { clip: string; charCode: number }[] {
  const mpls = parseMpls(readFileSync(new URL('BDMV/PLAYLIST/00000.mpls', disc)));
  return mpls.playItems[0]!.stn.pg
    .filter((e) => e.codingType === CodingType.TEXT_SUBTITLE)
    .map((e) => ({ clip: mpls.subPaths[e.subPathId]!.items[e.subClipId]!.clipId, charCode: e.charCode }));
}

/**
 * Renders a TextST clip with Seikou's additions on, on FreeType, as the engine presents it: the renderer is updated at
 * every dialog's start and end in time order, and its overlay operations reach the plane once the clock reaches their
 * time.
 */
export async function renderWithAdditions(disc: URL, clip: string, charCode: number, userStyle: number | null): Promise<AdditionsCase> {
  const { style, dialogs } = decodeClip(disc, clip);
  const glyphs = await clipGlyphs(disc, clip);
  const { plane, hash } = hashedPlane();
  const queue: OverlayOp[] = [];
  const renderer = new TextStRenderer({ displayFlag: () => true, onOverlay: (op) => queue.push(op), glyphs, additions: true });
  renderer.setDialogs(style, dialogs, charCode);
  renderer.selectUserStyle(userStyle);

  const at = new Map<number, string>();
  for (const t of [...new Set(dialogs.flatMap((d) => [d.startPts, d.endPts]))].sort((a, b) => a - b)) {
    renderer.update(t);
    while (queue.length && queue[0]!.pts <= t) plane.apply(queue.shift()!);
    at.set(t, hash());
  }
  glyphs.reset();
  return {
    clip, charCode, userStyle, errors: renderer.errors,
    dialogs: dialogs.map((d) => ({ startPts: d.startPts, endPts: d.endPts, shown: at.get(d.startPts)!, ended: at.get(d.endPts)! })),
  };
}

/** Every case the additions goldens hold: each TextST clip of the disc, and each of its user styles. */
export async function additionsCases(disc: URL): Promise<AdditionsCase[]> {
  const out: AdditionsCase[] = [];
  for (const { clip, charCode } of textStClips(disc)) {
    const styles = decodeClip(disc, clip).style.userStyles;
    for (const userStyle of [null, ...styles.map((_, i) => i)]) out.push(await renderWithAdditions(disc, clip, charCode, userStyle));
  }
  return out;
}
