// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The episode groups of a playlist whose episode info saved none, shared by the backend (`episodeGroupsOf`, which a
 * remux's second-disc pairing reads) and the app's Episodes page (`encoder/web/src/app/EpisodesPage.tsx`), so the
 * page opens on the grouping pairing uses. Pure: no Node, no DOM.
 */

/**
 * One group for each chapter in `starts` (the chapters that have a title or an extra label, as keys or numbers) that
 * lies within `1..chapterCount`, running to the next such chapter or the playlist's end, in chapter order; chapters
 * before the first are in no group. Empty when no chapter starts one.
 */
export function startGroups(starts: Iterable<string | number>, chapterCount: number): { from: number; to: number }[] {
  const sorted = [...new Set([...starts].map(Number))].filter((n) => Number.isInteger(n) && n >= 1 && n <= chapterCount).sort((a, b) => a - b);
  return sorted.map((from, i) => ({ from, to: (sorted[i + 1] ?? chapterCount + 1) - 1 }));
}
