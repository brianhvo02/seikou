import { describe, expect, it } from 'vitest';
import { buildMpls } from '../../../tests/helpers/bdmv-builders';
import { ParseError } from './byte-reader';
import { angleClip, dependentClip, MarkType, parseMpls } from './mpls-parser';
import { CodingType } from './stream-types';

const VIDEO = { pid: 0x1011, codingType: CodingType.AVC, format: 6, rate: 1 };

describe('parseMpls', () => {
  it('parses play items, STN streams and marks', () => {
    const mpls = parseMpls(
      buildMpls({
        playItems: [
          {
            clipId: '00001',
            inTime: 900_000,
            outTime: 1_800_000,
            video: [VIDEO],
            audio: [
              { pid: 0x1100, codingType: CodingType.LPCM, lang: 'eng' },
              { pid: 0x1101, codingType: CodingType.AC3, lang: 'fra' },
            ],
            pg: [{ pid: 0x1200, codingType: CodingType.PG, lang: 'deu' }],
            ig: [{ pid: 0x1400, codingType: CodingType.IG, lang: 'eng' }],
          },
          { clipId: '00002', inTime: 450_000, outTime: 900_000, connectionCondition: 5, video: [VIDEO] },
        ],
        marks: [
          { playItemRef: 0, time: 900_000 },
          { playItemRef: 1, time: 450_000 },
          { playItemRef: 1, time: 500_000, type: MarkType.LINK },
        ],
      }),
    );
    expect(mpls.version).toBe('0200');
    expect(mpls.playItems).toHaveLength(2);
    const [first, second] = mpls.playItems;
    expect(first.clipId).toBe('00001');
    expect(first.codecId).toBe('M2TS');
    expect(first.inTime).toBe(900_000);
    expect(first.outTime).toBe(1_800_000);
    expect(first.stn.video).toEqual([{ pid: 0x1011, codingType: CodingType.AVC, format: 6, rate: 1, lang: '', charCode: 0, subPath: false, streamType: 1, subPathId: 0, subClipId: 0 }]);
    expect(first.stn.audio.map((a) => [a.pid, a.codingType, a.lang])).toEqual([
      [0x1100, CodingType.LPCM, 'eng'],
      [0x1101, CodingType.AC3, 'fra'],
    ]);
    expect(first.stn.pg[0].lang).toBe('deu');
    expect(first.stn.ig[0].pid).toBe(0x1400);
    expect(second.connectionCondition).toBe(5);
    expect(second.stn.audio).toEqual([]);
    expect(mpls.marks).toEqual([
      { type: MarkType.ENTRY, playItemRef: 0, time: 900_000, entryEsPid: 0xffff, duration: 0 },
      { type: MarkType.ENTRY, playItemRef: 1, time: 450_000, entryEsPid: 0xffff, duration: 0 },
      { type: MarkType.LINK, playItemRef: 1, time: 500_000, entryEsPid: 0xffff, duration: 0 },
    ]);
  });

  it('skips attribute blocks by their length and flags sub-path streams', () => {
    const mpls = parseMpls(
      buildMpls({
        playItems: [
          {
            clipId: '00001',
            inTime: 0,
            outTime: 100,
            video: [{ pid: 0x1011, codingType: CodingType.HEVC, extraAttrBytes: 4 }],
            audio: [
              { pid: 0x1100, codingType: CodingType.LPCM, streamType: 2 },
              { pid: 0x1101, codingType: CodingType.LPCM },
            ],
          },
        ],
      }),
    );
    const item = mpls.playItems[0];
    expect(item.stn.video[0].codingType).toBe(CodingType.HEVC);
    expect(item.stn.audio.map((a) => [a.pid, a.subPath])).toEqual([
      [0x1100, true],
      [0x1101, false],
    ]);
  });

  it('parses multi-angle play items', () => {
    const mpls = parseMpls(
      buildMpls({ playItems: [{ clipId: '00001', inTime: 0, outTime: 100, angleClipIds: ['00002', '00003'], video: [VIDEO] }] }),
    );
    expect(mpls.playItems[0].isMultiAngle).toBe(true);
    expect(mpls.playItems[0].angleClipIds).toEqual(['00002', '00003']);
    expect(mpls.playItems[0].angleCount).toBe(3);
    expect(mpls.playItems[0].stn.video).toHaveLength(1);
    expect(mpls.playItems[0].isSeamlessAngleChange).toBe(false);
    expect(mpls.playItems[0].isDifferentAudios).toBe(false);
  });

  it('reads the angle flags and each angle clip with its STC sequence', () => {
    const [item] = parseMpls(
      buildMpls({
        playItems: [
          { clipId: '00001', stcId: 1, inTime: 0, outTime: 100, angleClipIds: ['00002', '00003'], angleStcIds: [2, 3], seamlessAngleChange: true, differentAudios: true, video: [VIDEO] },
        ],
      }),
    ).playItems;
    expect(item.isSeamlessAngleChange).toBe(true);
    expect(item.isDifferentAudios).toBe(true);
    expect(item.angleStcIds).toEqual([2, 3]);
    expect(angleClip(item, 0)).toEqual({ clipId: '00001', stcId: 1 });
    expect(angleClip(item, 2)).toEqual({ clipId: '00003', stcId: 3 });
    // an angle the item lacks plays its first clip (_fill_clip)
    expect(angleClip(item, 3)).toEqual({ clipId: '00001', stcId: 1 });
  });

  it('consumes PiP PG entries so IG streams are read correctly', () => {
    const mpls = parseMpls(
      buildMpls({
        playItems: [
          {
            clipId: '00001',
            inTime: 0,
            outTime: 100,
            video: [VIDEO],
            pg: [{ pid: 0x1200, codingType: CodingType.PG, lang: 'eng' }],
            pipPg: [{ pid: 0x1a00, codingType: CodingType.PG, lang: 'eng' }],
            ig: [{ pid: 0x1400, codingType: CodingType.IG, lang: 'eng' }],
          },
        ],
      }),
    );
    const item = mpls.playItems[0];
    expect(item.stn.pg.map((p) => p.pid)).toEqual([0x1200]);
    expect(item.stn.pipPg.map((p) => p.pid)).toEqual([0x1a00]);
    expect(item.stn.ig).toHaveLength(1);
    expect(item.stn.ig[0].pid).toBe(0x1400);
    expect(item.stn.ig[0].codingType).toBe(CodingType.IG);
  });

  it('reads secondary audio and video entries past their reference lists, odd counts padded', () => {
    const sa = (pid: number): { pid: number; codingType: number } => ({ pid, codingType: CodingType.EAC3_SECONDARY });
    const sv = (pid: number): { pid: number; codingType: number } => ({ pid, codingType: CodingType.AVC });
    const mpls = parseMpls(
      buildMpls({
        playItems: [
          {
            clipId: '00001',
            inTime: 0,
            outTime: 100,
            video: [VIDEO],
            audio: [{ pid: 0x1100, codingType: CodingType.AC3, lang: 'eng' }],
            secondaryAudio: [
              { stream: sa(0x1a00), primaryAudioRefs: [0, 1, 2] },
              { stream: sa(0x1a01), primaryAudioRefs: [0, 1] },
            ],
            secondaryVideo: [
              { stream: sv(0x1b00), secondaryAudioRefs: [0], pipPgRefs: [0, 1, 2] },
              { stream: sv(0x1b01), secondaryAudioRefs: [1], pipPgRefs: [] },
            ],
          },
        ],
      }),
    );
    const { stn } = mpls.playItems[0];
    expect(stn.secondaryAudio.map((s) => [s.pid, s.codingType])).toEqual([
      [0x1a00, CodingType.EAC3_SECONDARY],
      [0x1a01, CodingType.EAC3_SECONDARY],
    ]);
    expect(stn.secondaryVideo.map((s) => [s.pid, s.codingType])).toEqual([
      [0x1b00, CodingType.AVC],
      [0x1b01, CodingType.AVC],
    ]);
    expect(stn.audio.map((s) => s.pid)).toEqual([0x1100]);
  });

  it('rejects a bad signature', () => {
    const bytes = buildMpls({ playItems: [] });
    bytes[1] = 0x41;
    expect(() => parseMpls(bytes)).toThrow(ParseError);
  });

  it('rejects a play item shorter than 18 bytes (as libbluray does)', () => {
    const bytes = buildMpls({ playItems: [{ clipId: '00001', inTime: 0, outTime: 100, video: [VIDEO] }] });
    const listPos = new DataView(bytes.buffer).getUint32(8);
    new DataView(bytes.buffer).setUint16(listPos + 10, 10); // first play item's length field
    expect(() => parseMpls(bytes)).toThrow(ParseError);
  });

  it('reads PIDs of sub-path stream types 3 and 4 and flags them', () => {
    const mpls = parseMpls(
      buildMpls({
        playItems: [
          {
            clipId: '00001',
            inTime: 0,
            outTime: 100,
            video: [VIDEO],
            audio: [
              { pid: 0x1100, codingType: CodingType.LPCM, streamType: 3 },
              { pid: 0x1101, codingType: CodingType.LPCM, streamType: 4 },
            ],
          },
        ],
      }),
    );
    expect(mpls.playItems[0].stn.audio.map((a) => [a.pid, a.subPath])).toEqual([
      [0x1100, true],
      [0x1101, true],
    ]);
  });

  it("reads the picture-in-picture metadata of the extension data, and none from a playlist without it or with a broken one", () => {
    const spec = {
      playItems: [{ clipId: '00001', inTime: 0, outTime: 90_000, streams: [] }],
      pipMetadata: [
        { clipRef: 0, lumaKey: 7, trickPlay: true, positions: [{ time: 45_000, x: 1125, y: 525 }] },
        { clipRef: 0, secondaryVideoRef: 1, timelineType: 3, positions: [{ time: 0, x: 0, y: 0, scale: 5 }, { time: 90_000, x: 960, y: 540, scale: 2 }] },
      ],
    };
    const bytes = buildMpls(spec);
    const mpls = parseMpls(bytes);
    expect(mpls.pipMetadata).toEqual([
      { clipRef: 0, secondaryVideoRef: 0, timelineType: 1, lumaKey: true, trickPlay: true, upperLimitLumaKey: 7, positions: [{ time: 45_000, x: 1125, y: 525, scale: 1 }] },
      { clipRef: 0, secondaryVideoRef: 1, timelineType: 3, lumaKey: false, trickPlay: false, upperLimitLumaKey: 0, positions: [{ time: 0, x: 0, y: 0, scale: 5 }, { time: 90_000, x: 960, y: 540, scale: 2 }] },
    ]);
    expect(parseMpls(buildMpls({ playItems: spec.playItems })).pipMetadata).toEqual([]);
    expect(parseMpls(bytes.slice(0, bytes.length - 6)).pipMetadata).toEqual([]);
  });

  it('parses sub-paths and sub play items, and the sub-path reference of STN entries', () => {
    const mpls = parseMpls(
      buildMpls({
        playItems: [
          {
            clipId: '00001',
            inTime: 0,
            outTime: 100,
            video: [VIDEO],
            ig: [
              { pid: 0x1400, codingType: CodingType.IG, streamType: 2, subPathId: 1, subClipId: 2 },
              { pid: 0x1401, codingType: CodingType.IG, streamType: 3, subPathId: 4 },
              { pid: 0x1402, codingType: CodingType.IG },
            ],
          },
        ],
        subPaths: [
          { type: 3, isRepeat: false, items: [{ clipId: '00010', inTime: 10, outTime: 90, syncPlayItemId: 0, syncPts: 5 }] },
          {
            type: 8,
            isRepeat: true,
            items: [
              { clipId: '00011', inTime: 1, outTime: 2, connectionCondition: 5, stcId: 3, extraClipIds: ['00012', '00013'] },
              { clipId: '00014', inTime: 3, outTime: 4, syncPlayItemId: 7, syncPts: 99 },
            ],
          },
        ],
      }),
    );
    expect(mpls.subPaths).toHaveLength(2);
    expect(mpls.subPaths[0]).toEqual({
      type: 3,
      isRepeat: false,
      items: [{ clipId: '00010', codecId: 'M2TS', connectionCondition: 1, isMultiClip: false, stcId: 0, inTime: 10, outTime: 90, syncPlayItemId: 0, syncPts: 5, clips: [{ clipId: '00010', codecId: 'M2TS', stcId: 0 }] }],
    });
    expect(mpls.subPaths[1]!.type).toBe(8);
    expect(mpls.subPaths[1]!.isRepeat).toBe(true);
    expect(mpls.subPaths[1]!.items[0]).toMatchObject({ clipId: '00011', connectionCondition: 5, isMultiClip: true, stcId: 3, inTime: 1, outTime: 2 });
    // every clip entry of a multi-clip item is kept, the first being the item's own
    expect(mpls.subPaths[1]!.items[0]!.clips).toEqual([{ clipId: '00011', codecId: 'M2TS', stcId: 3 }, { clipId: '00012', codecId: 'M2TS', stcId: 0 }, { clipId: '00013', codecId: 'M2TS', stcId: 0 }]);
    expect(mpls.subPaths[1]!.items[1]).toMatchObject({ clipId: '00014', syncPlayItemId: 7, syncPts: 99, clips: [{ clipId: '00014' }] });
    expect(mpls.playItems[0]!.stn.ig.map((e) => [e.pid, e.subPath, e.streamType, e.subPathId, e.subClipId])).toEqual([
      [0x1400, true, 2, 1, 2],
      [0x1401, true, 3, 4, 0],
      [0x1402, false, 1, 0, 0],
    ]);
  });

  it('reports no sub-paths for a playlist without any', () => {
    expect(parseMpls(buildMpls({ playItems: [{ clipId: '00001', inTime: 0, outTime: 100, video: [VIDEO] }] })).subPaths).toEqual([]);
  });

  it("reads random_access_flag of a play item and of the playlist, present only when set", () => {
    const item = { clipId: '00001', inTime: 0, outTime: 100, video: [VIDEO] };
    const bytes = buildMpls({ playItems: [item, { ...item, randomAccess: true }] });
    const mpls = parseMpls(bytes);
    expect(mpls.playItems.map((pi) => pi.randomAccessFlag)).toEqual([undefined, true]);
    expect(mpls.randomAccessFlag).toBeUndefined();
    bytes[56]! |= 0x80; // the flag after AppInfoPlayList's UO mask table
    expect(parseMpls(bytes).randomAccessFlag).toBe(true);
  });

  it('accepts the file versions libbluray accepts (0100, 0200, 0240, 0300) and rejects others', () => {
    const make = (v: string): Uint8Array => {
      const bytes = buildMpls({ playItems: [{ clipId: '00001', inTime: 0, outTime: 100, video: [VIDEO] }] });
      bytes.set([...v].map((c) => c.charCodeAt(0)), 4);
      return bytes;
    };
    for (const v of ['0100', '0200', '0240', '0300']) expect(parseMpls(make(v)).version).toBe(v);
    expect(() => parseMpls(make('9999'))).toThrow(ParseError);
  });
});

describe('the 3D tables of a playlist', () => {
  const items = [
    { clipId: '00001', inTime: 900_000, outTime: 1_800_000, video: [VIDEO] },
    { clipId: '00003', inTime: 450_000, outTime: 900_000, connectionCondition: 5, video: [VIDEO] },
  ];
  const stereo = { dependentClipIds: ['00002', '00004'], pid: 0x1012 };

  it('reads the sub-path extension and the dependent video of each play item', () => {
    const mpls = parseMpls(buildMpls({ playItems: items, stereo }));
    expect(mpls.extSubPaths).toHaveLength(1);
    expect(mpls.extSubPaths[0]!.type).toBe(8);
    expect(mpls.extSubPaths[0]!.items.map((i) => i.clipId)).toEqual(['00002', '00004']);
    expect(mpls.dependentVideo).toEqual([
      { pid: 0x1012, codingType: CodingType.MVC, subPathId: 0, subClipId: 0, offsetSequences: 0, pgOffsetSequences: [] },
      { pid: 0x1012, codingType: CodingType.MVC, subPathId: 0, subClipId: 0, offsetSequences: 0, pgOffsetSequences: [] },
    ]);
    expect(dependentClip(mpls, 0)).toEqual({ clipId: '00002', stcId: 0, pid: 0x1012 });
    expect(dependentClip(mpls, 1)).toEqual({ clipId: '00004', stcId: 0, pid: 0x1012 });
    expect(dependentClip(mpls, 2)).toBeNull();
    expect(mpls.baseViewIsRight).toBe(false);
  });

  it("counts the dependent view's sub-path id on from the playlist's own sub-paths", () => {
    const own = [{ type: 3, items: [{ clipId: '00009', inTime: 0, outTime: 45_000 }] }, { type: 3, items: [{ clipId: '00010', inTime: 0, outTime: 45_000 }] }];
    const mpls = parseMpls(buildMpls({ playItems: items, subPaths: own, stereo }));
    expect(mpls.subPaths).toHaveLength(2);
    expect(mpls.dependentVideo[0]).toMatchObject({ pid: 0x1012, codingType: CodingType.MVC, subPathId: 2, subClipId: 0 });
    expect(dependentClip(mpls, 1)).toEqual({ clipId: '00004', stcId: 0, pid: 0x1012 });
  });

  it('reads a playlist without them as not 3D', () => {
    const mpls = parseMpls(buildMpls({ playItems: items }));
    expect(mpls.extSubPaths).toEqual([]);
    expect(mpls.dependentVideo).toEqual([]);
    expect(dependentClip(mpls, 0)).toBeNull();
    expect(mpls.baseViewIsRight).toBe(false);
  });

  it('reads them beside picture-in-picture metadata', () => {
    const mpls = parseMpls(buildMpls({ playItems: items, stereo, pipMetadata: [{ clipRef: 0, positions: [{ time: 900_000, x: 10, y: 20 }] }] }));
    expect(mpls.pipMetadata).toHaveLength(1);
    expect(dependentClip(mpls, 1)?.clipId).toBe('00004');
  });

  it('reads extension data cut short as not 3D, without an error', () => {
    const whole = buildMpls({ playItems: items, stereo });
    for (const cut of [1, 10, 40, 70]) {
      const mpls = parseMpls(whole.subarray(0, whole.length - cut));
      expect(mpls.playItems).toHaveLength(2);
      expect(dependentClip(mpls, 1)).toBeNull();
    }
  });

  it('reads a table that names no dependent video as not 3D there', () => {
    // a stream entry of type 1 (in the play item's own clip) is not a dependent view on a sub-path
    const table = new Uint8Array([0, 20, 0, 0, 9, 1, 0x10, 0x12, 0, 0, 0, 0, 0, 0, 5, 0x20, 0x61, 0, 0, 0, 0, 0]);
    const mpls = parseMpls(buildMpls({ playItems: items.slice(0, 1), extensionData: [{ id1: 2, id2: 1, data: table }] }));
    expect(mpls.dependentVideo).toEqual([null]);
    expect(dependentClip(mpls, 0)).toBeNull();
  });

  it('reads a sub-path extension with no table, or a table with no sub-path, as not 3D', () => {
    const both = parseMpls(buildMpls({ playItems: items, stereo }));
    expect(dependentClip({ ...both, extSubPaths: [] }, 0)).toBeNull();
    expect(dependentClip({ ...both, dependentVideo: [] }, 0)).toBeNull();
  });

  it("reads how many offset sequences the stream carries and which one each subtitle stream sits at", () => {
    // as measured on a disc: after the video's attributes, the count of offset sequences, then two bytes for each PG
    // stream of the play item, the first its offset sequence
    const table = new Uint8Array([0, 30, 0, 0, 9, 2, 0, 0, 0x10, 0x12, 0, 0, 0, 0, 5, 0x20, 0x61, 0, 0, 0, 0, 0x20, 4, 0, 2, 0, 3, 0, 0, 0, 1, 0]);
    const pg = [0x1200, 0x1201, 0x1202, 0x1203, 0x1204].map((pid) => ({ pid, codingType: CodingType.PG, lang: 'eng' }));
    const mpls = parseMpls(buildMpls({ playItems: [{ ...items[0]!, pg }], extensionData: [{ id1: 2, id2: 1, data: table }] }));
    expect(mpls.dependentVideo[0]).toMatchObject({ pid: 0x1012, offsetSequences: 32, pgOffsetSequences: [4, 2, 3, 0, 1] });
  });

  it('reads no subtitle offsets from a table that ends before them, or that marks a stream as having views of its own', () => {
    const short = parseMpls(buildMpls({ playItems: items, stereo }));
    expect(short.dependentVideo[0]).toMatchObject({ offsetSequences: 0, pgOffsetSequences: [] });
    // the second byte of a stream's pair is not zero: a layout this parser does not read
    const table = new Uint8Array([0, 24, 0, 0, 9, 2, 0, 0, 0x10, 0x12, 0, 0, 0, 0, 5, 0x20, 0x61, 0, 0, 0, 0, 0x20, 4, 0x80, 2, 0]);
    const pg = [0x1200, 0x1201].map((pid) => ({ pid, codingType: CodingType.PG, lang: 'eng' }));
    const odd = parseMpls(buildMpls({ playItems: [{ ...items[0]!, pg }], extensionData: [{ id1: 2, id2: 1, data: table }] }));
    expect(odd.dependentVideo[0]).toMatchObject({ pid: 0x1012, offsetSequences: 32, pgOffsetSequences: [] });
  });

  it('reads the flag that makes the base view the right eye', () => {
    expect(parseMpls(buildMpls({ playItems: items, stereo, baseViewIsRight: true })).baseViewIsRight).toBe(true);
  });
});
