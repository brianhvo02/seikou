// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useId, useMemo, useState, type ReactElement } from 'react';
import type { TitleSummary } from '@seikou/nas/nas-api';
import type { NasClient } from './nas-client';
import { nameLang } from '../name-lang';
import { displayName } from './title-model';

/** The most titles the panel lists at once; the box narrows the rest. */
const SHOWN = 8;

/** The series titles of the library a title can be joined with: AniList series other than itself, those matching `q` (every word, in any of a title's names) first by name. */
export function joinCandidates(titles: readonly TitleSummary[], selfId: string, q: string): TitleSummary[] {
  const words = q.toLowerCase().split(/\s+/).filter((w) => w !== '');
  return titles
    .filter((t) => t.kind === 'series' && t.id !== selfId && /^anilist:\d+$/.test(t.id))
    .filter((t) => {
      const names = [t.names.display, t.names.english, t.names.romaji, t.names.native, ...t.names.synonyms].filter((n) => n != null).join('\n').toLowerCase();
      return words.every((w) => names.includes(w));
    })
    .sort((a, b) => displayName(a).localeCompare(displayName(b)));
}

/** What `JoinTitlePanel` takes: the NAS client, the title on screen, and what to do once joined or cancelled. */
export interface JoinTitlePanelProps {
  readonly nas: { titles: NasClient['titles']; readonly admin: Pick<NasClient['admin'], 'joinTitles'> };
  readonly title: TitleSummary;
  /** The two are one title now, under the id of the one that comes first. */
  onJoined(firstId: string): void;
  onCancel(): void;
}

/**
 * An owner's panel on a series title: find another series of the library and join the two as one title, saying which
 * comes first. Nothing moves on the NAS; **Separate shows** on the joined title undoes it.
 */
export function JoinTitlePanel({ nas, title, onJoined, onCancel }: JoinTitlePanelProps): ReactElement {
  const [titles, setTitles] = useState<readonly TitleSummary[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<TitleSummary | null>(null);
  const [order, setOrder] = useState<'after' | 'before'>('after');
  const [busy, setBusy] = useState(false);
  const group = useId();
  const name = displayName(title);

  useEffect(() => {
    let on = true;
    nas.titles().then(
      (list) => on && setTitles(list),
      (err: unknown) => on && setFailed(err instanceof Error ? err.message : String(err)),
    );
    return () => {
      on = false;
    };
  }, [nas]);

  const found = useMemo(() => (titles ? joinCandidates(titles, title.id, q) : []), [titles, title.id, q]);
  // a pick the search has since filtered out of the list is no longer picked
  const shownPick = picked && found.slice(0, SHOWN).some((t) => t.id === picked.id) ? picked : null;
  const join = (): void => {
    if (!shownPick) return;
    const [first, second] = order === 'after' ? [title.id, shownPick.id] : [shownPick.id, title.id];
    setBusy(true);
    setFailed(null);
    nas.admin.joinTitles(first, second).then(
      () => onJoined(first),
      (err: unknown) => {
        setBusy(false);
        setFailed(err instanceof Error ? err.message : String(err));
      },
    );
  };

  return (
    <div className="join-panel" data-testid="join-panel">
      <label className="join-find">
        <span>Join with</span>
        <input type="search" value={q} placeholder="Find a series in the library" data-testid="join-search" autoFocus onChange={(e) => setQ(e.target.value)} />
      </label>
      {titles === null && failed === null && <p className="title-muted">Loading the library…</p>}
      {titles !== null && found.length === 0 && <p className="title-muted">No other series in the library matches.</p>}
      {found.length > 0 && (
        <ul className="join-list" role="listbox" aria-label="Series to join with">
          {found.slice(0, SHOWN).map((t) => (
            <li key={t.id} role="none">
              <button type="button" role="option" aria-selected={shownPick?.id === t.id} data-testid={`join-pick-${t.id}`} onClick={() => setPicked(t)}>
                <span lang={nameLang(displayName(t))}>{displayName(t)}</span>
                {t.year !== null && <span className="title-muted">{t.year}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      {found.length > SHOWN && <p className="title-muted">{found.length - SHOWN} more: type to narrow the list.</p>}
      {shownPick && (
        <fieldset className="join-order">
          <legend>Which comes first?</legend>
          <label>
            <input type="radio" name={group} checked={order === 'after'} data-testid="join-after" onChange={() => setOrder('after')} />
            <span lang={nameLang(name)}>{name}</span>, then <span lang={nameLang(displayName(shownPick))}>{displayName(shownPick)}</span>
          </label>
          <label>
            <input type="radio" name={group} checked={order === 'before'} data-testid="join-before" onChange={() => setOrder('before')} />
            <span lang={nameLang(displayName(shownPick))}>{displayName(shownPick)}</span>, then <span lang={nameLang(name)}>{name}</span>
          </label>
        </fieldset>
      )}
      <p className="title-muted join-note">The two show as one title, the second's seasons numbered on from the first's. No disc is moved or re-filed. To take them apart again, use Undo under Joined shows in NAS settings.</p>
      {failed !== null && <p role="alert" className="owner-message">{failed}</p>}
      <div className="join-actions">
        <button type="button" className="primary" data-testid="join-confirm" disabled={!shownPick || busy} onClick={join}>
          Join titles
        </button>
        <button type="button" data-testid="join-cancel" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
