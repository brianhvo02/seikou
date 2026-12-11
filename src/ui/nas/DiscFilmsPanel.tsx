// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useId, useMemo, useState, type ReactElement } from 'react';
import type { DiscFilms, DiscRef, TitleSummary } from '@seikou/nas/nas-api';
import { nameLang } from '../name-lang';
import type { OwnerFiling } from './FileDifferently';
import { NasHttpError } from './nas-client';
import { filmCandidates, playlistLabel, startRows, type FilmRow } from './films-model';
import { displayName } from './title-model';

/** The most titles the search lists at once; the box narrows the rest. */
const SHOWN = 6;

/** Why a call failed; a NAS from before films on a disc has no such route. */
const message = (err: unknown): string =>
  err instanceof NasHttpError && err.status === 404 && err.code !== 'unknown disc' ? 'This NAS needs an update before a disc can be listed under two movies.' : err instanceof Error ? err.message : String(err);

interface PanelProps {
  readonly owner: OwnerFiling;
  readonly disc: DiscRef;
  /** The movie on screen: the first row when the disc has no films yet. */
  readonly title: { readonly id: string; readonly name: string };
  onDone(): void;
}

/** The panel of `DiscFilms`: the disc's films, each as the whole disc or one playlist, a search to add one, and Save (two films or more). */
function Panel({ owner, disc, title, onDone }: PanelProps): ReactElement {
  const { nas } = owner;
  const [held, setHeld] = useState<DiscFilms | null>(null);
  const [rows, setRows] = useState<readonly FilmRow[]>([]);
  const [library, setLibrary] = useState<readonly TitleSummary[]>([]);
  const [looked, setLooked] = useState<readonly TitleSummary[]>([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const ids = useId();
  const { id: titleId, name: titleName } = title;

  useEffect(() => {
    let on = true;
    nas.admin.discFilms(disc.discId).then(
      (f) => {
        if (!on) return;
        setHeld(f);
        setRows(startRows(f, { id: titleId, name: titleName }));
      },
      (err: unknown) => on && setFailed(message(err)),
    );
    nas.titles().then((list) => on && setLibrary(list), () => {});
    return () => {
      on = false;
    };
  }, [nas, disc.discId, titleId, titleName]);

  const found = useMemo(() => (q.trim() === '' ? [] : filmCandidates([...library, ...looked], rows, q)), [library, looked, rows, q]);
  const add = (t: TitleSummary): void => {
    setRows([...rows, { titleId: t.id, name: displayName(t), playlistId: null }]);
    setQ('');
  };
  /** Looks the words up on AniList, and TMDB where the NAS has a key, for a film the library holds no disc of. */
  const lookUp = (): void => {
    setBusy(true);
    setFailed(null);
    Promise.all([nas.admin.lookup(q, 'anilist'), owner.tmdb ? nas.admin.lookup(q, 'tmdb') : Promise.resolve([])]).then(
      (lists) => {
        setLooked(lists.flat());
        setBusy(false);
      },
      (err: unknown) => {
        setBusy(false);
        setFailed(message(err));
      },
    );
  };
  const save = (films: readonly FilmRow[]): void => {
    setBusy(true);
    setFailed(null);
    nas.admin.setDiscFilms(disc.discId, films.map((r) => ({ titleId: r.titleId, playlistId: r.playlistId }))).then(
      () => {
        owner.onChanged();
        onDone();
      },
      (err: unknown) => {
        setBusy(false);
        setFailed(message(err));
      },
    );
  };

  return (
    <div className="join-panel films-panel" data-testid="films-panel">
      {held === null && failed === null && <p className="title-muted">Reading the disc…</p>}
      {rows.length > 0 && held !== null && (
        <ul className="films-rows">
          {rows.map((r, i) => (
            <li key={r.titleId} data-testid="film-row">
              <label htmlFor={`${ids}-pl-${i}`} lang={nameLang(r.name)}>{r.name}</label>
              <select
                id={`${ids}-pl-${i}`}
                value={r.playlistId ?? ''}
                data-testid="film-playlist"
                aria-label={`What ${r.name} plays`}
                onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, playlistId: e.target.value === '' ? null : e.target.value } : x)))}
              >
                <option value="">The whole disc, from its menu</option>
                {r.playlistId !== null && !held.playlists.some((p) => p.id === r.playlistId) && <option value={r.playlistId}>{r.playlistId}</option>}
                {held.playlists.map((p) => (
                  <option key={p.id} value={p.id}>{playlistLabel(p)}</option>
                ))}
              </select>
              <button type="button" className="title-link" aria-label={`Remove ${r.name}`} data-testid="film-remove" onClick={() => setRows(rows.filter((_, k) => k !== i))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {held !== null && (
        <>
          <label className="join-find">
            <span>Add a film</span>
            <input type="search" value={q} placeholder="Find a movie" data-testid="film-search" onChange={(e) => setQ(e.target.value)} />
          </label>
          {found.length > 0 && (
            <ul className="join-list" aria-label="Movies to add">
              {found.slice(0, SHOWN).map((t) => (
                <li key={t.id}>
                  <button type="button" data-testid={`film-pick-${t.id}`} onClick={() => add(t)}>
                    <span lang={nameLang(displayName(t))}>{displayName(t)}</span>
                    {t.year !== null && <span className="title-muted">{t.year}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {q.trim() !== '' && (
            <p className="title-muted">
              {found.length === 0 ? 'No movie in the library matches. ' : found.length > SHOWN ? `${found.length - SHOWN} more: type to narrow the list. ` : ''}
              <button type="button" className="title-link" data-testid="film-lookup" disabled={busy} onClick={lookUp}>
                {owner.tmdb ? 'Search AniList and TMDB' : 'Search AniList'}
              </button>
            </p>
          )}
        </>
      )}
      <p className="title-muted join-note">
        Each film's page lists this disc. It opens as the whole disc unless you pick the playlist that is the film. The disc stays filed where it is; no file is moved.
      </p>
      {failed !== null && <p role="alert" className="owner-message">{failed}</p>}
      <div className="join-actions">
        <button type="button" className="primary" data-testid="films-save" disabled={busy || held === null || rows.length < 2} onClick={() => save(rows)}>
          Save films
        </button>
        {held !== null && held.films.length > 0 && (
          <button type="button" data-testid="films-clear" disabled={busy} onClick={() => save([])}>
            One film only
          </button>
        )}
        <button type="button" data-testid="films-cancel" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * The owner's "Films on this disc…" on a movie's disc: for a disc that holds more than one film, it names each film's
 * title, so every one of them lists the disc, and optionally the playlist that is the film, which its page then plays.
 */
export function DiscFilmsPanel({ owner, disc, title, label }: Omit<PanelProps, 'onDone'> & { readonly label: string }): ReactElement {
  const [open, setOpen] = useState(false);
  const panel = useId();
  return (
    <div className="owner-refile">
      <button type="button" className="title-link" data-testid="disc-films" aria-expanded={open} aria-controls={panel} aria-label={`Films on ${label}`} onClick={() => setOpen((o) => !o)}>
        Films on this disc…
      </button>
      {open && (
        <div id={panel}>
          <Panel owner={owner} disc={disc} title={title} onDone={() => setOpen(false)} />
        </div>
      )}
    </div>
  );
}
