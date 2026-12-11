import { describe, expect, it } from 'vitest';
import type { SubPath, SubPlayItem } from '@seikou/bdmv/mpls-parser';
import { subPathPlace } from './sub-path';
import type { TimelineItem } from './timeline';

/** Two play items: 10 s of a clip from its 100 s, then 20 s of another from its 500 s (45 kHz). */
const ITEMS = [
  { index: 0, clipId: '00001', inTime: 100 * 45_000, outTime: 110 * 45_000, start: 0 },
  { index: 1, clipId: '00002', inTime: 500 * 45_000, outTime: 520 * 45_000, start: 10 * 45_000 },
] as unknown as TimelineItem[];

const sub = (clipIds: string[], inS: number, outS: number, syncItem: number, syncS: number): SubPlayItem => ({
  clipId: clipIds[0]!, codecId: 'M2TS', connectionCondition: 1, isMultiClip: clipIds.length > 1, stcId: 0,
  inTime: inS * 45_000, outTime: outS * 45_000, syncPlayItemId: syncItem, syncPts: syncS * 45_000,
  clips: clipIds.map((clipId, i) => ({ clipId, codecId: 'M2TS', stcId: i })),
});
const path = (...items: SubPlayItem[]): SubPath => ({ type: 5, isRepeat: false, items });
const s = (seconds: number): number => seconds * 45_000;

describe('subPathPlace', () => {
  it('places a sub play item by its sync fields: its own clip time, not the main clip\'s', () => {
    // the sub-clip's times start at 7 s, and it starts 2 s into the first play item
    const paths = [path(sub(['00010'], 7, 15, 0, 102))];
    expect(subPathPlace(paths, ITEMS, 0, 0, s(1))).toBeNull(); // not started yet
    expect(subPathPlace(paths, ITEMS, 0, 0, s(2))).toEqual({ clipId: '00010', stcId: 0, item: 0, clip45: s(7), in45: s(7), out45: s(15) });
    expect(subPathPlace(paths, ITEMS, 0, 0, s(5))!.clip45).toBe(s(10));
  });

  it('takes the sub play item of the play item playing, and the clip entry the stream names', () => {
    const paths = [path(sub(['00010', '00011'], 0, 10, 0, 100), sub(['00020', '00021'], 30, 50, 1, 500))];
    expect(subPathPlace(paths, ITEMS, 0, 0, s(3))).toMatchObject({ clipId: '00010', item: 0, clip45: s(3) });
    expect(subPathPlace(paths, ITEMS, 0, 1, s(3))).toMatchObject({ clipId: '00011', stcId: 1, item: 0 });
    // 4 s into the second play item: the second sub play item, 4 s after its IN time
    expect(subPathPlace(paths, ITEMS, 0, 0, s(14))).toMatchObject({ clipId: '00020', item: 1, clip45: s(34), out45: s(50) });
    expect(subPathPlace(paths, ITEMS, 0, 1, s(14))).toMatchObject({ clipId: '00021', stcId: 1 });
    // an id past the item's entries falls back to its first clip
    expect(subPathPlace(paths, ITEMS, 0, 5, s(14))).toMatchObject({ clipId: '00020' });
  });

  it('one sub play item that runs across play items keeps its own time going', () => {
    const paths = [path(sub(['00010'], 0, 30, 0, 100))];
    expect(subPathPlace(paths, ITEMS, 0, 0, s(25))).toMatchObject({ clipId: '00010', clip45: s(25) });
  });

  it('is null for sync fields that place nothing, so the caller keeps to the main clip\'s times', () => {
    // sync_pts left at 0 by the authoring tool, a play item that is not there, a sub-path that is not there
    expect(subPathPlace([path(sub(['00010'], 0, 10, 0, 0))], ITEMS, 0, 0, s(3))).toBeNull();
    expect(subPathPlace([path(sub(['00010'], 0, 10, 4, 100))], ITEMS, 0, 0, s(3))).toBeNull();
    expect(subPathPlace([], ITEMS, 2, 0, s(3))).toBeNull();
  });
});
