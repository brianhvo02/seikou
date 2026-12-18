/**
 * Continue watching and per-title progress, worked out from a person's places and the live catalogue (the resume
 * design in `docs/superpowers/specs/2026-10-20-permalinks-resume-design.md`). Pure: the catalogue, the places and the disc lookups come in as arguments. Original code.
 */
import type { ContinueItem, EpisodeRef, PlaybackPlace, PlaylistProgress, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import { encodeId, parseEncodePlaceKey } from '@seikou/nas/encode-id';
import { titlePart } from '@seikou/nas/encode-title';
import { ENCODE_PLAYLIST } from '@seikou/nas/place-key';
import { isShortPlace } from '@seikou/nas/place-rules';
import type { Catalogue } from './catalogue';
import { nextEncodeEpisode } from './encode-catalogue';
import type { EncodeCatalogue, EncodeEpisode, EncodeSeason, EncodeShow } from './encode-catalogue';

export type { ContinueItem, PlaylistProgress };

/**
 * At most this many cards.
 * @internal
 */
export const CONTINUE_LIMIT = 50;

/** The disc ids a place's key stands for: every copy sharing the fingerprint of an `f.` key, the one id of a `d.` key. */
export type DiscsOf = (discKey: string) => readonly string[];

const NO_CATALOGUE = { titleId: null, titleName: null, poster: null, seasonId: null, seasonNumber: null, seasonPart: null, episode: null, kindOfTitle: null } as const;

/** The name a title is shown by: the owner's display name, then English, romaji, native. */
function nameOf(t: TitleSummary): string | null {
  const { display, english, romaji, native } = t.names;
  return display ?? english ?? romaji ?? native;
}

/**
 * Where an episode sits: its title, its season's index in the title, the episode list holding it (the shown edition's,
 * or another edition's of the season) and its index in that list.
 */
interface EpisodeSlot { readonly detail: TitleDetail; readonly seasonIndex: number; readonly episodes: readonly EpisodeRef[]; readonly index: number }

const slotKey = (discId: string, playlistId: string): string => `${discId}\n${playlistId}`;

/**
 * Every episode of the catalogue by (disc, playlist), in every edition of a season: a place stays on its own disc
 * whichever edition the season shows. The first title to hold a pair keeps it; a play-all's pair holds each of its
 * episodes, and a disc listed in two seasons of the title holds its share of each, in order of their start times in
 * the playlist (one edition's list per season).
 */
function indexEpisodes(catalogue: Catalogue): Map<string, EpisodeSlot[]> {
  const index = new Map<string, EpisodeSlot[]>();
  for (const summary of catalogue.titles) {
    const detail = catalogue.detail(summary.id);
    if (!detail) continue;
    detail.seasons.forEach((season, seasonIndex) => {
      const lists = [season.episodes, ...season.editions.filter((ed) => !ed.shown).map((ed) => catalogue.seasonEdition(detail.title.id, season.id, ed.key)?.episodes)];
      for (const episodes of lists) {
        episodes?.forEach((ep, i) => {
          const key = slotKey(ep.discId, ep.playlistId);
          const held = index.get(key);
          if (!held) index.set(key, [{ detail, seasonIndex, episodes, index: i }]);
          else if (held[0]!.detail === detail && held.every((h) => h.seasonIndex !== seasonIndex || h.episodes === episodes)) held.push({ detail, seasonIndex, episodes, index: i });
        });
      }
    });
  }
  for (const held of index.values()) held.sort((a, b) => (episodeAt(a).startS ?? 0) - (episodeAt(b).startS ?? 0));
  return index;
}

const candidates = (place: PlaybackPlace, discsOf: DiscsOf): readonly string[] => [...new Set([place.discId, ...discsOf(place.discKey)])];

/**
 * The episode a place is in: its playlist's episode, or in a play-all the part holding the place's time (the last
 * part once the playlist is finished, since the next episode is then the one after it).
 */
function slotOf(place: PlaybackPlace, index: ReadonlyMap<string, readonly EpisodeSlot[]>, discsOf: DiscsOf): EpisodeSlot | null {
  for (const id of candidates(place, discsOf)) {
    const held = index.get(slotKey(id, place.playlistId));
    if (!held) continue;
    if (place.finished) return held[held.length - 1]!;
    const atS = place.timeUs / 1e6;
    return [...held].reverse().find((slot) => (episodeAt(slot).startS ?? 0) <= atS) ?? held[0]!;
  }
  return null;
}

function episodeAt(slot: EpisodeSlot): EpisodeRef {
  return slot.episodes[slot.index]!;
}

/**
 * The episode after `slot`: the next one in its edition's list, else the next season's first, in the same edition
 * where that season holds it, else in the one it shows (the preferred); null when unknown or none.
 */
function nextEpisode(slot: EpisodeSlot, catalogue: Catalogue): EpisodeSlot | null {
  if (slot.index + 1 < slot.episodes.length) return { ...slot, index: slot.index + 1 };
  const { detail } = slot;
  const next = detail.seasons[slot.seasonIndex + 1];
  if (!next) return null;
  const edition = catalogue.editionOf(episodeAt(slot).discId);
  const own = edition !== null && next.editions.some((ed) => ed.key === edition && !ed.shown) ? catalogue.seasonEdition(detail.title.id, next.id, edition)?.episodes : null;
  const episodes = own && own.length > 0 ? own : next.episodes;
  return episodes && episodes.length > 0 ? { detail, seasonIndex: slot.seasonIndex + 1, episodes, index: 0 } : null;
}

function catalogueFields(slot: EpisodeSlot): Pick<ContinueItem, 'titleId' | 'titleName' | 'poster' | 'seasonId' | 'seasonNumber' | 'seasonPart' | 'episode' | 'kindOfTitle'> {
  const { title } = slot.detail;
  const season = slot.detail.seasons[slot.seasonIndex]!;
  return {
    titleId: title.id, titleName: nameOf(title), poster: title.poster, seasonId: season.id, seasonNumber: season.seasonNumber, seasonPart: season.part,
    episode: episodeAt(slot).number, kindOfTitle: title.kind,
  };
}

/**
 * The Continue watching row: an unfinished place (past its first moments, isShortPlace) is a `resume` card; a finished series episode is an `up-next` card
 * for the following episode (on whichever disc), unless the series has a newer place or the next episode has one of
 * its own. A place on any edition's disc finds its episode, and Up next stays in that edition (`nextEpisode`);
 * movies, music and a series' last episode drop off. Newest first, at most 50. `discKeyOf` names the disc an Up next
 * episode is on (default `d.<id>`).
 * @example ../examples/continue-watching.ts
 */
export function continueWatching(
  places: readonly PlaybackPlace[], catalogue: Catalogue, discsOf: DiscsOf, discKeyOf: (discId: string) => string = (id) => `d.${id}`,
): ContinueItem[] {
  // an unfinished place near its start is none to resume: it makes no card and holds back no Up next card;
  // an encode's place belongs to the encodes list alone
  places = places.filter((p) => parseEncodePlaceKey(p.discKey) === null && (p.finished || !isShortPlace(p.timeUs, p.durationUs)));
  if (places.length === 0) return [];
  const index = indexEpisodes(catalogue);
  const slots = new Map(places.map((p) => [p, slotOf(p, index, discsOf)] as const));
  const items: ContinueItem[] = [];
  const upNextDone = new Set<string>();

  const newestFirst = [...places].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const place of newestFirst) {
    const slot = slots.get(place)!;
    if (!place.finished) {
      items.push({
        kind: 'resume', discKey: place.discKey, discId: place.discId, playlistId: place.playlistId, timeUs: place.timeUs, durationUs: place.durationUs,
        ...(slot ? catalogueFields(slot) : NO_CATALOGUE), updatedAt: place.updatedAt, deviceName: place.deviceName, settings: null,
      });
      continue;
    }
    if (!slot || slot.detail.title.kind !== 'series' || upNextDone.has(slot.detail.title.id)) continue;
    upNextDone.add(slot.detail.title.id); // only the series' newest finished episode can lead on
    const titleId = slot.detail.title.id;
    const newer = places.some((q) => q !== place && q.updatedAt > place.updatedAt && slots.get(q)?.detail.title.id === titleId);
    const next = newer ? null : nextEpisode(slot, catalogue);
    if (!next) continue;
    const ep = episodeAt(next);
    const hasPlace = places.some((q) => {
      const s = slots.get(q);
      if (s === null || s === undefined || s.detail.title.id !== titleId) return false;
      const at = episodeAt(s);
      return at.discId === ep.discId && at.playlistId === ep.playlistId;
    });
    if (hasPlace) continue;
    items.push({
      kind: 'up-next', discKey: discKeyOf(ep.discId), discId: ep.discId, playlistId: ep.playlistId, timeUs: 0, durationUs: (ep.runtimeMin ?? 0) * 60_000_000,
      ...catalogueFields(next), updatedAt: place.updatedAt, deviceName: place.deviceName, settings: place.settings,
    });
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, CONTINUE_LIMIT);
}

/**
 * Where the person is in each playlist of a title's discs, by disc id (every copy of a disc) and playlist id. With
 * `catalogue` (the one `detail` came from), the discs of every edition of its seasons count, not only those shown.
 * @example ../examples/title-progress.ts
 */
export function titleProgress(
  places: readonly PlaybackPlace[], detail: TitleDetail, discsOf: DiscsOf, catalogue?: Pick<Catalogue, 'seasonEdition'>,
): Record<string, Record<string, PlaylistProgress>> {
  const ids = new Set<string>();
  const slots = (list: readonly { readonly copies: readonly { readonly discId: string }[] }[]): void => {
    for (const slot of list) for (const copy of slot.copies) ids.add(copy.discId);
  };
  slots(detail.extras);
  for (const season of detail.seasons) {
    slots(season.discs);
    slots(season.extras);
    for (const ep of season.episodes ?? []) ids.add(ep.discId);
    for (const ed of season.editions) {
      const part = ed.shown ? null : catalogue?.seasonEdition(detail.title.id, season.id, ed.key);
      if (!part) continue;
      slots(part.discs);
      slots(part.extras);
      for (const ep of part.episodes ?? []) ids.add(ep.discId);
    }
  }
  const out: Record<string, Record<string, PlaylistProgress>> = {};
  for (const place of places) {
    for (const id of candidates(place, discsOf)) {
      if (!ids.has(id)) continue;
      (out[id] ??= {})[place.playlistId] = { timeUs: place.timeUs, durationUs: place.durationUs, finished: place.finished };
    }
  }
  return out;
}

/** Where an encoded episode sits in the encodes catalogue. */
interface EncodeSlot { readonly show: EncodeShow; readonly season: EncodeSeason; readonly episode: EncodeEpisode }

/** The encode id an encode place's key names; null for a disc place. */
function encodeOf(place: PlaybackPlace): string | null {
  const parsed = parseEncodePlaceKey(place.discKey);
  return parsed ? encodeId(parsed.title, parsed.episode) : null;
}

function indexEncodes(catalogue: EncodeCatalogue): Map<string, EncodeSlot> {
  const index = new Map<string, EncodeSlot>();
  for (const show of catalogue.shows) for (const season of show.seasons) for (const episode of season.episodes) index.set(episode.id, { show, season, episode });
  return index;
}

function encodeFields(slot: EncodeSlot): Pick<ContinueItem, 'titleId' | 'titleName' | 'poster' | 'seasonId' | 'seasonNumber' | 'seasonPart' | 'episode' | 'kindOfTitle'> {
  const { show, season, episode } = slot;
  return {
    titleId: show.id, titleName: show.name, poster: show.poster, seasonId: titlePart(season.title), seasonNumber: season.label?.season ?? season.number, seasonPart: season.label?.part ?? null, episode: episode.episode,
    kindOfTitle: show.seasons.every((s) => s.kind === 'film') ? 'movie' : 'series',
  };
}

const ENCODE_CARD = { discKey: '', discId: '', playlistId: ENCODE_PLAYLIST } as const;

/**
 * The encodes' Continue watching row, by the rules of the disc row: an unfinished place past its first moments is a
 * `resume` card; the newest finished place of a show leads to an `up-next` card for `nextEncodeEpisode`, carrying its
 * settings, unless the show has a newer place or that episode has a place of its own. Disc places are left out. Newest
 * first, at most 50.
 */
export function continueWatchingEncodes(places: readonly PlaybackPlace[], catalogue: EncodeCatalogue): ContinueItem[] {
  const index = indexEncodes(catalogue);
  const mine = places.flatMap((p) => {
    const id = encodeOf(p);
    return id !== null && (p.finished || !isShortPlace(p.timeUs, p.durationUs)) ? [{ place: p, id, slot: index.get(id) ?? null }] : [];
  });
  const items: ContinueItem[] = [];
  const upNextDone = new Set<string>();
  const newestFirst = [...mine].sort((a, b) => b.place.updatedAt - a.place.updatedAt);
  for (const { place, id, slot } of newestFirst) {
    if (!place.finished) {
      items.push({
        kind: 'resume', ...ENCODE_CARD, encodeId: id, timeUs: place.timeUs, durationUs: place.durationUs,
        ...(slot ? encodeFields(slot) : NO_CATALOGUE), updatedAt: place.updatedAt, deviceName: place.deviceName, settings: null,
      });
      continue;
    }
    if (!slot || upNextDone.has(slot.show.id)) continue;
    upNextDone.add(slot.show.id); // only the show's newest finished episode can lead on
    const newer = mine.some((q) => q.place !== place && q.place.updatedAt > place.updatedAt && q.slot?.show.id === slot.show.id);
    const nextId = newer ? null : nextEncodeEpisode(catalogue, id);
    const next = nextId === null ? undefined : index.get(nextId);
    if (!next || mine.some((q) => q.id === nextId)) continue;
    items.push({
      kind: 'up-next', ...ENCODE_CARD, encodeId: next.episode.id, timeUs: 0, durationUs: next.episode.durationMs * 1000,
      ...encodeFields(next), updatedAt: place.updatedAt, deviceName: place.deviceName, settings: place.settings,
    });
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, CONTINUE_LIMIT);
}

/** Where the person is in each encoded episode of a show, by encode id, under the one playlist id `mkv`. */
export function encodeShowProgress(places: readonly PlaybackPlace[], show: EncodeShow): Record<string, Record<string, PlaylistProgress>> {
  const ids = new Set(show.seasons.flatMap((s) => s.episodes.map((e) => e.id)));
  const out: Record<string, Record<string, PlaylistProgress>> = {};
  for (const place of places) {
    const id = encodeOf(place);
    if (id === null || !ids.has(id)) continue;
    out[id] = { [ENCODE_PLAYLIST]: { timeUs: place.timeUs, durationUs: place.durationUs, finished: place.finished } };
  }
  return out;
}
