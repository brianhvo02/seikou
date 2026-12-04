// SPDX-License-Identifier: LGPL-3.0-or-later
// The offset metadata of a 3D Blu-ray: how far in front of the screen (or behind it) each of the playlist's offset
// sequences sits at every picture, carried in the dependent view's stream. Original code; the layout is as measured
// on a disc (see the 3D design), where its sizes account for every byte of the message.
import { splitAnnexB, unescapeRbsp } from './nal';

/** The offsets of one group of pictures. */
export interface OffsetMetadata {
  /** The pictures the group holds offsets for, in display order. */
  readonly frames: number;
  /**
   * One array per offset sequence (a playlist's graphics streams name theirs by number), an offset per picture, in
   * pixels of a 1920-wide plane: positive in front of the screen, negative behind it, zero at the screen.
   */
  readonly sequences: readonly Int8Array[];
}

/** The identifier of the user data message that holds the metadata, followed by "OFMD". */
const MARK = [0x17, 0xee, 0x8c, 0x60, 0xf8, 0x4d, 0x11, 0xd9, 0x8c, 0xd6, 0x08, 0x00, 0x20, 0x0c, 0x9a, 0x66, 0x4f, 0x46, 0x4d, 0x44];
/** Bytes between "OFMD" and the offsets: a frame rate and a time, then the number of sequences and of pictures. */
const HEADER = 10;
const SEI = 6;

/**
 * The offset metadata in a dependent view's access unit (Annex B), which the first unit of a group of pictures
 * carries in an SEI message; null when the unit has none or it does not fit its message. Each offset byte is a
 * direction bit (set: behind the screen) and seven bits of pixels; the bytes run sequence by sequence.
 */
export function offsetMetadata(unit: Uint8Array): OffsetMetadata | null {
  for (const nal of splitAnnexB(unit)) {
    if (nal.length < MARK.length + HEADER + 2 || (nal[0]! & 31) !== SEI) continue;
    const body = unescapeRbsp(nal.subarray(1));
    let at = -1;
    for (let i = 0; i + MARK.length <= body.length; i++) {
      if (MARK.every((b, k) => body[i + k] === b)) {
        at = i + MARK.length;
        break;
      }
    }
    if (at < 0 || at + HEADER > body.length) continue;
    const count = body[at + 6]! & 0x3f;
    const frames = body[at + 7]!;
    const data = at + HEADER;
    if (count === 0 || frames === 0 || data + count * frames > body.length) return null;
    const sequences: Int8Array[] = [];
    for (let s = 0; s < count; s++) {
      const out = new Int8Array(frames);
      for (let f = 0; f < frames; f++) {
        const byte = body[data + s * frames + f]!;
        const pixels = byte & 0x7f;
        out[f] = byte & 0x80 ? -pixels : pixels;
      }
      sequences.push(out);
    }
    return { frames, sequences };
  }
  return null;
}
