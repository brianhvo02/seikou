// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Sorting one season's placed discs into editions: the releases a season's discs come from. Original code.
 */
import type { EditionTag } from '@seikou/nas/nas-api';
import type { DiscEvidence } from './disc-evidence';
import { languagesOf, publisherOf, regionOf, setOf } from './edition-facts';
import type { OwnerSnapshot } from './owner-store';
import { parseName } from './parse-name';

/**
 * One placed disc of a season as the edition sort sees it: its evidence, its disc number, the edition tag its owner
 * choice carries, and the episode numbers it holds (null when unknown, empty when it holds none).
 * @internal
 */
export interface EditionDisc {
  readonly e: DiscEvidence;
  readonly disc: number | null;
  readonly tag: EditionTag | null;
  readonly episodes: readonly number[] | null;
}

/**
 * One edition of a season: its stable key, every key that names it (`keys`: the key, then the edition tags that joined
 * it, in the order they did), its discs (copies included, by disc number), the details read from them and the name it
 * shows under. `firstSeen` is the earliest `firstSeen` of its discs.
 * @internal
 */
export interface Edition {
  readonly key: string;
  readonly keys: readonly string[];
  readonly discs: readonly EditionDisc[];
  readonly region: string | null;
  readonly publisher: string | null;
  readonly catalogueNumbers: readonly string[];
  readonly languages: { audio: readonly string[]; subtitles: readonly string[] };
  readonly label: string;
  readonly firstSeen: number;
}

/** Country names for the built label; any other region shows as its code. */
const REGION_NAMES: Readonly<Record<string, string>> = {
  JP: 'Japan', US: 'US', GB: 'UK', CA: 'Canada', AU: 'Australia', NZ: 'New Zealand', FR: 'France', DE: 'Germany',
  IT: 'Italy', ES: 'Spain', KR: 'Korea', TW: 'Taiwan', HK: 'Hong Kong', CN: 'China',
};

/** The identity of a disc: its fingerprint, or its id when it has none. Copies share it. */
const same = (x: EditionDisc): string => x.e.fingerprint ?? `id:${x.e.discId}`;

/** A run of discs that is placed as a whole. */
interface Unit {
  readonly discs: EditionDisc[];
  readonly firstSeen: number;
  /** A tag's key; null for a set, which may join an edition already there. */
  readonly tagKey: string | null;
}

/** An edition being built: its key, its discs, and per disc identity the number and episodes it holds. */
interface Building {
  key: string;
  /** The tag keys that joined it: discs with any of them land here. */
  readonly aliases: string[];
  readonly discs: EditionDisc[];
  readonly held: Map<string, EditionDisc>;
  /** The identities of the set that gave the key; null for a tag's edition, whose key never changes. */
  founders: ReadonlySet<string> | null;
}

/** The folder a disc's own folder sits in. */
const folderOf = (x: EditionDisc): string => x.e.segments.slice(0, -1).join('/');

/**
 * How two different discs clash. With both discs' episodes known, only covering an episode both is a clash
 * (`strong`), whatever their numbers; not the one episode a disc ends on and the next disc in the same folder begins
 * with. Otherwise the same disc number is a `weak` clash, unless either disc is known to
 * hold no episodes (a bonus disc filed with a volume's number).
 */
function clash(a: EditionDisc, b: EditionDisc): 'strong' | 'weak' | null {
  if (a.episodes !== null && b.episodes !== null) {
    const theirs = new Set(b.episodes);
    const both = a.episodes.filter((n) => theirs.has(n));
    if (both.length === 0) return null;
    // one release's neighbouring discs may repeat the episode between them (its long cut opens the next disc)
    const [low, high] = (a.disc ?? 0) < (b.disc ?? 0) ? [a, b] : [b, a];
    const seam = both.length === 1 && low.disc !== null && high.disc === low.disc + 1 &&
      both[0] === Math.max(...low.episodes!) && both[0] === Math.min(...high.episodes!) && folderOf(a) === folderOf(b);
    return seam ? null : 'strong';
  }
  const empty = (x: EditionDisc): boolean => x.episodes !== null && x.episodes.length === 0;
  return a.disc !== null && a.disc === b.disc && !empty(a) && !empty(b) ? 'weak' : null;
}

/**
 * Whether `discs` can join a group holding `held`: none of them covers an episode a disc of another identity covers,
 * and none shares a number with one unless either of the two looks like a bonus disc (`bonus`, by identity) or
 * `weakOk` excuses every shared number.
 */
function fits(held: ReadonlyMap<string, EditionDisc>, discs: readonly EditionDisc[], bonus: ReadonlySet<string>, weakOk = false): boolean {
  for (const x of discs) {
    if (held.has(same(x))) continue;
    for (const [id, y] of held) {
      if (id === same(x)) continue;
      const c = clash(x, y);
      if (c === 'strong') return false;
      if (c === 'weak' && !weakOk && !bonus.has(id) && !bonus.has(same(x))) return false;
    }
  }
  return true;
}

/** Words that mark a bonus or extras disc in a folder or disc name. */
const BONUS_MARK = /映像特典|特典|おまけ|\b(?:bonus|extras?|specials?|omake)\b/i;
/** A playlist this long or longer may be an episode. */
const EPISODE_LENGTH_S = 15 * 60;

/**
 * The part of `name`'s stem after the longest stem it begins with in common with one of `others` (cut back to a whole
 * Latin word): `特典` for `Special Kiln 特典` beside `Special Kiln Vol.1`, nothing for `Special Kiln Vol.3`.
 */
function ownPart(name: string, others: readonly string[]): string {
  const mine = stem(name);
  let common = 0;
  for (const other of others) {
    const theirs = stem(other);
    let i = 0;
    while (i < mine.length && i < theirs.length && mine[i] === theirs[i]) i++;
    while (i > 0 && i < mine.length && /[a-z]/.test(mine[i - 1]!) && /[a-z]/.test(mine[i]!)) i--;
    common = Math.max(common, i);
  }
  return mine.slice(common).trim();
}

/**
 * The identities of the discs that look like bonus discs: a bonus or extras word in the part of one of the disc's
 * folder names (`Paper Kite 特典/BD`'s `特典`), or of a disc title, that it doesn't share with the other discs' names at
 * the same depth (so a show named with such a word marks none of its volumes), a disc whose playlists (when read) are
 * all shorter than an episode, or a disc after the first in a volume folder that holds several.
 */
function bonusDiscs(discs: readonly EditionDisc[]): Set<string> {
  const out = new Set<string>();
  const marked = (name: string, others: readonly string[]): boolean => BONUS_MARK.test(ownPart(name, others));
  const inVolume = new Map<string, EditionDisc[]>();
  for (const x of discs) {
    const segs = x.e.segments;
    const others = discs.filter((y) => same(y) !== same(x));
    const playlists = x.e.playlists;
    const titleMarked = x.e.discTitles.some((t) => marked(t.name, others.flatMap((y) => y.e.discTitles.map((u) => u.name))));
    const folderMarked = segs.some((seg, i) => marked(seg, others.map((y) => y.e.segments[i] ?? '')));
    if (folderMarked || titleMarked || (playlists.length > 0 && playlists.every((p) => p.durationS < EPISODE_LENGTH_S))) {
      out.add(same(x));
    }
    const parent = segs.length >= 2 ? segs[segs.length - 2]! : null;
    if (parent !== null && parseName(parent).volume !== null) {
      const key = segs.slice(0, -1).join('/');
      inVolume.set(key, [...(inVolume.get(key) ?? []), x]);
    }
  }
  for (const xs of inVolume.values()) {
    const names = [...new Set(xs.map((x) => x.e.segments[x.e.segments.length - 1]!))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    for (const x of xs) if (x.e.segments[x.e.segments.length - 1] !== names[0]) out.add(same(x));
  }
  return out;
}

/**
 * The disc ids of the discs among `discs` that look like bonus discs, by the edition sort's own test.
 * @internal
 */
export function bonusDiscIds(discs: readonly EditionDisc[]): Set<string> {
  const bonus = bonusDiscs(discs);
  return new Set(discs.filter((x) => bonus.has(same(x))).map((x) => x.e.discId));
}

const hold = (held: Map<string, EditionDisc>, discs: readonly EditionDisc[]): void => {
  for (const x of discs) if (!held.has(same(x))) held.set(same(x), x);
};

/** The letters of a folder name, lowercased: the name a run of volumes or discs shares (`paper kite vol`). */
function stem(name: string): string {
  return name.normalize('NFKC').replace(/\.iso$/i, '').toLowerCase().replace(/[^\p{L}]+/gu, ' ').trim();
}

/**
 * The runs of discs inside one set folder: discs whose folders below it share a stem stay together, and a run of two
 * or more discs that collides with the runs before it (two releases side by side under one show folder) is split off.
 * A run of one disc never splits off over a shared number: it joins the first part it fits, else the first part
 * where it covers no episode twice.
 */
function splitSet(set: string, discs: readonly EditionDisc[], seen: (x: EditionDisc) => number, bonus: ReadonlySet<string>): EditionDisc[][] {
  const depth = set === '' ? 0 : set.split('/').length;
  const byStem = new Map<string, EditionDisc[]>();
  for (const x of discs) {
    const s = stem(x.e.segments[depth] ?? '');
    byStem.set(s, [...(byStem.get(s) ?? []), x]);
  }
  const runs = [...byStem.entries()]
    .map(([s, xs]) => ({ s, xs, first: Math.min(...xs.map(seen)) }))
    .sort((a, b) => a.first - b.first || (a.s < b.s ? -1 : a.s > b.s ? 1 : 0));
  const parts: { discs: EditionDisc[]; held: Map<string, EditionDisc> }[] = [];
  const many = runs.filter((r) => r.xs.length > 1);
  const ones = runs.filter((r) => r.xs.length === 1);
  for (const run of [...(many.length > 0 ? many : ones.slice(0, 1)), ...(many.length > 0 ? ones : ones.slice(1))]) {
    const part = parts.find((p) => fits(p.held, run.xs, bonus)) ?? (run.xs.length === 1 ? parts.find((p) => fits(p.held, run.xs, bonus, true)) : undefined);
    if (part) {
      part.discs.push(...run.xs);
      hold(part.held, run.xs);
    } else {
      const held = new Map<string, EditionDisc>();
      hold(held, run.xs);
      parts.push({ discs: [...run.xs], held });
    }
  }
  return parts.map((p) => p.discs);
}

/** The stem of a disc's top-level folder (`paper kite vol` for `Paper Kite Vol.3`). */
const topStem = (x: EditionDisc): string => stem(x.e.segments[0] ?? '');

/** Disc number order (no number last), then identity, so the order never depends on a folder. */
const byNumber = (a: EditionDisc, b: EditionDisc): number =>
  (a.disc ?? Infinity) - (b.disc ?? Infinity) || (same(a) < same(b) ? -1 : same(a) > same(b) ? 1 : 0);

/** The key a set founding an edition gives it: `set:` and the identity of its lowest-numbered disc. */
const setKey = (discs: readonly EditionDisc[]): string => {
  const low = [...discs].sort(byNumber)[0]!;
  return `set:${low.e.fingerprint ?? low.e.discId}`;
};

/**
 * The label built from an edition's details: its region and disc count ("Japan · 6 discs", "2 discs"). Its languages
 * are left to the app, which shows them beside the label.
 * @internal
 */
export function builtLabel(region: string | null, count: number): string {
  const parts: string[] = [];
  if (region !== null) parts.push(REGION_NAMES[region] ?? region);
  parts.push(count === 1 ? '1 disc' : `${count} discs`);
  return parts.join(' · ');
}

/**
 * Splits one season's placed discs into editions, in `firstSeen` order:
 * 1. a disc the owner moved goes to that edition key;
 * 2. discs whose choices carry a tag are one unit per tag key: a key an edition already has (as its key or an alias)
 *    groups there; a new key joins an edition it fits (as in 4, preferring one holding copies of its discs, then one
 *    sharing a top-level stem), its key then an alias of that edition, else starts an edition keyed by the tag; copies
 *    of its discs placed untagged elsewhere follow it, so copies stay copies;
 * 3. the other discs group by their release folder (`setOf`), split where two releases sit side by side;
 * 4. those groups, taken in `firstSeen` order, join an edition where no episode is covered twice and no disc shares a
 *    number with a different disc unless one of the two looks like a bonus disc (numbers don't count where both
 *    discs' episodes are known): the first such edition whose discs share their top-level folder's name stem, else
 *    the first such edition, else they start an edition keyed `set:` and the fingerprint (else the disc id) of the
 *    group's lowest-numbered disc; an edition founded by spare copies alone takes the key of the set they are copies of;
 * 5. the owner's merges apply last (a cycle back to an edition leaves it as it is).
 *
 * The owner's moves, merges and names may name an edition by any of its keys. A tag key in `fixed` names a release
 * already decided (a film's, by the caller's own rule): it never joins another edition.
 *
 * Copies (the same fingerprint) share an edition and count once. A moved disc still counts where it would have been
 * for the sort itself and the key, so moving a disc out never renames the edition it left.
 * @internal
 */
export function sortEditions(
  discs: readonly EditionDisc[],
  owner: OwnerSnapshot['editions'],
  firstSeen: (e: DiscEvidence) => number,
  fixed: ReadonlySet<string> = new Set(),
): Edition[] {
  const seen = (x: EditionDisc): number => firstSeen(x.e);
  const bonus = bonusDiscs(discs);
  const units: Unit[] = [];
  const tagged = new Map<string, EditionDisc[]>();
  const sets = new Map<string, EditionDisc[]>();
  for (const x of discs) {
    if (x.tag !== null) tagged.set(x.tag.key, [...(tagged.get(x.tag.key) ?? []), x]);
    else {
      const s = setOf(x.e);
      sets.set(s, [...(sets.get(s) ?? []), x]);
    }
  }
  for (const [key, xs] of tagged) units.push({ discs: xs, firstSeen: Math.min(...xs.map(seen)), tagKey: key });
  for (const [set, xs] of sets) {
    for (const part of splitSet(set, xs, seen, bonus)) units.push({ discs: part, firstSeen: Math.min(...part.map(seen)), tagKey: null });
  }
  units.sort((a, b) => a.firstSeen - b.firstSeen || (a.tagKey === null ? 1 : 0) - (b.tagKey === null ? 1 : 0) || setKey(a.discs).localeCompare(setKey(b.discs)));

  // the sort, with every disc where it would be without the owner's moves
  const editions: Building[] = [];
  const placed = new Map<string, Building>();
  const add = (ed: Building, xs: readonly EditionDisc[]): void => {
    ed.discs.push(...xs);
    hold(ed.held, xs);
    for (const x of xs) if (!placed.has(same(x))) placed.set(same(x), ed);
  };
  const named = (key: string): Building | undefined => editions.find((b) => b.key === key || b.aliases.includes(key));
  const found = (key: string): Building => {
    let ed = named(key);
    if (!ed) {
      ed = { key, aliases: [], discs: [], held: new Map(), founders: null };
      editions.push(ed);
    }
    return ed;
  };
  /** The first of `candidates` holding one of `discs`' copies, else sharing a top-level stem with them, else the first. */
  const choose = (candidates: readonly Building[], discs: readonly EditionDisc[]): Building | undefined => {
    const ids = new Set(discs.map(same));
    const stems = new Set(discs.map(topStem));
    return candidates.find((ed) => [...ed.held.keys()].some((id) => ids.has(id)))
      ?? candidates.find((ed) => ed.discs.some((y) => stems.has(topStem(y))))
      ?? candidates[0];
  };
  /** Moves the discs of `xs`' identities placed untagged in another edition into `ed`, so copies stay copies. */
  const gather = (ed: Building, xs: readonly EditionDisc[]): void => {
    for (const id of new Set(xs.map(same))) {
      const there = placed.get(id);
      placed.set(id, ed);
      if (!there || there === ed) continue;
      const untagged = there.discs.filter((y) => same(y) === id && y.tag === null);
      if (untagged.length === 0) continue;
      there.discs.splice(0, there.discs.length, ...there.discs.filter((y) => !untagged.includes(y)));
      if (!there.discs.some((y) => same(y) === id)) there.held.delete(id);
      ed.discs.push(...untagged);
    }
  };
  for (const unit of units) {
    if (unit.tagKey !== null) {
      // a key the season holds groups as before; a new one joins an edition it fits, its key then an alias there
      let ed = named(unit.tagKey);
      if (!ed && !fixed.has(unit.tagKey)) {
        ed = choose(editions.filter((b) => b.discs.length > 0 && fits(b.held, unit.discs, bonus)), unit.discs);
        ed?.aliases.push(unit.tagKey);
      }
      ed ??= found(unit.tagKey);
      gather(ed, unit.discs);
      add(ed, unit.discs);
      continue;
    }
    // copies of a disc already placed follow it
    const rest: EditionDisc[] = [];
    const into = new Set<Building>();
    for (const x of unit.discs) {
      const there = placed.get(same(x));
      if (there) {
        add(there, [x]);
        into.add(there);
      } else rest.push(x);
    }
    if (rest.length > 0) {
      // a set continuing a run of top-level folders (`<show> Vol.3` after `<show> Vol.1`) joins that run's edition first
      const fitting = editions.filter((ed) => ed.discs.length > 0 && fits(ed.held, rest, bonus));
      const stems = new Set(rest.map(topStem));
      const join = fitting.find((ed) => ed.discs.some((y) => stems.has(topStem(y)))) ?? fitting[0];
      if (join) {
        add(join, rest);
        into.add(join);
      } else {
        const ed = found(setKey(unit.discs));
        ed.founders = new Set(unit.discs.map(same));
        add(ed, rest);
        continue;
      }
    }
    // an edition founded by spare copies alone takes its key from the set they are copies of
    const ids = new Set(unit.discs.map(same));
    const [ed] = into;
    const key = setKey(unit.discs);
    if (into.size === 1 && ed!.founders !== null && [...ed!.founders].every((id) => ids.has(id)) && ed!.key !== key && !editions.some((b) => b.key === key)) {
      ed!.key = key;
      ed!.founders = ids;
    }
  }

  // the owner's moves
  // an owner's edit made under any of an edition's keys applies to it
  const primary = new Map<string, string>();
  for (const ed of editions) for (const alias of ed.aliases) primary.set(alias, ed.key);
  const resolve = (key: string): string => primary.get(key) ?? key;
  const aliasesOf = new Map(editions.map((ed) => [ed.key, ed.aliases]));
  const members = new Map<string, EditionDisc[]>(editions.map((ed) => [ed.key, [...ed.discs]]));
  for (const x of discs) {
    const raw = owner.moves.get(x.e.discId);
    if (raw === undefined) continue;
    const to = resolve(raw);
    for (const [key, xs] of members) if (xs.includes(x)) members.set(key, xs.filter((y) => y !== x));
    members.set(to, [...(members.get(to) ?? []), x]);
  }
  const mergedInto = (key: string): string | undefined => {
    for (const k of [key, ...(aliasesOf.get(key) ?? [])]) {
      const to = owner.merged.get(k);
      if (to !== undefined) return resolve(to);
    }
    return undefined;
  };

  // the owner's merges, followed to the last edition on the chain that holds discs
  const holds = (key: string): boolean => (members.get(key)?.length ?? 0) > 0;
  const target = (key: string): string => {
    let at = key;
    let last = key;
    const visited = new Set([key]);
    for (let next = mergedInto(at); next !== undefined && !visited.has(next); next = mergedInto(at)) {
      visited.add(next);
      at = next;
      if (holds(at)) last = at;
    }
    // a cycle back to the start merges nothing
    return mergedInto(at) === key ? key : last;
  };
  const merged = new Map<string, EditionDisc[]>();
  for (const [key, xs] of members) {
    if (xs.length === 0) continue;
    const into = target(key);
    merged.set(into, [...(merged.get(into) ?? []), ...xs]);
  }

  const out: Edition[] = [];
  for (const [key, xs] of merged) {
    const sorted = [...xs].sort((a, b) => byNumber(a, b) || (a.e.path < b.e.path ? -1 : a.e.path > b.e.path ? 1 : 0));
    const evidence = sorted.map((x) => x.e);
    const keys = [key, ...(aliasesOf.get(key) ?? [])];
    const name = keys.map((k) => owner.names.get(k)).find((n) => n !== undefined);
    const tags = sorted.flatMap((x) => (x.tag !== null && keys.includes(x.tag.key) ? [x.tag] : []));
    const region = name?.region ?? tags.find((t) => t.region !== undefined)?.region ?? regionOf(evidence);
    const catalogueNumbers = [...new Set(evidence.flatMap((e) => e.catalogueNumbers))];
    const languages = languagesOf(evidence);
    // one grab's release name names no edition several grabs joined
    const tagLabel = keys.length === 1 ? tags.find((t) => t.label !== undefined)?.label : undefined;
    const label = name?.label ?? tagLabel ?? builtLabel(region, new Set(sorted.map(same)).size);
    out.push({
      key, keys, discs: sorted, region, publisher: publisherOf(catalogueNumbers), catalogueNumbers, languages, label,
      firstSeen: Math.min(...sorted.map(seen)),
    });
  }
  return out.sort((a, b) => a.firstSeen - b.firstSeen || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
