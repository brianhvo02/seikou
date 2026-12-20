// SPDX-License-Identifier: LGPL-3.0-or-later
import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import type { EditionSummary, TitleDetail, TitleEditions } from '@seikou/nas/nas-api';
import { editionError, editionLanguages, hasEditions, originalLanguage } from './edition-model';
import { NasHttpError, type NasClient } from './nas-client';
import { seasonLabel } from './title-model';
import { nameLang } from '../name-lang';

/** What the section asks of the client's owner routes. */
type EditionsAdmin = Pick<NasClient['admin'], 'editions' | 'renameEdition' | 'moveDiscEdition' | 'setPreferredEdition'>;

interface EditionsSectionProps {
  readonly nas: { readonly admin: EditionsAdmin };
  /** The title as shown: its seasons' editions decide whether the section shows, and the shown edition's discs can move. */
  readonly detail: TitleDetail;
  /** After a saved change: the title is fetched again. */
  readonly onChanged: () => void;
}

/** The Move select's value that gives a disc back to the NAS's own sort; an edition key is printable ASCII, so never this. */
const AUTOMATIC = '…automatic';

/** A two-letter country code, as the NAS takes a region. */
const REGION = /^[A-Z]{2}$/;

/** How far a season's line-ups across editions have got, leaving out the counts that are zero. */
function lineUpsLine(n: { readonly ready: number; readonly pending: number; readonly refused: number }): string {
  const parts = [n.ready > 0 ? `${n.ready} lined up` : '', n.pending > 0 ? `${n.pending} waiting` : '', n.refused > 0 ? `${n.refused} can’t be lined up` : ''].filter((p) => p !== '');
  return `Other-release tracks: ${parts.join(', ')}`;
}

/**
 * An owner's Editions section on a title whose seasons hold two or more editions: each season's editions with their
 * languages, Rename (name and region), Merge into another edition and Make preferred, Automatic to give the preferred
 * edition back to the NAS's rule, and the shown edition's discs, each movable to another edition or back to the NAS's
 * sort. Nothing on a title of one edition per season, or on a NAS without the editions routes (404).
 */
export function EditionsSection({ nas, detail, onChanged }: EditionsSectionProps): ReactElement | null {
  const anyEditions = detail.seasons.some(hasEditions);
  const titleId = detail.title.id;
  const [list, setList] = useState<TitleEditions | null>(null);
  const [failed, setFailed] = useState(false);
  /** A NAS from before the editions routes (404): no section. */
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The edition whose rename form is open, by key. */
  const [renaming, setRenaming] = useState<string | null>(null);

  useEffect(() => {
    if (!anyEditions) return;
    let live = true;
    nas.admin.editions(titleId).then(
      (l) => {
        if (!live) return;
        setList(l);
        setFailed(false);
      },
      (err: unknown) => {
        if (!live) return;
        if (err instanceof NasHttpError && err.status === 404) setUnsupported(true);
        else setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [nas, titleId, anyEditions]);

  /** Runs one change, then reads the list again and has the title fetched again; a refusal is shown in words. */
  const run = useCallback(
    (change: () => Promise<void>, merge?: { readonly from: string; readonly into: string }): void => {
      setBusy(true);
      setError(null);
      change().then(
        () => {
          setRenaming(null);
          onChanged();
          nas.admin.editions(titleId).then(
            (l) => {
              setList(l);
              setBusy(false);
            },
            (err: unknown) => {
              setError(`Saved, but couldn’t reload the editions: ${err instanceof Error ? err.message : String(err)}`);
              setBusy(false);
            },
          );
        },
        (err: unknown) => {
          setError(editionError(err, merge));
          setBusy(false);
        },
      );
    },
    [nas, titleId, onChanged],
  );

  if (!anyEditions || unsupported || (list === null && !failed)) return null;
  /** Whether the title, asked for with the library's filters, says an edition matches them; the owner's list carries no marks. */
  const matches = (seasonId: string, key: string): boolean => detail.seasons.find((x) => x.id === seasonId)?.editions.find((e) => e.key === key)?.matches === true;
  const seasons = (list?.seasons ?? []).filter(hasEditions);
  return (
    <section className="editions-section" data-testid="nas-editions" aria-labelledby="editions-head">
      <div className="editions-head">
        <h3 id="editions-head" className="title-section">Editions</h3>
        {list !== null && (
          <button type="button" className="subtitle-add" data-testid="edition-prefer-auto" disabled={busy} onClick={() => run(() => nas.admin.setPreferredEdition(titleId, null))}>
            Automatic preferred
          </button>
        )}
      </div>
      {list === null ? (
        <p className="status">The editions didn’t load.</p>
      ) : (
        seasons.map((s) => {
          const season = detail.seasons.find((x) => x.id === s.seasonId);
          const shown = s.editions.find((e) => e.shown);
          const others = (key: string): readonly EditionSummary[] => s.editions.filter((e) => e.key !== key);
          const original = originalLanguage(titleId, s.editions);
          return (
            <div key={s.seasonId} className="editions-season" data-testid="editions-season">
              {detail.title.kind === 'series' && season && <h4 className="editions-season-name">{seasonLabel(season)}</h4>}
              {s.lineUps && (
                <p className="status" data-testid="edition-lineups">
                  {lineUpsLine(s.lineUps)}
                </p>
              )}
              <ul className="library-rows">
                {s.editions.map((e) => (
                  <li key={e.key} className="edition-row" data-testid="edition-row" data-key={e.key} data-match={matches(s.seasonId, e.key) ? 'true' : undefined}>
                    <span className="edition-row-text">
                      <strong lang={nameLang(e.label)}>{e.label}</strong>
                      {e.preferred && (
                        <span className="tag" data-testid="edition-preferred">
                          Preferred
                        </span>
                      )}
                      {matches(s.seasonId, e.key) && (
                        <span className="tag edition-match" data-testid="edition-match">
                          Matches
                        </span>
                      )}
                      {editionLanguages(e.languages, original) !== '' && (
                        <span className="title-muted" data-testid="edition-languages">
                          {editionLanguages(e.languages, original)}
                        </span>
                      )}
                      <span className="title-muted">{e.discCount === 1 ? '1 disc' : `${e.discCount} discs`}</span>
                    </span>
                    <span className="admin-confirm">
                      <button type="button" data-testid="edition-rename" disabled={busy} aria-expanded={renaming === e.key} onClick={() => setRenaming(renaming === e.key ? null : e.key)}>
                        Rename
                      </button>
                      {!e.preferred && (
                        <button type="button" data-testid="edition-prefer" disabled={busy} onClick={() => run(() => nas.admin.setPreferredEdition(titleId, e.key))}>
                          Make preferred
                        </button>
                      )}
                      <select
                        aria-label={`Merge ${e.label} into another edition`}
                        data-testid="edition-merge"
                        disabled={busy}
                        value=""
                        onChange={(ev) => {
                          const into = s.editions.find((x) => x.key === ev.target.value);
                          if (into) run(() => nas.admin.renameEdition(e.key, { mergeInto: into.key }), { from: e.label, into: into.label });
                        }}
                      >
                        <option value="">Merge into…</option>
                        {others(e.key).map((o) => (
                          <option key={o.key} value={o.key}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                    </span>
                    {renaming === e.key && <RenameForm edition={e} busy={busy} onSave={(change) => run(() => nas.admin.renameEdition(e.key, change))} onCancel={() => setRenaming(null)} />}
                  </li>
                ))}
              </ul>
              {shown && season && season.discs.length > 0 && (
                <>
                  <p className="title-muted">{`Discs of ${shown.label}`}</p>
                  <ul className="library-rows">
                    {season.discs.map((d) => {
                      const discId = d.copies[0]?.discId;
                      if (discId === undefined) return null;
                      return (
                        <li key={discId} className="edition-row" data-testid="edition-disc">
                          <span>{d.label}</span>
                          <select
                            aria-label={`Move ${d.label} to another edition`}
                            data-testid="edition-move"
                            disabled={busy}
                            value=""
                            onChange={(ev) => {
                              const key = ev.target.value;
                              if (key === AUTOMATIC) run(() => nas.admin.moveDiscEdition(discId, null));
                              else if (key) run(() => nas.admin.moveDiscEdition(discId, key));
                            }}
                          >
                            <option value="">Move to…</option>
                            {others(shown.key).map((o) => (
                              <option key={o.key} value={o.key}>
                                {o.label}
                              </option>
                            ))}
                            <option value={AUTOMATIC}>Back to automatic</option>
                          </select>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="title-muted" data-testid="edition-move-note">
                    {detail.title.kind === 'series'
                      ? 'To move discs of another edition, open the season and pick it there first.'
                      : 'To move discs of another edition, pick it above first.'}
                  </p>
                </>
              )}
            </div>
          );
        })
      )}
      {error && (
        <div className="error-banner" role="alert" data-testid="editions-error">
          {error}
        </div>
      )}
    </section>
  );
}

interface RenameFormProps {
  readonly edition: EditionSummary;
  readonly busy: boolean;
  /** The fields that changed: an emptied name or region is null (the NAS's own again). */
  readonly onSave: (change: { label?: string | null; region?: string | null }) => void;
  readonly onCancel: () => void;
}

/** An edition's name and region; Save sends only what changed, and an empty field gives it back to the NAS. */
function RenameForm({ edition, busy, onSave, onCancel }: RenameFormProps): ReactElement {
  const [label, setLabel] = useState(edition.label);
  const [region, setRegion] = useState(edition.region ?? '');
  const [invalid, setInvalid] = useState<string | null>(null);
  const submit = (ev: FormEvent): void => {
    ev.preventDefault();
    const change: { label?: string | null; region?: string | null } = {};
    const name = label.trim();
    if (name !== edition.label) change.label = name === '' ? null : name;
    const code = region.trim().toUpperCase();
    if (code !== (edition.region ?? '')) {
      if (code !== '' && !REGION.test(code)) {
        setInvalid('A region is a two-letter country code, such as JP or US.');
        return;
      }
      change.region = code === '' ? null : code;
    }
    setInvalid(null);
    if (Object.keys(change).length === 0) onCancel();
    else onSave(change);
  };
  return (
    <form className="edition-rename" data-testid="edition-rename-form" onSubmit={submit}>
      <label>
        Name
        <input type="text" data-testid="edition-label-input" value={label} maxLength={200} placeholder="The NAS’s name" onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label>
        Region
        <input type="text" data-testid="edition-region-input" value={region} maxLength={2} placeholder="JP" onChange={(e) => setRegion(e.target.value)} />
      </label>
      {invalid && (
        <p className="owner-message" role="alert">
          {invalid}
        </p>
      )}
      <span className="admin-confirm">
        <button type="submit" className="primary" data-testid="edition-save" disabled={busy}>
          Save
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </span>
    </form>
  );
}
