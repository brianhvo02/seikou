// SPDX-License-Identifier: LGPL-3.0-or-later
import { useState, type ReactElement } from 'react';
import type { EditionSummary, SeasonDetail } from '@seikou/nas/nas-api';
import { EditionReloadError, editionError, editionLanguages, hasEditions, originalLanguage } from './edition-model';
import { nameLang } from '../name-lang';

interface EditionSwitchProps {
  /** The title as shown, whose original language the other audio languages are dubs of. */
  readonly titleId: string;
  readonly season: SeasonDetail;
  /**
   * Saves the viewer's pick and shows the title again with it; a rejection is shown under the switch, an
   * `EditionReloadError` as a saved pick whose title didn't reload.
   */
  readonly onPick: (edition: EditionSummary) => Promise<void>;
}

/**
 * The editions of a season of two or more, one button each with its name and languages, the shown one checked, and
 * "Matches" on those the library's filters matched; a click on another saves the pick. Nothing for a season of one
 * edition.
 */
export function EditionSwitch({ titleId, season, onPick }: EditionSwitchProps): ReactElement | null {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!hasEditions(season)) return null;
  const original = originalLanguage(titleId, season.editions);
  const pick = (e: EditionSummary): void => {
    if (e.shown || busy !== null) return;
    setBusy(e.key);
    setError(null);
    onPick(e).then(
      () => setBusy(null),
      (err: unknown) => {
        setBusy(null);
        setError(err instanceof EditionReloadError ? err.message : `The edition couldn’t be changed. ${editionError(err)}`);
      },
    );
  };
  return (
    <div className="edition-switch-wrap">
      <div className="edition-switch" role="radiogroup" aria-label="Edition" data-testid="edition-switch" aria-busy={busy !== null}>
        {season.editions.map((e) => {
          const languages = editionLanguages(e.languages, original);
          return (
            <button
              key={e.key}
              type="button"
              role="radio"
              aria-checked={e.shown}
              className={e.shown ? 'edition-option selected' : 'edition-option'}
              data-testid="edition-option"
              data-key={e.key}
              data-match={e.matches === true ? 'true' : undefined}
              disabled={busy !== null && busy !== e.key}
              onClick={() => pick(e)}
            >
              <span className="edition-option-head">
                <span className="edition-option-label" data-testid="edition-label" lang={nameLang(e.label)}>
                  {e.label}
                </span>
                {e.matches === true && (
                  <span className="tag edition-match" data-testid="edition-match">
                    Matches
                  </span>
                )}
              </span>
              {languages && (
                <span className="title-muted" data-testid="edition-languages">
                  {languages}
                </span>
              )}
              {busy === e.key && <span className="title-muted">Switching…</span>}
            </button>
          );
        })}
      </div>
      {error && (
        <p className="owner-message" role="alert" data-testid="edition-error">
          {error}
        </p>
      )}
    </div>
  );
}
