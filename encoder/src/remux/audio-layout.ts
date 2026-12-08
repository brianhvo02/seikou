// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The channel layout an audio stream really carries, read from its own headers: the Blu-ray LPCM header's channel
 * assignment, AC-3's and E-AC-3's `acmod`, `lfeon` and `chanmap`, the DTS core header's `AMODE`, `LFF` and channel
 * extension, the DTS-HD extension substream's first asset descriptor, and the channel assignments and substreams of a
 * TrueHD major sync. The playlist's STN entry can't give it: its format code says 1, 2 or "multi-channel".
 */

/** How many channels a stream carries, `lfe` of them low-frequency effects channels. */
export interface AudioLayout {
  channels: number;
  lfe: number;
  /** True for a stream that carries Atmos objects over its `channels`-channel bed; absent or false otherwise. */
  atmos?: boolean;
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

/** SYNCEXTSSH, the DTS-HD extension substream's sync word (ETSI TS 102 114 §7.4.1). */
const DTS_EXSS_SYNC = 0x64582025;
/**
 * The word a DTS:X stream carries inside its XLL extension. ETSI TS 102 114 does not define DTS:X; the word was
 * measured on a disc's DTS:X 7.1 track: every frame's XLL extension holds it, the same disc's plain DTS tracks never
 * do, and the track's asset descriptor names no asset type.
 */
const DTSX_MARKER = 0x02000850;
/** `nuCoreExtensionMask` bits of the coding components an asset carries in the extension substream (ETSI TS 102 114 Table 7-5). */
const EXSS_CORE = 0x010;
const EXSS_XBR = 0x020;
const EXSS_XXCH = 0x040;
const EXSS_X96 = 0x080;
const EXSS_LBR = 0x100;
const EXSS_XLL = 0x200;
/** `nuSpkrActivityMask` bits naming a speaker pair rather than one speaker (ETSI TS 102 114 Table 7-10): L/R, Ls/Rs, Lh/Rh, Lsr/Rsr, Lc/Rc, Lw/Rw, Lss/Rss, Lhs/Rhs, Lhr/Rhr. */
const DTS_PAIR_BITS = 0x0002 | 0x0004 | 0x0020 | 0x0040 | 0x0200 | 0x0400 | 0x0800 | 0x2000 | 0x8000;
/** `nuSpkrActivityMask`'s LFE bits: LFE1 and LFE2. */
const DTS_LFE_BITS = 0x0008 | 0x1000;

/** The speakers a `nuSpkrActivityMask` names, a pair bit counting two. */
function dtsSpeakers(mask: number): number {
  return popcount(mask) + popcount(mask & DTS_PAIR_BITS);
}

/** A DTS-HD stream's layout: the asset's channels, `ma` (Master Audio, an XLL extension) or `hra` (High Resolution), and whether it is DTS:X. */
export type DtsHdLayout = AudioLayout & { kind: 'ma' | 'hra'; dtsx: boolean };

/** A bit reader over `b` from bit `pos`. */
function bitReader(b: Uint8Array, pos: number): { u: (n: number) => number; skip: (n: number) => void } {
  return {
    u: (n) => {
      const v = bits(b, pos, n);
      pos += n;
      return v;
    },
    skip: (n) => {
      pos += n;
    },
  };
}

/**
 * The layout of a DTS-HD frame: a DTS core (16-bit big-endian) and the extension substream after it, as the `dtshd`
 * framer joins them, or an extension substream alone. Read from the extension substream's header and its first asset
 * descriptor (ETSI TS 102 114 §7.4 and §7.5): `channels` is the asset's `nuTotalNumChs`, `lfe` the LFE1 and LFE2 bits
 * of its `nuSpkrActivityMask` (0 when the asset has no speaker mask). `kind` is `ma` when the asset carries an XLL
 * (lossless) extension, else `hra`. `dtsx` is true when the 32-bit word 0x02000850 is found inside the XLL extension's
 * bytes, where a disc's DTS:X frames carry it; this is one frame's answer, and `readAudioLayout` asks it of several.
 * Throws when the bytes hold no extension substream, its header has no static fields, or it is cut short.
 */
export function dtsHdLayout(frame: Uint8Array): DtsHdLayout {
  let exss = 0;
  if (bits(frame, 0, 32) === 0x7ffe8001) {
    // The core's FSIZE is its length less one; the extension substream starts at the next 32-bit boundary.
    const coreBytes = bits(frame, 46, 14) + 1;
    exss = coreBytes + ((4 - (coreBytes % 4)) % 4);
  }
  if (exss + 4 > frame.length || bits(frame, exss * 8, 32) !== DTS_EXSS_SYNC) throw new Error('A DTS-HD frame carries no extension substream');
  const r = bitReader(frame, exss * 8 + 32);
  r.skip(8); // UserDefinedBits
  const ssIndex = r.u(2);
  const longSizes = r.u(1) === 1;
  const headerBytes = r.u(longSizes ? 12 : 8) + 1;
  const fsizeBits = longSizes ? 20 : 16;
  r.skip(fsizeBits); // nuExtSSFsize
  const staticFields = r.u(1) === 1;
  // Without the static fields the asset descriptor carries no channel count.
  if (!staticFields) throw new Error('A DTS-HD extension substream header has no static fields to read the channels from');
  const mixOutConfigs: number[] = [];
  r.skip(2 + 3); // nuRefClockCode, nuExSSFrameDurationCode
  if (r.u(1)) r.skip(36); // nuTimeStamp, nLSB
  const presentations = r.u(3) + 1;
  const assets = r.u(3) + 1;
  const active: number[] = [];
  for (let p = 0; p < presentations; p++) active.push(r.u(ssIndex + 1)); // nuActiveExSSMask
  for (let p = 0; p < presentations; p++) for (let ss = 0; ss <= ssIndex; ss++) if ((active[p]! >> ss) & 1) r.skip(8); // nuActiveAssetMask
  if (r.u(1)) {
    // bMixMetadataEnbl: nuMixMetadataAdjLevel, then the mix-out configurations' speaker masks.
    r.skip(2);
    const maskBits = (r.u(2) + 1) << 2;
    const configs = r.u(2) + 1;
    for (let c = 0; c < configs; c++) mixOutConfigs.push(dtsSpeakers(r.u(maskBits)));
  }
  const assetBytes = r.u(fsizeBits) + 1;
  for (let a = 1; a < assets; a++) r.skip(fsizeBits);

  // The first asset descriptor.
  r.skip(9 + 3); // nuAssetDescriptFsize, nuAssetIndex
  if (r.u(1)) r.skip(4); // nuAssetTypeDescriptor
  if (r.u(1)) r.skip(24); // LanguageDescriptor
  if (r.u(1)) r.skip((r.u(10) + 1) * 8); // nuInfoTextByteSize, InfoTextString
  r.skip(5 + 4); // nuBitResolution, nuMaxSampleRate
  const channels = r.u(8) + 1;
  let mask: number | null = null;
  let embeddedStereo = false;
  let embeddedSix = false;
  if (r.u(1)) {
    // bOne2OneMapChannels2Speakers
    if (channels > 2) embeddedStereo = r.u(1) === 1;
    if (channels > 6) embeddedSix = r.u(1) === 1;
    let maskBits = 0;
    if (r.u(1)) {
      maskBits = (r.u(2) + 1) << 2;
      mask = r.u(maskBits);
    }
    const remapSets = r.u(3);
    const layouts: number[] = [];
    for (let s = 0; s < remapSets; s++) layouts.push(r.u(maskBits)); // nuStndrSpkrLayoutMask
    for (const layout of layouts) {
      const decoded = r.u(5) + 1; // nuNumDecCh4Remap
      for (let ch = 0; ch < dtsSpeakers(layout); ch++) r.skip(popcount(r.u(decoded)) * 5); // nuRemapDecChMask, nuSpkrRemapCodes
    }
  } else {
    r.skip(3); // nuRepresentationType
  }
  const drc = r.u(1) === 1;
  if (drc) r.skip(8); // nuDRCCode
  if (r.u(1)) r.skip(5); // nuDialNormCode
  if (drc && embeddedStereo) r.skip(8); // nuDRC2ChDmixCode
  if (mixOutConfigs.length > 0 && r.u(1)) {
    // bMixMetadataPresent
    r.skip(1 + 6); // bExternalMixFlag, nuPostMixGainAdjCode
    const control = r.u(2); // nuControlMixerDRC
    r.skip(control < 3 ? 3 : 8); // nuLimit4EmbeddedDRC or nuCustomDRCCode
    const perChannel = r.u(1) === 1; // bEnblPerChMainAudioScale
    for (const out of mixOutConfigs) r.skip((perChannel ? out : 1) * 6); // nuMainAudioScaleCode
    const downmixes = [channels, ...(embeddedSix ? [6] : []), ...(embeddedStereo ? [2] : [])];
    for (const out of mixOutConfigs) {
      for (const decoded of downmixes) for (let ch = 0; ch < decoded; ch++) r.skip(popcount(r.u(out)) * 6); // nuMixMapMask, nuMixCoeffs
    }
  }

  // Decoder navigation: where the asset's XLL extension lies, in bytes from the asset's start.
  const codingMode = r.u(2);
  let xll: { at: number; size: number } | null = null;
  if (codingMode === 0) {
    const components = r.u(12);
    let at = 0;
    if (components & EXSS_CORE) {
      at += r.u(14) + 1; // nuExSSCoreFsize
      if (r.u(1)) r.skip(2); // bExSSCoreSyncPresent, nuExSSCoreSyncDistance
    }
    if (components & EXSS_XBR) at += r.u(14) + 1;
    if (components & EXSS_XXCH) at += r.u(14) + 1;
    if (components & EXSS_X96) at += r.u(12) + 1;
    if (components & EXSS_LBR) {
      at += r.u(14) + 1;
      if (r.u(1)) r.skip(2); // bExSSLBRSyncPresent, nuExSSLBRSyncDistance
    }
    if (components & EXSS_XLL) xll = { at, size: r.u(fsizeBits) + 1 };
  } else if (codingMode === 1) {
    xll = { at: 0, size: r.u(fsizeBits) + 1 };
  }

  const start = exss + headerBytes;
  let dtsx = false;
  if (xll !== null) {
    const from = start + xll.at;
    const to = Math.min(from + xll.size, start + assetBytes, frame.length);
    for (let i = from; i + 4 <= to && !dtsx; i++) dtsx = ((frame[i]! << 24) | (frame[i + 1]! << 16) | (frame[i + 2]! << 8) | frame[i + 3]!) >>> 0 === DTSX_MARKER;
  }
  return { channels, lfe: mask === null ? 0 : popcount(mask & DTS_LFE_BITS), kind: xll !== null ? 'ma' : 'hra', dtsx };
}

/** TrueHD's major sync word, at byte 4 of an access unit that carries one. */
const TRUEHD_MAJOR_SYNC = 0xf8726fba;
/** The signature word after a TrueHD major sync's format info. */
const TRUEHD_SIGNATURE = 0xb752;
/** Channels of each bit of the 6-channel presentation's assignment, bit 0 first: L/R, C, LFE, Ls/Rs, Tfl/Tfr. */
const THD_6CH_CHANNELS = [2, 1, 1, 2, 2];
/**
 * Channels of each bit of the 8-channel presentation's assignment, bit 0 first: L/R, C, LFE, Ls/Rs, Tfl/Tfr, Lsc/Rsc,
 * Lb/Rb, Cb, Tc, Lsd/Rsd, Lw/Rw, Tfc, LFE2.
 */
const THD_8CH_CHANNELS = [2, 1, 1, 2, 2, 2, 2, 1, 1, 2, 2, 1, 1];
/** The LFE bits of the 6-channel assignment (LFE) and of the 8-channel one (LFE, LFE2). */
const THD_6CH_LFE = 1 << 2;
const THD_8CH_LFE = (1 << 2) | (1 << 12);

function assignmentLayout(assignment: number, channelsPerBit: readonly number[], lfeBits: number): AudioLayout {
  let channels = 0;
  for (const [bit, n] of channelsPerBit.entries()) if ((assignment >> bit) & 1) channels += n;
  return { channels, lfe: popcount(assignment & lfeBits) };
}

/**
 * The layout of a TrueHD access unit that carries a major sync, read from the major sync (Dolby's MLP/TrueHD bitstream
 * format): after the unit's 4-byte header come the sync word 0xF8726FBA, the 32-bit format info (sampling frequency,
 * the 6- and 8-channel multichannel types, the presentations' channel modifiers, the 5-bit 6-channel assignment and the
 * 13-bit 8-channel assignment), the signature 0xB752, flags, a reserved word, the peak data rate, then the substream
 * count (4 bits) and the substream info byte. Channels and LFE come from the 8-channel assignment when it names any
 * speaker, else from the 6-channel one. `atmos` is set when the stream has a fourth substream and the substream info's
 * top bit announces the 16-channel presentation it carries. Throws for a unit with no major sync or one with no
 * channels assigned.
 */
export function trueHdLayout(frame: Uint8Array): AudioLayout & { atmos: boolean } {
  if (frame.length < 22 || bits(frame, 32, 32) !== TRUEHD_MAJOR_SYNC) throw new Error('A TrueHD unit carries no major sync');
  if (bits(frame, 96, 16) !== TRUEHD_SIGNATURE) throw new Error('A TrueHD major sync has the wrong signature');
  const assign6 = bits(frame, 76, 5);
  const assign8 = bits(frame, 83, 13);
  const layout = assign8 !== 0 ? assignmentLayout(assign8, THD_8CH_CHANNELS, THD_8CH_LFE) : assignmentLayout(assign6, THD_6CH_CHANNELS, THD_6CH_LFE);
  if (layout.channels === 0) throw new Error('A TrueHD major sync assigns no channels');
  const substreams = bits(frame, 160, 4);
  const sixteenChannel = bits(frame, 168, 1) === 1;
  return { ...layout, atmos: substreams === 4 && sixteenChannel };
}
