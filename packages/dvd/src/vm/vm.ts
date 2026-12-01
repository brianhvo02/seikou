// SPDX-License-Identifier: LGPL-3.0-or-later
// The DVD virtual machine: runs 8-byte navigation commands (pre, post, cell and button commands) against the register
// file and answers where they send the player. Original code from the public description of the DVD-Video command
// set: the command type in the top 3 bits, groups 0 (special), 1 (link, jump and call), 2 (system set with link),
// 3 (set with link), and 4 to 6 (set, compare and LinkSIns combined). No I/O and no timers: the navigator acts on the
// results and passes elapsed time to `tick`.
import { DvdRegisters, type DvdPlayerSettings, type DvdRegisterSnapshot } from './registers';
import type { DvdCallTarget, DvdLocation, DvdMenuId, DvdResume, JumpTarget, LinkTarget, VmResult } from './targets';

export type { DvdDomain, DvdLocation, DvdResume, DvdMenuId, DvdCallTarget, LinkTarget, JumpTarget, VmResult } from './targets';

/** Options for a `DvdVm`. @internal */
export interface DvdVmOptions extends DvdPlayerSettings {
  /** A random number in [0, 1) for the Set command's rnd; `Math.random` when absent. */
  readonly random?: () => number;
}

/** Everything the VM keeps, for a place to store and `load` to restore. @internal */
export interface DvdVmSnapshot {
  /** The registers. */
  readonly registers: DvdRegisterSnapshot;
  /** The location last set. */
  readonly location: DvdLocation;
  /** The resume information, or null. */
  readonly resume: DvdResume | null;
}

/** The most commands one `run` executes before it gives up on a loop. */
const MAX_STEPS = 10_000;

const MENU_IDS: Record<number, DvdMenuId> = { 2: 'title', 3: 'root', 4: 'subpicture', 5: 'audio', 6: 'angle', 7: 'chapter' };

const START: DvdLocation = { domain: 'fp', vts: 0, title: 0, vtsTitle: 0, pgc: 0, program: 0, cell: 0 };

/** A step's outcome inside `run`. */
type Step = { readonly kind: 'continue' } | { readonly kind: 'goto'; readonly line: number } | VmResult;

const CONTINUE: Step = { kind: 'continue' };
const NEXT: VmResult = { kind: 'next' };

/** A command as a 64-bit big-endian field reader. */
class Bits {
  constructor(private readonly b: Uint8Array) {}
  /** `count` bits whose highest is bit `top` (63 is byte 0's high bit). */
  get(top: number, count: number): number {
    let v = 0;
    for (let bit = top; bit > top - count; bit--) {
      const byte = this.b[7 - (bit >> 3)]!;
      v = v * 2 + ((byte >> (bit & 7)) & 1);
    }
    return v;
  }
  byte(i: number): number {
    return this.b[i]!;
  }
  u16(i: number): number {
    return (this.b[i]! << 8) | this.b[i + 1]!;
  }
}

/** The DVD virtual machine. @internal */
export class DvdVm {
  private readonly regs: DvdRegisters;
  private readonly random: () => number;
  private loc: DvdLocation = START;
  private rsm: DvdResume | null = null;
  /** The part second the navigation timer has counted. */
  private timerFraction = 0;

  /** Starts the registers at their defaults, the player settings from `options`. */
  constructor(options: DvdVmOptions = {}) {
    this.regs = new DvdRegisters(options);
    this.random = options.random ?? Math.random;
  }

  /** GPRM `i` (0 to 15). */
  gprm(i: number): number {
    return this.regs.gprm(i);
  }

  /** Writes GPRM `i`, keeping its mode. */
  setGprm(i: number, value: number): void {
    this.regs.setGprm(i, value);
  }

  /** SPRM `i` (0 to 23). */
  sprm(i: number): number {
    return this.regs.sprm(i);
  }

  /** Writes SPRM `i` (the navigator's own updates: streams, button, angle). */
  setSprm(i: number, value: number): void {
    this.regs.setSprm(i, value);
  }

  /** The location last set. */
  get location(): DvdLocation {
    return this.loc;
  }

  /** The resume information a CallSS from a title left, or null. */
  get resume(): DvdResume | null {
    return this.rsm;
  }

  /** Sets where the player is; in a title it also sets SPRM 4 to 7, which keep their values in a menu. */
  setLocation(location: DvdLocation): void {
    this.loc = { ...location };
    if (location.domain === 'tt') {
      this.regs.setSprm(4, location.title);
      this.regs.setSprm(5, location.vtsTitle);
      this.regs.setSprm(6, location.pgc);
      this.regs.setSprm(7, location.chapter ?? location.program);
    }
  }

  /**
   * Counts `seconds` of elapsed time: the counter GPRMs go on, and in a title the navigation timer (SPRM 9) counts
   * down. Answers the link to SPRM 10's PGC when the timer runs out, else null.
   */
  tick(seconds: number): VmResult | null {
    if (!(seconds > 0)) return null;
    this.regs.advance(seconds);
    const left = this.regs.sprm(9);
    if (left === 0 || this.loc.domain !== 'tt') return null;
    this.timerFraction += seconds;
    const whole = Math.floor(this.timerFraction);
    this.timerFraction -= whole;
    if (whole === 0) return null;
    const now = Math.max(0, left - whole);
    this.regs.setSprm(9, now);
    if (now > 0) return null;
    this.timerFraction = 0;
    return { kind: 'link', target: { kind: 'pgc', pgc: this.regs.sprm(10) } };
  }

  /** The registers, location and resume information, as plain data. */
  snapshot(): DvdVmSnapshot {
    return { registers: this.regs.snapshot(), location: { ...this.loc }, resume: this.rsm };
  }

  /** Restores a snapshot. */
  load(snap: DvdVmSnapshot): void {
    this.regs.load(snap.registers);
    this.loc = { ...snap.location };
    this.rsm = snap.resume ? { ...snap.resume, location: { ...snap.resume.location }, registers: [...snap.resume.registers] } : null;
    this.timerFraction = 0;
  }

  /**
   * Runs `commands` from index `start` (0-based) until a link, jump, exit or error, or the end of the list (a Break
   * ends it too). Never throws.
   */
  run(commands: readonly Uint8Array[], start: number): VmResult {
    let pc = start;
    for (let steps = 0; pc < commands.length; steps++) {
      if (steps >= MAX_STEPS) return { kind: 'error', message: `more than ${MAX_STEPS} commands without leaving the list` };
      const c = commands[pc]!;
      if (c.length !== 8) return { kind: 'error', message: `command ${pc + 1} is ${c.length} bytes, not 8` };
      let step: Step;
      try {
        step = this.exec(new Bits(c));
      } catch (e) {
        step = { kind: 'error', message: e instanceof Error ? e.message : String(e) };
      }
      if (step.kind === 'continue') {
        pc++;
      } else if (step.kind === 'goto') {
        if (step.line < 1 || step.line > commands.length) {
          return { kind: 'error', message: `goto line ${step.line} of a list of ${commands.length}` };
        }
        pc = step.line - 1;
      } else if (step.kind === 'error') {
        return { kind: 'error', message: `command ${pc + 1} (${hex(c)}): ${step.message}` };
      } else {
        return step;
      }
    }
    return NEXT;
  }

  private exec(c: Bits): Step {
    switch (c.get(63, 3)) {
      case 0:
        return this.special(c);
      case 1:
        return c.get(60, 1) ? this.jump(c) : this.typeOneLink(c);
      case 2:
        return this.systemSetAndLink(c);
      case 3:
        return this.setAndLink(c);
      case 4:
      case 5:
      case 6:
        return this.setCompareLink(c);
      default:
        return fail('unknown command type 7');
    }
  }

  // Compares ----------------------------------------------------------------------------------------------------

  private compare(op: number, a: number, b: number): boolean {
    switch (op) {
      case 1:
        return (a & b) !== 0;
      case 2:
        return a === b;
      case 3:
        return a !== b;
      case 4:
        return a >= b;
      case 5:
        return a > b;
      case 6:
        return a <= b;
      case 7:
        return a < b;
      default:
        return true;
    }
  }

  /** Group 0 and the links of group 1: register in byte 3 against an immediate in bytes 4-5 (flag bit 55) or a register in byte 5. */
  private condOne(c: Bits): boolean {
    const op = c.get(54, 3);
    if (op === 0) return true;
    const b = c.get(55, 1) ? c.u16(4) : this.regs.operand(c.byte(5));
    return this.compare(op, this.regs.operand(c.byte(3)), b);
  }

  // Group 0 ------------------------------------------------------------------------------------------------------

  private special(c: Bits): Step {
    const cmd = c.get(51, 4);
    if (cmd > 3) return fail(`unknown special command ${cmd}`);
    if (!this.condOne(c)) return CONTINUE;
    switch (cmd) {
      case 0:
        return CONTINUE;
      case 1:
        return { kind: 'goto', line: c.byte(7) };
      case 2:
        return NEXT;
      default:
        // SetTmpPML: the player takes the temporary parental level and goes to the line.
        this.regs.setSprm(13, c.get(11, 4));
        return { kind: 'goto', line: c.byte(7) };
    }
  }

  // Links --------------------------------------------------------------------------------------------------------

  private typeOneLink(c: Bits): Step {
    const cmd = c.get(51, 4);
    if (!isLinkCommand(cmd)) return fail(`unknown link command ${cmd}`);
    if (!this.condOne(c)) return CONTINUE;
    return this.link(cmd, c);
  }

  /** Runs link command `cmd` (bits 51-48, shared by groups 1 to 3; 0 is none) with its operand in bytes 6-7. */
  private link(cmd: number, c: Bits): Step {
    switch (cmd) {
      case 0:
        return CONTINUE;
      case 1:
        return this.linkSubInstruction(c);
      case 4:
        return linked({ kind: 'pgc', pgc: c.get(14, 15) });
      case 5:
        return this.withButton(c, { kind: 'ptt', ptt: c.get(9, 10) });
      case 6:
        return this.withButton(c, { kind: 'program', program: c.get(6, 7) });
      case 7:
        return this.withButton(c, { kind: 'cell', cell: c.byte(7) });
      default:
        return fail(`unknown link command ${cmd}`);
    }
  }

  /** Adds the button of bits 15-10 to a link and highlights it. */
  private withButton(c: Bits, target: LinkTarget): Step {
    const button = c.get(15, 6);
    if (button === 0) return linked(target);
    this.regs.setSprm(8, button << 10);
    return linked({ ...target, button } as LinkTarget);
  }

  /** LinkSIns: the sub-instruction in bits 4-0, a button in bits 15-10. */
  private linkSubInstruction(c: Bits): Step {
    const sub = c.get(4, 5);
    const l = this.loc;
    const pgcLink = (n: number | undefined): Step => (n ? this.withButton(c, { kind: 'pgc', pgc: n }) : CONTINUE);
    switch (sub) {
      case 0: {
        // LinkNoLink: only the button.
        const button = c.get(15, 6);
        if (button) this.regs.setSprm(8, button << 10);
        return CONTINUE;
      }
      case 1:
        return this.withButton(c, { kind: 'cell', cell: l.cell });
      case 2:
        return this.withButton(c, { kind: 'cell', cell: l.cell + 1 });
      case 3:
        return l.cell > 1 ? this.withButton(c, { kind: 'cell', cell: l.cell - 1 }) : CONTINUE;
      case 5:
        return this.withButton(c, { kind: 'program', program: l.program });
      case 6:
        return this.withButton(c, { kind: 'program', program: l.program + 1 });
      case 7:
        return l.program > 1 ? this.withButton(c, { kind: 'program', program: l.program - 1 }) : CONTINUE;
      case 9:
        return this.withButton(c, { kind: 'pgc', pgc: l.pgc });
      case 10:
        return pgcLink(l.nextPgc);
      case 11:
        return pgcLink(l.prevPgc);
      case 12:
        return pgcLink(l.goUpPgc);
      case 13:
        return this.withButton(c, { kind: 'tail' });
      case 16:
        return this.resumeLink();
      default:
        return fail(`unknown link sub-instruction ${sub}`);
    }
  }

  /**
   * RSM: back to the title a CallSS left, with its SPRM 4 to 8; nothing when there is none. The button the RSM
   * command names is not used, since the title's own SPRM 8 comes back with it, and the resume information is kept,
   * so a later RSM goes back to the same place until another CallSS replaces it.
   */
  private resumeLink(): Step {
    const r = this.rsm;
    if (!r) return CONTINUE;
    r.registers.forEach((v, i) => this.regs.setSprm(4 + i, v));
    this.loc = { ...r.location };
    return linked({ kind: 'resume', resume: r });
  }

  // Jumps and calls ----------------------------------------------------------------------------------------------

  private jump(c: Bits): Step {
    const cmd = c.get(51, 4);
    if (![1, 2, 3, 5, 6, 8].includes(cmd)) return fail(`unknown jump command ${cmd}`);
    // A jump's own operands fill bytes 2-5, so its compare is register against register in bytes 6 and 7, with no
    // immediate form.
    const op = c.get(54, 3);
    if (op !== 0 && !this.compare(op, this.regs.operand(c.byte(6)), this.regs.operand(c.byte(7)))) return CONTINUE;
    switch (cmd) {
      case 1:
        return { kind: 'exit' };
      case 2:
        return jumped({ kind: 'title', title: c.get(22, 7) });
      case 3:
        return jumped({ kind: 'vtsTitle', vtsTitle: c.get(22, 7) });
      case 5:
        return jumped({ kind: 'vtsPtt', vtsTitle: c.get(22, 7), ptt: c.get(41, 10) });
      case 6:
        return this.jumpSs(c);
      default:
        return this.callSs(c);
    }
  }

  private jumpSs(c: Bits): Step {
    switch (c.get(23, 2)) {
      case 0:
        return jumped({ kind: 'firstPlay' });
      case 1: {
        const menu = menuOf(c);
        return menu ? jumped({ kind: 'vmgMenu', menu }) : fail(`no menu has id ${c.get(19, 4)}`);
      }
      case 2: {
        const menu = menuOf(c);
        return menu ? jumped({ kind: 'vtsMenu', vts: c.byte(4), vtsTitle: c.byte(3), menu }) : fail(`no menu has id ${c.get(19, 4)}`);
      }
      default:
        return jumped({ kind: 'vmgPgc', pgc: c.get(46, 15) });
    }
  }

  private callSs(c: Bits): Step {
    let to: DvdCallTarget;
    switch (c.get(23, 2)) {
      case 0:
        to = { kind: 'firstPlay' };
        break;
      case 1:
      case 2: {
        const menu = menuOf(c);
        if (!menu) return fail(`no menu has id ${c.get(19, 4)}`);
        to = c.get(23, 2) === 1 ? { kind: 'vmgMenu', menu } : { kind: 'vtsMenu', vts: this.loc.vts, vtsTitle: this.loc.vtsTitle, menu };
        break;
      }
      default:
        to = { kind: 'vmgPgc', pgc: c.get(46, 15) };
    }
    const resumeCell = c.byte(4);
    if (this.loc.domain === 'tt') {
      this.rsm = {
        location: { ...this.loc },
        resumeCell,
        registers: [4, 5, 6, 7, 8].map((i) => this.regs.sprm(i)),
      };
    }
    return jumped({ kind: 'call', to, resumeCell });
  }

  // Group 2: SetSystem with a link -------------------------------------------------------------------------------

  private systemSetAndLink(c: Bits): Step {
    const setCmd = c.get(59, 4);
    const linkCmd = c.get(51, 4);
    if (setCmd > 6 || setCmd === 5) return fail(`unknown system set command ${setCmd}`);
    if (!isLinkCommand(linkCmd)) return fail(`unknown link command ${linkCmd}`);
    const op = c.get(54, 3);
    // A compare and a link both use bytes 6-7, so one command can't hold both.
    if (op !== 0 && linkCmd !== 0) return fail('a compare and a link in one system set');
    // Registers only, in bytes 6 and 7.
    if (op !== 0 && !this.compare(op, this.regs.operand(c.byte(6)), this.regs.operand(c.byte(7)))) return CONTINUE;
    const imm = c.get(60, 1) === 1;
    switch (setCmd) {
      case 1: {
        // SetSTN: audio, subpicture and angle in bytes 3, 4 and 5, each set only when its bit 7 is.
        const stream = (byte: number): number => (imm ? byte & 0x7f : this.regs.gprm(byte & 0x0f));
        if (c.byte(3) & 0x80) this.regs.setSprm(1, stream(c.byte(3)));
        if (c.byte(4) & 0x80) this.regs.setSprm(2, stream(c.byte(4)));
        if (c.byte(5) & 0x80) this.regs.setSprm(3, stream(c.byte(5)));
        break;
      }
      case 2:
        // SetNVTMR: the timer in seconds (bytes 2-3, or the register in byte 3) and, in bytes 4-5, the PGC to link to
        // when it runs out.
        this.regs.setSprm(9, imm ? c.u16(2) : this.regs.operand(c.byte(3)));
        this.regs.setSprm(10, c.u16(4) & 0x7fff);
        this.timerFraction = 0;
        break;
      case 3: {
        // SetGPRMMD: a value (bytes 2-3, or the register in byte 3), the register (bits 19-16) and its mode (bit 23
        // set is counter).
        const value = imm ? c.u16(2) : this.regs.operand(c.byte(3));
        this.regs.setGprmMode(c.get(19, 4), value, c.get(23, 1) === 1);
        break;
      }
      case 4:
        // SetAMXMD: the karaoke audio mixing mode, from bytes 4-5 or the GPRM in bits 19-16.
        this.regs.setSprm(11, imm ? c.u16(4) : this.regs.gprm(c.get(19, 4)));
        break;
      case 6:
        // SetHL_BTNN: the highlighted button, as button number times 1024.
        this.regs.setSprm(8, imm ? c.u16(4) : this.regs.gprm(c.get(19, 4)));
        break;
      default:
        break;
    }
    return this.link(linkCmd, c);
  }

  // Group 3: Set with a link -------------------------------------------------------------------------------------

  private setAndLink(c: Bits): Step {
    const setOp = c.get(59, 4);
    const linkCmd = c.get(51, 4);
    if (setOp > 11) return fail(`unknown set operation ${setOp}`);
    if (!isLinkCommand(linkCmd)) return fail(`unknown link command ${linkCmd}`);
    const op = c.get(54, 3);
    // A compare and a link both use bytes 6-7, so one command can't hold both.
    if (op !== 0 && linkCmd !== 0) return fail('a compare and a link in one set');
    if (op !== 0) {
      // Register in byte 2 against an immediate in bytes 6-7 (bit 55) or a register in byte 7.
      const b = c.get(55, 1) ? c.u16(6) : this.regs.operand(c.byte(7));
      if (!this.compare(op, this.regs.operand(c.byte(2)), b)) return CONTINUE;
    }
    // Destination in bits 35-32; source an immediate in bytes 4-5 (bit 60) or a register in byte 5.
    const set = this.set(setOp, c.get(35, 4), c.get(60, 1) === 1, c.u16(4), c.byte(5));
    if (set) return set;
    return this.link(linkCmd, c);
  }

  // Groups 4 to 6: set, compare and LinkSIns ---------------------------------------------------------------------

  private setCompareLink(c: Bits): Step {
    const type = c.get(63, 3);
    const setOp = c.get(59, 4);
    if (setOp > 11) return fail(`unknown set operation ${setOp}`);
    const sub = c.get(4, 5);
    if (![0, 1, 2, 3, 5, 6, 7, 9, 10, 11, 12, 13, 16].includes(sub)) return fail(`unknown link sub-instruction ${sub}`);
    // The set's GPRM is in bits 51-48 in all three types; the compare's second operand is an immediate in bytes 4-5
    // (bit 55) or a register in byte 5. The layouts follow the public VM instruction table (mpucoder's DVD info pages).
    const reg = c.get(51, 4);
    const setImmediate = c.get(60, 1) === 1;
    const cmpImmediate = c.get(55, 1) === 1;
    const second = (): number => (cmpImmediate ? c.u16(4) : this.regs.operand(c.byte(5)));
    const compare = (first: number): boolean => {
      const op = c.get(54, 3);
      return op === 0 || this.compare(op, first, second());
    };
    if (type === 4) {
      // The set's source an immediate in bytes 2-3 or a register in byte 3; the compare is the set's register after
      // the set.
      const doSet = (): Step | null => this.set(setOp, reg, setImmediate, c.u16(2), c.byte(3));
      const holds = (): boolean => compare(this.regs.gprm(reg));
      // Set, then link when the result compares.
      const s = doSet();
      if (s) return s;
      return holds() ? this.linkSubInstruction(c) : CONTINUE;
    }
    // Types 5 and 6 compare a register of their own with the second operand. With a register source the source is in
    // byte 2 and the compare's register in byte 3; with an immediate source (bytes 2-3) the compare's register moves
    // to byte 4, which leaves no room for an immediate compare.
    if (setImmediate && cmpImmediate) return fail('an immediate set and an immediate compare in one command');
    const doSet = (): Step | null => this.set(setOp, reg, setImmediate, c.u16(2), c.byte(2));
    const holds = (): boolean => compare(this.regs.operand(c.byte(setImmediate ? 4 : 3)));
    if (type === 5) {
      // Compare, then set and link.
      if (!holds()) return CONTINUE;
      const s = doSet();
      if (s) return s;
      return this.linkSubInstruction(c);
    }
    // Compare and set, then link whatever the compare said.
    if (holds()) {
      const s = doSet();
      if (s) return s;
    }
    return this.linkSubInstruction(c);
  }

  /** Runs a set operation on GPRM `dst`; answers an error step, or null when it was done. */
  private set(op: number, dst: number, immediate: boolean, value: number, srcByte: number): Step | null {
    const a = this.regs.gprm(dst);
    const b = immediate ? value : this.regs.operand(srcByte);
    let r: number;
    switch (op) {
      case 0:
        return null;
      case 1:
        r = b;
        break;
      case 2: {
        if (immediate) return fail('a swap needs a register');
        if (srcByte & 0x80) return fail('a swap needs a general register');
        this.regs.setGprm(srcByte & 0x0f, a);
        r = b;
        break;
      }
      // The public descriptions leave overflow open: results are clamped to 0..0xFFFF, and a division or remainder by
      // zero gives 0xFFFF.
      case 3:
        r = Math.min(a + b, 0xffff);
        break;
      case 4:
        r = Math.max(a - b, 0);
        break;
      case 5:
        r = Math.min(a * b, 0xffff);
        break;
      case 6:
        r = b === 0 ? 0xffff : Math.floor(a / b);
        break;
      case 7:
        r = b === 0 ? 0xffff : a % b;
        break;
      case 8:
        // A random number from 1 to b.
        r = b === 0 ? 0 : Math.min(b, Math.floor(this.random() * b) + 1);
        break;
      case 9:
        r = a & b;
        break;
      case 10:
        r = a | b;
        break;
      default:
        r = a ^ b;
        break;
    }
    this.regs.setGprm(dst, r);
    return null;
  }
}

function isLinkCommand(cmd: number): boolean {
  return cmd === 0 || cmd === 1 || (cmd >= 4 && cmd <= 7);
}

function menuOf(c: Bits): DvdMenuId | null {
  return MENU_IDS[c.get(19, 4)] ?? null;
}

function linked(target: LinkTarget): VmResult {
  return { kind: 'link', target };
}

function jumped(target: JumpTarget): VmResult {
  return { kind: 'jump', target };
}

function fail(message: string): VmResult {
  return { kind: 'error', message };
}

function hex(c: Uint8Array): string {
  return Array.from(c, (b) => b.toString(16).padStart(2, '0')).join(' ');
}
