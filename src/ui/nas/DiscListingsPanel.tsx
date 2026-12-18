// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useId, useMemo, useRef, useState, type ReactElement } from 'react';
import type { DiscListings, DiscRef, TitleSummary } from '@seikou/nas/nas-api';
import { nameLang } from '../name-lang';
import type { OwnerFiling } from './FileDifferently';
import { NasHttpError } from './nas-client';
import {
  chainSeasonChoices, chainSeasonLabel, detailSeasonChoices, placeCandidates, playlistLabel, rowProblem, startRows, toListings, type ListingRow, type ListingWhat, type Looked, type SeasonChoice,
} from './listings-model';
import { displayName } from './title-model';
import { anilistEntryNumber } from './unsorted-model';

/** The most titles the search lists at once; the box narrows the rest. */
const SHOWN = 6;

/** Why a call failed; a NAS from before a disc could be listed in several places has no such route. */
const message = (err: unknown): string =>
  err instanceof NasHttpError && err.status === 404 && err.code !== 'unknown disc' ? 'The NAS needs an update to list a disc in more than one place.' : err instanceof Error ? err.message : String(err);

/** The title and season on screen, which name the disc's own filing where the NAS gives no name. */
interface Current {
  readonly id: string;
  readonly name: string;
  readonly season: number | null;
  readonly seasonLabel: string | null;
  /** The raw series the season on screen belongs to (a joined title holds two). */
  readonly seriesId?: string;
}

interface PanelProps {
  readonly owner: OwnerFiling;
  readonly disc: DiscRef;
  readonly title: Current;
  onDone(): void;
}

/** A series picked to add: its seasons once the NAS answers, or 'none' when it lists none (a number box stands in). */
interface Adding {
  readonly title: TitleSummary;
  readonly seasons: readonly SeasonChoice[] | 'loading' | 'none';
}

const sameSeason = (a: { titleId: string; season: number | null }, b: { titleId: string; season: number | null }): boolean => a.titleId === b.titleId && a.season === b.season;

/** A row's season as shown: its label, else its raw place in the AniList chain. */
const seasonText = (r: ListingRow): string | null => (r.season === null ? null : (r.seasonLabel ?? `Position ${r.season} in the AniList chain`));

/** The number an episode box holds, NaN for an empty or broken one. */
const episodeNumber = (v: string): number => (v.trim() === '' ? Number.NaN : Number(v));

/**
 * The panel of `DiscListings`: the disc's own filing first, then every other place it is listed in, each a film (the
 * whole disc or one playlist) or a season (the whole disc or a run of its episodes); a search to add a place; and Save
 * (two places or more, none with a problem).
 */
function Panel({ owner, disc, title, onDone }: PanelProps): ReactElement {
  const { nas } = owner;
  const [held, setHeld] = useState<DiscListings | null>(null);
  const [rows, setRows] = useState<readonly ListingRow[]>([]);
  const [library, setLibrary] = useState<readonly TitleSummary[]>([]);
  const [looked, setLooked] = useState<Looked | null>(null);
  const [q, setQ] = useState('');
  const [adding, setAdding] = useState<Adding | null>(null);
  const [typedSeason, setTypedSeason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const addingId = useRef<string | null>(null);
  const ids = useId();
  const { id: titleId, name: titleName, season: titleSeason, seasonLabel: titleSeasonLabel, seriesId: titleSeriesId } = title;
  const current = useMemo(
    () => ({ id: titleId, name: titleName, season: titleSeason, seasonLabel: titleSeasonLabel, ...(titleSeriesId !== undefined ? { seriesId: titleSeriesId } : {}) }),
    [titleId, titleName, titleSeason, titleSeasonLabel, titleSeriesId],
  );

  /** Labels the rows' AniList seasons by their chain, which the NAS's answer names only by place. */
  const labelChains = (start: readonly ListingRow[], isOn: () => boolean): void => {
    const series = [...new Set(start.filter((r) => r.season !== null && r.seasonLabel === null).map((r) => r.titleId))];
    for (const id of series) {
      const n = anilistEntryNumber(id);
      if (n === null) continue;
      nas.admin.anilistSeasons(n).then(
        (a) => {
          if (!isOn() || typeof a === 'string') return;
          setRows((now) => now.map((r) => (r.titleId === id && r.season !== null && r.seasonLabel === null ? { ...r, seasonLabel: chainSeasonLabel(a, r.season) } : r)));
        },
        () => {},
      );
    }
  };

  useEffect(() => {
    let on = true;
    nas.admin.discListings(disc.discId).then(
      (answer) => {
        if (!on) return;
        const start = startRows(answer, current);
        setHeld(answer);
        setRows(start);
        labelChains(start, () => on);
      },
      (err: unknown) => on && setFailed(message(err)),
    );
    nas.titles().then((list) => on && setLibrary(list), () => {});
    return () => {
      on = false;
    };
    // labelChains only reads `nas`, already a dependency
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nas, disc.discId, current]);

  const found = useMemo(() => (q.trim() === '' ? [] : placeCandidates(library, rows, q, looked ?? undefined)), [library, looked, rows, q]);
  const change = (i: number, what: ListingWhat): void => setRows(rows.map((x, k) => (k === i ? { ...x, what } : x)));
  const addRow = (row: ListingRow): void => {
    setRows((now) => (now.some((r) => sameSeason(r, row)) ? now : [...now, row]));
    setAdding(null);
    addingId.current = null;
  };

  /** A series' seasons: from its detail when the library holds it, else from its AniList chain; none when neither answers. */
  const seasonsOf = async (t: TitleSummary): Promise<readonly SeasonChoice[]> => {
    if (library.some((x) => x.id === t.id)) {
      try {
        const choices = detailSeasonChoices(await nas.title(t.id));
        if (choices.length > 0) return choices;
      } catch {
        // the chain below may still list it
      }
    }
    const n = anilistEntryNumber(t.id);
    if (n === null) return [];
    const chain = await nas.admin.anilistSeasons(n).catch(() => 'not-found' as const);
    return typeof chain === 'string' ? [] : chainSeasonChoices(chain);
  };

  const pick = (t: TitleSummary): void => {
    setQ('');
    if (t.kind !== 'series') {
      addRow({ titleId: t.id, titleName: displayName(t), season: null, seasonLabel: null, what: { kind: 'whole' }, found: null, counted: false, own: false });
      return;
    }
    addingId.current = t.id;
    setTypedSeason('');
    setAdding({ title: t, seasons: 'loading' });
    void seasonsOf(t).then((seasons) => {
      if (addingId.current === t.id) setAdding({ title: t, seasons: seasons.length > 0 ? seasons : 'none' });
    });
  };
  const addSeason = (t: TitleSummary, choice: SeasonChoice): void =>
    addRow({ titleId: choice.titleId, titleName: displayName(t), season: choice.season, seasonLabel: choice.label, what: { kind: 'whole' }, found: null, counted: false, own: false });

  /** Looks the words up on AniList, then TMDB where the NAS has a key, for a title the library holds no disc of. */
  const lookUp = (): void => {
    setBusy(true);
    setFailed(null);
    // one source after the other: the NAS refuses a device's second lookup while its first is in flight
    const both = async (): Promise<TitleSummary[]> => [...(await nas.admin.lookup(q, 'anilist')), ...(owner.tmdb ? await nas.admin.lookup(q, 'tmdb') : [])];
    both().then(
      (found) => {
        setLooked({ q, titles: found });
        setBusy(false);
      },
      (err: unknown) => {
        setBusy(false);
        setFailed(message(err));
      },
    );
  };
  /** Saves `listings`; the panel stays open on a row the NAS's answer shows a problem with, with the NAS's counts. */
  const save = (listed: readonly ListingRow[]): void => {
    setBusy(true);
    setFailed(null);
    nas.admin.setDiscListings(disc.discId, toListings(listed)).then(
      (answer) => {
        owner.onChanged();
        const labels = new Map(rows.map((r) => [`${r.titleId}\n${r.season}`, r.seasonLabel]));
        const next = startRows(answer, current).map((r) => ({ ...r, seasonLabel: r.seasonLabel ?? labels.get(`${r.titleId}\n${r.season}`) ?? null }));
        if (!next.some((r) => rowProblem(r) !== null)) {
          onDone();
          return;
        }
        setHeld(answer);
        setRows(next);
        setBusy(false);
      },
      (err: unknown) => {
        setBusy(false);
        setFailed(message(err));
      },
    );
  };

  const problems = rows.some((r) => rowProblem(r) !== null);
  const seasonsLeft = adding !== null && typeof adding.seasons === 'object' ? adding.seasons.filter((c) => !rows.some((r) => sameSeason(r, c))) : [];
  const typed = Number(typedSeason);

  return (
    <div className="join-panel films-panel" data-testid="listings-panel">
      {held === null && failed === null && <p className="title-muted">Reading the disc…</p>}
      {rows.length > 0 && held !== null && (
        <ul className="films-rows">
          {rows.map((r, i) => {
            const control = `${ids}-what-${i}`;
            const problem = rowProblem(r);
            const season = seasonText(r);
            return (
              <li key={`${r.titleId}\n${r.season}`} data-testid="listing-row">
                <label htmlFor={control}>
                  <span lang={nameLang(r.titleName)}>{r.titleName}</span>
                  {season !== null && <span className="title-muted"> · {season}</span>}
                  {r.own && <span className="title-muted"> · filed here</span>}
                </label>
                {r.season === null ? (
                  <select
                    id={control}
                    value={r.what.kind === 'playlist' ? r.what.id : ''}
                    data-testid="listing-playlist"
                    aria-label={`What ${r.titleName} plays`}
                    onChange={(e) => change(i, e.target.value === '' ? { kind: 'whole' } : { kind: 'playlist', id: e.target.value })}
                  >
                    <option value="">The whole disc, from its menu</option>
                    {r.what.kind === 'playlist' && !held.playlists.some((p) => r.what.kind === 'playlist' && p.id === r.what.id) && <option value={r.what.id}>{r.what.id}</option>}
                    {held.playlists.map((p) => (
                      <option key={p.id} value={p.id}>{playlistLabel(p)}</option>
                    ))}
                  </select>
                ) : (
                  <div className="listing-what">
                    <select
                      id={control}
                      value={r.what.kind === 'episodes' ? 'episodes' : 'whole'}
                      data-testid="listing-what"
                      aria-label={`What ${r.titleName}${season !== null ? `, ${season},` : ''} holds`}
                      onChange={(e) => change(i, e.target.value === 'episodes' ? { kind: 'episodes', from: 1, to: r.found ?? 1 } : { kind: 'whole' })}
                    >
                      <option value="whole">The whole disc</option>
                      <option value="episodes">Some episodes</option>
                    </select>
                    {r.what.kind === 'episodes' && (
                      <span className="listing-episodes">
                        Episodes{' '}
                        <input
                          type="number" inputMode="numeric" min={1} data-testid="listing-from" aria-label="First episode on the disc"
                          value={Number.isNaN(r.what.from) ? '' : r.what.from}
                          onChange={(e) => r.what.kind === 'episodes' && change(i, { ...r.what, from: episodeNumber(e.target.value) })}
                        />{' '}
                        to{' '}
                        <input
                          type="number" inputMode="numeric" min={1} data-testid="listing-to" aria-label="Last episode on the disc"
                          value={Number.isNaN(r.what.to) ? '' : r.what.to}
                          onChange={(e) => r.what.kind === 'episodes' && change(i, { ...r.what, to: episodeNumber(e.target.value) })}
                        />
                        {r.found !== null && ` of ${r.found}`}
                      </span>
                    )}
                  </div>
                )}
                {!r.own && (
                  <button type="button" className="title-link" aria-label={`Remove ${r.titleName}${season !== null ? `, ${season}` : ''}`} data-testid="listing-remove" onClick={() => setRows(rows.filter((_, k) => k !== i))}>
                    Remove
                  </button>
                )}
                {problem !== null && (
                  <p className="owner-message" data-testid="listing-problem">
                    {problem}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {held !== null && (
        <>
          <label className="join-find">
            <span>Add a place</span>
            <input type="search" value={q} placeholder="Find a series or movie" data-testid="listing-search" onChange={(e) => setQ(e.target.value)} />
          </label>
          {found.length > 0 && (
            <ul className="join-list" aria-label="Titles to add">
              {found.slice(0, SHOWN).map((t) => (
                <li key={t.id}>
                  <button type="button" data-testid={`listing-pick-${t.id}`} onClick={() => pick(t)}>
                    <span lang={nameLang(displayName(t))}>{displayName(t)}</span>
                    <span className="title-muted">{[t.kind === 'series' ? 'Series' : 'Movie', t.year].filter((x) => x !== null).join(' · ')}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {q.trim() !== '' && (
            <p className="title-muted">
              {found.length === 0 ? (looked !== null && looked.q.trim() === q.trim() ? 'Nothing found. ' : 'No title in the library matches. ') : found.length > SHOWN ? `${found.length - SHOWN} more: type to narrow the list. ` : ''}
              <button type="button" className="title-link" data-testid="listing-lookup" disabled={busy} onClick={lookUp}>
                {owner.tmdb ? 'Search AniList and TMDB' : 'Search AniList'}
              </button>
            </p>
          )}
          {adding !== null && (
            <div className="join-find">
              <span>
                Season of <span lang={nameLang(displayName(adding.title))}>{displayName(adding.title)}</span>
              </span>
              {adding.seasons === 'loading' && <span className="title-muted">Reading its seasons…</span>}
              {typeof adding.seasons === 'object' && (
                <select
                  value=""
                  data-testid="listing-season"
                  aria-label={`Season of ${displayName(adding.title)}`}
                  onChange={(e) => {
                    // a joined title repeats season numbers across its series, so an option is its place in the list
                    const choice = e.target.value === '' ? undefined : seasonsLeft[Number(e.target.value)];
                    if (choice) addSeason(adding.title, choice);
                  }}
                >
                  <option value="">Choose a season</option>
                  {seasonsLeft.map((c, k) => (
                    <option key={`${c.titleId}\n${c.season}`} value={String(k)}>{c.label}</option>
                  ))}
                </select>
              )}
              {adding.seasons === 'none' && (
                <span className="listing-what">
                  <input type="number" inputMode="numeric" min={1} value={typedSeason} data-testid="listing-season-number" aria-label={anilistEntryNumber(adding.title.id) !== null ? 'Position in the AniList chain' : 'Season number'} onChange={(e) => setTypedSeason(e.target.value)} />
                  <button
                    type="button"
                    disabled={!Number.isInteger(typed) || typed < 1 || rows.some((r) => sameSeason(r, { titleId: adding.title.id, season: typed }))}
                    onClick={() => addSeason(adding.title, { titleId: adding.title.id, season: typed, label: anilistEntryNumber(adding.title.id) !== null ? `Position ${typed} in the AniList chain` : `Season ${typed}` })}
                  >
                    Add this season
                  </button>
                </span>
              )}
            </div>
          )}
        </>
      )}
      <p className="title-muted join-note">
        Each place lists this disc. A season holds the episodes you give it, counted in order on the disc; a film opens the whole disc unless you pick the playlist that is the film. The disc stays filed where it is; no file is moved.
      </p>
      {failed !== null && <p role="alert" className="owner-message">{failed}</p>}
      <div className="join-actions">
        <button type="button" className="primary" data-testid="listings-save" disabled={busy || held === null || rows.length < 2 || problems} onClick={() => save(rows)}>
          Save places
        </button>
        {held !== null && held.listings.length > 0 && (
          <button type="button" data-testid="listings-clear" disabled={busy} onClick={() => save([])}>
            One place only
          </button>
        )}
        <button type="button" data-testid="listings-cancel" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The owner's "Where this disc is listed…" on a disc copy: the disc's own filing and every other season or film it is
 * listed in, each holding the whole disc, one playlist (a film) or a run of the disc's episodes (a season), so a volume
 * that ends one season and starts the next is listed in both.
 */
export function DiscListingsPanel({ owner, disc, title, label }: Omit<PanelProps, 'onDone'> & { readonly label: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="owner-refile">
      <button type="button" className="title-link" data-testid="disc-listings" aria-expanded={open} aria-controls={panel} aria-label={`Where ${label} is listed`} onClick={() => setOpen((o) => !o)}>
        Where this disc is listed…
      </button>
      {open && (
        <div id={panel}>
          <Panel owner={owner} disc={disc} title={title} onDone={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
