// SPDX-License-Identifier: LGPL-3.0-or-later
// Write a remux into memory: an H.264 track with its HDR colour, mastering display, light levels and a `dvcC` block addition mapping, and one key frame, and a FLAC track
// whose one packet is placed by its time in milliseconds, and whose CodecPrivate is replaced once the
// packets are written (as a FLAC STREAMINFO's length and checksum are known only at the end).
import { concat, readMatroska, writeMatroska, type MkvSink, type RangeReader } from '@seikou/matroska';

export default async function example(): Promise<void> {
  let bytes: Uint8Array = new Uint8Array(0);
  const sink: MkvSink = {
    async write(chunk) {
      bytes = concat([bytes, chunk]);
    },
    async writeAt(position, chunk) {
      bytes.set(chunk, position);
    },
    async close() {},
  };
  async function* video() {
    yield { index: 0, timeMs: 0, data: new Uint8Array([0, 0, 0, 1, 0x65]), keyframe: true };
  }
  async function* flac() {
    yield { timeMs: 0, durationNs: 85_333_333n, data: new Uint8Array([0xff, 0xf8, 0x69, 0x18]) };
  }

  const result = await writeMatroska(sink, {
    video: {
      name: 'Video',
      language: 'und',
      isDefault: true,
      codecId: 'V_MPEG4/ISO/AVC',
      codecPrivate: new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe0, 0]), // the avcC record
      width: 1920,
      height: 1080,
      fpsNum: 24000,
      fpsDen: 1001,
      interlaced: false,
      displayWidth: 1920,
      displayHeight: 1080,
      colour: {
        matrixCoefficients: 9,
        transferCharacteristics: 16,
        primaries: 9,
        range: 1, // BT.2020 with PQ, broadcast range
        mastering: {
          primaries: { rx: 0.708, ry: 0.292, gx: 0.17, gy: 0.797, bx: 0.131, by: 0.046, wx: 0.3127, wy: 0.329 },
          maxLuminance: 1000,
          minLuminance: 0.0001,
        },
        maxCll: 1000,
        maxFall: 400,
      },
      blockAdditionMappings: [{ idType: 0x64766343, idName: 'Dolby Vision configuration', extraData: new Uint8Array(24) }], // `dvcC`
    },
    videoPackets: video(),
    audio: [
      {
        name: 'Japanese',
        language: 'jpn',
        isDefault: true,
        codecId: 'A_FLAC',
        codecPrivate: new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0]), // `fLaC`, then the metadata blocks
        finalCodecPrivate: Promise.resolve(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 1, 2])), // as long as `codecPrivate`
        sampleRate: 48000,
        channels: 2,
        bitDepth: 24,
        packets: flac(),
      },
    ],
    subtitles: [],
    attachments: [],
    chapters: [],
  });

  const reader: RangeReader = { size: bytes.length, read: async (offset, length) => bytes.slice(offset, offset + length) };
  const mkv = await readMatroska(reader);
  console.log(mkv.tracks.map((t) => t.codecId).join(', '), result.durationNs, 'ns');
  if (mkv.tracks[0]?.codecId !== 'V_MPEG4/ISO/AVC' || mkv.tracks[1]?.codecId !== 'A_FLAC' || mkv.tracks[1].codecPrivate?.[5] !== 2 || result.durationNs !== 85_333_333n) {
    throw new Error('the remux was not written');
  }
}
