// SPDX-License-Identifier: LGPL-3.0-or-later
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import type { RereadingItem, Rereadings, SeasonLinkItem, SeasonLinks, SeriesJoinItem, SeriesJoins, SeriesLinkItem, SeriesLinks } from '@seikou/nas/nas-api';
import {
  joinSignalsText, joinStateText, joinTitle, linkSignals, linkTitle, moveChoice, partButtonLabel, rereadError, rereadPlaceLine, seasonLinkError,
  seriesJoinError, seriesLinkError, seriesLinkTitle, seriesSignalsText, seriesStateText,
} from './season-links-model';
import { NasHttpError, type NasClient } from './nas-client';
import { nameLang } from '../name-lang';

/** What the section asks of the client's owner routes. */
type SectionAdmin = Pick<NasClient['admin'], 'seasonLinks' | 'setSeasonLink' | 'seriesLinks' | 'setSeriesLink' | 'seriesJoins' | 'setSeriesJoin' | 'rereadings' | 'setKeepAsFiled' | 'setChoice'>;

/**
 * NAS settings: the season links whose signals disagree. Each reads `<prequel> → <entry>` with what the TMDB mapping and
 * the entry's name say, and the owner decides whether the entry is a part of its prequel's season or a season of its own.
 * Decided links wait in a collapsed list, where Undo gives the decision back to the automatic grouping. A second list,
 * Spin-offs, asks the same of the links between two series: whether a sequel is a show of its own. Joined shows asks it
 * of two series a film stands between, and Re-filed discs lists the discs shown elsewhere than the owner filed them.
 */
export function SeasonLinksSection({ nas }: { nas: { admin: SectionAdmin } }): ReactElement | null {
  const [links, setLinks] = useState<SeasonLinks | null>(null);
  const [failed, setFailed] = useState(false);
  /** A NAS from before the season links route (404): no section. */
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    nas.admin.seasonLinks().then(
      (l) => live && setLinks(l),
      (err: unknown) => {
        if (!live) return;
        if (err instanceof NasHttpError && err.status === 404) setUnsupported(true);
        else setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [nas]);

  const decide = useCallback(
    (item: SeasonLinkItem, as: 'part' | 'season' | null): void => {
      setBusy(true);
      setError(null);
      nas.admin.setSeasonLink(item.entry.id, as).then(
        () =>
          nas.admin.seasonLinks().then(
            (l) => {
              setLinks(l);
              setBusy(false);
            },
            (err: unknown) => {
              setError(`Saved, but couldn't reload the list: ${err instanceof Error ? err.message : String(err)}`);
              setBusy(false);
            },
          ),
        (err: unknown) => {
          setError(seasonLinkError(err));
          setBusy(false);
        },
      );
    },
    [nas],
  );

  if (unsupported) return <SeriesLists nas={nas} />;
  if (links === null && !failed) return null;
  return (
    <section className="admin-season-links" data-testid="nas-season-links" aria-labelledby="admin-season-links-head">
      <h3 id="admin-season-links-head">Season parts</h3>
      {links === null ? (
        <p className="status">The season links didn't load.</p>
      ) : (
        <>
          {links.conflicts.length === 0 ? (
            <p className="status">Nothing to check</p>
          ) : (
            <ul className="library-rows">
              {links.conflicts.map((item) => (
                <li key={item.entry.id} data-testid="season-link" className="season-link">
                  <span>
                    <strong>{linkTitle(item)}</strong>
                    <span className="title-muted season-link-signals" data-testid="season-link-signals">{linkSignals(item)}</span>
                  </span>
                  <span className="admin-confirm">
                    <button type="button" data-testid="season-link-part" disabled={busy} onClick={() => decide(item, 'part')}>
                      {partButtonLabel(item)}
                    </button>
                    <button type="button" data-testid="season-link-season" disabled={busy} onClick={() => decide(item, 'season')}>
                      Its own season
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          )}
          {links.decided.length > 0 && (
            <details className="season-links-decided" data-testid="season-links-decided">
              <summary>Decided ({links.decided.length})</summary>
              <ul className="library-rows">
                {links.decided.map((item) => (
                  <li key={item.entry.id} data-testid="season-link-decided" className="season-link">
                    <span>
                      <strong>{linkTitle(item)}</strong>
                      <span className="title-muted season-link-signals">
                        {item.owner === 'part' ? partButtonLabel(item) : 'Its own season'}
                      </span>
                    </span>
                    <span className="admin-confirm">
                    <button type="button" data-testid="season-link-change" disabled={busy} onClick={() => decide(item, item.owner === 'part' ? 'season' : 'part')}>
                      {item.owner === 'part' ? 'Its own season' : partButtonLabel(item)}
                    </button>
                    <button type="button" data-testid="season-link-undo" disabled={busy} onClick={() => decide(item, null)}>
                      Undo
                    </button>
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      <SeriesLists nas={nas} />
      {error && (
        <div className="error-banner" role="alert" data-testid="season-links-error">
          {error}
        </div>
      )}
    </section>
  );
}

/** The lists of the section that read series rather than seasons: Spin-offs, Joined shows and Re-filed discs. */
function SeriesLists({ nas }: { nas: { admin: SectionAdmin } }): ReactElement {
  return (
    <>
      <SpinOffLinks nas={nas} />
      <JoinedShows nas={nas} />
      <RefiledDiscs nas={nas} />
    </>
  );
}

/**
 * One owner list loaded from the NAS: the list (null until it loads or when it failed), whether the NAS lacks the route
 * (a 404, so no list), whether it failed, a save in flight, and the last error. `act` runs a save, then loads the list
 * again; a failed save leaves the list as it was.
 */
function useOwnerList<T>(load: () => Promise<T>, failure: (err: unknown) => string): {
  list: T | null; missing: boolean; failed: boolean; busy: boolean; error: string | null; act: (write: () => Promise<unknown>) => void;
} {
  const [list, setList] = useState<T | null>(null);
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    load().then(
      (l) => live && setList(l),
      (err: unknown) => {
        if (!live) return;
        if (err instanceof NasHttpError && err.status === 404) setMissing(true);
        else setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [load]);
  const act = useCallback(
    (write: () => Promise<unknown>): void => {
      setBusy(true);
      setError(null);
      write().then(
        () =>
          load().then(
            (l) => {
              setList(l);
              setBusy(false);
            },
            (err: unknown) => {
              setError(`Saved, but couldn't reload the list: ${err instanceof Error ? err.message : String(err)}`);
              setBusy(false);
            },
          ),
        (err: unknown) => {
          setError(failure(err));
          setBusy(false);
        },
      );
    },
    [load, failure],
  );
  return { list, missing, failed, busy, error, act };
}

/** The Joined shows list: two series a film or special stands between, which the owner reads as one show or two. */
function JoinedShows({ nas }: { nas: { admin: Pick<NasClient['admin'], 'seriesJoins' | 'setSeriesJoin'> } }): ReactElement | null {
  const load = useCallback(() => nas.admin.seriesJoins(), [nas]);
  const { list, missing, failed, busy, error, act } = useOwnerList<SeriesJoins>(load, seriesJoinError);
  const decide = (item: SeriesJoinItem, as: 'same-show' | 'separate' | null): void => act(() => nas.admin.setSeriesJoin(item.key, as));

  if (missing || (list === null && !failed)) return null;
  return (
    <div className="admin-series-links" data-testid="nas-series-joins">
      <h4>Joined shows</h4>
      {list === null ? (
        <p className="status">The joined shows didn't load.</p>
      ) : list.suggested.length === 0 ? (
        <p className="status" data-testid="series-joins-empty">Nothing to check</p>
      ) : (
        <ul className="library-rows">
          {list.suggested.map((item) => (
            <li key={item.key} data-testid="series-join" className="season-link">
              <span>
                <strong>{joinTitle(item)}</strong>
                <span className="title-muted season-link-signals" data-testid="series-join-signals">{joinSignalsText(item)}</span>
                <span className="title-muted season-link-signals" data-testid="series-join-state">{joinStateText(item)}</span>
              </span>
              <span className="admin-confirm">
                <button type="button" data-testid="series-join-same-show" disabled={busy} onClick={() => decide(item, 'same-show')}>
                  Same show
                </button>
                <button type="button" data-testid="series-join-separate" disabled={busy} onClick={() => decide(item, 'separate')}>
                  Separate shows
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {list !== null && list.decided.length > 0 && (
        <details className="season-links-decided" data-testid="series-joins-decided">
          <summary>Decided ({list.decided.length})</summary>
          <ul className="library-rows">
            {list.decided.map((item) => (
              <li key={item.key} data-testid="series-join-decided" className="season-link">
                <span>
                  <strong>{joinTitle(item)}</strong>
                  <span className="title-muted season-link-signals">{item.owner === 'manual' ? 'Joined by you' : item.owner === 'same-show' ? 'Same show' : 'Separate shows'}</span>
                </span>
                <span className="admin-confirm">
                  {/* a join made by hand has no other reading: Undo takes it away */}
                  {item.owner !== 'manual' && (
                    <button type="button" data-testid="series-join-change" disabled={busy} onClick={() => decide(item, item.owner === 'same-show' ? 'separate' : 'same-show')}>
                      {item.owner === 'same-show' ? 'Separate shows' : 'Same show'}
                    </button>
                  )}
                  <button type="button" data-testid="series-join-undo" disabled={busy} onClick={() => decide(item, null)}>
                    Undo
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {error && (
        <div className="error-banner" role="alert" data-testid="series-joins-error">
          {error}
        </div>
      )}
    </div>
  );
}

/**
 * The Re-filed discs list: the discs the library shows elsewhere than the owner filed them, each with its reason and
 * "Keep as filed", and the re-readings it only suggests, with "Move it" where it has one place to suggest. Places are
 * named, never linked, since the title a place names may not be built.
 */
function RefiledDiscs({ nas }: { nas: { admin: Pick<NasClient['admin'], 'rereadings' | 'setKeepAsFiled' | 'setChoice'> } }): ReactElement | null {
  const load = useCallback(() => nas.admin.rereadings(), [nas]);
  const { list, missing, failed, busy, error, act } = useOwnerList<Rereadings>(load, rereadError);
  const keep = (item: RereadingItem): void => act(() => nas.admin.setKeepAsFiled(item.discId, true));
  const move = (item: RereadingItem): void => {
    const choice = moveChoice(item);
    if (choice !== null) act(() => nas.admin.setChoice(item.discId, choice));
  };
  const row = (item: RereadingItem, testId: string): ReactElement => (
    <li key={item.discId} data-testid={testId} className="season-link" data-disc-id={item.discId}>
      <span>
        <strong lang={nameLang(item.folder)}>{item.folder}</strong>
        <span className="title-muted season-link-signals">{item.reasonText}</span>
        <span className="title-muted season-link-signals">
          {rereadPlaceLine(item)}
        </span>
      </span>
      <span className="admin-confirm">
        {!item.automatic && item.target !== null && (
          <button type="button" data-testid="reread-move" disabled={busy} onClick={() => move(item)}>
            Move it
          </button>
        )}
        <button type="button" data-testid="reread-keep" disabled={busy} onClick={() => keep(item)}>
          Keep as filed
        </button>
      </span>
    </li>
  );

  if (missing || (list === null && !failed)) return null;
  return (
    <div className="admin-series-links" data-testid="nas-rereads">
      <h4>Re-filed discs</h4>
      {list === null ? (
        <p className="status">The re-filed discs didn't load.</p>
      ) : list.automatic.length === 0 && list.suggested.length === 0 ? (
        <p className="status" data-testid="rereads-empty">Nothing to check</p>
      ) : (
        <ul className="library-rows">
          {list.automatic.map((item) => row(item, 'reread-automatic'))}
          {list.suggested.map((item) => row(item, 'reread-suggested'))}
        </ul>
      )}
      {error && (
        <div className="error-banner" role="alert" data-testid="rereads-error">
          {error}
        </div>
      )}
    </div>
  );
}

/** The Spin-offs list: series links whose signals say the entry is a show of its own, and the ones the owner has set. */
function SpinOffLinks({ nas }: { nas: { admin: Pick<NasClient['admin'], 'seriesLinks' | 'setSeriesLink'> } }): ReactElement | null {
  const [links, setLinks] = useState<SeriesLinks | null>(null);
  /** A NAS from before the series links route (404): no list. */
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    nas.admin.seriesLinks().then(
      (l) => live && setLinks(l),
      (err: unknown) => {
        if (!live) return;
        if (err instanceof NasHttpError && err.status === 404) setMissing(true);
        else setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [nas]);

  const decide = useCallback(
    (item: SeriesLinkItem, as: 'spin-off' | 'same-show' | null): void => {
      setBusy(true);
      setError(null);
      nas.admin.setSeriesLink(item.key, as).then(
        () =>
          nas.admin.seriesLinks().then(
            (l) => {
              setLinks(l);
              setBusy(false);
            },
            (err: unknown) => {
              setError(`Saved, but couldn't reload the list: ${err instanceof Error ? err.message : String(err)}`);
              setBusy(false);
            },
          ),
        (err: unknown) => {
          setError(seriesLinkError(err));
          setBusy(false);
        },
      );
    },
    [nas],
  );

  if (missing || (links === null && !failed)) return null;
  return (
    <div className="admin-series-links" data-testid="nas-series-links">
      <h4>Spin-offs</h4>
      {links === null ? (
        <p className="status">The spin-offs didn't load.</p>
      ) : links.suggested.length === 0 ? (
        <p className="status" data-testid="series-links-empty">Nothing to check</p>
      ) : (
        <ul className="library-rows">
          {links.suggested.map((item) => (
            <li key={item.key} data-testid="series-link" className="season-link">
              <span>
                <strong>{seriesLinkTitle(item)}</strong>
                <span className="title-muted season-link-signals" data-testid="series-link-signals">{seriesSignalsText(item)}</span>
                <span className="title-muted season-link-signals" data-testid="series-link-state">{seriesStateText(item)}</span>
              </span>
              <span className="admin-confirm">
                <button type="button" data-testid="series-link-spin-off" disabled={busy} onClick={() => decide(item, 'spin-off')}>
                  Spin-off
                </button>
                <button type="button" data-testid="series-link-same-show" disabled={busy} onClick={() => decide(item, 'same-show')}>
                  Same show
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {links !== null && links.decided.length > 0 && (
        <details className="season-links-decided" data-testid="series-links-decided">
          <summary>Decided ({links.decided.length})</summary>
          <ul className="library-rows">
            {links.decided.map((item) => (
              <li key={item.key} data-testid="series-link-decided" className="season-link">
                <span>
                  <strong>{seriesLinkTitle(item)}</strong>
                  <span className="title-muted season-link-signals">{item.owner === 'spin-off' ? 'Spin-off' : 'Same show'}</span>
                </span>
                <span className="admin-confirm">
                  <button type="button" data-testid="series-link-change" disabled={busy} onClick={() => decide(item, item.owner === 'spin-off' ? 'same-show' : 'spin-off')}>
                    {item.owner === 'spin-off' ? 'Same show' : 'Spin-off'}
                  </button>
                  <button type="button" data-testid="series-link-undo" disabled={busy} onClick={() => decide(item, null)}>
                    Undo
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {error && (
        <div className="error-banner" role="alert" data-testid="series-links-error">
          {error}
        </div>
      )}
    </div>
  );
}
