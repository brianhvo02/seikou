// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { HdDvdParseError } from './error';
import { parsePlaylist } from './playlist';

const NS = 'http://www.dvdforum.org/2005/HDDVDVideo/Playlist';

/** A made-up playlist: a first-play title and two titles, the first of two clips joined seamlessly. */
function playlist(titles?: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Playlist majorVersion="1" minorVersion="0" xmlns="${NS}">
  <Configuration><Aperture size="1920x1080"/><Unknown thing="1"/></Configuration>
  <MediaAttributeList>
    <VideoAttributeItem index="1" codec="VC-1"/>
    <VideoAttributeItem index="2" codec="AVC"/>
    <VideoAttributeItem index="3" codec="MPEG-2"/>
    <AudioAttributeItem index="1" codec="DD+"/>
    <AudioAttributeItem index="2" codec="DTS-HD"/>
    <SubpictureAttributeItem index="1" codec="8bitRLC"/>
  </MediaAttributeList>
  <TitleSet timeBase="60fps" tickBase="24fps" defaultLanguage="en">
  ${
    titles ??
    `<FirstPlayTitle titleDuration="00:00:10:00" onEnd="Main">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:10:00" src="file:///dvddisc/HVDVD_TS/LOGO.MAP" dataSource="Disc">
        <Video track="1" mediaAttr="3"/>
      </PrimaryAudioVideoClip>
    </FirstPlayTitle>
    <Title titleNumber="2" titleDuration="00:00:30:00" id="Extra" displayName="Lantern Road" onEnd="Main">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:30:00" clipTimeBegin="00:00:02:00" src="file:///dvddisc/hvdvd_ts/extra.map">
        <Video track="1" mediaAttr="2"/>
        <Audio track="1" streamNumber="1" mediaAttr="9"/>
      </PrimaryAudioVideoClip>
    </Title>
    <Title titleNumber="1" titleDuration="00:02:05:01" id="Main" displayName="Starfall Wanderer" onEnd="Extra" futureAttribute="x">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:01:05:07" src="file:///dvddisc/HVDVD_TS/FEATURE_1.MAP" dataSource="Disc">
        <Video track="1" mediaAttr="1"/>
        <Audio track="1" streamNumber="1" mediaAttr="1" description="English 5.1"/>
        <Audio track="2" streamNumber="2" mediaAttr="2" description="Commentary"/>
        <Subtitle track="1" streamNumber="1" mediaAttr="1" description="English"/>
        <FutureElement/>
      </PrimaryAudioVideoClip>
      <PrimaryAudioVideoClip titleTimeBegin="00:01:05:07" titleTimeEnd="00:02:05:01" src="file:///dvddisc/HVDVD_TS/FEATURE_2.MAP" dataSource="Disc" seamless="true">
        <Video track="1" mediaAttr="1"/>
        <Audio track="1" streamNumber="1" mediaAttr="1"/>
      </PrimaryAudioVideoClip>
      <SecondaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:01:00" src="file:///dvddisc/HVDVD_TS/PIP.MAP"/>
      <ApplicationSegment id="menu" src="file:///dvddisc/ADV_OBJ/menus.aca/Menu.xmf"/>
      <ChapterList>
        <Chapter displayName="The Harbour" titleTimeBegin="00:00:00:00"/>
        <Chapter titleTimeBegin="00:01:05:07"/>
      </ChapterList>
      <TrackNavigationList>
        <AudioTrack track="1" langcode="en:01" selectable="true"/>
        <AudioTrack track="2" langcode="*:00" selectable="false"/>
        <SubtitleTrack track="1" langcode="fr:05" selectable="true"/>
      </TrackNavigationList>
    </Title>`
  }
  </TitleSet>
</Playlist>`;
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A title time in microseconds: ticks of one video field, 1001/60000 s. */
const us = (ticks: number): number => Math.round((ticks * 1_001_000) / 60);

describe('parsePlaylist', () => {
  const parsed = parsePlaylist(bytes(playlist()));

  it('lists titles in title number order, with the first-play title apart', () => {
    expect(parsed.titles.map((t) => [t.number, t.id, t.displayName, t.onEnd])).toEqual([
      [1, 'Main', 'Starfall Wanderer', 'Extra'],
      [2, 'Extra', 'Lantern Road', 'Main'],
    ]);
    expect(parsed.firstPlay?.clips.map((c) => c.map)).toEqual(['HVDVD_TS/LOGO.MAP']);
    expect(parsed.aperture).toEqual({ width: 1920, height: 1080 });
  });

  it('converts HH:MM:SS:FF to microseconds at one tick per video field', () => {
    const main = parsed.titles[0]!;
    expect(main.durationUs).toBe(us(2 * 3600 + 5 * 60 + 1));
    expect(main.clips[0]!.endUs).toBe(us(65 * 60 + 7));
    expect(us(65 * 60 + 7)).toBe(65_181_783);
  });

  it('reads a title of two clips, the second seamless', () => {
    const [first, second] = parsed.titles[0]!.clips;
    expect([first!.map, first!.beginUs, first!.clipBeginUs, first!.seamless]).toEqual(['HVDVD_TS/FEATURE_1.MAP', 0, 0, false]);
    expect([second!.map, second!.beginUs, second!.seamless]).toEqual(['HVDVD_TS/FEATURE_2.MAP', us(3907), true]);
  });

  it('resolves codecs through the media attribute list', () => {
    const clip = parsed.titles[0]!.clips[0]!;
    expect(clip.video).toBe('vc1');
    expect(clip.audio).toEqual([
      { track: 1, streamNumber: 1, codec: 'ddplus', description: 'English 5.1' },
      { track: 2, streamNumber: 2, codec: 'dtshd', description: 'Commentary' },
    ]);
    expect(clip.subtitles).toEqual([{ track: 1, streamNumber: 1, codec: '8bitRLC', description: 'English' }]);
    expect(parsed.firstPlay?.clips[0]?.video).toBe('mpeg2');
  });

  it('gives a null codec for a media attribute the list lacks, and upper-cases the map path', () => {
    const clip = parsed.titles[1]!.clips[0]!;
    expect(clip.map).toBe('HVDVD_TS/EXTRA.MAP');
    expect(clip.video).toBe('avc');
    expect(clip.audio[0]?.codec).toBeNull();
    expect(clip.clipBeginUs).toBe(us(120));
  });

  it('reads chapters with their names and track navigation with languages', () => {
    const main = parsed.titles[0]!;
    expect(main.chapters).toEqual([
      { name: 'The Harbour', startUs: 0 },
      { name: null, startUs: us(3907) },
    ]);
    expect(main.audio).toEqual([
      { track: 1, language: 'en', selectable: true },
      { track: 2, language: null, selectable: false },
    ]);
    expect(main.subtitles).toEqual([{ track: 1, language: 'fr', selectable: true }]);
  });

  it('parses a UTF-16 playlist with a byte order mark', () => {
    const text = playlist().replace('encoding="UTF-8"', 'encoding="UTF-16"');
    const le = new Uint8Array(2 + text.length * 2);
    le.set([0xff, 0xfe]);
    for (let i = 0; i < text.length; i++) {
      le[2 + i * 2] = text.charCodeAt(i) & 0xff;
      le[3 + i * 2] = text.charCodeAt(i) >> 8;
    }
    expect(parsePlaylist(le).titles[0]?.displayName).toBe('Starfall Wanderer');
    const be = new Uint8Array(le.length);
    be.set([0xfe, 0xff]);
    for (let i = 2; i < le.length; i += 2) be.set([le[i + 1]!, le[i]!], i);
    expect(parsePlaylist(be).titles).toHaveLength(2);
  });

  it('parses a UTF-8 playlist with a byte order mark', () => {
    const body = bytes(playlist());
    const marked = new Uint8Array(body.length + 3);
    marked.set([0xef, 0xbb, 0xbf]);
    marked.set(body, 3);
    expect(parsePlaylist(marked).titles).toHaveLength(2);
  });

  it('throws HdDvdParseError for a playlist with no title, a wrong root, bad XML and a bad time', () => {
    expect(() => parsePlaylist(bytes(playlist('')))).toThrow(HdDvdParseError);
    expect(() => parsePlaylist(bytes('<Other/>'))).toThrow(HdDvdParseError);
    expect(() => parsePlaylist(bytes('<Playlist><TitleSet>'))).toThrow(HdDvdParseError);
    expect(() =>
      parsePlaylist(bytes(playlist(`<Title titleNumber="1" titleDuration="soon"/>`))),
    ).toThrow(HdDvdParseError);
  });

  it('leaves out a title it cannot read and keeps the others', () => {
    const text = playlist().replace('titleDuration="00:00:30:00"', 'titleDuration="soon"');
    const parsed = parsePlaylist(bytes(text));
    expect(parsed.titles.map((t) => t.number)).toEqual([1]);
    expect(parsed.unreadTitles).toEqual([2]);
    expect(parsePlaylist(bytes(playlist())).unreadTitles).toEqual([]);
  });

  it('drops a chapter with no time, and gives no first-play title for one it cannot read', () => {
    const text = playlist()
      .replace('<Chapter titleTimeBegin="00:01:05:07"/>', '<Chapter displayName="Lost"/>')
      .replace('<FirstPlayTitle titleDuration="00:00:10:00"', '<FirstPlayTitle');
    const parsed = parsePlaylist(bytes(text));
    expect(parsed.titles.map((t) => t.number)).toEqual([1, 2]);
    expect(parsed.titles[0]!.chapters.map((c) => c.name)).toEqual(['The Harbour']);
    expect(parsed.firstPlay).toBeNull();
  });

  it('refuses a time base it has not been measured against', () => {
    expect(() => parsePlaylist(bytes(playlist().replace('timeBase="60fps"', 'timeBase="50fps"')))).toThrow(/time base/);
  });

  it('skips a clip with no usable src but keeps the title', () => {
    const one = parsePlaylist(
      bytes(
        playlist(`<Title titleNumber="1" titleDuration="00:00:01:00">
          <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:01:00" src="http://example.invalid/x.map"/>
        </Title>`),
      ),
    );
    expect(one.titles[0]?.clips).toEqual([]);
  });
});
