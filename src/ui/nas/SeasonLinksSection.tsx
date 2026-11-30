// SPDX-License-Identifier: LGPL-3.0-or-later
import { useCallback, useEffect, useState, type ReactElement } from 'react';
import type { SeasonLinkItem, SeasonLinks, SeriesLinkItem, SeriesLinks } from '@seikou/nas/nas-api';
import { linkSignals, linkTitle, partButtonLabel, seasonLinkError, seriesLinkError, seriesLinkTitle, seriesSignalsText, seriesStateText } from './season-links-model';
import { NasHttpError, type NasClient } from './nas-client';

/**
 * NAS settings: the season links whose signals disagree. Each reads `<prequel> → <entry>` with what the TMDB mapping and
 * the entry's name say, and the owner decides whether the entry is a part of its prequel's season or a season of its own.
 * Decided links wait in a collapsed list, where Undo gives the decision back to the automatic grouping. A second list,
 * Spin-offs, asks the same of the links between two series: whether a sequel is a show of its own.
 */
export function SeasonLinksSection({ nas }: { nas: { admin: Pick<NasClient['admin'], 'seasonLinks' | 'setSeasonLink' | 'seriesLinks' | 'setSeriesLink'> } }): ReactElement | null {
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

  if (unsupported) return <SpinOffLinks nas={nas} />;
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
      <SpinOffLinks nas={nas} />
      {error && (
        <div className="error-banner" role="alert" data-testid="season-links-error">
          {error}
        </div>
      )}
    </section>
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
