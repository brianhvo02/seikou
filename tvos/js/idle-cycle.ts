// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, TitleSummary } from '@seikou/nas/nas-api';

/**
 * The order the top of the library steps through titles while the remote is left alone: the ids of the titles with no
 * Continue watching card, shuffled by `random`, which answers a number in [0, 1).
 */
export function idleOrder(titles: readonly TitleSummary[], continuing: readonly ContinueItem[], random: () => number): string[] {
  const started = new Set(continuing.map((item) => item.titleId));
  const ids = titles.filter((t) => !started.has(t.id)).map((t) => t.id);
  for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [ids[i], ids[j]] = [ids[j]!, ids[i]!];
  }
  return ids;
}
