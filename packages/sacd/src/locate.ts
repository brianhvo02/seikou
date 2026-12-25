// SPDX-License-Identifier: LGPL-3.0-or-later
// Where a time is in a Super Audio CD area's sound sectors. Original code, written from the measurements in
// FORMAT.md.
import { ACCESS_INTERVAL, type SacdArea } from './area';
import { DSD_FRAME_BYTES } from './sound';

/** The sound bytes in a sector of plain DSD (after its padding packet). */
const DSD_SECTOR_SOUND = 2016;

/** The most sectors `refineDstSector` reads. */
const MAX_READS = 6;

/**
 * The sector that holds the first byte of frame `frame` of a plain DSD area: frames are `channels * 4704` bytes and
 * every sector holds 2016 of sound, so three frames of stereo fill fourteen sectors. `frame` counts from the area's
 * first sound sector, which is frame 0.
 * @internal
 */
export function dsdSectorFor(area: SacdArea, frame: number): number {
  return area.soundStart + Math.floor((frame * DSD_FRAME_BYTES(area.channels)) / DSD_SECTOR_SOUND);
}

const clamp = (area: SacdArea, sector: number): number => Math.min(area.soundEnd, Math.max(area.soundStart, sector));

/**
 * A guess at the sector of frame `frame` of a DST area: the frame's share of the playing time laid over the sound
 * range, inside it.
 * @internal
 */
export function estimateDstSector(area: SacdArea, frame: number): number {
  const range = area.soundEnd - area.soundStart;
  const share = area.frames > 0 ? frame / area.frames : 0;
  return clamp(area, area.soundStart + Math.round(share * range));
}

/**
 * The sector to start reading a DST area at for frame `frame`: at or before the sector where the frame starts, and
 * inside `soundStart..soundEnd`.
 *
 * With an access list it is the list's sector for the block of 60 frames the frame is in (the last entry for a frame
 * past the list), with no reads. Without one it estimates the sector, reads it through `timesAt` (the frame times
 * of the frame starts in that sector, empty when none starts there) and moves by the frame times it sees, in at most
 * 6 reads; it returns the sector holding the frame's start, or the last sector seen to hold a start at or before it.
 * @internal
 */
export async function refineDstSector(area: SacdArea, frame: number, timesAt: (sector: number) => Promise<number[]>): Promise<number> {
  const list = area.accessList;
  if (list !== null && list.length > 0) {
    return clamp(area, list[Math.min(list.length - 1, Math.floor(Math.max(0, frame) / ACCESS_INTERVAL))]);
  }
  let low = area.soundStart;
  let high = area.soundEnd;
  let best = area.soundStart;
  let sector = estimateDstSector(area, frame);
  for (let reads = 0; reads < MAX_READS; reads++) {
    sector = Math.min(high, Math.max(low, sector));
    const times = await timesAt(sector);
    if (times.length === 0) {
      // the middle of a frame: look at the sector before, or after when that is already known to be too early
      const next = sector - 1 >= low ? sector - 1 : sector + 1;
      if (next > high || next < low) break;
      if (next < sector) high = Math.min(high, sector - 1);
      else low = sector + 1;
      sector = next;
      continue;
    }
    const first = times[0];
    const last = times[times.length - 1];
    if (frame >= first && frame <= last) return sector;
    const perFrame = first > 0 ? (sector - area.soundStart) / first : (area.soundEnd - area.soundStart) / Math.max(1, area.frames);
    if (first > frame) {
      high = sector - 1;
      const step = Math.max(1, Math.round((first - frame) * perFrame));
      sector -= step;
    } else {
      best = Math.max(best, sector);
      low = sector + 1;
      const step = Math.max(1, Math.round((frame - last) * perFrame));
      sector += step;
    }
    if (low > high) break;
  }
  return clamp(area, best);
}
