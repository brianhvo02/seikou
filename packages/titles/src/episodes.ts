/**
 * The episode guess from playlists: episode-length playlists, or the parts of a play-all on a disc that has none,
 * numbered in disc order. It answers null, meaning no Episodes tab, whenever it is unsure. Original code.
 */
import type { EpisodeRef } from '@seikou/nas/nas-api';
import type { DiscEvidence } from './disc-evidence';

type Playlist = DiscEvidence['playlists'][number];

/** Playlists within this share of the season's episode runtime are episodes. */
const RUNTIME_TOLERANCE = 0.25;
/**
 * Playlists between the episode window and these shares of the runtime may or may not be episodes (a special, a long
 * finale), so a disc holding one, other than a play-all, isn't guessed.
 */
const UNCERTAIN_BELOW = 0.6;
const UNCERTAIN_ABOVE = 1.6;

const naturalOrder = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });

/**
 * The episodes of a season's discs, given in disc order, numbered from `firstNumber` and continuing from disc to disc;
 * null when the runtime or episode count is unknown, when a disc's episodes can't be ordered, or when the total isn't
 * the season's episode count. A disc with no playlist per episode gives the parts of its play-all (`startS`, `endS`),
 * when the playlist's play items or chapters split it cleanly. A disc with a `share` gives only those of its episodes
 * (1-based positions among the ones found, inclusive); a share past the episodes found makes the guess null.
 * @example ../examples/guess-episodes.ts
 */
export function guessEpisodes(
  season: { episodes: number | null; runtimeMin: number | null },
  discs: readonly { discId: string; playlists: DiscEvidence['playlists']; share?: EpisodeShare }[],
  firstNumber: number,
): EpisodeRef[] | null {
  const { episodes, runtimeMin } = season;
  if (episodes === null || runtimeMin === null || runtimeMin <= 0) return null;
  const runtimeS = runtimeMin * 60;
  const whole = discs.map((d) => discEpisodes(d.playlists, runtimeS)?.map((p): Found => ({ playlistId: p.id, durationS: p.durationS })) ?? null);
  const parts = discs.map((d) => playAllEpisodes(d.playlists, runtimeS));
  // a playlist per episode alone, as it always was; then a play-all's parts on the discs that have no such playlist;
  // then the parts wherever there are any
  const orders: (readonly Found[] | null)[][] = [
    whole,
    whole.map((w, i) => (w !== null && w.length > 0 ? w : parts[i] ?? w)),
    whole.map((w, i) => parts[i] ?? w),
  ];
  for (const order of orders) {
    if (order.some((found) => found === null)) continue;
    const shared = order.map((found, i) => {
      const share = discs[i]!.share;
      if (share === undefined) return found!;
      return found!.length < share.to ? null : found!.slice(share.from - 1, share.to);
    });
    if (shared.some((found) => found === null)) continue;
    const out: EpisodeRef[] = [];
    shared.forEach((found, i) => {
      for (const f of found!) {
        out.push({
          number: firstNumber + out.length, name: null, runtimeMin: Math.round(f.durationS / 60), discId: discs[i]!.discId, playlistId: f.playlistId,
          ...(f.startS !== undefined ? { startS: f.startS, endS: f.startS + f.durationS } : {}),
        });
      }
    });
    if (out.length === episodes) return out;
  }
  return null;
}

/**
 * A share of the episodes found on a disc: positions among them, counted from 1, inclusive (`from` at most `to`).
 * @internal
 */
export interface EpisodeShare { readonly from: number; readonly to: number }

/** One episode found on a disc: its playlist, and its part of that playlist when the playlist holds several. */
interface Found { readonly playlistId: string; readonly durationS: number; readonly startS?: number }

/** A play-all is at least this share of the episode runtime long. */
const PLAY_ALL_FROM = 1.6;
/** A playlist that repeats one or two clips this many times is a looping menu, not a play-all. */
const LOOP_ITEMS = 6;
/** How far, in seconds, a chapter may lie from an even split of a play-all to be taken as an episode's start. */
const CHAPTER_SLACK_S = 120;

/**
 * The episodes inside a disc's play-all, each a part of that one playlist; null when the disc has no playlist that
 * splits cleanly. Where play items are episode-length, each such item is an episode, running to the next one's start
 * (the split is exact). Otherwise the playlist is cut at the chapters nearest an even split, when each lies within
 * two minutes of it and the parts come out near one length. The playlist with the most episodes wins, an exact split
 * before a chapter split, the lower id first.
 */
function playAllEpisodes(playlists: readonly Playlist[], runtimeS: number): Found[] | null {
  const lo = runtimeS * (1 - RUNTIME_TOLERANCE);
  const hi = runtimeS * (1 + RUNTIME_TOLERANCE);
  let best: { exact: boolean; found: Found[] } | null = null;
  for (const p of [...playlists].sort((a, b) => naturalOrder(a.id, b.id))) {
    const { items, marks } = p;
    if (items === undefined || items.length !== p.clips.length || p.durationS < runtimeS * PLAY_ALL_FROM) continue;
    if (items.length >= LOOP_ITEMS && new Set(p.clips).size <= 2) continue;
    const starts: number[] = [];
    let at = 0;
    for (const n of items) {
      starts.push(at);
      at += n;
    }
    const total = at;
    let found: Found[] | null = null;
    let exact = false;
    const own = items.map((n, i) => (n >= lo && n <= hi ? i : -1)).filter((i) => i >= 0);
    if (own.length >= 2 && !items.some((n) => n > hi)) {
      exact = true;
      found = own.map((i, k) => ({ playlistId: p.id, startS: starts[i]!, durationS: (k + 1 < own.length ? starts[own[k + 1]!]! : total) - starts[i]! }));
    } else if (marks !== undefined) {
      found = chapterSplit(p.id, total, marks, runtimeS);
    }
    if (found === null) continue;
    if (best === null || (exact && !best.exact) || (exact === best.exact && found.length > best.found.length)) best = { exact, found };
  }
  return best?.found ?? null;
}

/** A play-all of `total` seconds cut into runtime-long parts at its chapters (see `playAllEpisodes`); null when they don't fit. */
function chapterSplit(playlistId: string, total: number, marks: readonly number[], runtimeS: number): Found[] | null {
  const n = Math.round(total / runtimeS);
  if (n < 2 || marks.length < n) return null;
  const part = total / n;
  if (part < runtimeS * 0.8 || part > runtimeS * 1.3) return null;
  const cuts = [0];
  for (let k = 1; k < n; k++) {
    const want = k * part;
    const near = marks.reduce((a, t) => (Math.abs(t - want) < Math.abs(a - want) ? t : a), Infinity);
    if (Math.abs(near - want) > CHAPTER_SLACK_S || near <= cuts[cuts.length - 1]!) return null;
    cuts.push(near);
  }
  cuts.push(total);
  const found = cuts.slice(0, -1).map((start, i): Found => ({ playlistId, startS: start, durationS: cuts[i + 1]! - start }));
  return found.every((f) => f.durationS >= part * 0.85 && f.durationS <= part * 1.2) ? found : null;
}

/**
 * How many episodes one disc holds, by the same per-disc logic as `guessEpisodes` without its total check: the episode
 * playlists for a season whose episodes run `runtimeMin` minutes. Null when unsure (an uncertain runtime, episodes that
 * can't be ordered, or no runtime); 0 is a known count.
 * @internal
 */
export function discEpisodeCount(playlists: DiscEvidence['playlists'], runtimeMin: number): number | null {
  if (!(runtimeMin > 0)) return null;
  return discEpisodes(playlists, runtimeMin * 60)?.length ?? null;
}

/**
 * How many episodes the guess finds on one disc: its episode playlists or the parts of its play-all, whichever are
 * more (a disc may hold one episode alone and a play-all of two, and the guess reads either); null when it has neither
 * or a runtime is uncertain.
 * @internal
 */
export function foundEpisodeCount(playlists: DiscEvidence['playlists'], runtimeMin: number): number | null {
  if (!(runtimeMin > 0)) return null;
  const whole = discEpisodes(playlists, runtimeMin * 60);
  const parts = playAllEpisodes(playlists, runtimeMin * 60);
  const n = Math.max(whole?.length ?? 0, parts?.length ?? 0);
  return n > 0 ? n : null;
}

/**
 * One disc's episode playlists in order, or null when they can't be ordered or a runtime is uncertain. Play-all playlists (at least two
 * episodes long) and short ones (openings, endings, previews) fall outside the runtime window. Playlists with the same
 * clip list count once. Clips shared by several episodes (an opening, an ending) are allowed, but each episode needs a
 * clip of its own, and those clips must run in playlist order.
 */
function discEpisodes(playlists: readonly Playlist[], runtimeS: number): Playlist[] | null {
  const lo = runtimeS * (1 - RUNTIME_TOLERANCE);
  const hi = runtimeS * (1 + RUNTIME_TOLERANCE);
  const key = (p: Playlist): string => p.clips.join('/');
  // a play-all holds every clip of two or more other playlists that aren't short
  const playAll = (p: Playlist): boolean =>
    new Set(playlists
      .filter((q) => q.clips.length > 0 && key(q) !== key(p) && q.durationS >= runtimeS * UNCERTAIN_BELOW && q.clips.every((c) => p.clips.includes(c)))
      .map(key)).size >= 2;
  const uncertain = (p: Playlist): boolean =>
    (p.durationS >= runtimeS * UNCERTAIN_BELOW && p.durationS < lo) || (p.durationS > hi && p.durationS <= runtimeS * UNCERTAIN_ABOVE);
  if (playlists.some((p) => uncertain(p) && !playAll(p))) return null;
  const seen = new Set<string>();
  const candidates: Playlist[] = [];
  for (const p of [...playlists].sort((a, b) => naturalOrder(a.id, b.id))) {
    if (p.clips.length === 0 || p.durationS < lo || p.durationS > hi || seen.has(key(p))) continue;
    seen.add(key(p));
    candidates.push(p);
  }
  const uses = new Map<string, number>();
  for (const p of candidates) for (const c of new Set(p.clips)) uses.set(c, (uses.get(c) ?? 0) + 1);
  let previous: string | null = null;
  for (const p of candidates) {
    const own = p.clips.find((c) => uses.get(c) === 1);
    if (own === undefined) return null;
    if (previous !== null && naturalOrder(previous, own) >= 0) return null;
    previous = own;
  }
  return candidates;
}
