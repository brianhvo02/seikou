// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { blocksInOrder, childOf, find, findAll, floatOf, parseMkv, stringOf, uintOf } from './ebml-reader';
import { Id } from './ids';
import { MkvReadError, NotMatroskaError, readMatroska, type MkvBlock } from './reader';
import { memoryReader, memorySink } from './test-io';
import { checkMatroskaInput, writeMatroska, type MkvInput } from './writer';

const enc = new TextEncoder();

async function* of<T>(items: T[]): AsyncGenerator<T> {
  for (const i of items) yield i;
}

function input(over: Partial<MkvInput> = {}): MkvInput {
  return {
    title: 'Starfall Wanderer 01',
    video: { width: 64, height: 48, fpsNum: 25, fpsDen: 1, codecPrivate: new Uint8Array([0x81, 0, 0, 0]), name: 'Video', language: 'und', isDefault: true },
    videoPackets: of(Array.from({ length: 10 }, (_, i) => ({ index: i, keyframe: i % 5 === 0, data: new Uint8Array([i, i]) }))),
    audio: [
      {
        name: 'Japanese',
        language: 'jpn',
        isDefault: true,
        channels: 2,
        sampleRate: 48000,
        codecPrivate: enc.encode('OpusHead'),
        codecDelayNs: 6_500_000n,
        seekPreRollNs: 80_000_000n,
        packets: of(Array.from({ length: 20 }, (_, i) => ({ data: new Uint8Array([0xa0, i]), pts48: i * 960, durationSamples: 960 }))),
        end: Promise.resolve({ discardPadding48: 0 }),
      },
    ],
    subtitles: [
      {
        name: 'English',
        language: 'eng',
        isDefault: true,
        codecId: 'S_TEXT/ASS',
        codecPrivate: enc.encode('[Script Info]\n'),
        blocks: [
          { timeMs: 0, durationMs: 800, data: enc.encode('0,0,Default,,0,0,0,,The wanderer wakes') },
          { timeMs: 100, durationMs: 200, data: enc.encode('1,0,Default,,0,0,0,,Starfall') },
        ],
      },
    ],
    attachments: [{ name: 'StarfallSans.ttf', mediaType: 'font/ttf', data: new Uint8Array([0, 1, 0, 0, 7]) }],
    chapters: [
      { title: 'Opening', startNs: 0n },
      { title: 'Part A', startNs: 200_000_000n },
    ],
    ...over,
  };
}

async function written(over: Partial<MkvInput> = {}): Promise<Uint8Array> {
  const sink = memorySink();
  await writeMatroska(sink, input(over));
  return sink.bytes();
}

async function allBlocks(bytes: Uint8Array): Promise<MkvBlock[]> {
  const out: MkvBlock[] = [];
  for await (const b of (await readMatroska(memoryReader(bytes))).blocks()) out.push(b);
  return out;
}

describe('writeMatroska and readMatroska', () => {
  it('a file written through the sink reads back with its tracks, attachments and chapters', async () => {
    const sink = memorySink();
    const result = await writeMatroska(sink, input());
    expect(result.videoPackets).toBe(10);
    expect(result.audioPackets).toEqual([20]);
    expect(result.subtitleBlocks).toEqual([2]);
    const mkv = await readMatroska(memoryReader(sink.bytes()));
    expect(mkv.docType).toBe('matroska');
    expect(mkv.title).toBe('Starfall Wanderer 01');
    expect(mkv.durationMs).toBeCloseTo(Number(result.durationNs) / 1e6, 3);
    expect(mkv.durationMs).toBeCloseTo(400, 3);
    expect(mkv.tracks.map((t) => [t.number, t.type, t.codecId, t.name, t.language])).toEqual([
      [1, 1, 'V_AV1', 'Video', 'und'],
      [2, 2, 'A_OPUS', 'Japanese', 'jpn'],
      [3, 17, 'S_TEXT/ASS', 'English', 'eng'],
    ]);
    expect(mkv.tracks[0]!.video).toEqual({ width: 64, height: 48 });
    expect(mkv.tracks[1]!.audio).toEqual({ channels: 2, sampleRate: 48000 });
    expect(mkv.tracks[1]!.codecDelayNs).toBe(6_500_000n);
    expect(mkv.attachments).toEqual([{ name: 'StarfallSans.ttf', mediaType: 'font/ttf', data: new Uint8Array([0, 1, 0, 0, 7]) }]);
    expect(mkv.chapters).toEqual([
      { title: 'Opening', startNs: 0n },
      { title: 'Part A', startNs: 200_000_000n },
    ]);
  });

  it('names the application: package-neutral by default, or what the input says', async () => {
    const tree = parseMkv(await written());
    expect(stringOf(find(tree, Id.MuxingApp))).toBe('@seikou/matroska');
    expect(stringOf(find(tree, Id.WritingApp))).toBe('@seikou/matroska');
    const named = parseMkv(await written({ appName: 'seikou-encode' }));
    expect(stringOf(find(named, Id.MuxingApp))).toBe('seikou-encode');
    expect(stringOf(find(named, Id.WritingApp))).toBe('seikou-encode');
  });

  it('checkMatroskaInput throws what writeMatroska would, before anything is written', () => {
    const bad = input({ subtitles: [{ name: 'S', language: 'eng', isDefault: true, codecId: 'S_TEXT/ASS', blocks: [{ timeMs: -1, data: new Uint8Array(1) }] }] });
    expect(() => checkMatroskaInput(bad)).toThrow(RangeError);
    expect(() => checkMatroskaInput(input({ docType: 'webm' }))).toThrow(/WebM/);
    expect(() => checkMatroskaInput(input())).not.toThrow();
  });

  it('refuses a codec WebM does not list under docType webm', async () => {
    const plain = input({ docType: 'webm' as const, subtitles: [], attachments: [] });
    expect(() => checkMatroskaInput(plain)).not.toThrow();
    const h264 = { ...plain, video: { ...plain.video, codecId: 'V_MPEG4/ISO/AVC' } };
    expect(() => checkMatroskaInput(h264)).toThrow(/V_MPEG4\/ISO\/AVC/);
    const flac = { ...plain, audio: plain.audio.map((a) => ({ ...a, codecId: 'A_FLAC' })) };
    expect(() => checkMatroskaInput(flac)).toThrow(/A_FLAC/);
    expect(() => checkMatroskaInput({ ...h264, docType: 'matroska' })).not.toThrow();
    await expect(writeMatroska(memorySink(), flac)).rejects.toThrow(/WebM/);
  });

  it('blocks come back in timestamp order with their data and flags', async () => {
    const blocks = await allBlocks(await written());
    expect(blocks).toHaveLength(32);
    for (let i = 1; i < blocks.length; i++) expect(blocks[i]!.timeMs).toBeGreaterThanOrEqual(blocks[i - 1]!.timeMs);
    const video = blocks.filter((b) => b.track === 1);
    expect(video.map((b) => b.timeMs)).toEqual([0, 40, 80, 120, 160, 200, 240, 280, 320, 360]);
    expect(video.map((b) => b.keyframe)).toEqual([true, false, false, false, false, true, false, false, false, false]);
    expect([...video[3]!.data]).toEqual([3, 3]);
    const sub = blocks.filter((b) => b.track === 3);
    expect(sub.map((b) => [b.timeMs, b.durationMs])).toEqual([[0, 800], [100, 200]]);
    expect(new TextDecoder().decode(sub[1]!.data)).toBe('1,0,Default,,0,0,0,,Starfall');
  });

  it('reads one cluster at a time', async () => {
    const bytes = await written();
    const reader = memoryReader(bytes);
    const mkv = await readMatroska(reader);
    const afterOpen = reader.reads;
    let n = 0;
    for await (const b of mkv.blocks()) {
      void b;
      n++;
    }
    expect(n).toBe(32);
    expect(reader.reads - afterOpen).toBe(2);
    expect(reader.maxRead).toBeLessThan(bytes.length);
  });

  it('patches only the reserved places near the start of the file', async () => {
    const patches: number[] = [];
    const inner = memorySink();
    await writeMatroska(
      {
        write: (b) => inner.write(b),
        async writeAt(p, b) {
          patches.push(p);
          return inner.writeAt(p, b);
        },
        close: () => inner.close(),
      },
      input(),
    );
    expect(patches).toHaveLength(3);
    for (const p of patches) expect(p).toBeLessThan(400);
  });

  it('closes the sink once written, and when writing fails', async () => {
    let closed = 0;
    const base = memorySink();
    const sink = { ...base, close: async () => void closed++ };
    await writeMatroska(sink, input());
    expect(closed).toBe(1);
    await expect(writeMatroska(sink, input({ videoPackets: of([]) }))).rejects.toThrow('no video packets');
    expect(closed).toBe(2);
  });

  it('a WebM file has no subtitles or attachments and reads back as webm', async () => {
    await expect(writeMatroska(memorySink(), input({ docType: 'webm' }))).rejects.toThrow(/WebM/);
    const bytes = await written({ docType: 'webm', subtitles: [], attachments: [] });
    expect((await readMatroska(memoryReader(bytes))).docType).toBe('webm');
  });

  it('the EBML tree reader sees the same tracks and cues', async () => {
    const tree = parseMkv(await written());
    expect(stringOf(find(tree, Id.DocType))).toBe('matroska');
    expect(findAll(tree, Id.TrackEntry)).toHaveLength(3);
    expect(findAll(tree, Id.CuePoint).length).toBeGreaterThan(0);
    expect(uintOf(find(tree, Id.TimestampScale))).toBe(1_000_000n);
    expect(blocksInOrder(tree)).toHaveLength(32);
  });

  it('writes an H.264 track with its codec id, private data and colour', async () => {
    const avcC = new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0]);
    const bytes = await written({
      video: {
        name: 'Video',
        language: 'und',
        isDefault: true,
        width: 1920,
        height: 1080,
        fpsNum: 24000,
        fpsDen: 1001,
        codecId: 'V_MPEG4/ISO/AVC',
        codecPrivate: avcC,
        interlaced: false,
        displayWidth: 1920,
        displayHeight: 1080,
        colour: { matrixCoefficients: 1, transferCharacteristics: 1, primaries: 1, range: 1 },
      },
    });
    const mkv = await readMatroska(memoryReader(bytes));
    expect(mkv.tracks[0]!.codecId).toBe('V_MPEG4/ISO/AVC');
    expect(mkv.tracks[0]!.codecPrivate).toEqual(avcC);
    const tree = parseMkv(bytes);
    expect(uintOf(find(tree, Id.FlagInterlaced))).toBe(2n);
    expect(uintOf(find(tree, Id.DisplayWidth))).toBe(1920n);
    expect(uintOf(find(tree, Id.DisplayHeight))).toBe(1080n);
    const colour = find(tree, Id.Colour);
    expect([Id.MatrixCoefficients, Id.TransferCharacteristics, Id.Primaries, Id.Range].map((id) => uintOf(find(colour, id)))).toEqual([1n, 1n, 1n, 1n]);
  });

  it('writes mastering metadata and light levels', async () => {
    const mastering = {
      primaries: { rx: 0.68, ry: 0.32, gx: 0.265, gy: 0.69, bx: 0.15, by: 0.06, wx: 0.3127, wy: 0.329 },
      maxLuminance: 1000,
      minLuminance: 0.005,
    };
    const bytes = await written({
      video: { ...input().video, codecId: 'V_MPEGH/ISO/HEVC', colour: { matrixCoefficients: 9, transferCharacteristics: 16, primaries: 9, range: 1, mastering, maxCll: 1000, maxFall: 400 } },
    });
    const tree = parseMkv(bytes);
    const colour = find(tree, Id.Colour);
    expect(uintOf(find(colour, Id.MaxCll))).toBe(1000n);
    expect(uintOf(find(colour, Id.MaxFall))).toBe(400n);
    const meta = find(colour, Id.MasteringMetadata);
    const ids = [Id.PrimaryRChromaticityX, Id.PrimaryRChromaticityY, Id.PrimaryGChromaticityX, Id.PrimaryGChromaticityY, Id.PrimaryBChromaticityX, Id.PrimaryBChromaticityY, Id.WhitePointChromaticityX, Id.WhitePointChromaticityY, Id.LuminanceMax, Id.LuminanceMin];
    const want = [0.68, 0.32, 0.265, 0.69, 0.15, 0.06, 0.3127, 0.329, 1000, 0.005];
    ids.forEach((id, i) => {
      const node = find(meta, id);
      expect(node.bytes!.length).toBe(4);
      expect(floatOf(node)).toBeCloseTo(want[i]!, 6);
    });
  });

  it('writes a dvcC block addition mapping', async () => {
    const extra = new Uint8Array([1, 0, 0x2c, 0x01, 0, 0, 0, 0]);
    const bytes = await written({
      video: { ...input().video, codecId: 'V_MPEGH/ISO/HEVC', blockAdditionMappings: [{ idType: 0x64766343, idName: 'Dolby Vision configuration', extraData: extra }] },
    });
    const entry = findAll(parseMkv(bytes), Id.TrackEntry)[0]!;
    expect(uintOf(find(entry, Id.MaxBlockAdditionId))).toBe(0n);
    const mapping = find(entry, Id.BlockAdditionMapping);
    expect(uintOf(find(mapping, Id.BlockAddIdType))).toBe(0x64766343n);
    expect(stringOf(find(mapping, Id.BlockAddIdName))).toBe('Dolby Vision configuration');
    expect(find(mapping, Id.BlockAddIdExtraData).bytes).toEqual(extra);
    expect(childOf(mapping, Id.BlockAddIdValue)).toBeUndefined();
  });

  it('leaves both out when not given', async () => {
    const tree = parseMkv(await written());
    const entry = findAll(tree, Id.TrackEntry)[0]!;
    expect(childOf(entry, Id.BlockAdditionMapping)).toBeUndefined();
    expect(childOf(entry, Id.MaxBlockAdditionId)).toBeUndefined();
    const withColour = parseMkv(await written({ video: { ...input().video, colour: { matrixCoefficients: 1, transferCharacteristics: 1, primaries: 1, range: 1 } } }));
    const colour = find(withColour, Id.Colour);
    expect(childOf(colour, Id.MasteringMetadata)).toBeUndefined();
    expect(childOf(colour, Id.MaxCll)).toBeUndefined();
    expect(childOf(colour, Id.MaxFall)).toBeUndefined();
  });

  it('keeps decode-order timestamps', async () => {
    const frames = [
      { timeMs: 0, keyframe: true },
      { timeMs: 125, keyframe: false },
      { timeMs: 42, keyframe: false },
      { timeMs: 83, keyframe: false },
    ];
    const sink = memorySink();
    const result = await writeMatroska(
      sink,
      input({
        video: { ...input().video, codecId: 'V_MPEG4/ISO/AVC', fpsNum: 24, fpsDen: 1 },
        videoPackets: of(frames.map((f, index) => ({ index, data: new Uint8Array([index]), ...f }))),
        audio: [
          {
            name: 'Japanese',
            language: 'jpn',
            isDefault: true,
            codecId: 'A_AC3',
            sampleRate: 48000,
            channels: 6,
            packets: of(Array.from({ length: 5 }, (_, i) => ({ data: new Uint8Array([0xac]), timeMs: i * 32, durationNs: 32_000_000n }))),
          },
        ],
        subtitles: [],
      }),
    );
    expect(result.clusters).toBe(1);
    const blocks = await allBlocks(sink.bytes());
    expect(blocks.filter((b) => b.track === 1).map((b) => [b.timeMs, b.keyframe, b.data[0]])).toEqual([
      [0, true, 0],
      [125, false, 1],
      [42, false, 2],
      [83, false, 3],
    ]);
    // Each audio block goes before the next video block in decode order whose time is later.
    expect(blocks.map((b) => `${b.track}@${b.timeMs}`)).toEqual(['1@0', '2@0', '2@32', '2@64', '2@96', '1@125', '1@42', '1@83', '2@128']);
    expect(result.durationNs).toBe(125_000_000n + 41_666_667n);
  });

  it('writes FLAC and AC-3 tracks timed by timeMs', async () => {
    const fLaC = enc.encode('fLaC\0\0\0\x22');
    const frames = (n: number, stepMs: number, byte: number) =>
      of(Array.from({ length: n }, (_, i) => ({ data: new Uint8Array([byte, i]), timeMs: i * stepMs, durationNs: BigInt(stepMs) * 1_000_000n })));
    const sink = memorySink();
    const result = await writeMatroska(
      sink,
      input({
        audio: [
          { name: 'Japanese', language: 'jpn', isDefault: true, codecId: 'A_FLAC', codecPrivate: fLaC, bitDepth: 24, sampleRate: 48000, channels: 2, packets: frames(5, 85, 0xf1) },
          { name: 'English', language: 'eng', isDefault: false, codecId: 'A_AC3', sampleRate: 48000, channels: 6, packets: frames(16, 32, 0xac) },
        ],
        subtitles: [],
      }),
    );
    expect(result.audioPackets).toEqual([5, 16]);
    const bytes = sink.bytes();
    const tree = parseMkv(bytes);
    expect(findAll(tree, Id.CodecDelay)).toHaveLength(0);
    expect(findAll(tree, Id.SeekPreRoll)).toHaveLength(0);
    expect(findAll(tree, Id.BitDepth).map((n) => uintOf(n))).toEqual([24n]);
    const mkv = await readMatroska(memoryReader(bytes));
    expect(mkv.tracks.map((t) => t.codecId)).toEqual(['V_AV1', 'A_FLAC', 'A_AC3']);
    expect(mkv.tracks[1]!.codecPrivate).toEqual(fLaC);
    expect(mkv.tracks[2]!.codecPrivate).toBeUndefined();
    const blocks = await allBlocks(bytes);
    for (let i = 1; i < blocks.length; i++) expect(blocks[i]!.timeMs).toBeGreaterThanOrEqual(blocks[i - 1]!.timeMs);
    expect(blocks.filter((b) => b.track === 2).map((b) => b.timeMs)).toEqual([0, 85, 170, 255, 340]);
    expect(blocks.filter((b) => b.track === 3).map((b) => b.timeMs)).toEqual(Array.from({ length: 16 }, (_, i) => i * 32));
    expect(blocks.filter((b) => b.track !== 1).every((b) => b.keyframe && b.discardPaddingNs === undefined)).toBe(true);
    // Video ends at 400 ms, FLAC at 425 ms, AC-3 at 512 ms.
    expect(result.durationNs).toBe(512_000_000n);
    expect(mkv.durationMs).toBeCloseTo(512, 3);
  });

  it('writes a final CodecPrivate over the first once the packets are written, and nothing else changes', async () => {
    const first = enc.encode('fLaC-first-0000');
    const final = enc.encode('fLaC-final-1234');
    const flac = (finalCodecPrivate?: Promise<Uint8Array>) => ({
      name: 'Japanese',
      language: 'jpn',
      isDefault: true,
      codecId: 'A_FLAC',
      codecPrivate: first,
      sampleRate: 48000,
      channels: 2,
      packets: of(Array.from({ length: 4 }, (_, i) => ({ data: new Uint8Array([0xf1, i]), timeMs: i * 85, durationNs: 85_000_000n }))),
      ...(finalCodecPrivate !== undefined ? { finalCodecPrivate } : {}),
    });
    const ac3 = { name: 'English', language: 'eng', isDefault: false, codecId: 'A_AC3', sampleRate: 48000, channels: 6, packets: of([{ data: new Uint8Array([0xac]), timeMs: 0, durationNs: 32_000_000n }]) };
    const plain = memorySink();
    await writeMatroska(plain, input({ audio: [ac3, flac()], subtitles: [], attachments: [] }));
    const patched = memorySink();
    await writeMatroska(patched, input({ audio: [{ ...ac3, packets: of([{ data: new Uint8Array([0xac]), timeMs: 0, durationNs: 32_000_000n }]) }, flac(Promise.resolve(final))], subtitles: [], attachments: [] }));
    const a = plain.bytes();
    const b = patched.bytes();
    const mkv = await readMatroska(memoryReader(b));
    expect(mkv.tracks[2]!.codecPrivate).toEqual(final);
    // Only the CodecPrivate's bytes differ (the attachment UIDs are random, so this input has none).
    const differ = [...a.keys()].filter((i) => a[i] !== b[i]);
    expect(a.length).toBe(b.length);
    const at = [...a.keys()].find((i) => first.every((byte, k) => a[i + k] === byte))!;
    expect(differ.every((i) => i >= at && i < at + first.length)).toBe(true);
    expect(differ.length).toBeGreaterThan(0);
  });

  it('refuses a final CodecPrivate of another length, or with no CodecPrivate', async () => {
    const flac = { name: 'Japanese', language: 'jpn', isDefault: true, codecId: 'A_FLAC', sampleRate: 48000, channels: 2, packets: of([{ data: new Uint8Array([0xf1]), timeMs: 0, durationNs: 85_000_000n }]) };
    await expect(writeMatroska(memorySink(), input({ audio: [{ ...flac, codecPrivate: enc.encode('fLaC'), finalCodecPrivate: Promise.resolve(enc.encode('fLaC!')) }] }))).rejects.toThrow(
      'audio track "Japanese": its final CodecPrivate is 5 bytes, not the 4 written',
    );
    expect(() => checkMatroskaInput({ subtitles: [], attachments: [], audio: [{ ...flac, finalCodecPrivate: Promise.resolve(enc.encode('fLaC')) }] })).toThrow(/no CodecPrivate/);
  });

  it('refuses an audio or video time that is not whole milliseconds at or after 0, naming the track', async () => {
    const ac3 = (timeMs: number) =>
      input({
        audio: [{ name: 'Commentary', language: 'eng', isDefault: false, codecId: 'A_AC3', sampleRate: 48000, channels: 2, packets: of([{ data: new Uint8Array([0xac]), timeMs, durationNs: 32_000_000n }]) }],
      });
    await expect(writeMatroska(memorySink(), ac3(12.5))).rejects.toThrow(RangeError);
    await expect(writeMatroska(memorySink(), ac3(12.5))).rejects.toThrow(/audio track "Commentary": packet time 12.5 ms/);
    await expect(writeMatroska(memorySink(), ac3(-32))).rejects.toThrow(/audio track "Commentary": packet time -32 ms/);
    const video = input({ videoPackets: of([{ index: 0, timeMs: 0.5, keyframe: true, data: new Uint8Array([0]) }]) });
    await expect(writeMatroska(memorySink(), video)).rejects.toThrow(/video track "Video": packet time 0.5 ms/);
  });

  it('opens a cluster for a decode-order video block too far before its cluster', async () => {
    const frames = [
      { timeMs: 0, keyframe: true },
      { timeMs: 40_000, keyframe: true },
      { timeMs: 5_000, keyframe: false },
    ];
    const sink = memorySink();
    const result = await writeMatroska(
      sink,
      input({ videoPackets: of(frames.map((f, index) => ({ index, data: new Uint8Array([index]), ...f }))), audio: [], subtitles: [] }),
    );
    expect(result.clusters).toBe(3);
    expect((await allBlocks(sink.bytes())).map((b) => b.timeMs)).toEqual([0, 40_000, 5_000]);
    // The cluster opened for the late block gets no video cue.
    expect(findAll(parseMkv(sink.bytes()), Id.CueTime).map((n) => uintOf(n))).toEqual([0n, 40_000n]);
  });

  it('refuses what is not Matroska, or is cut short', async () => {
    await expect(readMatroska(memoryReader(enc.encode('not a matroska file at all')))).rejects.toThrow(NotMatroskaError);
    await expect(readMatroska(memoryReader(new Uint8Array(0)))).rejects.toThrow(NotMatroskaError);
    const bytes = await written();
    await expect(readMatroska(memoryReader(bytes.slice(0, bytes.length - 40)))).rejects.toThrow(MkvReadError);
  });
});
