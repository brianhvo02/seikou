// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The channel layout an audio stream really carries, read from its own headers: the Blu-ray LPCM header's channel
 * assignment, AC-3's and E-AC-3's `acmod`, `lfeon` and `chanmap`, and the DTS core header's `AMODE`, `LFF` and channel
 * extension. The playlist's STN entry can't give it: its format code says 1, 2 or "multi-channel".
 */

/** How many channels a stream carries, `lfe` of them low-frequency effects channels. */
export interface AudioLayout {
  channels: number;
  lfe: number;
}

/** The layout as release names write it: full-range channels, a dot, LFE channels (`5.1`, `7.1`, `2.0`). */
export function layoutName(layout: AudioLayout): string {
  return `${layout.channels - layout.lfe}.${layout.lfe}`;
}

function bits(b: Uint8Array, bitPos: number, count: number): number {
  let v = 0;
  for (let i = 0; i < count; i++) {
    const p = bitPos + i;
    if (p >> 3 >= b.length) throw new Error('An audio header is cut short');
    v = v * 2 + ((b[p >> 3]! >> (7 - (p & 7))) & 1);
  }
  return v;
}

/**
 * Channels and LFE channels of each Blu-ray LPCM channel_assignment (the high four bits of the header's third byte):
 * 1 mono, 3 stereo, 4 3/0, 5 2/1, 6 3/1, 7 2/2, 8 3/2, 9 3/2 with LFE, 10 3/4, 11 3/4 with LFE.
 */
const LPCM_ASSIGNMENTS: Readonly<Record<number, AudioLayout>> = {
  1: { channels: 1, lfe: 0 },
  3: { channels: 2, lfe: 0 },
  4: { channels: 3, lfe: 0 },
  5: { channels: 3, lfe: 0 },
  6: { channels: 4, lfe: 0 },
  7: { channels: 4, lfe: 0 },
  8: { channels: 5, lfe: 0 },
  9: { channels: 6, lfe: 1 },
  10: { channels: 7, lfe: 0 },
  11: { channels: 8, lfe: 1 },
};

/** The layout of a Blu-ray LPCM PES payload, from its 4-byte header. Throws for a short payload or a reserved assignment. */
export function lpcmLayout(payload: Uint8Array): AudioLayout {
  if (payload.length < 4) throw new Error('An LPCM payload is shorter than its header');
  const assignment = payload[2]! >> 4;
  const layout = LPCM_ASSIGNMENTS[assignment];
  if (layout === undefined) throw new Error(`Reserved LPCM channel assignment ${assignment}`);
  return layout;
}

// Speakers as bits of a mask, so the channels of an E-AC-3 access unit's substreams can be joined.
const L = 1 << 0;
const C = 1 << 1;
const R = 1 << 2;
const LS = 1 << 3;
const RS = 1 << 4;
const LFE = 1 << 5;
/** The single surround channel of a 2/1 or 3/1 layout. */
const CS = 1 << 6;
const LFE2 = 1 << 21;

/** The speakers of each `acmod` (ATSC A/52 Table 5.8); 0 is two independent mono channels, counted as L and R. */
const ACMOD_SPEAKERS = [L | R, C, L | R, L | C | R, L | R | CS, L | C | R | CS, L | R | LS | RS, L | C | R | LS | RS];

/**
 * The speakers of each `chanmap` bit, most significant first (A/52 Annex E, Table E2.5): L, C, R, Ls, Rs, the Lc/Rc
 * pair, the Lrs/Rrs pair, Cs, Ts, the Lsd/Rsd pair, the Lw/Rw pair, the Lvh/Rvh pair, Cvh, the Lts/Rts pair, LFE2.
 */
const CHANMAP_SPEAKERS = [L, C, R, LS, RS, (1 << 7) | (1 << 8), (1 << 9) | (1 << 10), CS, 1 << 11, (1 << 12) | (1 << 13), (1 << 14) | (1 << 15), (1 << 16) | (1 << 17), 1 << 18, (1 << 19) | (1 << 20), LFE2];

function popcount(mask: number): number {
  let n = 0;
  for (let m = mask; m !== 0; m &= m - 1) n++;
  return n;
}

function layoutOf(mask: number): AudioLayout {
  return { channels: popcount(mask), lfe: popcount(mask & (LFE | LFE2)) };
}

/** AC-3 bit rates in kbit/s by `frmsizecod >> 1` (A/52 Table 5.18); at 48 kHz a frame is twice that many 16-bit words. */
const AC3_KBIT = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];

function checkSync(frame: Uint8Array, at: number): void {
  if (frame[at] !== 0x0b || frame[at + 1] !== 0x77) throw new Error('An AC-3 frame does not start with its sync word');
}

/** An AC-3 frame's speakers (A/52 §5.4.2: `acmod`, then `cmixlev`, `surmixlev` and `dsurmod` when present, then `lfeon`) and its size in bytes. */
function ac3Frame(frame: Uint8Array, at: number): { speakers: number; size: number } {
  checkSync(frame, at);
  const base = at * 8;
  const fscod = bits(frame, base + 32, 2);
  const frmsizecod = bits(frame, base + 34, 6);
  const kbit = AC3_KBIT[frmsizecod >> 1];
  if (fscod !== 0 || kbit === undefined) throw new Error('An AC-3 frame is not at 48 kHz or has a reserved size code');
  const acmod = bits(frame, base + 48, 3);
  let pos = base + 51;
  if ((acmod & 1) !== 0 && acmod !== 1) pos += 2; // cmixlev
  if ((acmod & 4) !== 0) pos += 2; // surmixlev
  if (acmod === 2) pos += 2; // dsurmod
  const lfeon = bits(frame, pos, 1);
  return { speakers: ACMOD_SPEAKERS[acmod]! | (lfeon ? LFE : 0), size: kbit * 4 };
}

/** The layout of an AC-3 frame, from its `acmod` and `lfeon`. Throws when the bytes are no AC-3 frame at 48 kHz. */
export function ac3Layout(frame: Uint8Array): AudioLayout {
  return layoutOf(ac3Frame(frame, 0).speakers);
}

/**
 * The layout of an E-AC-3 access unit: independent substream 0 and the dependent substreams after it, as `AudioFramer`
 * joins them. Each substream's speakers come from its `acmod` and `lfeon`, or from its `chanmap` when a dependent
 * substream has one (A/52 Annex E §E2.3.1); the unit carries every speaker any of them names, so a 5.1 independent
 * substream with a dependent one adding the back pair is 7.1. A first substream with an AC-3 `bsid` (10 or less) is
 * read as an AC-3 frame. Throws when the bytes are no such unit.
 */
export function eac3Layout(unit: Uint8Array): AudioLayout {
  let speakers = 0;
  let at = 0;
  while (at + 6 <= unit.length) {
    checkSync(unit, at);
    const base = at * 8;
    const bsid = bits(unit, base + 40, 5);
    if (bsid <= 10) {
      if (at > 0) break;
      const ac3 = ac3Frame(unit, at);
      speakers |= ac3.speakers;
      at += ac3.size;
      continue;
    }
    const strmtyp = bits(unit, base + 16, 2);
    // Another independent substream is another program: only the first one's channels are this stream's.
    if (at > 0 && strmtyp !== 1) break;
    const size = (bits(unit, base + 21, 11) + 1) * 2;
    const acmod = bits(unit, base + 36, 3);
    const lfeon = bits(unit, base + 39, 1);
    let pos = base + 50; // after syncword, strmtyp, substreamid, frmsiz, fscod, numblkscod, acmod, lfeon, bsid, dialnorm
    if (bits(unit, pos++, 1)) pos += 8; // compre, compr
    if (acmod === 0) {
      pos += 5; // dialnorm2
      if (bits(unit, pos++, 1)) pos += 8; // compr2e, compr2
    }
    let own = ACMOD_SPEAKERS[acmod]! | (lfeon ? LFE : 0);
    if (strmtyp === 1 && bits(unit, pos++, 1)) {
      const chanmap = bits(unit, pos, 16);
      own = 0;
      for (const [i, s] of CHANMAP_SPEAKERS.entries()) if ((chanmap >> (15 - i)) & 1) own |= s;
      if (lfeon) own |= LFE;
    }
    speakers |= own;
    at += size;
  }
  if (speakers === 0) throw new Error('An E-AC-3 access unit holds no substream');
  return layoutOf(speakers);
}

/** Channels of each DTS core `AMODE` (ETSI TS 102 114 Table 5-4); 16 and above are user defined. */
const DTS_AMODE_CHANNELS = [1, 2, 2, 2, 2, 3, 3, 4, 4, 5, 6, 6, 6, 7, 8, 8];

/**
 * The layout of a DTS core frame (16-bit big-endian, ETSI TS 102 114 §5.3.1): `AMODE`'s channels, one more for an
 * `XCh` channel extension (`EXT_AUDIO` set with `EXT_AUDIO_ID` 0, the 6.1 back centre), and the LFE channel when `LFF`
 * is set. Other extensions (XXCH, the DTS-HD substream) are not counted. Throws for no DTS core frame or a user-defined
 * `AMODE`.
 */
export function dtsLayout(frame: Uint8Array): AudioLayout {
  if (bits(frame, 0, 32) !== 0x7ffe8001) throw new Error('A DTS frame does not start with its sync word');
  const amode = bits(frame, 60, 6);
  const channels = DTS_AMODE_CHANNELS[amode];
  if (channels === undefined) throw new Error(`DTS channel arrangement ${amode} is user defined`);
  const extAudioId = bits(frame, 80, 3);
  const extAudio = bits(frame, 83, 1);
  const lff = bits(frame, 85, 2);
  const lfe = lff === 1 || lff === 2 ? 1 : 0;
  return { channels: channels + (extAudio === 1 && extAudioId === 0 ? 1 : 0) + lfe, lfe };
}
