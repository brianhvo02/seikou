// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { parseMpls } from '@seikou/bdmv/mpls-parser';
import { CodingType } from '@seikou/bdmv/stream-types';
import { buildMpls } from '../../../../tests/helpers/bdmv-builders';
import { Timeline } from '../nav/timeline';
import { applyLumaKey } from './luma-key';
import { pipAt, pipRect, pipWindows } from './pip-window';

const sv = { stream: { pid: 0x1b00, codingType: CodingType.AVC, streamType: 3, subPathId: 0 }, secondaryAudioRefs: [], pipPgRefs: [] };
const item = (clipId: string, pip: boolean) => ({ clipId, inTime: 90_000, outTime: 90_000 + 4 * 45_000, video: [{ pid: 0x1011, codingType: CodingType.AVC }], secondaryVideo: pip ? [sv] : [] });

describe('pipWindows', () => {
  const mpls = parseMpls(buildMpls({
    playItems: [item('00001', false), item('00002', true)],
    subPaths: [{ type: 7, items: [{ clipId: '00002', inTime: 90_000 + 45_000, outTime: 90_000 + 3 * 45_000, syncPlayItemId: 1, syncPts: 90_000 + 45_000 }] }],
    pipMetadata: [{ clipRef: 1, lumaKey: 2, positions: [{ time: 90_000 + 45_000, x: 1125, y: 525 }, { time: 90_000 + 2 * 45_000, x: 100, y: 50, scale: 2 }] }],
  }));
  const windows = pipWindows(mpls, new Timeline(mpls.playItems, mpls.marks));

  it('lays a window over the sub play item, on playlist time, with the places of the metadata', () => {
    expect(windows).toEqual([{
      item: 1, stream: 1, startUs: 5_000_000, endUs: 7_000_000, lumaKey: 2,
      places: [{ fromUs: 5_000_000, x: 1125, y: 525, scale: 1 }, { fromUs: 6_000_000, x: 100, y: 50, scale: 2 }],
    }]);
  });

  it('finds the window and place at a time, and none outside it or for another stream', () => {
    expect(pipAt(windows, 1, 4_999_999)).toBeNull();
    expect(pipAt(windows, 1, 5_500_000)?.place.x).toBe(1125);
    expect(pipAt(windows, 1, 6_000_000)?.place.x).toBe(100);
    expect(pipAt(windows, 1, 7_000_000)).toBeNull();
    expect(pipAt(windows, 2, 5_500_000)).toBeNull();
  });

  it('sizes the window from the secondary picture and the scale', () => {
    const main = { width: 1920, height: 1080 };
    const sec = { width: 720, height: 480 };
    expect(pipRect({ fromUs: 0, x: 1125, y: 525, scale: 1 }, sec, main)).toEqual({ x: 1125, y: 525, width: 720, height: 480 });
    expect(pipRect({ fromUs: 0, x: 10, y: 20, scale: 2 }, sec, main)).toEqual({ x: 10, y: 20, width: 360, height: 240 });
    expect(pipRect({ fromUs: 0, x: 10, y: 20, scale: 5 }, sec, main)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
  });
});

describe('applyLumaKey', () => {
  it('makes the pixels at or under the limit transparent, reading rows by the stride', () => {
    const rgba = new Uint8ClampedArray(2 * 2 * 4).fill(255);
    const luma = new Uint8Array([0, 16, 99, 2, 3, 99]); // stride 3, width 2
    expect(applyLumaKey(rgba, luma, 3, 2, 2, 2)).toBe(2);
    expect([rgba[3], rgba[7], rgba[11], rgba[15]]).toEqual([0, 255, 0, 255]);
  });
});
