// SPDX-License-Identifier: LGPL-3.0-or-later
import { CodingType } from '@seikou/bdmv/stream-types';
import { hevcUnitInfo } from '@seikou/bdmv/codecs/hevc';
import { dolbyVisionEl } from '../tests/helpers/dolby-vision-units';
import { dtsHdUnits } from '../tests/helpers/dts-hd-units';
import { CLIP_START_PTS, buildSyntheticDisc, type SyntheticAudioStream, type SyntheticClipSpec } from '../tests/helpers/synthetic-disc';
import { encodeAudio, framed, truehdUnits } from './audio-units';
import { writeFixture } from './fixture-dir';
import { encodeHevcOpenGop } from './x265';

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: tsx scripts/make-remux-hd-disc.ts <outDir>  (fixtures/synthetic/disc-remux-hd)');
  process.exit(1);
}

// A disc for HD remuxes, made-up content throughout. Every clip is 2 s of HEVC Main10 at 1920x1080 and 24 fps, HDR10
// (BT.2020, PQ, mastering display and content light level SEI; CLPI dynamic_range_type 1, color_space 2), encoded by
// x265 with B-frames and an open GOP: an IDR, then a CRA at 1 s with RASL leading pictures. Each base layer has a
// Dolby Vision enhancement layer: a 960x540 x265 Main10 picture per base picture with the same PTS and DTS, each
// followed by a hand-built RPU NAL unit (type 62, tests/helpers/dolby-vision-units.ts), listed in the CLPI as HEVC
// with dynamic_range_type 2 on PID 0x1015, and not in the STN.
//
// Playlist 00000: clips 00001 and 00002, chapters every second. Base layer on 0x1011, enhancement layer on 0x1015 of
// the same clips. Audio (a 440 Hz tone on the front pair, every stream 5.1):
//   0x1100 Dolby TrueHD 5.1 (coding type 0x83) with its AC-3 5.1 stream on the same PID (stream_id_extension 0x76
//          for AC-3, 0x72 for TrueHD), as on real discs;
//   0x1101 DTS-HD Master Audio 5.1 (0x86): ffmpeg dca core frames, each followed by a hand-built extension substream
//          whose asset gives 6 channels, speakers C, L/R, Ls/Rs, LFE and an XLL extension (tests/helpers/dts-hd-units.ts);
//   0x1102 DTS 5.1 (0x82), core only.
// Playlist 00001: clip 00003 (the same streams without the enhancement layer), whose enhancement layer is in clip
// 00004 alone, named by a type 10 sub-path covering the play item.
//
// Every clip starts with a PAT (program 1 on PID 0x0100) and a PMT (PCR on its video PID, an "HDMV" registration
// descriptor, each stream with its coding type as stream_type: 0x24, 0x83, 0x86, 0x82), repeated every 100 ms.

const SECONDS = 2;
const FRAMES = SECONDS * 24;

function audioStreams(): SyntheticAudioStream[] {
  const ac3 = encodeAudio(['-c:a', 'ac3', '-b:a', '640k', '-f', 'ac3'], '5.1', SECONDS);
  const mlp = encodeAudio(['-c:a', 'truehd', '-strict', '-2', '-f', 'truehd'], '5.1', SECONDS);
  const core = encodeAudio(['-c:a', 'dca', '-strict', '-2', '-b:a', '768k', '-f', 'dts'], '5.1', SECONDS);
  const dts = encodeAudio(['-c:a', 'dca', '-strict', '-2', '-b:a', '768k', '-f', 'dts'], '5.1', SECONDS);
  const cores = framed(core, 'dts');
  const hd = dtsHdUnits(cores.map((u) => u.payload), { lossless: true, channels: 6, lfe: true });
  return [
    {
      pid: 0x1100,
      codingType: CodingType.TRUEHD,
      lang: 'eng',
      format: 6,
      units: [...framed(ac3, 'ac3', 0x76), ...truehdUnits(mlp)].sort((a, b) => a.pts - b.pts || (a.streamIdExtension === 0x76 ? -1 : 1)),
    },
    { pid: 0x1101, codingType: CodingType.DTSHD_MASTER, lang: 'eng', format: 6, units: cores.map((u, i) => ({ pts: u.pts, payload: hd[i] })) },
    { pid: 0x1102, codingType: CodingType.DTS, lang: 'jpn', format: 6, units: framed(dts, 'dts') },
  ];
}

function baseLayer(source: string) {
  const units = encodeHevcOpenGop(FRAMES, { size: '1920x1080', startPts: CLIP_START_PTS, hdr: true, kbps: 400, source });
  const keyIndices = units.flatMap((u, i) => (hevcUnitInfo(u.payload).key ? [i] : []));
  const leading = units.filter((u) => hevcUnitInfo(u.payload).leading === 'rasl').length;
  if (keyIndices.length !== SECONDS || leading === 0) throw new Error(`expected an open GOP: ${keyIndices.length} key units, ${leading} RASL`);
  if (!units.some((u) => u.dts !== u.pts)) throw new Error('expected B-frame reordering');
  return { units, keyIndices };
}

function clip(clipId: string, source: string, withEl: boolean): { spec: SyntheticClipSpec; el: ReturnType<typeof dolbyVisionEl>; keyIndices: number[] } {
  const { units, keyIndices } = baseLayer(source);
  const el = dolbyVisionEl(units);
  const spec: SyntheticClipSpec = {
    clipId,
    videoAus: units.map((u) => u.payload),
    pts: units.map((u) => u.pts),
    dts: units.map((u) => u.dts),
    keyIndices,
    startPts: CLIP_START_PTS,
    videoCodingType: CodingType.HEVC,
    videoDynamicRange: 1,
    videoColorSpace: 2,
    audioStreams: audioStreams(),
    enhancementLayer: withEl ? el : undefined,
  };
  return { spec, el, keyIndices };
}

const first = clip('00001', 'testsrc2', true);
const second = clip('00002', 'testsrc', true);
const third = clip('00003', 'testsrc2', false);

const files = buildSyntheticDisc({
  clips: [first.spec, second.spec, third.spec],
  psi: true,
  enhancementClips: [{ clipId: '00004', units: third.el, keyIndices: third.keyIndices }],
  playlists: [
    { id: '00000', clipIds: ['00001', '00002'], chapterEverySeconds: 1, videoCodingType: CodingType.HEVC },
    { id: '00001', clipIds: ['00003'], chapterEverySeconds: 1, videoCodingType: CodingType.HEVC, enhancementLayer: { 0: '00004' } },
  ],
});

writeFixture(outDir, files);
const bytes = [...files.values()].reduce((n, b) => n + b.length, 0);
console.log(`wrote ${files.size} files (${(bytes / 1e6).toFixed(2)} MB) to ${outDir}`);
