// SPDX-License-Identifier: LGPL-3.0-or-later
// Program chains (PGC), the PGC information tables (PGCIT) and the menu language units (PGCI_UT). Original code from
// the public description of the IFO tables.
import { DvdParseError, type IfoBytes } from './reader';
import { bcdFrameRate, bcdTimeUs } from './time';

/** One 8-byte navigation command, raw. */
export type DvdCommand = Uint8Array;

/** One cell's playback information (24 bytes) and its position (VOB and cell id). */
export interface DvdCell {
  /** The block mode (0 not in a block, 1 first, 2 in, 3 last cell of an angle block). */
  readonly blockMode: number;
  /** The block type (0 normal, 1 angle block). */
  readonly blockType: number;
  /** Seamless playback from the previous cell. */
  readonly seamless: boolean;
  /** The cell is interleaved (part of an ILVU set). */
  readonly interleaved: boolean;
  /** The system time clock is discontinuous at this cell's start. */
  readonly stcDiscontinuity: boolean;
  /** Seamless angle change is possible within this cell. */
  readonly seamlessAngle: boolean;
  /** VOBU still mode: each VOBU of the cell is held as a still. */
  readonly vobuStill: boolean;
  /** The still at the cell's end in seconds: 0 none, 255 until the user acts. */
  readonly stillTime: number;
  /** The cell command run after the cell (1-based into `cellCommands`), 0 for none. */
  readonly cellCommand: number;
  /** The cell's playback time in microseconds. */
  readonly playbackTimeUs: number;
  /** The first VOBU's start sector, relative to the domain's VOBS. */
  readonly firstSector: number;
  /** The first interleaved unit's end sector. */
  readonly firstIlvuEnd: number;
  /** The last VOBU's start sector. */
  readonly lastVobuStart: number;
  /** The last VOBU's end sector: the cell's last sector. */
  readonly lastSector: number;
}

/** A cell's position: the VOB id and cell id that the cell address table and NAV packs use. */
export interface DvdCellPosition {
  /** The VOB id. */
  readonly vobId: number;
  /** The cell id within that VOB. */
  readonly cellId: number;
}

/** Audio stream control for one PGC audio stream number. */
export interface DvdAudioControl {
  /** The stream is available in this PGC. */
  readonly available: boolean;
  /** The decoding stream number, counted within the stream's coding (the private stream 1 substream's low bits: AC-3 0x80 + n, LPCM 0xA0 + n). */
  readonly stream: number;
}

/** Subpicture stream control for one PGC subpicture stream number: the decoding stream per display mode. */
export interface DvdSubpictureControl {
  /** The stream is available in this PGC. */
  readonly available: boolean;
  /** The stream decoded for 4:3 video. */
  readonly stream4x3: number;
  /** The stream decoded for 16:9 video shown wide. */
  readonly wide: number;
  /** The stream decoded for 16:9 video letterboxed. */
  readonly letterbox: number;
  /** The stream decoded for 16:9 video panned and scanned. */
  readonly panScan: number;
}

/** One YCrCb palette entry. */
export interface DvdClutEntry {
  /** Luma. */
  readonly y: number;
  /** Red-difference chroma. */
  readonly cr: number;
  /** Blue-difference chroma. */
  readonly cb: number;
}

/** A program chain. */
export interface Pgc {
  /** Each program's entry cell number (1-based); the programs are the chapters a PTT points at. */
  readonly programs: readonly number[];
  /** The cells in playback order, each with its position. */
  readonly cells: readonly DvdCell[];
  /** The cells' VOB and cell ids, parallel to `cells`. */
  readonly cellPositions: readonly DvdCellPosition[];
  /** The whole chain's playback time in microseconds. */
  readonly playbackTimeUs: number;
  /** The frame rate the playback time is counted in, or null when the time names none. */
  readonly frameRate: 25 | 29.97 | null;
  /** The user operations prohibited in this PGC (bit n set prohibits operation n). */
  readonly prohibitedOps: number;
  /** Audio stream control for PGC audio streams 0 to 7. */
  readonly audioControl: readonly DvdAudioControl[];
  /** Subpicture stream control for PGC subpicture streams 0 to 31. */
  readonly subpictureControl: readonly DvdSubpictureControl[];
  /** The next PGC number, 0 for none. */
  readonly nextPgc: number;
  /** The previous PGC number, 0 for none. */
  readonly prevPgc: number;
  /** The go-up PGC number, 0 for none. */
  readonly goUpPgc: number;
  /** The still at the chain's end in seconds: 0 none, 255 until the user acts. */
  readonly stillTime: number;
  /** The playback mode: 0 sequential, else random (bit 7 clear) or shuffle (bit 7 set) with the count in bits 0 to 6. */
  readonly playbackMode: number;
  /** The 16-entry subpicture palette. */
  readonly clut: readonly DvdClutEntry[];
  /** The commands run before the chain plays. */
  readonly preCommands: readonly DvdCommand[];
  /** The commands run after the chain ends. */
  readonly postCommands: readonly DvdCommand[];
  /** The cell commands, which cells name by number. */
  readonly cellCommands: readonly DvdCommand[];
}

/** A menu PGC's type from its search pointer's category. */
export type DvdMenuType = 'title' | 'root' | 'subpicture' | 'audio' | 'angle' | 'chapter' | null;

const MENU_TYPES: Record<number, DvdMenuType> = { 2: 'title', 3: 'root', 4: 'subpicture', 5: 'audio', 6: 'angle', 7: 'chapter' };

/** One entry of a title set's PGCIT. */
export interface DvdTitlePgc {
  /** An entry PGC (a title starts here). */
  readonly entry: boolean;
  /** The VTS title number the PGC belongs to. */
  readonly titleNumber: number;
  /** The parental management mask. */
  readonly parentalMask: number;
  /** The chain. */
  readonly pgc: Pgc;
}

/** One entry of a menu language unit. */
export interface DvdMenuPgc {
  /** An entry PGC (the menu `menuType` names starts here). */
  readonly entry: boolean;
  /** The menu type an entry PGC is, else null. */
  readonly menuType: DvdMenuType;
  /** The parental management mask. */
  readonly parentalMask: number;
  /** The chain. */
  readonly pgc: Pgc;
}

/** A menu language unit: the menu PGCs for one language. */
export interface DvdMenuUnit {
  /** The two-letter ISO 639 language code, lower case; `xx` when the disc's code isn't two letters. */
  readonly language: string;
  /** The language code extension. */
  readonly codeExtension: number;
  /** The menu existence flags (VMG: 0x80 title menu; VTS: 0x80 root, 0x40 subpicture, 0x20 audio, 0x10 angle, 0x08 chapter). */
  readonly menus: number;
  /** The unit's PGCs, numbered from 1 in this order. */
  readonly pgcs: readonly DvdMenuPgc[];
}

/** The most entries any count may claim before a table is taken as garbage (sizes are 16-bit on disc). */
const MAX_ENTRIES = 0xffff;

/** Reads `count` 8-byte commands from `at`. */
function commands(ifo: IfoBytes, at: number, count: number): DvdCommand[] {
  return Array.from({ length: count }, (_, i) => ifo.slice(at + i * 8, 8, 'command table'));
}

/**
 * Reads the PGC at byte `at` of the IFO.
 * @internal
 */
export function parsePgc(ifo: IfoBytes, at: number): Pgc {
  const what = 'PGC';
  ifo.need(at, 0xec, what);
  const programCount = ifo.u8(at + 2, what);
  const cellCount = ifo.u8(at + 3, what);
  const time = ifo.slice(at + 4, 4, what);
  const audioControl = Array.from({ length: 8 }, (_, i): DvdAudioControl => {
    const v = ifo.u16(at + 0x0c + i * 2, what);
    return { available: (v & 0x8000) !== 0, stream: (v >> 8) & 7 };
  });
  const subpictureControl = Array.from({ length: 32 }, (_, i): DvdSubpictureControl => {
    const v = ifo.u32(at + 0x1c + i * 4, what);
    return {
      available: (v & 0x80000000) !== 0,
      stream4x3: (v >>> 24) & 0x1f,
      wide: (v >>> 16) & 0x1f,
      letterbox: (v >>> 8) & 0x1f,
      panScan: v & 0x1f,
    };
  });
  const clut = Array.from({ length: 16 }, (_, i): DvdClutEntry => {
    const e = at + 0xa4 + i * 4;
    return { y: ifo.u8(e + 1, what), cr: ifo.u8(e + 2, what), cb: ifo.u8(e + 3, what) };
  });
  const commandsAt = ifo.u16(at + 0xe4, what);
  const programMapAt = ifo.u16(at + 0xe6, what);
  const cellPlaybackAt = ifo.u16(at + 0xe8, what);
  const cellPositionAt = ifo.u16(at + 0xea, what);

  let preCommands: DvdCommand[] = [];
  let postCommands: DvdCommand[] = [];
  let cellCommands: DvdCommand[] = [];
  if (commandsAt !== 0) {
    const t = at + commandsAt;
    const pre = ifo.u16(t, 'command table');
    const post = ifo.u16(t + 2, 'command table');
    const cell = ifo.u16(t + 4, 'command table');
    if (pre + post + cell > 128) throw new DvdParseError(`command table holds ${pre + post + cell} commands, above 128`);
    preCommands = commands(ifo, t + 8, pre);
    postCommands = commands(ifo, t + 8 + pre * 8, post);
    cellCommands = commands(ifo, t + 8 + (pre + post) * 8, cell);
  }

  if (programCount > 0 && (programMapAt === 0 || cellCount === 0)) throw new DvdParseError(`PGC has ${programCount} programs but no program map or cells`);
  if (cellCount > 0 && (cellPlaybackAt === 0 || cellPositionAt === 0)) throw new DvdParseError(`PGC has ${cellCount} cells but no cell tables`);
  const programs = Array.from({ length: programCount }, (_, i) => {
    const cell = ifo.u8(at + programMapAt + i, 'program map');
    if (cell < 1 || cell > cellCount) throw new DvdParseError(`program ${i + 1} enters cell ${cell} of ${cellCount}`);
    return cell;
  });
  const cells = Array.from({ length: cellCount }, (_, i): DvdCell => {
    const c = at + cellPlaybackAt + i * 24;
    const w = 'cell playback information';
    ifo.need(c, 24, w);
    const a = ifo.u8(c, w);
    const b = ifo.u8(c + 1, w);
    return {
      blockMode: a >> 6,
      blockType: (a >> 4) & 3,
      seamless: (a & 8) !== 0,
      interleaved: (a & 4) !== 0,
      stcDiscontinuity: (a & 2) !== 0,
      seamlessAngle: (a & 1) !== 0,
      vobuStill: (b & 0x40) !== 0,
      stillTime: ifo.u8(c + 2, w),
      cellCommand: ifo.u8(c + 3, w),
      playbackTimeUs: bcdTimeUs(ifo.slice(c + 4, 4, w)),
      firstSector: ifo.u32(c + 8, w),
      firstIlvuEnd: ifo.u32(c + 12, w),
      lastVobuStart: ifo.u32(c + 16, w),
      lastSector: ifo.u32(c + 20, w),
    };
  });
  const cellPositions = Array.from({ length: cellCount }, (_, i): DvdCellPosition => {
    const p = at + cellPositionAt + i * 4;
    return { vobId: ifo.u16(p, 'cell position information'), cellId: ifo.u8(p + 3, 'cell position information') };
  });

  return {
    programs,
    cells,
    cellPositions,
    playbackTimeUs: bcdTimeUs(time),
    frameRate: bcdFrameRate(time[3]!),
    prohibitedOps: ifo.u32(at + 8, what),
    audioControl,
    subpictureControl,
    nextPgc: ifo.u16(at + 0x9c, what),
    prevPgc: ifo.u16(at + 0x9e, what),
    goUpPgc: ifo.u16(at + 0xa0, what),
    stillTime: ifo.u8(at + 0xa2, what),
    playbackMode: ifo.u8(at + 0xa3, what),
    clut,
    preCommands,
    postCommands,
    cellCommands,
  };
}

/** Reads the 8-byte header and search pointers of a PGCIT at byte `at`, calling `entry` for each. */
function pgcSearch<T>(ifo: IfoBytes, at: number, what: string, entry: (category: number, parentalMask: number, pgc: Pgc) => T): T[] {
  const count = ifo.u16(at, what);
  const end = ifo.u32(at + 4, what);
  if (count > MAX_ENTRIES || 8 + count * 8 > end + 1) throw new DvdParseError(`${what}: ${count} PGCs do not fit in ${end + 1} bytes`);
  ifo.need(at, end + 1, what);
  const pgcs: T[] = [];
  const cache = new Map<number, Pgc>();
  for (let i = 0; i < count; i++) {
    const p = at + 8 + i * 8;
    const category = ifo.u8(p, what);
    const parentalMask = ifo.u16(p + 2, what);
    const offset = ifo.u32(p + 4, what);
    if (offset < 8 || offset > end) throw new DvdParseError(`${what}: PGC ${i + 1} at offset ${offset} lies outside the table`);
    // Several search pointers may share one PGC.
    let pgc = cache.get(offset);
    if (!pgc) {
      pgc = parsePgc(ifo, at + offset);
      cache.set(offset, pgc);
    }
    pgcs.push(entry(category, parentalMask, pgc));
  }
  return pgcs;
}

/**
 * Reads a title set's PGC information table (VTS_PGCIT) at byte `at`.
 * @internal
 */
export function parseTitlePgcit(ifo: IfoBytes, at: number): DvdTitlePgc[] {
  return pgcSearch(ifo, at, 'VTS_PGCIT', (category, parentalMask, pgc) => ({
    entry: (category & 0x80) !== 0,
    titleNumber: category & 0x7f,
    parentalMask,
    pgc,
  }));
}

/** The language of a menu unit whose code isn't two letters. @internal */
export const UNKNOWN_MENU_LANGUAGE = 'xx';

/**
 * Reads a menu PGCI unit table (VMGM_PGCI_UT or VTSM_PGCI_UT) at byte `at`: one unit per menu language (`xx` for a code
 * that isn't two letters).
 * @internal
 */
export function parseMenuUnits(ifo: IfoBytes, at: number): DvdMenuUnit[] {
  const what = 'PGCI_UT';
  const count = ifo.u16(at, what);
  const end = ifo.u32(at + 4, what);
  if (count > 99 || 8 + count * 8 > end + 1) throw new DvdParseError(`${what}: ${count} language units do not fit in ${end + 1} bytes`);
  ifo.need(at, end + 1, what);
  return Array.from({ length: count }, (_, i): DvdMenuUnit => {
    const p = at + 8 + i * 8;
    const offset = ifo.u32(p + 4, what);
    if (offset < 8 || offset > end) throw new DvdParseError(`${what}: language unit ${i + 1} at offset ${offset} lies outside the table`);
    const code = ifo.ascii(p, 2, what);
    return {
      // a code of anything but two letters (NULs and spaces on real discs) is `xx`, so menu playlist ids stay printable
      language: /^[a-zA-Z]{2}$/.test(code) ? code.toLowerCase() : UNKNOWN_MENU_LANGUAGE,
      codeExtension: ifo.u8(p + 2, what),
      menus: ifo.u8(p + 3, what),
      pgcs: pgcSearch(ifo, at + offset, 'menu language unit', (category, parentalMask, pgc) => {
        const entry = (category & 0x80) !== 0;
        return { entry, menuType: entry ? (MENU_TYPES[category & 0x0f] ?? null) : null, parentalMask, pgc };
      }),
    };
  });
}
