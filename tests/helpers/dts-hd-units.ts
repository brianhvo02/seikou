// SPDX-License-Identifier: LGPL-3.0-or-later
// The extension substream is written from ETSI TS 102 114 (DTS Coherent Acoustics), clause 7: the extension
// substream header (SYNCEXTSSH and the static fields) and the asset descriptor, as far as a reader needs them to find
// the frame's size, the asset's channels and speakers, and which extensions it carries.

/** SYNCEXTSSH, the extension substream's sync word. */
export const EXSS_SYNC = 0x64582025;
/** The sync words the made-up XLL and XBR payloads begin with. */
const XLL_SYNC = 0x41a29547;
const XBR_SYNC = 0x655e315e;

/** `nuCoreExtensionMask` bits (the coding components of an asset in DTS-HD coding mode). */
const COMPONENT_CORE_IN_CORE_SUBSTREAM = 0x001;
const COMPONENT_XBR = 0x020;
const COMPONENT_XLL = 0x200;

/**
 * The 32-bit word a DTS:X stream carries inside its XLL extension. ETSI TS 102 114 does not define DTS:X; this was
 * measured on a disc's DTS:X 7.1 track, where every frame's XLL holds the word and the disc's plain DTS tracks never
 * do. The asset descriptor of that track has no asset type.
 */
export const DTSX_MARKER = 0x02000850;
/** Where the builder puts `DTSX_MARKER`, in bytes from the start of the XLL extension (after its sync word and some filler). */
const DTSX_MARKER_AT = 32;

/** `nuSpkrActivityMask` bits: C, L+R, Ls+Rs, LFE1, Lsr+Rsr. */
const SPEAKERS_C = 0x0001;
const SPEAKERS_LR = 0x0002;
const SPEAKERS_LS_RS = 0x0004;
const SPEAKERS_LFE1 = 0x0008;
const SPEAKERS_LSR_RSR = 0x0040;

/** Filler sizes of the made-up extension payloads, in bytes (rounded up to keep the substream word-aligned). */
const XLL_BYTES = 256;
const XBR_BYTES = 128;

/**
 * DTS-HD frames: each core frame (`coreFrames`, as ffmpeg's `dca` encoder writes them) followed by a hand-built
 * extension substream with one audio presentation and one asset. The asset descriptor gives `channels` (with the
 * LFE) as `nuTotalNumChs`, the speaker activity mask for that layout, and an XLL extension (`lossless`, DTS-HD Master
 * Audio) or an XBR extension (High Resolution) beside the core in the core substream. `dtsx` puts `DTSX_MARKER` inside
 * the XLL extension's bytes, as real DTS:X frames carry it (it needs `lossless`). The extension payloads are their
 * sync word then filler: nothing decodes them.
 */
export function dtsHdUnits(coreFrames: readonly Uint8Array[], o: { lossless: boolean; channels: number; lfe: boolean; dtsx?: boolean }): Uint8Array[] {
  if (o.dtsx && !o.lossless) throw new Error('dtsHdUnits: DTS:X is carried in an XLL extension, so it needs lossless');
  const exss = extensionSubstream(o);
  return coreFrames.map((core) => {
    if (core.length % 4 !== 0) throw new Error(`dtsHdUnits: a core frame of ${core.length} bytes is not a whole number of 32-bit words`);
    const out = new Uint8Array(core.length + exss.length);
    out.set(core);
    out.set(exss, core.length);
    return out;
  });
}

function speakerMask(channels: number, lfe: boolean): number {
  const main = channels - (lfe ? 1 : 0);
  const masks: Record<number, number> = {
    2: SPEAKERS_LR,
    3: SPEAKERS_C | SPEAKERS_LR,
    5: SPEAKERS_C | SPEAKERS_LR | SPEAKERS_LS_RS,
    7: SPEAKERS_C | SPEAKERS_LR | SPEAKERS_LS_RS | SPEAKERS_LSR_RSR,
  };
  const mask = masks[main];
  if (mask === undefined) throw new Error(`dtsHdUnits: no speaker layout for ${channels} channels`);
  return mask | (lfe ? SPEAKERS_LFE1 : 0);
}

class Bits {
  readonly bits: number[] = [];
  u(n: number, v: number): this {
    for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(v / 2 ** i) % 2);
    return this;
  }
  align(): this {
    while (this.bits.length % 8 !== 0) this.bits.push(0);
    return this;
  }
  bytes(): number[] {
    this.align();
    const out: number[] = [];
    for (let i = 0; i < this.bits.length; i += 8) out.push(this.bits.slice(i, i + 8).reduce((a, b) => a * 2 + b, 0));
    return out;
  }
}

/** One extension substream: the header, then one asset holding the XLL or XBR payload. */
function extensionSubstream(o: { lossless: boolean; channels: number; lfe: boolean; dtsx?: boolean }): Uint8Array {
  // Field widths don't depend on the sizes, so a first pass gives the header's length; the asset then takes the
  // filler size rounded up so the whole substream is a whole number of 32-bit words.
  const headerBytes = 4 + header(o, 0, 0, 0).length + 2;
  const target = headerBytes + (o.lossless ? XLL_BYTES : XBR_BYTES);
  const frameBytes = target + ((4 - (target % 4)) % 4);
  const assetBytes = frameBytes - headerBytes;
  const fields = header(o, frameBytes, headerBytes, assetBytes);
  // nCRC16ExtSSHeader covers the header from nExtSSIndex (after UserDefinedBits) to the byte alignment before it.
  const crc = crc16(Uint8Array.from(fields.slice(1)));
  const out = new Uint8Array(frameBytes);
  out.set([EXSS_SYNC >>> 24, (EXSS_SYNC >>> 16) & 0xff, (EXSS_SYNC >>> 8) & 0xff, EXSS_SYNC & 0xff, ...fields, crc >>> 8, crc & 0xff]);
  const sync = o.lossless ? XLL_SYNC : XBR_SYNC;
  out.set([sync >>> 24, (sync >>> 16) & 0xff, (sync >>> 8) & 0xff, sync & 0xff], headerBytes);
  out.fill(0x55, headerBytes + 4);
  if (o.dtsx) out.set([DTSX_MARKER >>> 24, (DTSX_MARKER >>> 16) & 0xff, (DTSX_MARKER >>> 8) & 0xff, DTSX_MARKER & 0xff], headerBytes + DTSX_MARKER_AT);
  return out;
}

/**
 * The header of one extension substream (index 0, the short size fields: header size in 8 bits, frame size in 16)
 * from UserDefinedBits to the byte alignment before the CRC, with one presentation and one asset whose only
 * extension, XLL or XBR, fills the asset's `assetBytes`.
 */
function header(o: { lossless: boolean; channels: number; lfe: boolean }, frameBytes: number, headerBytes: number, assetBytes: number): number[] {
  // The asset descriptor, with its own size (nuAssetDescriptFsize) filled in once its length is known.
  const fields = new Bits()
    .u(3, 0) // nuAssetIndex
    .u(1, 0) // bAssetTypeDescrPresent
    .u(1, 0) // bLanguageDescrPresent
    .u(1, 0) // bInfoTextPresent
    .u(5, 24 - 1) // nuBitResolution - 1
    .u(4, 12) // nuMaxSampleRate: 48 kHz
    .u(8, o.channels - 1) // nuTotalNumChs - 1
    .u(1, 1); // bOne2OneMapChannels2Speakers
  if (o.channels > 2) fields.u(1, 0); // bEmbeddedStereoFlag
  if (o.channels > 6) fields.u(1, 0); // bEmbeddedSixChFlag
  fields
    .u(1, 1) // bSpkrMaskEnabled
    .u(2, 3) // nuNumBits4SAMask: (3 + 1) * 4 = 16 bits
    .u(16, speakerMask(o.channels, o.lfe)) // nuSpkrActivityMask
    .u(3, 0) // nuNumSpkrRemapSets
    .u(1, 0) // bDRCCoefPresent
    .u(1, 0) // bDialNormPresent
    .u(2, 0) // nuCodingMode: DTS-HD components
    .u(12, COMPONENT_CORE_IN_CORE_SUBSTREAM | (o.lossless ? COMPONENT_XLL : COMPONENT_XBR)); // nuCoreExtensionMask
  if (o.lossless) {
    fields.u(16, Math.max(0, assetBytes - 1)); // nuExSSXLLFsize - 1 (nuBits4ExSSFsize bits)
    fields.u(1, 0); // bExSSXLLSyncPresent
  } else {
    fields.u(14, Math.max(0, assetBytes - 1)); // nuExSSXBRFsize - 1
  }
  const descriptorBytes = Math.ceil((9 + fields.bits.length) / 8);
  const descriptor = new Bits().u(9, descriptorBytes - 1);
  descriptor.bits.push(...fields.bits);

  const b = new Bits()
    .u(8, 0) // UserDefinedBits
    .u(2, 0) // nExtSSIndex
    .u(1, 0) // bHeaderSizeType: 8-bit header size, 16-bit frame size
    .u(8, Math.max(0, headerBytes - 1)) // nuExtSSHeaderSize - 1
    .u(16, Math.max(0, frameBytes - 1)) // nuExtSSFsize - 1
    .u(1, 1) // bStaticFieldsPresent
    .u(2, 2) // nuRefClockCode: 48 kHz
    .u(3, 0) // nuExSSFrameDurationCode: 512 samples
    .u(1, 0) // bTimeStampFlag
    .u(3, 0) // nuNumAudioPresnt - 1
    .u(3, 0) // nuNumAssets - 1
    .u(1, 1) // nuActiveExSSMask[0] (nExtSSIndex + 1 bits)
    .u(8, 1) // nuActiveAssetMask[0][0]
    .u(1, 0) // bMixMetadataEnbl
    .u(16, Math.max(0, assetBytes - 1)); // nuAssetFsize[0] - 1
  for (const byte of descriptor.bytes()) b.u(8, byte);
  b.u(1, 0); // bBcCorePresent[0]
  return b.bytes();
}

/** CRC-16/CCITT (polynomial 0x1021, initial value 0xFFFF), the DTS header CRC. */
function crc16(data: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}
