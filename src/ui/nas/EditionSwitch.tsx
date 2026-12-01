// SPDX-License-Identifier: LGPL-3.0-or-later
import { useState, type ReactElement } from 'react';
import type { EditionSummary, SeasonDetail } from '@seikou/nas/nas-api';
import { editionError, editionLanguages } from './edition-model';
import { nameLang } from '../name-lang';

interface EditionSwitchProps {
  readonly season: SeasonDetail;
  /** Saves the viewer's pick and shows the title again with it; a rejection is shown under the switch. */
  readonly onPick: (edition: EditionSummary) => Promise<void>;
}

/**
 * The editions of a season of two or more, one button each with its name and languages, the shown one checked; a
 * click on another saves the pick. Nothing for a season of one edition.
 */
export function EditionSwitch({ season, onPick }: EditionSwitchProps): ReactElement | null {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (season.editions.length < 2) return null;
  const pick = (e: EditionSummary): void => {
    if (e.shown || busy !== null) return;
    setBusy(e.key);
    setError(null);
    onPick(e).then(
      () => setBusy(null),
      (err: unknown) => {
        setBusy(null);
        setError(`The edition couldn’t be changed. ${editionError(err)}`);
      },
    );
  };
  return (
    <div className="edition-switch-wrap">
      <div className="edition-switch" role="radiogroup" aria-label="Edition" data-testid="edition-switch" aria-busy={busy !== null}>
        {season.editions.map((e) => {
          const languages = editionLanguages(e.languages);
          return (
            <button
              key={e.key}
              type="button"
              role="radio"
              aria-checked={e.shown}
              className={e.shown ? 'edition-option selected' : 'edition-option'}
              data-testid="edition-option"
              data-key={e.key}
              disabled={busy !== null && busy !== e.key}
              onClick={() => pick(e)}
            >
              <span className="edition-option-label" data-testid="edition-label" lang={nameLang(e.label)}>
                {e.label}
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
