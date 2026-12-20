// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import type { FansubChosenRun, FansubPickTiming, ToshoReleaseFiles, ToshoSearchResult } from '@seikou/nas/nas-api';
import { NasHttpError, type NasClient } from './nas-client';
import { chooseItems, chooseProblem, chooseRows, chosenLine, moveMs, sentRows, type ChooseRow } from './tosho-choose-model';
import { releaseDate, releaseLabel, sortTracks, trackLabel } from './tosho-search-model';

/** What the form asks of the NAS. */
export type ToshoChooseNas = Pick<NasClient, 'searchTosho' | 'toshoFiles' | 'chooseRelease' | 'chosenRun' | 'fansubLanguages'>;

interface ToshoChooseProps {
  readonly nas: ToshoChooseNas;
  /** The title as the screen shows it. */
  readonly titleId: string;
  /** The search box's first words. */
  readonly query: string;
  /** The season the files are for (`before`: the episodes of the seasons ahead of it); null for a film. */
  readonly season: { readonly id: string; readonly episodes: readonly { readonly number: number; readonly name?: string | null }[]; readonly before: number } | null;
  /** The season id a film's file is sent under. */
  readonly movieSeasonId: string;
  /** Told each time more tracks have landed, so the screen can list them. */
  readonly onChanged: () => void;
}

/** How often a run is asked how far it has got. */
const RUN_POLL_MS = 1500;
const START_RUNNING = 'Another release is still on its way for this title; try again when it is done.';
const START_FAILED = "Couldn't start. Check the NAS can be reached and try again.";

/**
 * The owner's Anime Tosho form: search, open a release, say which episode each of its files goes to and which tracks
 * to get, choose the timing once for all of them, and send the list to the NAS, which fetches in the background while
 * the rows show how each file went.
 */
export function ToshoChoose({ nas, titleId, query, season, movieSeasonId, onChanged }: ToshoChooseProps): ReactElement {
  const ids = useId();
  const [q, setQ] = useState(query);
  const [results, setResults] = useState<readonly ToshoSearchResult[] | 'searching' | 'failed'>('searching');
  const [listed, setListed] = useState<ToshoReleaseFiles | 'loading' | 'failed' | null>(null);
  const [rows, setRows] = useState<ChooseRow[]>([]);
  const [own, setOwn] = useState(false);
  const [move, setMove] = useState('0');
  const [run, setRun] = useState<FansubChosenRun | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const live = useRef(true);
  const asked = useRef(0);
  const landed = useRef(0);
  const count = season === null ? 1 : Math.max(0, ...season.episodes.map((e) => e.number));

  const search = (text: string): void => {
    const mine = ++asked.current;
    setResults('searching');
    nas.searchTosho(text, titleId).then(
      (found) => live.current && mine === asked.current && setResults(found),
      () => live.current && mine === asked.current && setResults('failed'),
    );
  };
  useEffect(() => {
    live.current = true;
    if (query.trim() !== '') search(query.trim());
    else setResults([]);
    return () => {
      live.current = false;
    };
  }, []);

  const open = (r: ToshoSearchResult): void => {
    const mine = ++asked.current;
    setListed('loading');
    setRun(null);
    setStartError(null);
    Promise.all([nas.toshoFiles(r.id), nas.fansubLanguages().catch(() => [] as string[])]).then(
      ([files, languages]) => {
        if (!live.current || mine !== asked.current) return;
        setListed(files);
        setRows(chooseRows(files.files, season === null ? null : { count, before: season.before }, languages));
      },
      () => live.current && mine === asked.current && setListed('failed'),
    );
  };

  // a run is followed until it is done; each time more files have landed the screen is told
  const running = run?.state === 'running';
  const runId = run?.id;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      nas.chosenRun(titleId).then(
        (now) => {
          if (!live.current) return;
          // the NAS no longer has this run (it restarted, or another was started elsewhere): what isn't added won't be
          if (now === null || now.id !== runId) {
            setRun((r) => (r === null ? r : { ...r, state: 'done', items: r.items.map((i) => (i.state === 'attached' ? i : { ...i, state: 'failed' as const })) }));
            return;
          }
          setRun(now);
          const added = now.items.filter((i) => i.state === 'attached').length;
          if (added > landed.current) {
            landed.current = added;
            onChanged();
          }
        },
        () => {},
      );
    }, RUN_POLL_MS);
    return () => clearInterval(timer);
  }, [running, runId, titleId]);

  const patch = (fileId: number, change: (r: ChooseRow) => ChooseRow): void => setRows((all) => all.map((r) => (r.file.id === fileId ? change(r) : r)));
  const toggle = (fileId: number, track: number): void =>
    patch(fileId, (r) => {
      const ticked = new Set(r.ticked);
      if (!ticked.delete(track)) ticked.add(track);
      return { ...r, ticked };
    });

  const get = (releaseId: number): void => {
    const timing: FansubPickTiming = own ? { kind: 'own', offsetMs: moveMs(move) } : { kind: 'line-up' };
    setStarting(true);
    setStartError(null);
    landed.current = 0;
    nas.chooseRelease(titleId, { releaseId, timing, items: chooseItems(rows, season?.id ?? movieSeasonId) }).then(
      (started) => {
        if (!live.current) return;
        setRun(started);
        setStarting(false);
      },
      (err: unknown) => {
        if (!live.current) return;
        // 409 is the NAS refusing the list: a run still going, or a file, track or episode that is no longer there
        setStartError(err instanceof NasHttpError && err.status === 409 ? START_RUNNING : START_FAILED);
        setStarting(false);
      },
    );
  };

  if (listed === null) {
    const submit = (e: FormEvent): void => {
      e.preventDefault();
      if (q.trim() !== '') search(q.trim());
    };
    return (
      <div className="owner-form tosho-choose" data-testid="tosho-choose">
        <form className="tosho-choose-search" role="search" onSubmit={submit}>
          <label className="owner-field" htmlFor={`${ids}-q`}>
            Search Anime Tosho
          </label>
          <input id={`${ids}-q`} type="search" data-testid="tosho-choose-query" value={q} onChange={(e) => setQ(e.target.value)} />
          <button type="submit" disabled={q.trim() === '' || results === 'searching'}>
            Search
          </button>
        </form>
        {results === 'searching' && <p className="title-muted" role="status">Searching…</p>}
        {results === 'failed' && <p className="owner-message" role="alert">Couldn't search Anime Tosho.</p>}
        {Array.isArray(results) && results.length === 0 && <p className="title-muted" role="status">No releases found. Try other words.</p>}
        {Array.isArray(results) && results.length > 0 && (
          <ul className="tosho-choose-results">
            {results.map((r) => {
              const { text, badge } = releaseLabel(r);
              return (
                <li key={r.id}>
                  <button type="button" data-testid={`tosho-choose-release-${r.id}`} onClick={() => open(r)}>
                    <span className="release-name">{text}</span>
                    <span className="title-muted">{[badge, releaseDate(r)].filter((x) => x !== null).join(', ')}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  }

  const back = (
    <button
      type="button"
      data-testid="tosho-choose-back"
      disabled={starting}
      onClick={() => {
        // a release still being read is let go of
        asked.current++;
        setListed(null);
      }}
    >
      ‹ Other releases
    </button>
  );
  if (listed === 'loading' || listed === 'failed') {
    return (
      <div className="owner-form tosho-choose" data-testid="tosho-choose">
        {listed === 'loading' ? <p className="title-muted" role="status">Reading the release…</p> : <p className="owner-message" role="alert">Couldn't read this release.</p>}
        <div className="owner-buttons">{back}</div>
      </div>
    );
  }

  const stateOf = new Map((run?.items ?? []).map((i) => [i.fileId, i]));
  const locked = starting || run !== null;
  const problem = startError ?? (run === null ? chooseProblem(rows) : null);
  const added = run?.items.filter((i) => i.state === 'attached').length ?? 0;
  return (
    <div className="owner-form tosho-choose" data-testid="tosho-choose">
      <strong className="release-name">{listed.release.title}</strong>
      {rows.length === 0 && <p className="owner-message">This release has no subtitle tracks.</p>}
      {rows.map((row) => {
        const item = stateOf.get(row.file.id);
        return (
          <div key={row.file.id} className="release-row" data-testid="tosho-choose-row" data-state={item?.state ?? 'idle'}>
            <span className="release-name">{row.file.name}</span>
            <label className="owner-field">
              Goes to
              <select
                data-testid={`tosho-choose-episode-${row.file.id}`}
                value={row.episode ?? ''}
                disabled={locked}
                onChange={(e) => patch(row.file.id, (r) => ({ ...r, episode: e.target.value === '' ? null : Number(e.target.value) }))}
              >
                <option value="">Skip</option>
                {season === null ? (
                  <option value={1}>The film</option>
                ) : (
                  season.episodes.map((ep) => (
                    <option key={ep.number} value={ep.number}>
                      {`Episode ${ep.number}${ep.name ? ` · ${ep.name}` : ''}`}
                    </option>
                  ))
                )}
              </select>
            </label>
            {row.episode !== null &&
              sortTracks(row.file.tracks).map((t) => (
                <label key={t.track} className="release-track-row">
                  <input type="checkbox" data-testid="tosho-choose-track" checked={row.ticked.has(t.track)} disabled={locked} onChange={() => toggle(row.file.id, t.track)} />
                  <span>{trackLabel(t) || `Track ${t.track}`}</span>
                </label>
              ))}
            {item && (
              <span className={item.state === 'failed' ? 'owner-message' : 'title-muted'} role="status" data-testid={`tosho-choose-state-${row.file.id}`}>
                {chosenLine(item)}
              </span>
            )}
          </div>
        );
      })}
      {rows.length > 0 && (
        <fieldset className="tosho-choose-timing" disabled={locked}>
          <legend>Timing, for every file</legend>
          <label className="release-track-row">
            <input type="radio" name={`${ids}-timing`} data-testid="tosho-choose-line-up" checked={!own} onChange={() => setOwn(false)} />
            <span>Line each up with its disc</span>
          </label>
          <label className="release-track-row">
            <input type="radio" name={`${ids}-timing`} data-testid="tosho-choose-own" checked={own} onChange={() => setOwn(true)} />
            <span>Use the release's own timing</span>
          </label>
          {own && (
            <label className="tosho-move">
              moved by
              <input type="number" inputMode="decimal" step="0.05" data-testid="tosho-choose-offset" value={move} onChange={(e) => setMove(e.target.value)} />
              seconds
            </label>
          )}
        </fieldset>
      )}
      {problem !== null && rows.length > 0 && (
        <p className={startError ? 'owner-message' : 'title-muted'} role={startError ? 'alert' : 'status'} data-testid="tosho-choose-problem">
          {problem}
        </p>
      )}
      {run !== null && (
        <p className="title-muted" role="status" data-testid="tosho-choose-status">
          {run.state === 'running'
            ? 'The NAS is getting these. You can close this; it carries on.'
            : `${added} of ${run.items.length} ${run.items.length === 1 ? 'file' : 'files'} added.`}
        </p>
      )}
      <div className="owner-buttons">
        {back}
        {run === null && (
          <button type="button" className="owner-primary" data-testid="tosho-choose-get" disabled={starting || chooseProblem(rows) !== null} onClick={() => get(listed.release.id)}>
            {starting ? 'Starting…' : `Get ${sentRows(rows).length} ${sentRows(rows).length === 1 ? 'file' : 'files'}`}
          </button>
        )}
      </div>
    </div>
  );
}
