// SPDX-License-Identifier: LGPL-3.0-or-later
import type { IndexBdmv } from '@seikou/bdmv/index-parser';
import { PSR, type RegisterFile } from '../hdmv/registers';

/**
 * What the player and what it plays through can really do, as far as a disc can ask: the facts its capability
 * registers are set from (`applyCapabilities`).
 * @internal
 */
export interface PlayerCapabilities {
  /** The display reports high dynamic range (the page's `(dynamic-range: high)`). */
  readonly displayHdr: boolean;
  /** The audio output's channels (2, 6 or 8); 0 while there is no output. */
  readonly outputChannels: number;
  /** TrueHD and DTS-HD are decoded whole; else only their cores (the constrained memory profile). */
  readonly losslessAudio: boolean;
  /** A 3D output is chosen and the device decodes a 3D pair in time: the player and its display count as 3D. */
  readonly stereo?: boolean;
}

// PSR15's fields, as libbluray's player_settings.h names them (BLURAY_ACAP_*): a pair of bits per codec, stereo only
// or surround, neither meaning not supported for the codecs that may be.
const ACAP = {
  lpcm48: [0x0001, 0x0002],
  lpcm192: [0x0004, 0x0008],
  ddPlus: [0x0010, 0x0020],
  ddPlusDependent: [0x0040, 0x0080],
  dtsHdCore: [0x0100, 0x0200],
  dtsHdExtension: [0x0400, 0x0800],
  dolbyDigital: [0x1000, 0x2000],
  mlp: [0x4000, 0x8000],
} as const;

// PSR25 to PSR27 on an Ultra HD disc. The BD-ROM specification is not public and libbluray writes all ones with a
// TODO; these bit meanings are the ones Kodi's Blu-ray input sets (xbmc DVDInputStreamBluray.cpp,
// ApplyUHDCapabilities), found by its developers on discs whose programs test them. Bits Seikou never sets: Dolby
// Vision (PSR25 0x02, PSR26 0x04, PSR27 0x02), HLG (PSR25 0x04, PSR26 0x08) and HDR10+ (PSR25 0x20, PSR26 0x10,
// PSR27 0x20).
const PSR_UHD_CAP = 25;
const PSR_UHD_DISPLAY_CAP = 26;
const PSR_UHD_HDR_PREFER = 27;
/** PSR25: the player plays Ultra HD. */
const UHD_CAP_UHD = 0x01;
/** PSR26: the display takes an Ultra HD picture. */
const UHD_DISPLAY_UHD = 0x01;
/** PSR26: the display shows HDR10. */
const UHD_DISPLAY_HDR10 = 0x02;
/** PSR27: HDR10 is the preferred HDR format. */
const HDR_PREFER_HDR10 = 0x01;

/**
 * PSR15, the player capability for audio: surround for every codec when the output has more than two channels, else
 * stereo only; the DTS-HD extension and MLP (TrueHD) are not supported where only the cores are decoded.
 * @internal
 */
export function audioCapability(caps: PlayerCapabilities): number {
  const level = caps.outputChannels > 2 ? 1 : 0;
  let v = ACAP.lpcm48[level] | ACAP.lpcm192[level] | ACAP.ddPlus[level] | ACAP.ddPlusDependent[level] | ACAP.dtsHdCore[level] | ACAP.dolbyDigital[level];
  if (caps.losslessAudio) v |= ACAP.dtsHdExtension[level] | ACAP.mlp[level];
  return v;
}

// The 3D registers (PSR21, PSR23, PSR24) and the profiles, as libbluray's register.c sets them.
const OUTPUT_PREFER_3D = 1;
const PSR_DISPLAY_CAP = 23;
const PSR_3D_CAP = 24;
/** 1080p24 and 720p60 3D, 720p50 3D, and no 3D glasses classes required. */
const DISPLAY_3D = 0x01 | 0x02 | 0x04;
const PROFILE_2 = (0x03 << 16) | 0x0200;
const PROFILE_5 = (0x13 << 16) | 0x0240;

/**
 * Sets the registers a disc reads the player's abilities from to what Seikou can do, where libbluray's
 * `_fill_disc_info` (`applyDiscProfile`) answers yes to everything:
 *
 * - PSR15 from the audio output and what is decoded (`audioCapability`).
 * - An Ultra HD disc (index version 0300 or later) gets profile 6 as in libbluray, a player that plays Ultra HD
 *   (PSR25), a display that takes an Ultra HD picture (PSR26 bit 0: the picture is scaled to the window whatever its
 *   size, as a player's output scales for the television, and discs refuse to play without it), HDR10 on the display
 *   only when it reports HDR, and HDR10 as the preferred format. Never Dolby Vision, HLG or HDR10+.
 * - A 3D disc (index version 02xx with 3D content) is told of a 3D player and display only while `caps.stereo` holds:
 *   profile 5, 3D output preferred (PSR21), a display that takes 1080p24 and 720p 3D with no glasses classes needed
 *   (PSR23, as libbluray's `psr_init_3D` without interlaced 3D, which is not decoded) and PSR24 as libbluray sets it.
 *   Otherwise it stays a 2D player (profile 2, those registers at 0), which such a disc plays its 2D picture on.
 *
 * It may be called again when a fact changes (another display, the audio output attached): the registers are player
 * settings, which a program can't write.
 * @internal
 */
export function applyCapabilities(regs: RegisterFile, index: IndexBdmv, caps: PlayerCapabilities): void {
  const write = (psr: number, value: number): void => {
    if (regs.psrRead(psr) !== value >>> 0) regs.psrSettingWrite(psr, value);
  };
  write(PSR.AUDIO_CAP, audioCapability(caps));
  if (index.version < '0300' && index.version[1] === '2' && index.appInfo.contentExistFlag) {
    const on = caps.stereo === true;
    write(PSR.OUTPUT_PREFER, on ? OUTPUT_PREFER_3D : 0);
    write(PSR_DISPLAY_CAP, on ? DISPLAY_3D : 0);
    write(PSR_3D_CAP, on ? 0xffffffff : 0);
    write(PSR.PROFILE_VERSION, on ? PROFILE_5 : PROFILE_2);
  }
  if (index.version < '0300') return;
  if ((regs.psrRead(PSR.PROFILE_VERSION) & 0xffff) < 0x0300) regs.psrInitUhd(true);
  write(PSR_UHD_CAP, UHD_CAP_UHD);
  write(PSR_UHD_DISPLAY_CAP, UHD_DISPLAY_UHD | (caps.displayHdr ? UHD_DISPLAY_HDR10 : 0));
  write(PSR_UHD_HDR_PREFER, HDR_PREFER_HDR10);
}
