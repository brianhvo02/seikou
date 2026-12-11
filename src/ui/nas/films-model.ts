// SPDX-License-Identifier: LGPL-3.0-or-later
import type { DiscFilms, TitleSummary } from '@seikou/nas/nas-api';
import { displayName } from './title-model';

/** A film of a disc as the owner's panel edits it: its title, the name shown for it and its playlist (null: the whole disc). */
export interface FilmRow {
  readonly titleId: string;
  readonly name: string;
  readonly playlistId: string | null;
}

/** A playlist as the panel's list names it: its id, its length in hours and minutes, and its chapters. */
export function playlistLabel(p: DiscFilms['playlists'][number]): string {
  const min = Math.round(p.durationS / 60);
  const length = min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`;
  return `${p.id} · ${length} · ${p.chapters} ${p.chapters === 1 ? 'chapter' : 'chapters'}`;
}

/**
 * The rows the panel opens with: the films the NAS holds for the disc, or, when it holds none, the title on screen as
 * the whole disc, so the owner only has to add the other film.
 */
export function startRows(films: DiscFilms, current: { readonly id: string; readonly name: string }): FilmRow[] {
  if (films.films.length > 0) return films.films.map((f) => ({ titleId: f.titleId, name: f.titleName ?? f.titleId, playlistId: f.playlistId }));
  return [{ titleId: current.id, name: current.name, playlistId: null }];
}

/** The titles a film row can name: movies not yet in the rows, those whose names hold every word of `q` first by name. */
export function filmCandidates(titles: readonly TitleSummary[], rows: readonly FilmRow[], q: string): TitleSummary[] {
  const words = q.toLowerCase().split(/\s+/).filter((w) => w !== '');
  const taken = new Set(rows.map((r) => r.titleId));
  const seen = new Set<string>();
  return titles
    .filter((t) => t.kind === 'movie' && !taken.has(t.id) && !seen.has(t.id) && (seen.add(t.id), true))
    .filter((t) => {
      const names = [t.names.display, t.names.english, t.names.romaji, t.names.native, ...t.names.synonyms].filter((n) => n != null).join('\n').toLowerCase();
      return words.every((w) => names.includes(w));
    })
    .sort((a, b) => displayName(a).localeCompare(displayName(b)));
}
