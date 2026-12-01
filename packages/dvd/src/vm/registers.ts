// SPDX-License-Identifier: LGPL-3.0-or-later
// The DVD virtual machine's registers: 16 general parameters (GPRM, each a plain register or a counter that counts
// seconds) and 24 system parameters (SPRM). Original code from the public description of the DVD-Video navigation
// registers.

/** The number of general parameter registers. @internal */
export const GPRM_COUNT = 16;
/** The number of system parameter registers. @internal */
export const SPRM_COUNT = 24;
/** A register value that names no language or country. @internal */
export const UNSPECIFIED = 0xffff;

/** The player settings the system registers start from, as Seikou's disc preferences give them. @internal */
export interface DvdPlayerSettings {
  /** The menu language (ISO 639, two letters); English when absent. */
  readonly menuLanguage?: string;
  /** The preferred audio language (ISO 639, two letters); left to the disc when absent. */
  readonly audioLanguage?: string;
  /** The preferred subpicture language (ISO 639, two letters); left to the disc when absent. */
  readonly subpictureLanguage?: string;
  /** The country for parental management (ISO 3166, two letters); unspecified when absent. */
  readonly country?: string;
  /** The player's region mask (bit n - 1 for region n); every region when absent. */
  readonly regionMask?: number;
  /** The parental level, 1 to 8, or 15 for off (the default). */
  readonly parentalLevel?: number;
}

/**
 * A two-letter code as a register value (first letter in the high byte), or `UNSPECIFIED` for anything that isn't two
 * ASCII letters.
 * @internal
 */
export function languageCode(code: string | undefined): number {
  if (!code || !/^[A-Za-z]{2}$/.test(code)) return UNSPECIFIED;
  return (code.charCodeAt(0) << 8) | code.charCodeAt(1);
}

/** The registers as a place stores them. @internal */
export interface DvdRegisterSnapshot {
  /** The GPRMs' values as read at the snapshot (a counter's count included). */
  readonly gprm: readonly number[];
  /** Which GPRMs are in counter mode. */
  readonly counter: readonly boolean[];
  /** The SPRMs. */
  readonly sprm: readonly number[];
}

/** The register file. A counter GPRM reads as its set value plus the whole seconds `tick` has counted since. @internal */
export class DvdRegisters {
  private readonly gValue = new Array<number>(GPRM_COUNT).fill(0);
  private readonly gCounter = new Array<boolean>(GPRM_COUNT).fill(false);
  private readonly gSince = new Array<number>(GPRM_COUNT).fill(0);
  private readonly s: number[];
  /** Seconds counted by `advance`. */
  private clock = 0;

  /** Starts every register at its default, the player settings from `settings`. */
  constructor(settings: DvdPlayerSettings = {}) {
    const s = new Array<number>(SPRM_COUNT).fill(0);
    s[0] = languageCode(settings.menuLanguage ?? 'en');
    s[1] = 15; // audio stream: none chosen yet
    s[2] = 62; // subpicture stream: none, display off
    s[3] = 1; // angle
    s[4] = 1; // title
    s[5] = 1; // VTS title
    s[6] = 1; // title PGC
    s[7] = 1; // chapter
    s[8] = 1 << 10; // highlighted button
    s[12] = languageCode(settings.country);
    s[13] = settings.parentalLevel ?? 15;
    s[14] = 0x0c00; // video preference: 16:9 shown wide
    s[16] = languageCode(settings.audioLanguage);
    s[18] = languageCode(settings.subpictureLanguage);
    s[20] = (settings.regionMask ?? 0xff) & 0xff;
    this.s = s;
  }

  /** GPRM `i` (0 to 15). */
  gprm(i: number): number {
    if (!this.gCounter[i]) return this.gValue[i]!;
    return (this.gValue[i]! + Math.floor(this.clock - this.gSince[i]!)) & 0xffff;
  }

  /** Writes GPRM `i`; a counter restarts from the value. */
  setGprm(i: number, value: number): void {
    this.gValue[i] = value & 0xffff;
    this.gSince[i] = this.clock;
  }

  /** Writes GPRM `i` and puts it in counter mode (`counter`) or register mode. */
  setGprmMode(i: number, value: number, counter: boolean): void {
    this.gCounter[i] = counter;
    this.setGprm(i, value);
  }

  /** Whether GPRM `i` is a counter. */
  isCounter(i: number): boolean {
    return this.gCounter[i]!;
  }

  /** SPRM `i` (0 to 23). */
  sprm(i: number): number {
    return this.s[i]!;
  }

  /** Writes SPRM `i`. */
  setSprm(i: number, value: number): void {
    this.s[i] = value & 0xffff;
  }

  /** A register as a command's register operand names it: bit 7 set is SPRM (low 5 bits), else GPRM (low 4 bits). */
  operand(byte: number): number {
    if (byte & 0x80) {
      const i = byte & 0x1f;
      return i < SPRM_COUNT ? this.s[i]! : 0;
    }
    return this.gprm(byte & 0x0f);
  }

  /** Counts `seconds` for the counter GPRMs. */
  advance(seconds: number): void {
    if (seconds > 0) this.clock += seconds;
  }

  /** The registers as they read now. */
  snapshot(): DvdRegisterSnapshot {
    return {
      gprm: this.gValue.map((_, i) => this.gprm(i)),
      counter: [...this.gCounter],
      sprm: [...this.s],
    };
  }

  /** Loads a snapshot; counters go on counting from their stored values. */
  load(snap: DvdRegisterSnapshot): void {
    for (let i = 0; i < GPRM_COUNT; i++) this.setGprmMode(i, snap.gprm[i] ?? 0, snap.counter[i] ?? false);
    for (let i = 0; i < SPRM_COUNT; i++) this.s[i] = (snap.sprm[i] ?? 0) & 0xffff;
  }
}
