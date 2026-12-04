// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { stillTrackPacks } from '../../../tests/helpers/mpeg1-muxer';
import { buildCue, buildDat, buildEntries, buildImage, buildInfo, buildVcd, memorySource, LEAD_SECTORS } from '../../../tests/helpers/vcd-builders';
import { detectVcd } from './detect';
import { VcdMissingFileError, VcdParseError } from './error';
import { vcdPlaylists, vcdTitleId } from './model';
import { openVcd } from './open-vcd';

/** Two tracks as on a measured NTSC disc: a short one at 29.97 and a film at 23.976 with three entries. */
function twoTracks(): ReturnType<typeof buildVcd> {
  return buildVcd({
    volume: 1,
    volumes: 2,
    tracks: [
      { packs: stillTrackPacks({ packs: 300, rateCode: 4, audio: [] }) },
      { packs: stillTrackPacks({ packs: 1500 }), entries: [450, 900] },
    ],
  });
}

describe('detectVcd', () => {
  it('finds a cue sheet at the root, a copied MPEGAV folder and a copied MPEG2 folder', () => {
    expect(detectVcd(memorySource(twoTracks().files))).toEqual({ cue: 'DISC.CUE' });
    expect(detectVcd(memorySource(new Map([['MPEGAV/AVSEQ01.DAT', new Uint8Array(1)]])))).toEqual({ folder: 'MPEGAV' });
    expect(detectVcd(memorySource(new Map([['MPEG2/AVSEQ01.MPG', new Uint8Array(1)]])))).toEqual({ folder: 'MPEG2' });
  });

  it('answers null for anything else, a lone .bin included', () => {
    expect(detectVcd(memorySource(new Map([['BDMV/INDEX.BDMV', new Uint8Array(1)]])))).toBeNull();
    expect(detectVcd(memorySource(new Map([['DISC.BIN', new Uint8Array(1)]])))).toBeNull();
    expect(detectVcd(memorySource(new Map([['MPEGAV/README.TXT', new Uint8Array(1)]])))).toBeNull();
  });
});

describe('openVcd on an image', () => {
  it('reads the kind, the volume and each track\'s span, length, picture and sound', async () => {
    const { files } = twoTracks();
    const disc = await openVcd(memorySource(files));
    expect(disc).toMatchObject({ kind: 'vcd', version: 'Video CD 1.1', playbackControl: false, warnings: [] });
    expect(disc.info).toEqual({ kind: 'vcd', version: 'Video CD 1.1', volume: 1, volumes: 2 });
    expect(disc.tracks.map((t) => [t.number, t.playable, t.firstSector, t.sectors, t.constantRate])).toEqual([
      [2, true, 150 + LEAD_SECTORS, 300, true],
      [3, true, 150 + LEAD_SECTORS, 1500, true],
    ]);
    expect(disc.tracks[0]!.durationUs).toBe(4_000_000);
    expect(disc.tracks[1]!.durationUs).toBe(20_000_000);
    expect(disc.tracks[0]!.video).toEqual({ codingType: 0x01, width: 352, height: 240, rate: 30000 / 1001, interlaced: false });
    expect(disc.tracks[1]!.video).toMatchObject({ width: 352, height: 240, rate: 24000 / 1001 });
    expect(disc.tracks[0]!.audio).toEqual([]);
    expect(disc.tracks[1]!.audio).toEqual([{ streamId: 0xc0, codingType: 0x03, channels: 2, sampleRate: 44_100 }]);
    // the first pack's clock, and the first picture's time
    expect(disc.tracks[1]!.firstScr).toBe(36_000);
    expect(disc.tracks[1]!.firstPts).toBe(63_000);
  });

  it('turns the entry table into each track\'s entries: sectors and times, the first the track\'s start', async () => {
    const disc = await openVcd(memorySource(twoTracks().files));
    expect(disc.tracks[0]!.entries).toEqual([{ sector: 180, timeUs: 0 }]);
    expect(disc.tracks[1]!.entries).toEqual([{ sector: 180, timeUs: 0 }, { sector: 630, timeUs: 6_000_000 }, { sector: 1080, timeUs: 12_000_000 }]);
  });

  it('reads a PAL track and a second audio stream', async () => {
    const { files } = buildVcd({ tracks: [{ packs: stillTrackPacks({ packs: 150, width: 352, height: 288, rateCode: 3, audio: [0xc0, 0xc1] }) }] });
    const disc = await openVcd(memorySource(files));
    expect(disc.tracks[0]!.video).toMatchObject({ width: 352, height: 288, rate: 25 });
    expect(disc.tracks[0]!.audio.map((a) => a.streamId)).toEqual([0xc0, 0xc1]);
  });

  it('says a disc has playback control when it has a PSD file', async () => {
    const disc = await openVcd(memorySource(buildVcd({ playbackControl: true, tracks: [{ packs: stillTrackPacks({ packs: 100 }) }] }).files));
    expect(disc.playbackControl).toBe(true);
  });

  it('keeps the real length of a track whose file is cut short', async () => {
    const { files } = twoTracks();
    const path = 'Disc (Track 3).bin';
    // 400 packs are left of 1500, and the file ends mid-sector
    files.set(path, files.get(path)!.subarray(0, (150 + LEAD_SECTORS + 400) * 2352 + 1000));
    const disc = await openVcd(memorySource(files));
    expect(disc.tracks[1]).toMatchObject({ playable: true, sectors: 400 });
    expect(disc.tracks[1]!.durationUs).toBeCloseTo((400 / 75) * 1e6, -1);
    // the entries past the end are gone
    expect(disc.tracks[1]!.entries.map((e) => e.sector)).toEqual([180]);
  });

  it('keeps the length of the packs a track has when a long empty stretch follows them (a copy that never finished)', async () => {
    const { files } = twoTracks();
    const path = 'Disc (Track 3).bin';
    // 400 packs are left of 1500, then 3200 zeroed sectors: more than the look back from the end covers
    const kept = files.get(path)!.subarray(0, (150 + LEAD_SECTORS + 400) * 2352);
    const padded = new Uint8Array(kept.length + 3200 * 2352);
    padded.set(kept);
    files.set(path, padded);
    const disc = await openVcd(memorySource(files));
    expect(disc.tracks[1]).toMatchObject({ playable: true, sectors: 400 });
    expect(disc.tracks[1]!.durationUs).toBeCloseTo((400 / 75) * 1e6, -1);
  });

  it('marks a track whose file is missing unplayable, with a warning naming the track, and plays the others', async () => {
    const { files } = twoTracks();
    files.delete('Disc (Track 2).bin');
    const disc = await openVcd(memorySource(files));
    expect(disc.tracks.map((t) => [t.number, t.playable])).toEqual([[2, false], [3, true]]);
    expect(disc.warnings.join(' ')).toMatch(/track 2/i);
    expect(disc.tracks[1]!.sectors).toBe(1500);
  });

  it('throws the missing file error when the first track\'s file is not there', async () => {
    const { files } = twoTracks();
    files.delete('Disc (Track 1).bin');
    await expect(openVcd(memorySource(files))).rejects.toThrow(VcdMissingFileError);
  });

  it('marks a track with no pack in it unplayable', async () => {
    const { files } = buildVcd({ tracks: [{ packs: [] }, { packs: stillTrackPacks({ packs: 80 }) }] });
    const disc = await openVcd(memorySource(files));
    expect(disc.tracks.map((t) => t.playable)).toEqual([false, true]);
  });

  it('refuses an image that is no Video CD: no info table, or no file system at all', async () => {
    await expect(openVcd(memorySource(buildVcd({ noInfo: true, tracks: [{ packs: stillTrackPacks({ packs: 50 }) }] }).files))).rejects.toThrow(VcdParseError);
    const game = buildImage([{ sectors: Array.from({ length: 40 }, () => ({ data: new Uint8Array(2048) })) }]);
    await expect(openVcd(memorySource(game.files))).rejects.toThrow(VcdParseError);
    const music = new Map([['A.BIN', new Uint8Array(2352 * 10)], ['A.CUE', new TextEncoder().encode(buildCue([{ file: 'a.bin', mode: 'AUDIO', index1: 0 }]))]]);
    await expect(openVcd(memorySource(music))).rejects.toThrow(VcdParseError);
  });

  it('opens a Super Video CD kind with one entry per track and a warning that its chapters are not read', async () => {
    const { files } = buildVcd({ kind: 'svcd', tracks: [{ packs: stillTrackPacks({ packs: 200 }), entries: [50] }] });
    const disc = await openVcd(memorySource(files));
    expect(disc.kind).toBe('svcd');
    expect(disc.tracks[0]!.entries).toEqual([{ sector: 180, timeUs: 0 }]);
    expect(disc.warnings.join(' ')).toMatch(/chapters/i);
  });

  it('takes the track\'s length from the pack clocks when they do not run at 75 sectors a second', async () => {
    // packs 1/150 s apart: 600 packs last 4 s, not 8
    const { files } = buildVcd({ tracks: [{ packs: stillTrackPacks({ packs: 600, scrStep: 600 }), entries: [300] }] });
    const disc = await openVcd(memorySource(files));
    expect(disc.tracks[0]).toMatchObject({ constantRate: false, sectors: 600 });
    expect(disc.tracks[0]!.durationUs).toBeCloseTo(4_000_000, -5);
    expect(disc.tracks[0]!.entries[1]).toEqual({ sector: 480, timeUs: 2_000_000 });
  });

  it('reads the sectors of a track through the disc', async () => {
    const disc = await openVcd(memorySource(twoTracks().files));
    const sectors = await disc.read(3, 180, 2);
    expect(sectors.map((s) => [s.form, s.data.length, s.data[3]])).toEqual([[2, 2324, 0xba], [2, 2324, 0xba]]);
    await expect(disc.read(9, 0, 1)).rejects.toThrow(RangeError);
  });
});

describe('openVcd on a copied folder', () => {
  const packs = stillTrackPacks({ packs: 300 });

  it('opens MPEGAV/AVSEQnn.DAT files as tracks, without chapters when the tables are not there', async () => {
    const disc = await openVcd(memorySource(new Map([['MPEGAV/AVSEQ01.DAT', buildDat(packs)], ['MPEGAV/AVSEQ03.DAT', buildDat(stillTrackPacks({ packs: 150 }))]])));
    expect(disc).toMatchObject({ kind: 'vcd', info: null, image: null, version: 'Video CD' });
    expect(disc.tracks.map((t) => [t.number, t.playable, t.firstSector, t.sectors, t.durationUs])).toEqual([[2, true, 0, 300, 4_000_000], [4, true, 0, 150, 2_000_000]]);
    expect(disc.tracks[0]!.entries).toEqual([{ sector: 0, timeUs: 0 }]);
    expect((await disc.read(2, 0, 1))[0]!.data[3]).toBe(0xba);
  });

  it('reads the tables beside it: the volume and the entries, placed from each track\'s first', async () => {
    const files = new Map([
      ['MPEGAV/AVSEQ01.DAT', buildDat(packs)],
      ['VCD/INFO.VCD', buildInfo({ volumes: 3, volume: 2 })],
      // the track's index 1 at disc address 5000: its first pack is 30 sectors on
      ['VCD/ENTRIES.VCD', buildEntries([[2, 5000], [2, 5030 + 150]])],
    ]);
    const disc = await openVcd(memorySource(files));
    expect(disc.info).toMatchObject({ volume: 2, volumes: 3 });
    expect(disc.tracks[0]!.entries).toEqual([{ sector: 0, timeUs: 0 }, { sector: 150, timeUs: 2_000_000 }]);
  });

  it('opens MPEG2/AVSEQnn.MPG files of bare packs as a Super Video CD', async () => {
    const mpg = new Uint8Array(packs.length * 2324);
    packs.forEach((p, i) => mpg.set(p, i * 2324));
    const disc = await openVcd(memorySource(new Map([['MPEG2/AVSEQ01.MPG', mpg]])));
    expect(disc.kind).toBe('svcd');
    expect(disc.tracks.map((t) => [t.number, t.sectors, t.playable])).toEqual([[2, 300, true]]);
  });

  it('marks a file that is no stream unplayable, and refuses a folder with nothing to play', async () => {
    const disc = await openVcd(memorySource(new Map([['MPEGAV/AVSEQ01.DAT', buildDat(packs)], ['MPEGAV/AVSEQ02.DAT', new Uint8Array(5000)]])));
    expect(disc.tracks.map((t) => t.playable)).toEqual([true, false]);
    await expect(openVcd(memorySource(new Map([['README.TXT', new Uint8Array(4)]])))).rejects.toThrow(VcdParseError);
  });
});

describe('vcdPlaylists', () => {
  it('makes a playlist per track in disc order, with a mark per entry and the streams in its table', async () => {
    const disc = await openVcd(memorySource(twoTracks().files));
    const { playlists, summaries } = vcdPlaylists(disc);
    expect(vcdTitleId(2)).toBe('T02');
    expect([...playlists.keys()]).toEqual(['T02', 'T03']);
    expect(summaries).toEqual([
      { id: 'T02', durationUs: 4_000_000, chapterCount: 1, clipIds: ['TRACK02'], playable: true, missingPaths: [], looped: false },
      { id: 'T03', durationUs: 20_000_000, chapterCount: 3, clipIds: ['TRACK03'], playable: true, missingPaths: [], looped: false },
    ]);
    const film = playlists.get('T03')!;
    expect(film.playItems).toHaveLength(1);
    expect(film.playItems[0]).toMatchObject({ clipId: 'TRACK03', inTime: 0, outTime: 20 * 45_000 });
    expect(film.marks.map((m) => [m.type, m.playItemRef, m.time])).toEqual([[1, 0, 0], [1, 0, 6 * 45_000], [1, 0, 12 * 45_000]]);
    expect(film.playItems[0]!.stn.video.map((v) => [v.pid, v.codingType, v.rate])).toEqual([[0xe0, 0x01, 1]]);
    expect(film.playItems[0]!.stn.audio.map((a) => [a.pid, a.codingType, a.format])).toEqual([[0xc0, 0x03, 3]]);
    expect(playlists.get('T02')!.playItems[0]!.stn.video[0]!.rate).toBe(4);
    expect(playlists.get('T02')!.playItems[0]!.stn.audio).toEqual([]);
  });

  it('lists an unplayable track, with the file it lacks', async () => {
    const { files } = twoTracks();
    files.delete('Disc (Track 2).bin');
    const { summaries } = vcdPlaylists(await openVcd(memorySource(files)));
    expect(summaries[0]).toMatchObject({ id: 'T02', playable: false, missingPaths: ['Disc (Track 2).bin'] });
  });
});
