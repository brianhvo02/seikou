// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { IndexBdmv } from '@seikou/bdmv/index-parser';
import { RegisterFile } from '../hdmv/registers';
import { applyCapabilities, audioCapability, type PlayerCapabilities } from './capabilities';
import { applyDiscProfile } from './disc-profile';

const index = (version: string, contentExistFlag = false): IndexBdmv => ({ version, appInfo: { contentExistFlag, initialOutputModePreference: 1 } }) as unknown as IndexBdmv;
const desktop: PlayerCapabilities = { displayHdr: false, outputChannels: 2, losslessAudio: true };

describe('audioCapability', () => {
  it('says stereo only on a stereo output and surround on a 5.1 or 7.1 one', () => {
    expect(audioCapability(desktop)).toBe(0x0001 | 0x0004 | 0x0010 | 0x0040 | 0x0100 | 0x0400 | 0x1000 | 0x4000);
    expect(audioCapability({ ...desktop, outputChannels: 6 })).toBe(0x0002 | 0x0008 | 0x0020 | 0x0080 | 0x0200 | 0x0800 | 0x2000 | 0x8000);
    expect(audioCapability({ ...desktop, outputChannels: 8 })).toBe(audioCapability({ ...desktop, outputChannels: 6 }));
  });

  it('leaves out the DTS-HD extension and MLP where only cores are decoded, and treats no output as stereo', () => {
    expect(audioCapability({ displayHdr: false, outputChannels: 0, losslessAudio: false })).toBe(0x0001 | 0x0004 | 0x0010 | 0x0040 | 0x0100 | 0x1000);
  });
});

describe('applyCapabilities', () => {
  it('leaves a 3D disc on a 2D player, where libbluray makes it a 3D one', () => {
    const regs = new RegisterFile();
    applyCapabilities(regs, index('0240', true), desktop);
    expect([21, 22, 23, 24].map((p) => regs.psrRead(p))).toEqual([0, 0, 0, 0]);
    expect(regs.psrRead(31)).toBe((0x03 << 16) | 0x0200);
    const libbluray = new RegisterFile();
    applyDiscProfile(libbluray, index('0240', true));
    expect(libbluray.psrRead(31)).toBe((0x13 << 16) | 0x0240);
    expect(libbluray.psrRead(24)).toBe(0xffffffff);
  });

  it('tells a 3D disc the player and the display are 3D while a 3D output is chosen, and takes it back', () => {
    const regs = new RegisterFile();
    const disc = index('0200', true);
    applyCapabilities(regs, disc, { ...desktop, stereo: true });
    // as libbluray's psr_init_3D, without interlaced 3D, which the decoder does not decode
    expect(regs.psrRead(21)).toBe(1);
    expect(regs.psrRead(23)).toBe(0x01 | 0x02 | 0x04);
    expect(regs.psrRead(24)).toBe(0xffffffff);
    expect(regs.psrRead(31)).toBe((0x13 << 16) | 0x0240);
    applyCapabilities(regs, disc, desktop);
    expect([21, 23, 24].map((p) => regs.psrRead(p))).toEqual([0, 0, 0]);
    expect(regs.psrRead(31)).toBe((0x03 << 16) | 0x0200);
  });

  it('leaves a disc with no 3D content, and an Ultra HD disc, as they are with a 3D output chosen', () => {
    const plain = new RegisterFile();
    applyCapabilities(plain, index('0200', false), { ...desktop, stereo: true });
    expect([21, 23, 24].map((p) => plain.psrRead(p))).toEqual([0, 0, 0]);
    expect(plain.psrRead(31)).toBe((0x03 << 16) | 0x0200);
    const uhd = new RegisterFile();
    applyCapabilities(uhd, index('0300', true), { ...desktop, stereo: true });
    expect(uhd.psrRead(31)).toBe(0x0310);
    expect(uhd.psrRead(21)).toBe(0);
  });

  it('tells an Ultra HD disc what the player and the display do, and follows the display', () => {
    const regs = new RegisterFile();
    applyCapabilities(regs, index('0300'), desktop);
    expect(regs.psrRead(31)).toBe(0x0310);
    expect([25, 26, 27, 28].map((p) => regs.psrRead(p))).toEqual([0x01, 0x01, 0x01, 0]);
    const changes: number[] = [];
    regs.onPsrEvent((e) => {
      if (e.type === 'change') changes.push(e.psr);
    });
    applyCapabilities(regs, index('0300'), { ...desktop, displayHdr: true });
    expect(regs.psrRead(26)).toBe(0x03);
    expect(changes).toEqual([26]); // nothing else is written again
  });

  it('gives a Blu-ray no Ultra HD registers, and sets its audio capability', () => {
    const regs = new RegisterFile();
    applyCapabilities(regs, index('0200'), { ...desktop, outputChannels: 6 });
    expect([25, 26, 27].map((p) => regs.psrRead(p))).toEqual([0, 0, 0]);
    expect(regs.psrRead(15)).toBe(audioCapability({ ...desktop, outputChannels: 6 }));
    expect(regs.psrRead(31)).toBe((0x03 << 16) | 0x0200);
  });
});
