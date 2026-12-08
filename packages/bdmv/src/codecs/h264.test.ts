import { describe, expect, it } from 'vitest';
import { INTERLACED_SPS, PROGRESSIVE_SPS, TEST_PPS, TEST_SPS, avcAu } from '../../../../tests/helpers/h264-units';
import { ParseError } from '../byte-reader';
import { execFileSync } from 'node:child_process';
import { splitAccessUnits } from '../../../../tests/helpers/annexb';
import { fixtureDiscFiles } from '../../../../tests/helpers/fixture-disc';
import { PesAssembler } from '../demux/pes-assembler';
import { parseSourcePacket } from '../demux/ts-packet';
import { analyzeAvc, avcCodecString, avcIsInterlaced, avcPicStruct, avcPictureOrder, avcPpsId, avcTiming, type AvcOrderInfo } from './h264';
import { splitAnnexB } from './nal';

describe('H.264 analysis', () => {
  it('rejects a truncated SPS instead of producing a bogus codec string', () => {
    expect(() => avcCodecString(new Uint8Array([0x67, 0x64]))).toThrow(ParseError);
  });

  it('derives the codec string from the SPS', () => {
    expect(avcCodecString(TEST_SPS)).toBe('avc1.640028');
  });

  it('marks IDR access units as key and returns the SPS', () => {
    const info = analyzeAvc(avcAu({ idr: true }));
    expect(info.key).toBe(true);
    expect(info.idr).toBe(true);
    expect(Array.from(info.sps ?? [])).toEqual(Array.from(TEST_SPS));
  });

  it('marks recovery-point I-frames as key but not IDR', () => {
    const info = analyzeAvc(avcAu({ recovery: true, sps: true }));
    expect(info.key).toBe(true);
    expect(info.idr).toBe(false);
  });

  it('marks plain slices as non-key', () => {
    const info = analyzeAvc(avcAu());
    expect(info.key).toBe(false);
    expect(info.sps).toBeNull();
  });

  it('strips MVC NAL units (types 14, 15, 20)', () => {
    const info = analyzeAvc(avcAu({ idr: true, mvc: true }));
    const types = splitAnnexB(info.data).map((n) => n[0] & 0x1f);
    expect(types).toEqual([9, 7, 8, 5]);
  });

  it('returns the original buffer when there is nothing to strip', () => {
    const au = avcAu({ idr: true });
    expect(analyzeAvc(au).data).toBe(au);
  });

  it('reads frame_mbs_only_flag: an interlaced (MBAFF) SPS', () => {
    expect(avcIsInterlaced(INTERLACED_SPS)).toBe(true);
  });

  it('reads frame_mbs_only_flag: a progressive SPS', () => {
    expect(avcIsInterlaced(PROGRESSIVE_SPS)).toBe(false);
  });

  it('treats an SPS too short to read the flag as progressive', () => {
    expect(avcIsInterlaced(TEST_SPS)).toBe(false);
  });

  it('returns the PPS NAL units of the access unit', () => {
    expect(analyzeAvc(avcAu({ idr: true })).pps.map((n) => Array.from(n))).toEqual([TEST_PPS]);
    expect(analyzeAvc(avcAu()).pps).toEqual([]);
  });

  it('reads pic_parameter_set_id', () => {
    expect(avcPpsId(new Uint8Array([0x68, 0xee, 0x35, 0x25]))).toBe(0);
    expect(avcPpsId(new Uint8Array([0x68, 0x5e, 0x3c, 0xb0]))).toBe(1);
    expect(avcPpsId(new Uint8Array([0x68]))).toBeNull();
  });
});

describe('H.264 picture structure', () => {
  const picStructs = (aus: Uint8Array[]): (number | null)[] => {
    const timing = avcTiming(analyzeAvc(aus[0]).sps as Uint8Array);
    return aus.map((au) => avcPicStruct(au, timing));
  };
  const disc = fixtureDiscFiles('disc-interlaced');
  /** The access units (video PES payloads) of one clip of the committed interlaced disc. */
  const clipUnits = (clip: string): Uint8Array[] => {
    const file = disc.get(`BDMV/STREAM/${clip}.m2ts`) as Uint8Array;
    const aus: Uint8Array[] = [];
    const assembler = new PesAssembler((pes) => {
      if (pes.streamId === 0xe0) aus.push(pes.payload);
    });
    for (let o = 0; o + 192 <= file.length; o += 192) {
      const packet = parseSourcePacket(file, o);
      if (packet) assembler.push(packet);
    }
    assembler.flush();
    return aus;
  };
  const encode = (params: string): Uint8Array[] => {
    const h264 = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30000/1001',
      '-frames:v', '12', '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
      '-x264-params', `keyint=24:bframes=0:aud=1:repeat-headers=1:${params}`, '-f', 'h264', '-'], { maxBuffer: 1 << 28 });
    return splitAccessUnits(new Uint8Array(h264));
  };

  it('reads pic_struct 3 (top field, then bottom) from the top-field-first clip', () => {
    const aus = clipUnits('00001');
    expect(avcTiming(analyzeAvc(aus[0]).sps as Uint8Array).picStructPresent).toBe(true);
    expect(picStructs(aus)).toEqual(Array(aus.length).fill(3));
  });

  it('reads pic_struct 4 (bottom field, then top) from the bottom-field-first clip', () => {
    const aus = clipUnits('00002');
    expect(picStructs(aus)).toEqual(Array(aus.length).fill(4));
  });

  it('reads field pictures only (3 or 4, never a repeat) from the hard telecine clip, which is encoded interlaced', () => {
    expect(new Set(picStructs(clipUnits('00003')))).toEqual(new Set([3, 4]));
  });

  it('reads the repeating soft pulldown sequence 5 4 6 3 from its clip', () => {
    // ffprobe reports (top_field_first, repeat_pict) per frame of this stream as (1,1) (0,0) (0,1) (1,0).
    const values = picStructs(clipUnits('00004'));
    expect(values.slice(0, 12)).toEqual([5, 4, 6, 3, 5, 4, 6, 3, 5, 4, 6, 3]);
    expect(new Set(values)).toEqual(new Set([5, 4, 6, 3]));
  });

  it('gives null for a progressive stream written without picture timing', () => {
    const aus = encode('pic-struct=0');
    expect(avcTiming(analyzeAvc(aus[0]).sps as Uint8Array).picStructPresent).toBe(false);
    expect(picStructs(aus)).toEqual(Array(aus.length).fill(null));
  });

  it('skips the HRD delays before pic_struct when the SPS carries HRD parameters', () => {
    const aus = encode('interlaced=1:tff=1:pic-struct=1:nal-hrd=vbr:bitrate=2000:vbv-maxrate=2000:vbv-bufsize=2000');
    const timing = avcTiming(analyzeAvc(aus[0]).sps as Uint8Array);
    expect(timing.hrdPresent).toBe(true);
    expect(picStructs(aus)).toEqual(Array(aus.length).fill(3));
  });
});

describe('H.264 field pictures', () => {
  /** A non-IDR slice header's bits (first_mb 0, slice_type 7, pps 0, frame_num 3, then `tail`), padded and wrapped as an access unit. */
  function slice(tail: string): Uint8Array {
    let bits = '1' + '0001000' + '1' + '0011' + tail;
    while (bits.length % 8) bits += '0';
    const bytes = [0x41];
    for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
    return new Uint8Array([0, 0, 0, 1, ...bytes, 0x80]);
  }
  const interlaced: AvcOrderInfo = { separateColourPlane: false, frameNumBits: 4, pocType: 0, pocLsbBits: 4, frameMbsOnly: false };
  const progressive: AvcOrderInfo = { ...interlaced, frameMbsOnly: true };

  it('reports the field of a field picture', () => {
    expect(avcPictureOrder(slice('1' + '0' + '0101'), interlaced)).toMatchObject({ field: 'top', lsb: 5 });
    expect(avcPictureOrder(slice('1' + '1' + '0110'), interlaced)).toMatchObject({ field: 'bottom', lsb: 6 });
  });

  it('reports no field for a frame picture, interlaced stream or not', () => {
    expect(avcPictureOrder(slice('0' + '0101'), interlaced)).toMatchObject({ field: null, lsb: 5 });
    expect(avcPictureOrder(slice('0101'), progressive)).toMatchObject({ field: null, lsb: 5 });
  });
});
