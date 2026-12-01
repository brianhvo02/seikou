// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseVmg } from '../ifo/vmg';
import { parseVts } from '../ifo/vts';
import { parsePci } from '../ps/nav';
import { PsReader, type PsUnit } from '../ps/ps-reader';
import { DvdVm, type DvdLocation } from './vm';
import { languageCode } from './registers';

/** An 8-byte command from hex text such as `30 26 00 02 00 c0 00 02`. */
const hexCmd = (text: string): Uint8Array => cmd(...text.split(' ').map((b) => parseInt(b, 16)));

/** An 8-byte command from its bytes. */
const cmd = (...b: number[]): Uint8Array => {
  if (b.length !== 8) throw new Error('a command is 8 bytes');
  return new Uint8Array(b);
};

const TITLE: DvdLocation = { domain: 'tt', vts: 1, title: 1, vtsTitle: 1, pgc: 1, program: 2, cell: 3, nextPgc: 4, prevPgc: 0, goUpPgc: 5 };

function vm(): DvdVm {
  const v = new DvdVm({ menuLanguage: 'en', audioLanguage: 'ja', subpictureLanguage: 'fr', country: 'US', random: () => 0.5 });
  v.setLocation(TITLE);
  return v;
}

describe('registers', () => {
  it('starts the player settings from the options and the rest at their defaults', () => {
    const v = new DvdVm({ menuLanguage: 'de', audioLanguage: 'ja', subpictureLanguage: 'fr', country: 'GB' });
    expect(v.sprm(0)).toBe(languageCode('de'));
    expect(v.sprm(16)).toBe(languageCode('ja'));
    expect(v.sprm(18)).toBe(languageCode('fr'));
    expect(v.sprm(12)).toBe(('G'.charCodeAt(0) << 8) | 'B'.charCodeAt(0));
    expect(v.sprm(1)).toBe(15);
    expect(v.sprm(2)).toBe(62);
    expect(v.sprm(3)).toBe(1);
    expect(v.sprm(4)).toBe(1);
    expect(v.sprm(7)).toBe(1);
    expect(v.sprm(8)).toBe(1 << 10);
    expect(v.sprm(13)).toBe(15);
    expect(v.sprm(20)).toBe(0xff);
    for (let i = 0; i < 16; i++) expect(v.gprm(i)).toBe(0);
  });

  it('leaves unset languages unspecified', () => {
    const v = new DvdVm();
    expect(v.sprm(0)).toBe(languageCode('en'));
    expect(v.sprm(16)).toBe(0xffff);
    expect(v.sprm(18)).toBe(0xffff);
    expect(v.sprm(12)).toBe(0xffff);
  });

  it('reflects the title location in SPRM 4 to 7, and keeps them in a menu', () => {
    const v = new DvdVm();
    v.setLocation({ domain: 'tt', vts: 2, title: 3, vtsTitle: 1, pgc: 2, program: 4, cell: 5 });
    expect([v.sprm(4), v.sprm(5), v.sprm(6), v.sprm(7)]).toEqual([3, 1, 2, 4]);
    v.setLocation({ domain: 'vmgm', vts: 0, title: 0, vtsTitle: 0, pgc: 1, program: 1, cell: 1 });
    expect([v.sprm(4), v.sprm(5), v.sprm(6), v.sprm(7)]).toEqual([3, 1, 2, 4]);
    expect(v.location.domain).toBe('vmgm');
  });

  it('counts a GPRM in counter mode once a second, from tick', () => {
    const v = vm();
    // SetGPRMMD g3 = 10, counter mode: 53 00 00 0a 00 83 00 00 (immediate, value 10, counter bit, register 3).
    expect(v.run([cmd(0x53, 0x00, 0x00, 0x0a, 0x00, 0x83, 0x00, 0x00)], 0)).toEqual({ kind: 'next' });
    expect(v.gprm(3)).toBe(10);
    v.tick(1);
    v.tick(2.5);
    expect(v.gprm(3)).toBe(13);
    // A Set on a counter restarts it from the new value.
    v.run([cmd(0x71, 0x00, 0x00, 0x03, 0x00, 0x64, 0x00, 0x00)], 0);
    expect(v.gprm(3)).toBe(100);
    v.tick(1);
    expect(v.gprm(3)).toBe(101);
    // Back to register mode: the value stops.
    v.run([cmd(0x53, 0x00, 0x00, 0x05, 0x00, 0x03, 0x00, 0x00)], 0);
    v.tick(10);
    expect(v.gprm(3)).toBe(5);
  });

  it('snapshots and loads every register, the location and the resume information', () => {
    const v = vm();
    v.setGprm(1, 1234);
    v.run([cmd(0x53, 0x00, 0x00, 0x02, 0x00, 0x82, 0x00, 0x00)], 0); // g2 counter from 2
    v.tick(3);
    v.run([cmd(0x30, 0x08, 0x00, 0x00, 0x02, 0x42, 0x00, 0x00)], 0); // CallSS VMGM title menu, resume cell 2
    const snap = JSON.parse(JSON.stringify(v.snapshot()));
    const w = new DvdVm();
    w.load(snap);
    expect(w.gprm(1)).toBe(1234);
    expect(w.gprm(2)).toBe(5);
    w.tick(1);
    expect(w.gprm(2)).toBe(6);
    expect(w.location).toEqual(v.location);
    expect(w.resume).toEqual(v.resume);
    for (let i = 0; i < 24; i++) expect(w.sprm(i)).toBe(v.sprm(i));
  });
});

describe('special commands', () => {
  it('runs NOP and reaches the end of the list', () => {
    expect(vm().run([cmd(0, 0, 0, 0, 0, 0, 0, 0)], 0)).toEqual({ kind: 'next' });
  });

  it('starts at the given index', () => {
    const v = vm();
    const list = [cmd(0x30, 0x01, 0, 0, 0, 0, 0, 0), cmd(0x71, 0x00, 0x00, 0x00, 0x00, 0x07, 0, 0)];
    expect(v.run(list, 1)).toEqual({ kind: 'next' });
    expect(v.gprm(0)).toBe(7);
  });

  it('goes to a line (1-based) and breaks', () => {
    const v = vm();
    const list = [
      cmd(0x00, 0x01, 0, 0, 0, 0, 0, 0x03), // goto 3
      cmd(0x71, 0x00, 0x00, 0x00, 0x00, 0x01, 0, 0), // g0 = 1 (skipped)
      cmd(0x71, 0x00, 0x00, 0x01, 0x00, 0x02, 0, 0), // g1 = 2
      cmd(0x00, 0x02, 0, 0, 0, 0, 0, 0), // break
      cmd(0x71, 0x00, 0x00, 0x02, 0x00, 0x03, 0, 0), // g2 = 3 (never)
    ];
    expect(v.run(list, 0)).toEqual({ kind: 'next' });
    expect([v.gprm(0), v.gprm(1), v.gprm(2)]).toEqual([0, 2, 0]);
  });

  it('goes to a line only when its compare holds', () => {
    const v = vm();
    v.setGprm(0, 5);
    // if (g0 == 5) goto 3: I flag (bit 7 of byte 1) with EQ (2) and Goto (1).
    const list = (value: number) => [
      cmd(0x00, 0xa1, 0x00, 0x00, 0x00, value, 0x00, 0x03),
      cmd(0x71, 0x00, 0x00, 0x01, 0x00, 0x01, 0, 0),
      cmd(0x00, 0x00, 0, 0, 0, 0, 0, 0),
    ];
    v.run(list(5), 0);
    expect(v.gprm(1)).toBe(0);
    v.run(list(6), 0);
    expect(v.gprm(1)).toBe(1);
  });

  it('refuses a goto out of the list', () => {
    expect(vm().run([cmd(0x00, 0x01, 0, 0, 0, 0, 0, 0x09)], 0).kind).toBe('error');
    expect(vm().run([cmd(0x00, 0x01, 0, 0, 0, 0, 0, 0x00)], 0).kind).toBe('error');
  });

  it('stops an endless loop with an error', () => {
    expect(vm().run([cmd(0x00, 0x01, 0, 0, 0, 0, 0, 0x01)], 0).kind).toBe('error');
  });

  it('sets the temporary parental level and goes to the line', () => {
    const v = vm();
    const list = [cmd(0x00, 0x03, 0, 0, 0, 0, 0x04, 0x03), cmd(0x71, 0x00, 0x00, 0x00, 0x00, 0x01, 0, 0), cmd(0, 0, 0, 0, 0, 0, 0, 0)];
    expect(v.run(list, 0)).toEqual({ kind: 'next' });
    expect(v.sprm(13)).toBe(4);
    expect(v.gprm(0)).toBe(0);
  });

  it('answers an unknown command with an error, never a throw', () => {
    expect(vm().run([cmd(0xe0, 0, 0, 0, 0, 0, 0, 0)], 0).kind).toBe('error'); // type 7
    expect(vm().run([cmd(0x00, 0x0c, 0, 0, 0, 0, 0, 0)], 0).kind).toBe('error'); // special 12
    expect(vm().run([cmd(0x20, 0x02, 0, 0, 0, 0, 0, 0)], 0).kind).toBe('error'); // link 2
    expect(vm().run([cmd(0x30, 0x04, 0, 0, 0, 0, 0, 0)], 0).kind).toBe('error'); // jump 4
    expect(vm().run([cmd(0x20, 0x01, 0, 0, 0, 0, 0, 0x04)], 0).kind).toBe('error'); // LinkSIns 4
    expect(vm().run([cmd(0x5f, 0, 0, 0, 0, 0, 0, 0)], 0).kind).toBe('error'); // SetSystem 15
    expect(vm().run([cmd(0x7f, 0, 0, 0, 0, 0, 0, 0)], 0).kind).toBe('error'); // Set 15
    expect(vm().run([new Uint8Array(4)], 0).kind).toBe('error'); // short
  });
});

describe('links', () => {
  /** A LinkSIns with its sub-instruction and button. */
  const sins = (sub: number, button = 0) => cmd(0x20, 0x01, 0, 0, 0, 0, button << 2, sub);

  it('resolves the cell, program and PGC links against the location', () => {
    const cases: Array<[number, unknown]> = [
      [1, { kind: 'cell', cell: 3 }],
      [2, { kind: 'cell', cell: 4 }],
      [3, { kind: 'cell', cell: 2 }],
      [5, { kind: 'program', program: 2 }],
      [6, { kind: 'program', program: 3 }],
      [7, { kind: 'program', program: 1 }],
      [9, { kind: 'pgc', pgc: 1 }],
      [10, { kind: 'pgc', pgc: 4 }],
      [12, { kind: 'pgc', pgc: 5 }],
      [13, { kind: 'tail' }],
    ];
    for (const [sub, target] of cases) expect(vm().run([sins(sub)], 0)).toEqual({ kind: 'link', target });
  });

  it('carries the button to highlight and sets SPRM 8', () => {
    const v = vm();
    expect(v.run([sins(2, 3)], 0)).toEqual({ kind: 'link', target: { kind: 'cell', cell: 4, button: 3 } });
    expect(v.sprm(8)).toBe(3 << 10);
  });

  it('skips a link to a PGC the chain does not have', () => {
    const v = vm();
    // LinkPrevPGC (prevPgc 0), then g0 = 1.
    expect(v.run([sins(11), cmd(0x71, 0x00, 0x00, 0x00, 0x00, 0x01, 0, 0)], 0)).toEqual({ kind: 'next' });
    expect(v.gprm(0)).toBe(1);
  });

  it('LinkNoLink only sets the button', () => {
    const v = vm();
    expect(v.run([sins(0, 2)], 0)).toEqual({ kind: 'next' });
    expect(v.sprm(8)).toBe(2 << 10);
  });

  it('links to a PGC, a PTT, a program and a cell by number', () => {
    expect(vm().run([cmd(0x20, 0x04, 0, 0, 0, 0, 0x01, 0x02)], 0)).toEqual({ kind: 'link', target: { kind: 'pgc', pgc: 0x102 } });
    expect(vm().run([cmd(0x20, 0x05, 0, 0, 0, 0, 0x08 | 0x01, 0x05)], 0)).toEqual({ kind: 'link', target: { kind: 'ptt', ptt: 0x105, button: 2 } });
    expect(vm().run([cmd(0x20, 0x06, 0, 0, 0, 0, 0x00, 0x03)], 0)).toEqual({ kind: 'link', target: { kind: 'program', program: 3 } });
    expect(vm().run([cmd(0x20, 0x07, 0, 0, 0, 0, 0x04, 0x02)], 0)).toEqual({ kind: 'link', target: { kind: 'cell', cell: 2, button: 1 } });
  });

  it('links only when the compare holds', () => {
    const v = vm();
    v.setGprm(2, 9);
    // if (g2 > 4) LinkPGCN 7: I flag, GT (5), LinkPGCN (4).
    const c = (n: number) => cmd(0x20, 0xd4, 0x00, 0x02, 0x00, n, 0x00, 0x07);
    expect(v.run([c(4)], 0)).toEqual({ kind: 'link', target: { kind: 'pgc', pgc: 7 } });
    expect(v.run([c(9)], 0)).toEqual({ kind: 'next' });
  });

  it('resumes the title a CallSS left, with its registers', () => {
    const v = vm();
    v.setGprm(0, 0);
    // CallSS VMGM title menu (0x42: VMGM, menu 2), resume cell 2.
    expect(v.run([cmd(0x30, 0x08, 0x00, 0x00, 0x02, 0x42, 0x00, 0x00)], 0)).toEqual({
      kind: 'jump',
      target: { kind: 'call', to: { kind: 'vmgMenu', menu: 'title' }, resumeCell: 2 },
    });
    expect(v.resume).toMatchObject({ location: TITLE, resumeCell: 2 });
    v.setLocation({ domain: 'vmgm', vts: 0, title: 0, vtsTitle: 0, pgc: 1, program: 1, cell: 1 });
    v.setSprm(8, 4 << 10);
    const result = v.run([sins(16)], 0);
    expect(result).toEqual({ kind: 'link', target: { kind: 'resume', resume: v.resume } });
    expect(v.location).toEqual(TITLE);
    expect(v.sprm(8)).toBe(1 << 10);
  });

  it('ignores RSM with nothing to resume', () => {
    expect(vm().run([sins(16)], 0)).toEqual({ kind: 'next' });
  });
});

describe('jumps and calls', () => {
  it('exits', () => {
    expect(vm().run([cmd(0x30, 0x01, 0, 0, 0, 0, 0, 0)], 0)).toEqual({ kind: 'exit' });
  });

  it('jumps to a title, a VTS title and a VTS PTT', () => {
    expect(vm().run([cmd(0x30, 0x02, 0, 0, 0, 0x05, 0, 0)], 0)).toEqual({ kind: 'jump', target: { kind: 'title', title: 5 } });
    expect(vm().run([cmd(0x30, 0x03, 0, 0, 0, 0x02, 0, 0)], 0)).toEqual({ kind: 'jump', target: { kind: 'vtsTitle', vtsTitle: 2 } });
    expect(vm().run([cmd(0x30, 0x05, 0x01, 0x05, 0x00, 0x02, 0, 0)], 0)).toEqual({ kind: 'jump', target: { kind: 'vtsPtt', vtsTitle: 2, ptt: 0x105 } });
  });

  it('jumps to first play, the VMG menus and a VTS menu', () => {
    expect(vm().run([cmd(0x30, 0x06, 0, 0, 0, 0x00, 0, 0)], 0)).toEqual({ kind: 'jump', target: { kind: 'firstPlay' } });
    expect(vm().run([cmd(0x30, 0x06, 0, 0, 0, 0x42, 0, 0)], 0)).toEqual({ kind: 'jump', target: { kind: 'vmgMenu', menu: 'title' } });
    expect(vm().run([cmd(0x30, 0x06, 0x00, 0x03, 0, 0xc0, 0, 0)], 0)).toEqual({ kind: 'jump', target: { kind: 'vmgPgc', pgc: 3 } });
    expect(vm().run([cmd(0x30, 0x06, 0x00, 0x01, 0x02, 0x83, 0, 0)], 0)).toEqual({
      kind: 'jump',
      target: { kind: 'vtsMenu', vts: 2, vtsTitle: 1, menu: 'root' },
    });
  });

  it('calls a VTS menu and keeps the resume information', () => {
    const v = vm();
    expect(v.run([cmd(0x30, 0x08, 0x00, 0x00, 0x00, 0x87, 0, 0)], 0)).toEqual({
      kind: 'jump',
      target: { kind: 'call', to: { kind: 'vtsMenu', vts: 1, vtsTitle: 1, menu: 'chapter' }, resumeCell: 0 },
    });
    expect(v.resume?.resumeCell).toBe(0);
  });

  it('keeps no resume information for a call from a menu', () => {
    const v = vm();
    v.setLocation({ domain: 'vmgm', vts: 0, title: 0, vtsTitle: 0, pgc: 1, program: 1, cell: 1 });
    v.run([cmd(0x30, 0x08, 0x00, 0x01, 0x01, 0xc0, 0, 0)], 0);
    expect(v.resume).toBeNull();
  });

  it('compares a jump’s registers in bytes 6 and 7', () => {
    // dvdauthor's `if (g0 <op> g2) jump vmgm menu 2;`, compiled: the jump's own operands fill bytes 2-5.
    const jump = { kind: 'jump', target: { kind: 'vmgPgc', pgc: 2 } };
    const cases: Array<[string, number, number, boolean]> = [
      ['30 26 00 02 00 c0 00 02', 3, 3, true],
      ['30 26 00 02 00 c0 00 02', 4, 3, false],
      ['30 36 00 02 00 c0 00 02', 3, 3, false],
      ['30 36 00 02 00 c0 00 02', 4, 3, true],
      ['30 46 00 02 00 c0 00 02', 3, 3, true],
      ['30 46 00 02 00 c0 00 02', 4, 3, true],
      ['30 46 00 02 00 c0 00 02', 2, 3, false],
      ['30 56 00 02 00 c0 00 02', 4, 3, true],
      ['30 56 00 02 00 c0 00 02', 3, 3, false],
      ['30 66 00 02 00 c0 00 02', 4, 3, false],
      ['30 66 00 02 00 c0 00 02', 3, 3, true],
      ['30 76 00 02 00 c0 00 02', 3, 3, false],
      ['30 76 00 02 00 c0 00 02', 4, 3, false],
      ['30 76 00 02 00 c0 00 02', 2, 3, true],
    ];
    for (const [bytes, g0, g2, taken] of cases) {
      const v = vm();
      v.setGprm(0, g0);
      v.setGprm(2, g2);
      expect(v.run([hexCmd(bytes)], 0), `${bytes} with g0=${g0}, g2=${g2}`).toEqual(taken ? jump : { kind: 'next' });
    }
  });

  it('compares a call’s registers in bytes 6 and 7, keeping the resume information only when it calls', () => {
    // if (g1 == g3) call vmgm pgc 1, resume cell 1.
    const call = hexCmd('30 28 00 01 01 c0 01 03');
    const v = vm();
    v.setGprm(1, 5);
    expect(v.run([call], 0)).toEqual({ kind: 'next' });
    expect(v.resume).toBeNull();
    v.setGprm(3, 5);
    expect(v.run([call], 0)).toEqual({ kind: 'jump', target: { kind: 'call', to: { kind: 'vmgPgc', pgc: 1 }, resumeCell: 1 } });
    expect(v.resume?.resumeCell).toBe(1);
  });

  it('refuses a menu id that names no menu', () => {
    expect(vm().run([cmd(0x30, 0x06, 0, 0, 0, 0x41, 0, 0)], 0).kind).toBe('error');
  });
});

describe('SetSystem', () => {
  it('sets the streams from immediates or registers, each only when flagged', () => {
    const v = vm();
    // SetSTN audio 2, subpicture 0x41, angle untouched: I flag set.
    v.run([cmd(0x51, 0x00, 0x00, 0x82, 0xc1, 0x00, 0, 0)], 0);
    expect([v.sprm(1), v.sprm(2), v.sprm(3)]).toEqual([2, 0x41, 1]);
    v.setGprm(4, 3);
    // From registers: angle from g4.
    v.run([cmd(0x41, 0x00, 0x00, 0x00, 0x00, 0x84, 0, 0)], 0);
    expect(v.sprm(3)).toBe(3);
  });

  it('sets the navigation timer and links to its PGC when it runs out', () => {
    const v = vm();
    v.run([cmd(0x52, 0x00, 0x00, 0x05, 0x00, 0x09, 0x00, 0x00)], 0);
    expect([v.sprm(9), v.sprm(10)]).toEqual([5, 9]);
    expect(v.tick(3)).toBeNull();
    expect(v.sprm(9)).toBe(2);
    expect(v.tick(2)).toEqual({ kind: 'link', target: { kind: 'pgc', pgc: 9 } });
    expect(v.sprm(9)).toBe(0);
    expect(v.tick(1)).toBeNull();
  });

  it('sets the navigation timer from a register, and carries a link in bytes 6-7', () => {
    const v = vm();
    v.setGprm(7, 30);
    // SetNVTMR g7, PGC 4; LinkPGN 2.
    expect(v.run([cmd(0x42, 0x06, 0x00, 0x07, 0x00, 0x04, 0x00, 0x02)], 0)).toEqual({ kind: 'link', target: { kind: 'program', program: 2 } });
    expect([v.sprm(9), v.sprm(10)]).toEqual([30, 4]);
  });

  it('refuses a compare and a link in one system set', () => {
    expect(vm().run([cmd(0x56, 0x26, 0x00, 0x00, 0x08, 0x00, 0x00, 0x01)], 0).kind).toBe('error');
  });

  it('runs the navigation timer only in a title', () => {
    const v = vm();
    v.run([cmd(0x52, 0x00, 0x00, 0x05, 0x00, 0x09, 0x00, 0x00)], 0);
    v.setLocation({ domain: 'vmgm', vts: 0, title: 0, vtsTitle: 0, pgc: 1, program: 1, cell: 1 });
    expect(v.tick(10)).toBeNull();
    expect(v.sprm(9)).toBe(5);
  });

  it('sets the karaoke mixing mode and the highlighted button', () => {
    const v = vm();
    // SetAMXMD: an immediate in bytes 4-5, or the GPRM in byte 5's low nibble.
    v.run([cmd(0x54, 0x00, 0x00, 0x00, 0x00, 0x12, 0, 0)], 0);
    expect(v.sprm(11)).toBe(0x12);
    v.setGprm(9, 0x21);
    v.run([cmd(0x44, 0x00, 0x00, 0x00, 0x00, 0x09, 0, 0)], 0);
    expect(v.sprm(11)).toBe(0x21);
    v.run([cmd(0x56, 0x00, 0x00, 0x00, 0x0c, 0x00, 0, 0)], 0);
    expect(v.sprm(8)).toBe(3 << 10);
    v.setGprm(6, 2 << 10);
    v.run([cmd(0x46, 0x00, 0x00, 0x00, 0x00, 0x06, 0, 0)], 0);
    expect(v.sprm(8)).toBe(2 << 10);
  });

  it('sets and links in one command, both only when the compare holds', () => {
    const v = vm();
    v.setGprm(0, 1);
    v.setGprm(1, 1);
    // SetHL_BTNN 2; LinkPGN 3 (no compare), then if (g0 == g1) SetHL_BTNN 4 (registers in bytes 6 and 7, no link).
    expect(v.run([cmd(0x56, 0x06, 0x00, 0x00, 0x08, 0x00, 0x00, 0x03)], 0)).toEqual({ kind: 'link', target: { kind: 'program', program: 3 } });
    expect(v.sprm(8)).toBe(2 << 10);
    v.setGprm(1, 2);
    // if (g0 == g1) SetHL_BTNN 4: EQ with registers 0 and 1.
    expect(v.run([cmd(0x56, 0x20, 0x00, 0x00, 0x10, 0x00, 0x00, 0x01)], 0)).toEqual({ kind: 'next' });
    expect(v.sprm(8)).toBe(2 << 10);
    v.setGprm(1, 1);
    expect(v.run([cmd(0x56, 0x20, 0x00, 0x00, 0x10, 0x00, 0x00, 0x01)], 0)).toEqual({ kind: 'next' });
    expect(v.sprm(8)).toBe(4 << 10);
  });
});

describe('Set', () => {
  /** g<reg> op= imm. */
  const setImm = (op: number, reg: number, value: number) => cmd(0x70 | op, 0x00, 0x00, reg, value >> 8, value & 0xff, 0, 0);
  /** g<reg> op= register. */
  const setReg = (op: number, reg: number, src: number) => cmd(0x60 | op, 0x00, 0x00, reg, 0x00, src, 0, 0);

  it('does the arithmetic, clamped to 16 bits', () => {
    const v = vm();
    const run = (c: Uint8Array) => {
      expect(v.run([c], 0)).toEqual({ kind: 'next' });
      return v.gprm(0);
    };
    expect(run(setImm(1, 0, 100))).toBe(100);
    expect(run(setImm(3, 0, 50))).toBe(150);
    expect(run(setImm(4, 0, 30))).toBe(120);
    expect(run(setImm(5, 0, 3))).toBe(360);
    expect(run(setImm(6, 0, 7))).toBe(51);
    expect(run(setImm(7, 0, 10))).toBe(1);
    expect(run(setImm(1, 0, 0xf0f0))).toBe(0xf0f0);
    expect(run(setImm(9, 0, 0xff00))).toBe(0xf000);
    expect(run(setImm(10, 0, 0x000f))).toBe(0xf00f);
    expect(run(setImm(11, 0, 0xffff))).toBe(0x0ff0);
    expect(run(setImm(3, 0, 0xffff))).toBe(0xffff);
    expect(run(setImm(1, 0, 5))).toBe(5);
    expect(run(setImm(4, 0, 9))).toBe(0);
    expect(run(setImm(1, 0, 300))).toBe(300);
    expect(run(setImm(5, 0, 300))).toBe(0xffff);
    expect(run(setImm(6, 0, 0))).toBe(0xffff);
    expect(run(setImm(7, 0, 0))).toBe(0xffff);
    // rnd: 1 to n, from the injected random (0.5).
    expect(run(setImm(8, 0, 10))).toBe(6);
  });

  it('reads a GPRM or an SPRM as the source and swaps two GPRMs', () => {
    const v = vm();
    v.setGprm(1, 9);
    v.run([setReg(1, 0, 0x01)], 0);
    expect(v.gprm(0)).toBe(9);
    v.run([setReg(1, 2, 0x84)], 0); // SPRM 4, the title number
    expect(v.gprm(2)).toBe(1);
    v.setGprm(3, 7);
    v.run([setReg(2, 0, 0x03)], 0);
    expect([v.gprm(0), v.gprm(3)]).toEqual([7, 9]);
    // A swap with an immediate is meaningless.
    expect(v.run([setImm(2, 0, 3)], 0).kind).toBe('error');
  });

  it('sets only when the compare holds, and sets then links without one', () => {
    const v = vm();
    // if (g5 == n) g0 = 7: compare register in byte 2, its immediate in bytes 6-7.
    const c = (n: number) => cmd(0x71, 0xa0, 0x05, 0x00, 0x00, 0x07, 0x00, n);
    v.setGprm(5, 3);
    expect(v.run([c(3)], 0)).toEqual({ kind: 'next' });
    expect(v.gprm(0)).toBe(7);
    v.setGprm(0, 0);
    expect(v.run([c(4)], 0)).toEqual({ kind: 'next' });
    expect(v.gprm(0)).toBe(0);
    // A compare and a link both need bytes 6-7: refused.
    expect(v.run([cmd(0x71, 0xa4, 0x05, 0x00, 0x00, 0x07, 0x00, 0x03)], 0).kind).toBe('error');
    // No compare: set, then link.
    expect(v.run([cmd(0x71, 0x06, 0x00, 0x01, 0x00, 0x08, 0x00, 0x02)], 0)).toEqual({ kind: 'link', target: { kind: 'program', program: 2 } });
    expect(v.gprm(1)).toBe(8);
  });

  it('set, then compare the result and link (type 4)', () => {
    const v = vm();
    v.setGprm(2, 4);
    // g2 += 1; if (g2 == 5) LinkNextPG.
    const c = (n: number) => cmd(0x93, 0xa2, 0x00, 0x01, 0x00, n, 0x00, 0x06);
    expect(v.run([c(5)], 0)).toEqual({ kind: 'link', target: { kind: 'program', program: 3 } });
    expect(v.gprm(2)).toBe(5);
    expect(v.run([c(5)], 0)).toEqual({ kind: 'next' });
    expect(v.gprm(2)).toBe(6);
  });

  it('compare, then set and link (type 5)', () => {
    const v = vm();
    v.setGprm(4, 4);
    // if (g4 == g3) { g2 = 9; LinkTopCell }: immediate source in bytes 2-3, compare registers in bytes 4 and 5.
    const c = cmd(0xb1, 0x22, 0x00, 0x09, 0x04, 0x03, 0x00, 0x01);
    v.setGprm(3, 5);
    expect(v.run([c], 0)).toEqual({ kind: 'next' });
    expect(v.gprm(2)).toBe(0);
    v.setGprm(3, 4);
    expect(v.run([c], 0)).toEqual({ kind: 'link', target: { kind: 'cell', cell: 3 } });
    expect(v.gprm(2)).toBe(9);
    // if (g3 == n) { g2 += g5; LinkNextCell }: register source in byte 2, compare register in byte 3, immediate in 4-5.
    v.setGprm(5, 1);
    const d = (n: number) => cmd(0xa3, 0xa2, 0x05, 0x03, 0x00, n, 0x00, 0x02);
    expect(v.run([d(9)], 0)).toEqual({ kind: 'next' });
    expect(v.run([d(4)], 0)).toEqual({ kind: 'link', target: { kind: 'cell', cell: 4 } });
    expect(v.gprm(2)).toBe(10);
    // An immediate source with an immediate compare has no room: refused.
    expect(v.run([cmd(0xb1, 0xa2, 0x00, 0x09, 0x00, 0x04, 0x00, 0x01)], 0).kind).toBe('error');
  });

  it('compare and set, then always link (type 6)', () => {
    const v = vm();
    v.setGprm(4, 4);
    // if (g4 == g3) g2 = 9; LinkTailPGC.
    const c = cmd(0xd1, 0x22, 0x00, 0x09, 0x04, 0x03, 0x00, 0x0d);
    v.setGprm(3, 5);
    expect(v.run([c], 0)).toEqual({ kind: 'link', target: { kind: 'tail' } });
    expect(v.gprm(2)).toBe(0);
    v.setGprm(3, 4);
    expect(v.run([c], 0)).toEqual({ kind: 'link', target: { kind: 'tail' } });
    expect(v.gprm(2)).toBe(9);
  });
});

describe('compares', () => {
  it('evaluates eq, ne, ge, gt, le, lt and the bitwise and', () => {
    // if (g0 <op> imm) g1 = 1, then read g1. Compares live in type 0 Goto here: goto 3 skips the set.
    const holds = (op: number, a: number, b: number): boolean => {
      const v = vm();
      v.setGprm(0, a);
      v.run([cmd(0x00, 0x81 | (op << 4), 0x00, 0x00, b >> 8, b & 0xff, 0x00, 0x03), cmd(0x71, 0, 0, 1, 0, 1, 0, 0), cmd(0, 0, 0, 0, 0, 0, 0, 0)], 0);
      return v.gprm(1) === 0;
    };
    expect([holds(1, 6, 4), holds(1, 6, 1)]).toEqual([true, false]);
    expect([holds(2, 3, 3), holds(2, 3, 4)]).toEqual([true, false]);
    expect([holds(3, 3, 4), holds(3, 3, 3)]).toEqual([true, false]);
    expect([holds(4, 4, 4), holds(4, 3, 4)]).toEqual([true, false]);
    expect([holds(5, 5, 4), holds(5, 4, 4)]).toEqual([true, false]);
    expect([holds(6, 4, 4), holds(6, 5, 4)]).toEqual([true, false]);
    expect([holds(7, 3, 4), holds(7, 4, 4)]).toEqual([true, false]);
  });

  it('compares two registers', () => {
    const v = vm();
    v.setGprm(0, 3);
    v.setGprm(4, 3);
    // if (g0 == g4) LinkPGN 2: no I flag, register in byte 5.
    expect(v.run([cmd(0x20, 0x26, 0x00, 0x00, 0x00, 0x04, 0x00, 0x02)], 0)).toEqual({ kind: 'link', target: { kind: 'program', program: 2 } });
  });
});

describe('the synthetic DVD', () => {
  const dir = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd/VIDEO_TS');
  const file = (name: string): Uint8Array => new Uint8Array(readFileSync(resolve(dir, name)));
  const vmg = parseVmg(file('VIDEO_TS.IFO'));
  const vts1 = parseVts(file('VTS_01_0.IFO'));

  async function menuButtons() {
    const reader = new PsReader(async (path, offset, length) => file(path).slice(offset, offset + length), [
      { path: 'VIDEO_TS.VOB', size: statSync(resolve(dir, 'VIDEO_TS.VOB')).size },
    ]);
    const units: PsUnit[] = [];
    for await (const u of reader.units(0, file('VIDEO_TS.VOB').length / 2048 - 1)) units.push(u);
    return parsePci(units.find((u) => u.kind === 'nav' && u.substream === 0)!.data).highlight.buttons;
  }

  it('first play jumps to the VMG menu', () => {
    const v = new DvdVm();
    v.setLocation({ domain: 'fp', vts: 0, title: 0, vtsTitle: 0, pgc: 0, program: 0, cell: 0 });
    expect(v.run([...vmg.firstPlayPgc!.preCommands], 0)).toEqual({ kind: 'jump', target: { kind: 'vmgPgc', pgc: 1 } });
  });

  it('the menu’s pre command highlights button 1, and button 1 jumps to title 1', async () => {
    const v = new DvdVm();
    v.setLocation({ domain: 'vmgm', vts: 0, title: 0, vtsTitle: 0, pgc: 1, program: 1, cell: 1 });
    v.setSprm(8, 2 << 10);
    expect(v.run([...vmg.menuUnits[0]!.pgcs[0]!.pgc.preCommands], 0)).toEqual({ kind: 'next' });
    expect(v.sprm(8)).toBe(1 << 10);
    const buttons = await menuButtons();
    expect(v.run([buttons[0]!.command], 0)).toEqual({ kind: 'jump', target: { kind: 'title', title: 1 } });
    expect(v.run([buttons[1]!.command], 0)).toEqual({ kind: 'jump', target: { kind: 'title', title: 2 } });
  });

  it('title 1’s post command calls the menu back, keeping where to resume', () => {
    const v = new DvdVm();
    const at: DvdLocation = { domain: 'tt', vts: 1, title: 1, vtsTitle: 1, pgc: 1, program: 3, cell: 4 };
    v.setLocation(at);
    expect(v.run([...vts1.pgcs[0]!.pgc.postCommands], 0)).toEqual({
      kind: 'jump',
      target: { kind: 'call', to: { kind: 'vmgPgc', pgc: 1 }, resumeCell: 1 },
    });
    expect(v.resume).toMatchObject({ location: at, resumeCell: 1 });
  });
});
