// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { segmentSpnRange } from '../../src/disc/clip-range';
import type { Segment } from '../../src/plan/episodes';

// A clip whose first video frame is PTS 900000 (45 kHz 450000), with EP entries at its key frames. Its first audio and
// PG packets, and the PES of a display set shown with the first frame, come before the first entry's packet (SPN 40).

const FRAME90 = 3750; // 24 fps

function segment(videoFrames: [number, number]): Segment {
  const entries = [
    { pts: 450_000, spn: 40 },
    { pts: 495_000, spn: 3000 },
    { pts: 540_000, spn: 6000 },
    { pts: 585_000, spn: 9000 },
  ];
  const clpi = { atcSequences: [], epMaps: [{ pid: 0x1011, epStreamType: 1, entries }], numSourcePackets: 12_000 };
  return { item: { clpi, stcId: 0 }, videoFrames, videoFirstPts90: 900_000, audioTracks: [] } as unknown as Segment;
}

describe('segmentSpnRange', () => {
  // Frames 0 to 24 end at 45 kHz 495000; with the 1 s tail the range ends at the first entry after 540000 (SPN 9000).
  it('starts at the clip start when the lead reaches before the first EP entry', () => {
    // The PG reader's 10 s lead and the audio copy's 1 s lead both reach before entry 0 for a segment at the clip's start.
    expect(segmentSpnRange(segment([0, 24]), FRAME90, 450_000, 45_000)).toEqual({ fromSpn: 0, toSpn: 9000 });
    expect(segmentSpnRange(segment([0, 24]), FRAME90, 45_000, 45_000)).toEqual({ fromSpn: 0, toSpn: 9000 });
  });

  it('starts at the first entry exactly when the segment starts on it with no lead', () => {
    // The video copy reads with no lead: its first frame is the first entry's.
    expect(segmentSpnRange(segment([0, 24]), FRAME90, 0, 45_000)).toEqual({ fromSpn: 40, toSpn: 9000 });
  });

  it('starts at the entry at or before the lead later in the clip', () => {
    // Frames 48 to 72: first frame at 45 kHz 540000, 1 s lead → 495000, entry 1; no entry after the end, so to the clip's end.
    expect(segmentSpnRange(segment([48, 72]), FRAME90, 45_000, 0)).toEqual({ fromSpn: 3000, toSpn: 12_000 });
  });
});
