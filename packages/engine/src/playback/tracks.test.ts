import { describe, expect, it } from 'vitest';
import type { StreamEntry } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { CODING_DVD_LPCM } from '@seikou/dvd/model';
import { audioTracks, channelsLabel } from './tracks';

const entry = (codingType: number, format: number, lang: string, subPath = false): StreamEntry => ({ pid: 0x1100, codingType, format, rate: 1, lang, subPath, streamType: subPath ? 2 : 1, charCode: 0, subPathId: 0, subClipId: 0 });

describe('audioTracks', () => {
  it('counts a track on a sub-path playable only when the playlist\'s sub-path is a synchronous one', () => {
    const stn = { video: [], audio: [entry(CodingType.AC3, 3, 'eng'), entry(CodingType.AC3, 3, 'jpn', true)], pg: [], ig: [], pipPg: [], secondaryAudio: [], secondaryVideo: [] };
    expect(audioTracks(stn).map((t) => t.playable)).toEqual([true, false]);
    expect(audioTracks(stn, undefined, [{ type: 5, isRepeat: false, items: [] }]).map((t) => t.playable)).toEqual([true, true]);
    expect(audioTracks(stn, undefined, [{ type: 2, isRepeat: true, items: [] }]).map((t) => t.playable)).toEqual([true, false]);
  });

  it("names a DVD's LPCM track and counts it playable", () => {
    const [track] = audioTracks({ video: [], audio: [entry(CODING_DVD_LPCM, 3, 'eng')], pg: [], ig: [], pipPg: [], secondaryAudio: [], secondaryVideo: [] });
    expect(track).toMatchObject({ codec: 'LPCM', channels: 'stereo', playable: true });
  });

  it('counts MPEG audio playable: a DVD\'s MP2 track, a Video CD\'s sound', () => {
    const tracks = audioTracks({ video: [], audio: [entry(CodingType.MPEG1_AUDIO, 3, 'eng'), entry(CodingType.MPEG2_AUDIO, 3, 'eng')], pg: [], ig: [], pipPg: [], secondaryAudio: [], secondaryVideo: [] });
    expect(tracks.map((t) => [t.codec, t.playable])).toEqual([['MPEG-1 audio', true], ['MPEG-2 audio', true]]);
  });

  it('lists every STN audio entry with its 1-based number and playability', () => {
    const tracks = audioTracks({
      video: [],
      audio: [entry(CodingType.LPCM, 3, 'jpn'), entry(CodingType.DTSHD_MASTER, 6, 'eng'), entry(CodingType.DTSHD_SECONDARY, 3, 'eng'), entry(CodingType.AC3, 6, 'fra', true)],
      pg: [],
      ig: [],
      pipPg: [],
      secondaryAudio: [],
      secondaryVideo: [],
    });
    expect(tracks).toEqual([
      { index: 1, codec: 'LPCM', language: 'jpn', channels: 'stereo', playable: true },
      { index: 2, codec: 'DTS-HD Master Audio', language: 'eng', channels: 'multichannel', playable: true },
      { index: 3, codec: 'DTS-HD (secondary)', language: 'eng', channels: 'stereo', playable: false },
      { index: 4, codec: 'Dolby Digital (AC-3)', language: 'fra', channels: 'multichannel', playable: false },
    ]);
  });

  it('labels the STN audio_format values', () => {
    expect([1, 3, 6, 12, 0].map(channelsLabel)).toEqual(['mono', 'stereo', 'multichannel', 'multichannel', '']);
  });
});
