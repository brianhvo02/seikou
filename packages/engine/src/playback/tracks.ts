import type { StnTable, SubPath } from '@seikou/bdmv/mpls-parser';
import type { AudioTrack, ChannelsLabel } from '../protocol';
import { streamCodingName } from './coding-name';
import { PLAYABLE_AUDIO, onSyncSubPath } from './stream-selection';

/** A short channel layout label from an STN `audio_format` value (libbluray `mpls_data.h`): 1 mono, 3 stereo, 6 multichannel, 12 stereo and multichannel; empty for any other. */
export function channelsLabel(format: number): ChannelsLabel {
  switch (format) {
    case 1:
      return 'mono';
    case 3:
      return 'stereo';
    case 6:
    case 12:
      return 'multichannel';
    default:
      return '';
  }
}

/**
 * The audio tracks of an STN table for the UI, numbered from 1 in table order (the number is the PSR1 stream number).
 * A track is `playable` when its coding type is in `playable` and it is on the main path, or on a synchronous
 * sub-path of the playlist's `subPaths`.
 */
export function audioTracks(stn: StnTable, playable: ReadonlySet<number> = PLAYABLE_AUDIO, subPaths?: readonly SubPath[]): AudioTrack[] {
  return stn.audio.map((s, i) => ({
    index: i + 1,
    codec: streamCodingName(s.codingType),
    language: s.lang,
    channels: channelsLabel(s.format),
    playable: (!s.subPath || onSyncSubPath(s, subPaths)) && playable.has(s.codingType),
  }));
}
