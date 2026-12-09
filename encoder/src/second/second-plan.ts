// SPDX-License-Identifier: LGPL-3.0-or-later
/** The second disc's share of a remux: the stretch of its episode that shows the same picture as the first disc's. */
import type { Playlist } from '../disc/playlist';
import type { ClipProbe } from '../disc/probe';
import type { PmtInfo } from '../disc/pmt';
import type { SelectedAudio } from '../plan/audio-streams';
import { firstFramePlaylistUs, planRanges, type EpisodePlan } from '../plan/episodes';

/**
 * Plans the part of the second disc's episode that overlaps `first`: the second episode's frames from
 * `max(0, offsetFrames)` to `min(secondFrameCount, offsetFrames + first.frameCount)`, cut by `planRanges`.
 * `secondEpisodeStartMs` is the playlist time of the second episode's frame 0 (`firstFramePlaylistUs` over 1000), not
 * a chapter mark, and `offsetFrames` is the second frame that shows the first episode's frame 0 (negative when the
 * second starts later). `leadMs` is the silence a track from the second disc starts with when its episode begins after
 * the first's picture, `max(0, -offsetFrames)` frames rounded to the millisecond. The ranges are laid on the frame grid
 * from that start; an end past the playlist's last tick (a last frame that runs a few milliseconds over) is held at it.
 * Throws a `RangeError` when the two episodes share no frame, and an `Error` when the planned stretch does not hold
 * exactly the intended frames (a `secondFrameCount` longer than the episode, play items that are not a whole number of
 * frames, a start between two frames, which moves the first frame), so a dub is never cut a frame short or longer, and a stretch whose first frame lies more than 2 ms from the intended time is refused too.
 */
export function planSecond(o: {
  first: EpisodePlan;
  secondPlaylist: Playlist;
  secondProbes: Map<string, ClipProbe>;
  secondPmts: Map<string, PmtInfo>;
  secondEpisodeStartMs: number;
  secondFrameCount: number;
  offsetFrames: number;
  audio: readonly Pick<SelectedAudio, 'pid' | 'sampleRate'>[];
}): { plan: EpisodePlan; leadMs: number } {
  const { fpsNum, fpsDen } = o.first.video;
  const frameMs = (fpsDen * 1000) / fpsNum;
  const from = Math.max(0, o.offsetFrames);
  const to = Math.min(o.secondFrameCount, o.offsetFrames + o.first.frameCount);
  if (to <= from) throw new RangeError('The two episodes share no frame.');
  const [plan] = planRanges(
    o.secondPlaylist,
    o.secondProbes,
    [{ startMs: o.secondEpisodeStartMs + from * frameMs, endMs: Math.min(o.secondEpisodeStartMs + to * frameMs, o.secondPlaylist.duration45 / 45) }],
    o.audio,
    o.secondPmts,
  );
  if (plan!.frameCount !== to - from) {
    throw new Error(`The second disc's episode ${o.first.index} can't be cut frame-exactly: planned ${plan!.frameCount} frames, wanted ${to - from} from frame ${from}.`);
  }
  const got = firstFramePlaylistUs(o.secondPlaylist, plan!) / 1000;
  const want = o.secondEpisodeStartMs + from * frameMs;
  if (Math.abs(got - want) > 2) {
    throw new Error(`The second disc's episode ${o.first.index} can't be cut frame-exactly: the stretch starts at ${got.toFixed(1)} ms, wanted ${want.toFixed(1)} ms.`);
  }
  return { plan: plan!, leadMs: Math.round(Math.max(0, -o.offsetFrames) * frameMs) };
}
