// SPDX-License-Identifier: LGPL-3.0-or-later
// Parse an HD DVD playlist and list its titles with their clips, chapters and audio languages.
import { HdDvdParseError, parsePlaylist } from '@seikou/hddvd';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<Playlist xmlns="http://www.dvdforum.org/2005/HDDVDVideo/Playlist">
  <MediaAttributeList>
    <VideoAttributeItem index="1" codec="VC-1"/>
    <AudioAttributeItem index="1" codec="DD+"/>
  </MediaAttributeList>
  <TitleSet timeBase="60fps">
    <Title titleNumber="1" titleDuration="00:01:00:00" displayName="Starfall Wanderer">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:01:00:00" src="file:///dvddisc/HVDVD_TS/FEATURE_1.MAP">
        <Video track="1" mediaAttr="1"/>
        <Audio track="1" streamNumber="1" mediaAttr="1" description="English 5.1"/>
      </PrimaryAudioVideoClip>
      <ChapterList><Chapter displayName="The Harbour" titleTimeBegin="00:00:00:00"/></ChapterList>
      <TrackNavigationList><AudioTrack track="1" langcode="en:01"/></TrackNavigationList>
    </Title>
  </TitleSet>
</Playlist>`;

export default async function example(): Promise<void> {
  // #region parse
  const playlist = parsePlaylist(new TextEncoder().encode(XML));
  for (const title of playlist.titles) {
    const clips = title.clips.map((clip) => `${clip.map} (${clip.video})`).join(', ');
    console.log(`${title.number} ${title.displayName}: ${(title.durationUs / 1e6).toFixed(2)} s, ${clips}`);
    console.log(`  chapters: ${title.chapters.map((c) => c.name).join(', ')}; audio: ${title.audio.map((a) => a.language).join(', ')}`);
  }
  // #endregion
  if (playlist.titles[0]?.clips[0]?.map !== 'HVDVD_TS/FEATURE_1.MAP') throw new Error('the clip names its time map');

  // #region error
  let caught: unknown;
  try {
    parsePlaylist(new TextEncoder().encode('<Playlist><TitleSet/></Playlist>')); // no title
  } catch (error) {
    if (error instanceof HdDvdParseError) caught = error;
    else throw error;
  }
  console.log(caught instanceof HdDvdParseError && caught.message);
  // #endregion
  if (!caught) throw new Error('parsePlaylist accepted a playlist with no title');
}
