// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The stream selection procedures of a Blu-ray player, where libbluray (`stream-psrs.ts`) matches the language only:
 * which audio stream (PSR1) and which subtitle stream (PSR2) play when a playlist starts and at each play item, as
 * the format's public descriptions give them (Panasonic's US7672570B2, "Procedure when playback condition is
 * changed"). A register that names a stream the play item has and the player can play is kept; any other is set to
 * the best stream by capability, language and, for audio, surround.
 */
import type { StreamEntry } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { PSR, type RegisterFile } from '../hdmv/registers';
import { langToUint32 } from './stream-psrs';

/** PSR2's display flag. */
const DISPLAY_FLAG = 0x80000000;
/** PSR1 when no audio stream can be played. */
const AUDIO_UNDEFINED = 0xff;
/** PSR2's stream number when no subtitle stream can be played. */
const PG_UNDEFINED = 0xfff;
/** A language register with no preference. */
const NO_LANGUAGE = 0xffffff;

/**
 * What the procedures ask of the player: which streams it can play, and the viewer's setting for showing subtitles.
 * Without rules the callers keep libbluray's selection.
 */
export interface StreamRules {
  /** Whether the player can play this audio stream (its codec is decoded, it is read from the play item's clip). */
  playableAudio(entry: StreamEntry): boolean;
  /** Whether the player can show this PG or text subtitle stream. */
  playableSubtitle(entry: StreamEntry): boolean;
  /**
   * `auto`: when a playlist starts and its subtitle stream had to be chosen, subtitles are shown when the stream is
   * in the preferred subtitle language and the sound is not; `disc`: the display flag is never changed here.
   */
  readonly subtitleDisplay: 'auto' | 'disc';
}

// PSR15's stereo and surround bits per codec (BLURAY_ACAP_*), as `disc/capabilities.ts` sets them.
const SURROUND_LPCM_48 = 0x0002;
const SURROUND_LPCM_192 = 0x0008;
const SURROUND_DD_PLUS = 0x0020;
const SURROUND_DTS_CORE = 0x0200;
const SURROUND_DTS_EXTENSION = 0x0800;
const SURROUND_DOLBY_DIGITAL = 0x2000;
const SURROUND_MLP = 0x8000;

/** Audio `format` codes with more than two channels: multichannel, and a stereo core with a multichannel extension. */
const SURROUND_FORMATS: ReadonlySet<number> = new Set([6, 12]);
/** Audio `rate` codes above 48 kHz (96 kHz, 192 kHz and the combinations with a 48 kHz core). */
const HIGH_RATES: ReadonlySet<number> = new Set([4, 5, 12, 14]);

/**
 * Condition (c): the stream is surround and the player has surround output for its codec (PSR15). A lossless stream
 * counts with its core's capability too, since the core plays in surround where the whole stream is not decoded.
 */
function surround(psr15: number, entry: StreamEntry): boolean {
  if (!SURROUND_FORMATS.has(entry.format)) return false;
  switch (entry.codingType) {
    case CodingType.LPCM: return (psr15 & (HIGH_RATES.has(entry.rate) ? SURROUND_LPCM_192 : SURROUND_LPCM_48)) !== 0;
    case CodingType.AC3: return (psr15 & SURROUND_DOLBY_DIGITAL) !== 0;
    case CodingType.EAC3: return (psr15 & SURROUND_DD_PLUS) !== 0;
    case CodingType.TRUEHD: return (psr15 & (SURROUND_MLP | SURROUND_DOLBY_DIGITAL)) !== 0;
    case CodingType.DTS: return (psr15 & SURROUND_DTS_CORE) !== 0;
    case CodingType.DTSHD:
    case CodingType.DTSHD_MASTER: return (psr15 & (SURROUND_DTS_EXTENSION | SURROUND_DTS_CORE)) !== 0;
    default: return false;
  }
}

/**
 * The audio stream (1-based) the procedure sets when PSR1 has to change: the first, in the table's order, of the
 * streams that are playable, in the preferred audio language (PSR16) and surround on a surround output; else playable
 * and in the language; else playable and surround; else playable. Null when none is playable.
 *
 * One departure: with no preferred language (the viewer's Auto, which a player's settings never are), surround does
 * not count and the first playable stream is chosen. A disc lists its own first choice first, and surround alone
 * would start a disc with a stereo original and a surround dub on the dub.
 */
export function chooseAudioStream(regs: RegisterFile, audio: readonly StreamEntry[], rules: StreamRules): number | null {
  const language = regs.psrRead(PSR.AUDIO_LANG);
  const psr15 = regs.psrRead(PSR.AUDIO_CAP);
  let best = -1;
  let bestScore = -1;
  audio.forEach((entry, i) => {
    if (!rules.playableAudio(entry)) return;
    const score = language === NO_LANGUAGE ? 0 : (langToUint32(entry.lang) === language ? 2 : 0) + (surround(psr15, entry) ? 1 : 0);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best >= 0 ? best + 1 : null;
}

/**
 * The procedure for PSR1 as a playlist starts and at each play item: kept when the table is empty, or when it names
 * a stream of the table that the player can play; else set to `chooseAudioStream`'s, or to 0xFF (undefined) when no
 * stream is playable.
 */
export function selectAudioStream(regs: RegisterFile, audio: readonly StreamEntry[], rules: StreamRules): void {
  if (audio.length === 0) return;
  const current = regs.psrRead(PSR.PRIMARY_AUDIO_ID) & 0xff;
  const entry = current >= 1 ? audio[current - 1] : undefined;
  if (entry && rules.playableAudio(entry)) return;
  regs.psrWrite(PSR.PRIMARY_AUDIO_ID, chooseAudioStream(regs, audio, rules) ?? AUDIO_UNDEFINED);
}

/**
 * The subtitle stream (1-based) the procedure sets when PSR2 has to change: the first, in the table's order, of the
 * streams the player can show in the preferred subtitle language (PSR17); else the first it can show. PG and text
 * subtitle streams rank alike. Null when it can show none.
 */
export function chooseSubtitleStream(regs: RegisterFile, pg: readonly StreamEntry[], rules: StreamRules): number | null {
  const language = regs.psrRead(PSR.PG_AND_SUB_LANG);
  const inLanguage = pg.findIndex((entry) => rules.playableSubtitle(entry) && langToUint32(entry.lang) === language);
  const at = inLanguage >= 0 ? inLanguage : pg.findIndex((entry) => rules.playableSubtitle(entry));
  return at >= 0 ? at + 1 : null;
}

/**
 * The procedure for PSR2's stream number as a playlist starts and at each play item: kept when the table is empty,
 * or when it names a stream of the table that the player can show; else set to `chooseSubtitleStream`'s, or to 0xFFF
 * when it can show none. The procedure itself leaves the display flag alone.
 *
 * With `playlistStart`, the `auto` display setting and a preferred subtitle language, a stream chosen here also
 * sets the flag, as a player's "Auto" subtitle setting does: shown when the chosen stream is in the preferred
 * language and the audio stream PSR1 names (of `audio`) is not. A stream the disc or the viewer had already chosen
 * keeps the flag it has, and so does every later play item.
 */
export function selectSubtitleStream(
  regs: RegisterFile, pg: readonly StreamEntry[], audio: readonly StreamEntry[], rules: StreamRules, playlistStart: boolean,
): void {
  if (pg.length === 0) return;
  const current = regs.psrRead(PSR.PG_STREAM) & 0xfff;
  const entry = current >= 1 ? pg[current - 1] : undefined;
  if (entry && rules.playableSubtitle(entry)) return;
  const chosen = chooseSubtitleStream(regs, pg, rules);
  const language = regs.psrRead(PSR.PG_AND_SUB_LANG);
  if (chosen === null || !playlistStart || rules.subtitleDisplay !== 'auto' || language === NO_LANGUAGE) {
    regs.psrWriteBits(PSR.PG_STREAM, chosen ?? PG_UNDEFINED, 0xfff);
    return;
  }
  const playing = audio[(regs.psrRead(PSR.PRIMARY_AUDIO_ID) & 0xff) - 1];
  const show = langToUint32(pg[chosen - 1]!.lang) === language && (!playing || langToUint32(playing.lang) !== language);
  regs.psrWriteBits(PSR.PG_STREAM, (chosen | (show ? DISPLAY_FLAG : 0)) >>> 0, (DISPLAY_FLAG | 0xfff) >>> 0);
}
