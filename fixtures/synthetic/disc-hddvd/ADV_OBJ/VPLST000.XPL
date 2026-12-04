<?xml version="1.0" encoding="UTF-8"?>
<Playlist majorVersion="1" minorVersion="0" xmlns="http://www.dvdforum.org/2005/HDDVDVideo/Playlist">
  <Configuration>
    <StreamingBuffer size="0"/>
    <Aperture size="640x360"/>
    <MainVideoDefaultColor color="107F7F"/>
  </Configuration>
  <MediaAttributeList>
    <VideoAttributeItem index="1" codec="AVC"/>
    <VideoAttributeItem index="2" codec="MPEG-2"/>
    <AudioAttributeItem index="1" codec="DD+"/>
    <SubpictureAttributeItem index="1" codec="8bitRLC"/>
  </MediaAttributeList>
  <TitleSet timeBase="60fps" tickBase="24fps" defaultLanguage="en">
    <Title titleNumber="1" titleDuration="00:00:08:00" id="Feature" displayName="Starfall Wanderer" onEnd="Extra">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:04:00" src="file:///dvddisc/HVDVD_TS/FEATURE_1.MAP" dataSource="Disc">
        <Video track="1" mediaAttr="1"/>
        <Audio track="1" streamNumber="1" mediaAttr="1" description="Stereo"/>
        <Audio track="2" streamNumber="2" mediaAttr="1" description="Surround"/>
        <Subtitle track="1" streamNumber="1" mediaAttr="1" description="Captions"/>
      </PrimaryAudioVideoClip>
      <PrimaryAudioVideoClip titleTimeBegin="00:00:04:00" titleTimeEnd="00:00:08:00" src="file:///dvddisc/HVDVD_TS/FEATURE_2.MAP" dataSource="Disc" seamless="true">
        <Video track="1" mediaAttr="1"/>
        <Audio track="1" streamNumber="1" mediaAttr="1" description="Stereo"/>
        <Audio track="2" streamNumber="2" mediaAttr="1" description="Surround"/>
        <Subtitle track="1" streamNumber="1" mediaAttr="1" description="Captions"/>
      </PrimaryAudioVideoClip>
      <ChapterList>
        <Chapter displayName="Departure" titleTimeBegin="00:00:00:00"/>
        <Chapter displayName="The Long Dark" titleTimeBegin="00:00:02:30"/>
        <Chapter displayName="Landfall" titleTimeBegin="00:00:06:00"/>
      </ChapterList>
      <TrackNavigationList>
        <AudioTrack track="1" langcode="en:01" selectable="true"/>
        <AudioTrack track="2" langcode="ja:01" selectable="true"/>
        <SubtitleTrack track="1" langcode="en:01" selectable="true"/>
      </TrackNavigationList>
    </Title>
    <Title titleNumber="2" titleDuration="00:00:03:00" id="Extra" displayName="Lantern Road" onEnd="Feature">
      <PrimaryAudioVideoClip titleTimeBegin="00:00:00:00" titleTimeEnd="00:00:03:00" src="file:///dvddisc/HVDVD_TS/EXTRA.MAP" dataSource="Disc">
        <Video track="1" mediaAttr="2"/>
        <Audio track="1" streamNumber="1" mediaAttr="1"/>
      </PrimaryAudioVideoClip>
      <TrackNavigationList>
        <AudioTrack track="1" langcode="en:01" selectable="true"/>
      </TrackNavigationList>
    </Title>
  </TitleSet>
</Playlist>
