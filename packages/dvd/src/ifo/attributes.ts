// SPDX-License-Identifier: LGPL-3.0-or-later
// Video, audio and subpicture attributes of the VMG menu, a title set's menus and its titles. Original code from the
// public description of the IFO attribute fields.
import type { IfoBytes } from './reader';
import { DvdParseError } from './reader';

/** A domain's video attributes (2 bytes). */
export interface DvdVideoAttributes {
  /** MPEG-1 or MPEG-2 video. */
  readonly coding: 'mpeg1' | 'mpeg2';
  /** The television system: 525/60 (NTSC) or 625/50 (PAL). */
  readonly system: 'ntsc' | 'pal';
  /** The display aspect ratio (the reserved values read as 4:3). */
  readonly aspect: '4:3' | '16:9';
  /** True when the player may not pan and scan this 16:9 video for a 4:3 display. */
  readonly panScanDisallowed: boolean;
  /** True when the player may not letterbox this 16:9 video for a 4:3 display. */
  readonly letterboxDisallowed: boolean;
  /** The coded picture width: 720, 704 or 352. */
  readonly width: number;
  /** The coded picture height: 480 or 576, or half that for the 352-wide half-height size. */
  readonly height: number;
  /** True when 4:3 video carries a letterboxed 16:9 picture. */
  readonly letterboxed: boolean;
  /** True for PAL video marked as film (camera when false). */
  readonly film: boolean;
  /** Line 21 closed captions in field 1 and field 2. */
  readonly closedCaptions: readonly [boolean, boolean];
}

/** An audio stream's coding, from the attribute's top three bits. */
export type DvdAudioCoding = 'ac3' | 'mpeg1' | 'mpeg2ext' | 'lpcm' | 'dts' | 'sdds' | 'unknown';

/** One audio stream's attributes (8 bytes). */
export interface DvdAudioAttributes {
  /** The coding. */
  readonly coding: DvdAudioCoding;
  /** The two-letter ISO 639 language code, or null when the stream names none. */
  readonly language: string | null;
  /** The language code extension (1 normal, 2 for the visually impaired, 3 and 4 director's comments, …). */
  readonly codeExtension: number;
  /** The channel count (1 to 8). */
  readonly channels: number;
  /** The sample rate: 48000 or 96000. */
  readonly sampleRate: number;
  /** LPCM's sample size (16, 20 or 24); null for other codings, where those bits hold the DRC flag. */
  readonly bitsPerSample: number | null;
  /** True when multichannel extension data follows. */
  readonly multichannelExtension: boolean;
  /** The application mode: 0 unspecified, 1 karaoke, 2 surround. */
  readonly applicationMode: number;
}

/** One subpicture stream's attributes (6 bytes). */
export interface DvdSubpictureAttributes {
  /** The coding mode (0 is the 2-bit RLE every disc uses). */
  readonly codingMode: number;
  /** The two-letter ISO 639 language code, or null when the stream names none. */
  readonly language: string | null;
  /** The language code extension (1 normal caption, 2 large, 3 for children, 5 closed caption, 9 forced, …). */
  readonly codeExtension: number;
}

/** A domain's attributes: video, then its audio and subpicture streams in stream-number order. */
export interface DvdDomainAttributes {
  /** The video. */
  readonly video: DvdVideoAttributes;
  /** The audio streams. */
  readonly audio: readonly DvdAudioAttributes[];
  /** The subpicture streams. */
  readonly subpictures: readonly DvdSubpictureAttributes[];
  /** The subpicture count the table states (menus: 0 or 1). */
  readonly subpictureCount: number;
}

const AUDIO_CODINGS: Record<number, DvdAudioCoding> = { 0: 'ac3', 2: 'mpeg1', 3: 'mpeg2ext', 4: 'lpcm', 6: 'dts', 7: 'sdds' };
const WIDTHS = [720, 704, 352, 352];

/** A language code at `at`, when the type bits say one is present and it holds two letters. */
function language(ifo: IfoBytes, typeBits: number, at: number, what: string): string | null {
  const code = ifo.ascii(at, 2, what);
  if (typeBits !== 1 || !/^[a-zA-Z]{2}$/.test(code)) return null;
  return code.toLowerCase();
}

/** Reads the 2-byte video attributes at `at`. @internal */
export function parseVideoAttributes(ifo: IfoBytes, at: number): DvdVideoAttributes {
  const what = 'video attributes';
  const a = ifo.u8(at, what);
  const b = ifo.u8(at + 1, what);
  const system = (a >> 4) & 3 ? 'pal' : 'ntsc';
  const size = (b >> 2) & 3;
  const fullHeight = system === 'pal' ? 576 : 480;
  return {
    coding: (a >> 6) & 3 ? 'mpeg2' : 'mpeg1',
    system,
    aspect: ((a >> 2) & 3) === 3 ? '16:9' : '4:3',
    panScanDisallowed: (a & 2) !== 0,
    letterboxDisallowed: (a & 1) !== 0,
    width: WIDTHS[size]!,
    height: size === 3 ? fullHeight / 2 : fullHeight,
    letterboxed: (b & 2) !== 0,
    film: (b & 1) !== 0,
    closedCaptions: [(b & 0x80) !== 0, (b & 0x40) !== 0],
  };
}

/** Reads one 8-byte audio attribute entry at `at`. @internal */
export function parseAudioAttributes(ifo: IfoBytes, at: number): DvdAudioAttributes {
  const what = 'audio attributes';
  const a = ifo.u8(at, what);
  const b = ifo.u8(at + 1, what);
  const coding = AUDIO_CODINGS[a >> 5] ?? 'unknown';
  const quant = b >> 6;
  return {
    coding,
    language: language(ifo, (a >> 2) & 3, at + 2, what),
    codeExtension: ifo.u8(at + 5, what),
    channels: (b & 7) + 1,
    sampleRate: ((b >> 4) & 3) === 1 ? 96000 : 48000,
    bitsPerSample: coding === 'lpcm' ? ([16, 20, 24][quant] ?? null) : null,
    multichannelExtension: (a & 0x10) !== 0,
    applicationMode: a & 3,
  };
}

/** Reads one 6-byte subpicture attribute entry at `at`. @internal */
export function parseSubpictureAttributes(ifo: IfoBytes, at: number): DvdSubpictureAttributes {
  const what = 'subpicture attributes';
  const a = ifo.u8(at, what);
  return { codingMode: a >> 5, language: language(ifo, a & 3, at + 2, what), codeExtension: ifo.u8(at + 5, what) };
}

/**
 * Reads a domain's attributes: video at `at`, the audio count at `at + 2` and its entries from `at + 4` (8 bytes each,
 * at most 8), the subpicture count at `at + 0x54` and its entries from `at + 0x56` (6 bytes each; a menu domain has room for one, so at most `maxSubs` are read).
 * @internal
 */
export function parseDomainAttributes(ifo: IfoBytes, at: number, maxSubs: number): DvdDomainAttributes {
  const video = parseVideoAttributes(ifo, at);
  const audioCount = ifo.u16(at + 2, 'audio stream count');
  if (audioCount > 8) throw new DvdParseError(`audio stream count ${audioCount} is above 8`);
  const audio = Array.from({ length: audioCount }, (_, i) => parseAudioAttributes(ifo, at + 4 + i * 8));
  const subpictureCount = ifo.u16(at + 0x54, 'subpicture stream count');
  if (subpictureCount > 32) throw new DvdParseError(`subpicture stream count ${subpictureCount} is above 32`);
  const subpictures = Array.from({ length: Math.min(subpictureCount, maxSubs) }, (_, i) => parseSubpictureAttributes(ifo, at + 0x56 + i * 6));
  return { video, audio, subpictures, subpictureCount };
}
