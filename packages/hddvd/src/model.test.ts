// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { clipFiles } from '../../../tests/helpers/hddvd-builders';
import { CODING_HDDVD_SUBPICTURE, hddvdNames, hddvdPlaylists } from './model';
import { HdDvdStandardContentError, openHdDvd } from './open-hddvd';
import { HdDvdParseError } from './error';

const PLAYLIST = `<?xml version="1.0" encoding="UTF-8"?>
<Playlist xmlns="http://www.dvdforum.org/2005/HDDVDVideo/Playlist">
  <MediaAttributeList>
    <VideoAttributeItem index="1" codec="VC-1"/><VideoAttributeItem index="2" codec="AVC"/><VideoAttributeItem index="3" codec="MPEG-2"/>
    <AudioAttributeItem index="1" codec="DD+"/><AudioAttributeItem index="2" codec="DTS-HD"/><AudioAttributeItem index="3" codec="MLP"/>
    <SubpictureAttributeItem index="1" codec="8bitRLC"/>
  </MediaAttributeList>
  <TitleSet timeBase="60fps">
    <FirstPlayTitle titleDuration="00:00:01:00">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:01:00" src="file:///dvddisc/HVDVD_TS/LOGO.MAP"><Video track="1" mediaAttr="3"/></PrimaryAudioVideoClip>
    </FirstPlayTitle>
    <Title titleNumber="1" titleDuration="00:00:01:00" displayName="Lantern Road">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:01:00" src="file:///dvddisc/HVDVD_TS/LOGO.MAP">
        <Video track="1" mediaAttr="3"/><Audio track="1" streamNumber="1" mediaAttr="1"/>
      </PrimaryAudioVideoClip>
    </Title>
    <Title titleNumber="2" titleDuration="00:00:04:00" displayName="Starfall Wanderer">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:02:00" src="file:///dvddisc/HVDVD_TS/FEATURE_1.MAP">
        <Video track="1" mediaAttr="1"/>
        <Audio track="2" streamNumber="2" mediaAttr="2" description="Commentary"/>
        <Audio track="1" streamNumber="1" mediaAttr="1" description="English 5.1"/>
        <Audio track="3" streamNumber="1" mediaAttr="3"/>
        <Subtitle track="1" streamNumber="2" mediaAttr="1" description="English"/>
      </PrimaryAudioVideoClip>
      <PrimaryAudioVideoClip titleTimeBegin="00:00:02:00" titleTimeEnd="00:00:04:00" clipTimeBegin="00:00:01:00" src="file:///dvddisc/HVDVD_TS/FEATURE_2.MAP" seamless="true">
        <Video track="1" mediaAttr="1"/><Audio track="1" streamNumber="1" mediaAttr="1"/>
      </PrimaryAudioVideoClip>
      <ChapterList>
        <Chapter displayName="The Harbour" titleTimeBegin="00:00:00:00"/>
        <Chapter titleTimeBegin="00:00:03:00"/>
        <Chapter displayName="Past the end" titleTimeBegin="00:01:00:00"/>
      </ChapterList>
      <TrackNavigationList>
        <AudioTrack track="1" langcode="en:01"/><AudioTrack track="2" langcode="fr:01"/>
        <SubtitleTrack track="1" langcode="de:01"/>
      </TrackNavigationList>
    </Title>
    <Title titleNumber="3" titleDuration="00:00:09:00" displayName="Gone">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:09:00" src="file:///dvddisc/HVDVD_TS/MISSING.MAP"><Video track="1" mediaAttr="2"/></PrimaryAudioVideoClip>
    </Title>
  </TitleSet>
</Playlist>`;

function source(files: Record<string, Uint8Array>): ByteSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    exists: (path) => path in files,
    size: (path) => files[path]!.length,
    list: (dir) => Object.keys(files).filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/')).map((p) => p.slice(dir.length + 1)).sort(),
    read: async (path, offset, length) => {
      reads.push(path);
      if (!(path in files)) throw new Error(`no ${path}`);
      return files[path]!.slice(offset, offset + length);
    },
  };
}

const UNITS = Array.from({ length: 4 }, () => ({ packs: 10, fields: 30 }));
const baseFiles = (): Record<string, Uint8Array> => ({
  'ADV_OBJ/VPLST000.XPL': new TextEncoder().encode(PLAYLIST),
  ...clipFiles([
    { name: 'LOGO', units: UNITS.slice(0, 2), startPts: 9000 },
    { name: 'FEATURE_1', units: UNITS, startPts: 3470 },
    { name: 'FEATURE_2', units: [...UNITS, ...UNITS], startPts: 183650 },
  ]),
});
const us = (ticks: number): number => Math.round((ticks * 1_001_000) / 60);
const t45 = (ticks: number): number => Math.round((us(ticks) * 9) / 200);

describe('openHdDvd', () => {
  it('reads the playlist, each clip\'s time map and its first start time', async () => {
    const disc = await openHdDvd(source(baseFiles()));
    expect(disc.playlistPath).toBe('ADV_OBJ/VPLST000.XPL');
    expect([...disc.clips.keys()].sort()).toEqual(['FEATURE_1', 'FEATURE_2', 'LOGO']);
    const clip = disc.clips.get('FEATURE_1')!;
    expect([clip.map, clip.evo, clip.startPts, clip.timeMap.units.length]).toEqual(['HVDVD_TS/FEATURE_1.MAP', 'HVDVD_TS/FEATURE_1.EVO', 3470, 4]);
    expect(disc.warnings).toEqual(['Clip MISSING is not on the disc.']);
  });

  it('leaves out a clip whose EVO is missing, is not the length its time map says, or does not start with a navigation pack', async () => {
    const files = baseFiles();
    delete files['HVDVD_TS/LOGO.EVO'];
    files['HVDVD_TS/FEATURE_1.EVO'] = files['HVDVD_TS/FEATURE_1.EVO']!.slice(0, 2048 * 7);
    files['HVDVD_TS/FEATURE_2.EVO'] = new Uint8Array(files['HVDVD_TS/FEATURE_2.EVO']!.length).fill(0x5a);
    const disc = await openHdDvd(source(files));
    expect(disc.clips.size).toBe(0);
    expect(disc.warnings).toHaveLength(4);
  });

  it('keeps a clip whose stream file is longer than its time map says: reads stop where the map does', async () => {
    const files = baseFiles();
    const evo = files['HVDVD_TS/FEATURE_1.EVO']!;
    const longer = new Uint8Array(evo.length + 2048 * 3);
    longer.set(evo);
    files['HVDVD_TS/FEATURE_1.EVO'] = longer;
    const disc = await openHdDvd(source(files));
    expect(disc.clips.has('FEATURE_1')).toBe(true);
    expect(disc.warnings).toEqual(['Clip MISSING is not on the disc.']);
  });

  it('says which titles of the playlist could not be read', async () => {
    const files = baseFiles();
    files['ADV_OBJ/VPLST000.XPL'] = new TextEncoder().encode(PLAYLIST.replace(/(<Title titleNumber="1" titleDuration=")[^"]*"/, '$1soon"'));
    const disc = await openHdDvd(source(files));
    expect(disc.warnings).toContain('Title 1 of the playlist could not be read.');
  });

  it('leaves out a clip whose time map does not parse, with a warning, and passes on a failed read', async () => {
    const files = baseFiles();
    files['HVDVD_TS/LOGO.MAP'] = new Uint8Array(4096);
    const disc = await openHdDvd(source(files));
    expect(disc.clips.has('LOGO')).toBe(false);
    expect(disc.warnings.some((w) => w.includes('LOGO'))).toBe(true);
    const failing = source(baseFiles());
    failing.read = async () => {
      throw new Error('network down');
    };
    await expect(openHdDvd(failing)).rejects.toThrow('network down');
  });

  it('throws for standard content, a disc that is not an HD DVD, and a playlist that does not parse', async () => {
    const files = baseFiles();
    delete files['ADV_OBJ/VPLST000.XPL'];
    await expect(openHdDvd(source(files))).rejects.toBeInstanceOf(HdDvdStandardContentError);
    await expect(openHdDvd(source({ 'BDMV/INDEX.BDMV': new Uint8Array(1) }))).rejects.toBeInstanceOf(HdDvdParseError);
    await expect(openHdDvd(source({ ...baseFiles(), 'ADV_OBJ/VPLST001.XPL': new Uint8Array([0x3c]) }))).rejects.toBeInstanceOf(HdDvdParseError);
  });
});

describe('hddvdPlaylists', () => {
  it('lists the titles as playlists, the longest playable one first and an unplayable one last', async () => {
    const { playlists, summaries } = hddvdPlaylists(await openHdDvd(source(baseFiles())));
    expect(summaries.map((s) => [s.id, s.playable, s.durationUs, s.chapterCount, s.clipIds])).toEqual([
      ['T02', true, Math.round((t45(120) + t45(240) - t45(120)) * 200 / 9), 2, ['FEATURE_1', 'FEATURE_2']],
      ['T01', true, Math.round((t45(60) * 200) / 9), 0, ['LOGO']],
      ['T03', false, Math.round((t45(540) * 200) / 9), 0, ['MISSING']],
    ]);
    expect(summaries[2]!.missingPaths).toEqual(['HVDVD_TS/MISSING.MAP', 'HVDVD_TS/MISSING.EVO']);
    expect([...playlists.keys()].sort()).toEqual(['FP', 'T01', 'T02', 'T03']);
  });

  it('makes a play item per clip, seamless joins as connection condition 5, in clip time', async () => {
    const { playlists } = hddvdPlaylists(await openHdDvd(source(baseFiles())));
    const items = playlists.get('T02')!.playItems;
    expect(items.map((i) => [i.clipId, i.codecId, i.connectionCondition, i.inTime, i.outTime])).toEqual([
      ['FEATURE_1', 'EVO ', 1, 0, t45(120)],
      ['FEATURE_2', 'EVO ', 5, t45(60), t45(60) + t45(240) - t45(120)],
    ]);
  });

  it('builds each item\'s stream table in track order, with languages, and marks what cannot be played', async () => {
    const { playlists } = hddvdPlaylists(await openHdDvd(source(baseFiles())));
    const stn = playlists.get('T02')!.playItems[0]!.stn;
    expect(stn.video.map((v) => [v.pid, v.codingType])).toEqual([[0xfd55, 0xea]]);
    expect(stn.audio.map((a) => [a.pid, a.codingType, a.lang])).toEqual([
      [0xc0, 0x84, 'eng'],
      [0, 0, 'fre'], // DTS-HD: no confirmed stream id
      [0xb0, 0x83, ''],
    ]);
    expect(stn.pg.map((s) => [s.pid, s.codingType, s.lang])).toEqual([[0x21, CODING_HDDVD_SUBPICTURE, 'ger']]);
    expect(playlists.get('T01')!.playItems[0]!.stn.video[0]).toMatchObject({ pid: 0xe0, codingType: 0x02 });
    expect(playlists.get('T03')!.playItems[0]!.stn.video[0]).toMatchObject({ pid: 0xe0, codingType: 0x1b });
  });

  it('places chapters in the item playing at their time and drops one past the title', async () => {
    const { playlists } = hddvdPlaylists(await openHdDvd(source(baseFiles())));
    expect(playlists.get('T02')!.marks.map((m) => [m.type, m.playItemRef, m.time])).toEqual([
      [1, 0, 0],
      [1, 1, t45(60) + t45(180) - t45(120)],
    ]);
  });
});

describe('hddvdNames', () => {
  it('gives the title, chapter and track names of a playlist, null where the disc has none', async () => {
    const disc = await openHdDvd(source(baseFiles()));
    expect(hddvdNames(disc, 'T02')).toEqual({
      title: 'Starfall Wanderer',
      chapters: ['The Harbour', null],
      audio: ['English 5.1', 'Commentary', null],
      subtitles: ['English'],
      audioCodecs: ['Dolby Digital Plus', 'DTS-HD', 'Dolby TrueHD'],
      subtitleCodecs: ['8bitRLC'],
    });
    expect(hddvdNames(disc, 'FP')).toEqual({ title: null, chapters: [], audio: [], subtitles: [], audioCodecs: [], subtitleCodecs: [] });
    expect(hddvdNames(disc, 'T99')).toBeNull();
  });
});
