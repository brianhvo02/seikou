// SPDX-License-Identifier: LGPL-3.0-or-later
// A NAV pack's two packets: the presentation control information (PCI: the VOBU's times and its menu buttons) and
// the data search information (DSI: where the VOBU ends and where its neighbours are). Original code, from the
// DVD-Video NAV pack layout.

import { IfoBytes } from '../ifo/reader';
import { bcdTimeUs } from '../ifo/time';

/** The PCI's length, after the byte that names it. */
const PCI_SIZE = 979;
/** The DSI's length, after the byte that names it. */
const DSI_SIZE = 1017;
/** The button table holds 36 buttons, shared out among the button groups. */
const BUTTON_SLOTS = 36;
/** A button entry is 18 bytes. */
const BUTTON_SIZE = 18;

/**
 * Whether a VOBU's highlight information is new: `none` (no buttons), `new` (new buttons), `same` (the previous
 * VOBU's still apply) or `commands` (the previous buttons with new commands).
 * @internal
 */
export type DvdHighlightStatus = 'none' | 'new' | 'same' | 'commands';

/** One state's colours: palette indices and contrasts (0-15) for the emphasis 2, emphasis 1, pattern and background pixels. @internal */
export interface DvdButtonColours {
  /** CLUT indices, in subpicture pixel order: background, pattern, emphasis 1, emphasis 2. */
  readonly colours: readonly [number, number, number, number];
  /** Contrasts (0 transparent to 15 opaque), in the same order. */
  readonly contrasts: readonly [number, number, number, number];
}

/** One of the three button colour groups: its colours when a button is selected and when it is activated. @internal */
export interface DvdButtonColourGroup {
  /** The selected state. */
  readonly select: DvdButtonColours;
  /** The activated state. */
  readonly action: DvdButtonColours;
}

/**
 * One menu button: its rectangle on the 720-wide picture (inclusive edges), the button numbers the arrow keys move
 * to (1-based), whether selecting it activates it, and the navigation command it runs.
 * @internal
 */
export interface DvdButton {
  /** The colour group (1-3; 0 none). */
  readonly colourGroup: number;
  /** The left edge. */
  readonly x0: number;
  /** The top edge. */
  readonly y0: number;
  /** The right edge. */
  readonly x1: number;
  /** The bottom edge. */
  readonly y1: number;
  /** The button up from here. */
  readonly up: number;
  /** The button down from here. */
  readonly down: number;
  /** The button left of here. */
  readonly left: number;
  /** The button right of here. */
  readonly right: number;
  /** True when selecting the button activates it at once. */
  readonly autoAction: boolean;
  /** The 8-byte navigation command run on activation. */
  readonly command: Uint8Array;
}

/** One button group: its display type (which aspect and pan-scan or letterbox mode it serves) and its buttons. @internal */
export interface DvdButtonGroup {
  /** The display type bits (0 normal 4:3, 1 wide, 2 letterbox, 4 pan-scan; combinations for 16:9 discs). */
  readonly displayType: number;
  /** The group's buttons, in button number order. */
  readonly buttons: readonly DvdButton[];
}

/** A VOBU's highlight information: the menu buttons and their colours. @internal */
export interface DvdHighlight {
  /** Whether it is new. */
  readonly status: DvdHighlightStatus;
  /** When it starts to apply (90 kHz). */
  readonly startPtm: number;
  /** When it stops applying (90 kHz). */
  readonly endPtm: number;
  /** When buttons can no longer be selected (90 kHz). */
  readonly selectEndPtm: number;
  /** The offset added to button numbers the commands use. */
  readonly buttonOffset: number;
  /** The count of buttons in each group. */
  readonly buttonCount: number;
  /** The count of buttons that can be picked by number. */
  readonly numericCount: number;
  /** The button selected at the start (0 keeps the current one; 63 none). */
  readonly forcedSelect: number;
  /** The button activated at the start (0 none). */
  readonly forcedAction: number;
  /** The three colour groups. */
  readonly colours: readonly DvdButtonColourGroup[];
  /** The button groups (one to three). */
  readonly groups: readonly DvdButtonGroup[];
  /** The first group's buttons. */
  readonly buttons: readonly DvdButton[];
}

/** A NAV pack's presentation control information. @internal */
export interface Pci {
  /** The NAV pack's own logical sector. */
  readonly navSector: number;
  /** The user operations the VOBU forbids (a bit mask). */
  readonly prohibitedOps: number;
  /** The VOBU's first presentation time (90 kHz). */
  readonly vobuStartPtm: number;
  /** The VOBU's end presentation time (90 kHz). */
  readonly vobuEndPtm: number;
  /** The end of the sequence when the VOBU ends one (90 kHz), else 0. */
  readonly vobuSequenceEndPtm: number;
  /** The cell's elapsed time at the VOBU's start, in microseconds. */
  readonly cellElapsedUs: number;
  /** The highlight information. */
  readonly highlight: DvdHighlight;
}

/** A NAV pack's data search information. @internal */
export interface Dsi {
  /** The system clock reference of the NAV pack (90 kHz). */
  readonly navScr: number;
  /** The NAV pack's own logical sector. */
  readonly navSector: number;
  /** The VOBU's last sector, relative to the NAV pack. */
  readonly vobuEndOffset: number;
  /** The ends of the VOBU's first, second and third reference pictures, relative to the NAV pack (0 when absent). */
  readonly referenceEnds: readonly [number, number, number];
  /** The VOB id. */
  readonly vobId: number;
  /** The cell id within the VOB. */
  readonly cellId: number;
  /** The cell's elapsed time at the VOBU's start, in microseconds. */
  readonly cellElapsedUs: number;
  /** The VOB's first video presentation time (90 kHz). */
  readonly vobStartPtm: number;
  /** The VOB's last video presentation time (90 kHz). */
  readonly vobEndPtm: number;
  /** The next VOBU's NAV pack, as sectors after this one; null at the cell's last VOBU. */
  readonly nextVobu: number | null;
  /** The previous VOBU's NAV pack, as sectors before this one; null at the cell's first VOBU. */
  readonly prevVobu: number | null;
  /** The next VOBU holding video, as sectors after this one; null when there is none in the cell. */
  readonly nextVideo: number | null;
  /** The previous VOBU holding video, as sectors before this one; null when there is none in the cell. */
  readonly prevVideo: number | null;
}

/** A search entry's offset (its low 30 bits), or null for the end-of-cell value. */
function searchOffset(v: number): number | null {
  const offset = v & 0x3fff_ffff;
  return offset === 0x3fff_ffff ? null : offset;
}

/** Four 4-bit values from two bytes, as background, pattern, emphasis 1, emphasis 2. */
function nibbles(hi: number, lo: number): [number, number, number, number] {
  // The bytes hold emphasis 2, emphasis 1 (first byte), pattern, background (second byte).
  return [lo & 15, lo >> 4, hi & 15, hi >> 4];
}

/**
 * Reads a PCI packet (the 979 bytes after the byte 0x00 that names it in the NAV pack's first private stream 2
 * packet). Throws `DvdParseError` when it is short.
 * @internal
 */
export function parsePci(bytes: Uint8Array): Pci {
  const b = new IfoBytes(bytes);
  const w = 'PCI';
  b.need(0, PCI_SIZE, w);
  const hl = 0x60;
  const statusBits = b.u16(hl, w) & 3;
  const status: DvdHighlightStatus = (['none', 'new', 'same', 'commands'] as const)[statusBits]!;
  const mode = b.u16(hl + 14, w);
  const groupCount = Math.min(3, Math.max(1, (mode >> 12) & 3));
  const colours: DvdButtonColourGroup[] = [];
  for (let g = 0; g < 3; g++) {
    const at = hl + 22 + g * 8;
    colours.push({
      select: { colours: nibbles(b.u8(at, w), b.u8(at + 1, w)), contrasts: nibbles(b.u8(at + 2, w), b.u8(at + 3, w)) },
      action: { colours: nibbles(b.u8(at + 4, w), b.u8(at + 5, w)), contrasts: nibbles(b.u8(at + 6, w), b.u8(at + 7, w)) },
    });
  }
  const buttonCount = Math.min(b.u8(hl + 17, w), BUTTON_SLOTS / groupCount);
  const table = hl + 22 + 24;
  const groups: DvdButtonGroup[] = [];
  for (let g = 0; g < groupCount; g++) {
    const displayType = (mode >> (8 - g * 4)) & 7;
    const buttons: DvdButton[] = [];
    for (let i = 0; i < buttonCount; i++) {
      const at = table + (g * (BUTTON_SLOTS / groupCount) + i) * BUTTON_SIZE;
      const x = (b.u8(at, w) << 16) | b.u16(at + 1, w);
      const y = (b.u8(at + 3, w) << 16) | b.u16(at + 4, w);
      buttons.push({
        colourGroup: x >> 22,
        x0: (x >> 12) & 0x3ff,
        x1: x & 0x3ff,
        autoAction: (y >> 22) === 1,
        y0: (y >> 12) & 0x3ff,
        y1: y & 0x3ff,
        up: b.u8(at + 6, w) & 0x3f,
        down: b.u8(at + 7, w) & 0x3f,
        left: b.u8(at + 8, w) & 0x3f,
        right: b.u8(at + 9, w) & 0x3f,
        command: b.slice(at + 10, 8, w),
      });
    }
    groups.push({ displayType, buttons });
  }
  return {
    navSector: b.u32(0, w),
    prohibitedOps: b.u32(8, w),
    vobuStartPtm: b.u32(0x0c, w),
    vobuEndPtm: b.u32(0x10, w),
    vobuSequenceEndPtm: b.u32(0x14, w),
    cellElapsedUs: bcdTimeUs(b.slice(0x18, 4, w)),
    highlight: {
      status,
      startPtm: b.u32(hl + 2, w),
      endPtm: b.u32(hl + 6, w),
      selectEndPtm: b.u32(hl + 10, w),
      buttonOffset: b.u8(hl + 16, w),
      buttonCount,
      numericCount: b.u8(hl + 18, w),
      forcedSelect: b.u8(hl + 20, w),
      forcedAction: b.u8(hl + 21, w),
      colours,
      groups: status === 'none' ? [] : groups,
      buttons: status === 'none' ? [] : (groups[0]?.buttons ?? []),
    },
  };
}

/**
 * Reads a DSI packet (the 1017 bytes after the byte 0x01 that names it in the NAV pack's second private stream 2
 * packet). Throws `DvdParseError` when it is short.
 * @internal
 */
export function parseDsi(bytes: Uint8Array): Dsi {
  const b = new IfoBytes(bytes);
  const w = 'DSI';
  b.need(0, DSI_SIZE, w);
  // The seamless playback information starts at 0x20; the VOB's video start and end times are 12 bytes into it.
  const sml = 0x20;
  // The search information: next video, 19 forward steps, next VOBU, previous VOBU, 19 backward steps, previous video.
  const sri = 0xea;
  return {
    navScr: b.u32(0, w),
    navSector: b.u32(4, w),
    vobuEndOffset: b.u32(8, w),
    referenceEnds: [b.u32(0x0c, w), b.u32(0x10, w), b.u32(0x14, w)],
    vobId: b.u16(0x18, w),
    cellId: b.u8(0x1b, w),
    cellElapsedUs: bcdTimeUs(b.slice(0x1c, 4, w)),
    vobStartPtm: b.u32(sml + 12, w),
    vobEndPtm: b.u32(sml + 16, w),
    nextVideo: searchOffset(b.u32(sri, w)),
    nextVobu: searchOffset(b.u32(sri + 20 * 4, w)),
    prevVobu: searchOffset(b.u32(sri + 21 * 4, w)),
    prevVideo: searchOffset(b.u32(sri + 41 * 4, w)),
  };
}
