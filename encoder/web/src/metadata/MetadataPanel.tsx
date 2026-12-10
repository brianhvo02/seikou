// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { EpisodesAnswer, RecordAudio, SecondChoice } from '../api-types';
import type { HelperAction, HelperState } from '../helper-model';
import { clock } from '../steps/lineup-model';
import { copyTracksToAll, defaultChapterName, defaultSecondAudioName, languageCode, languageName, move, remuxFirstDiscNames, withUserEdit, type EpisodeDraft, type SecondDraft, type TrackDraft } from './metadata-model';

/** What the Details sheet needs. */
export interface MetadataPanelProps {
  /** The page's state; the sheet reads and edits its metadata draft. */
  readonly state: HelperState;
  /** Applies an action to the page's state; every edit but a chapter name is sent as `setMetadata`. */
  readonly dispatch: Dispatch<HelperAction>;
  /** The run's episodes, for the chapter start times. */
  readonly episodes: EpisodesAnswer;
  /** Why chapter titles cannot be changed now (the episode info is loading or failed to load), or null when they can. */
  readonly chaptersLocked: string | null;
  /** Saves an episode's chapter titles, field by field, to the episode info; the page keeps the saves and their errors. */
  readonly onChapterNames: (episode: number, fields: readonly string[]) => void;
  /** Closes the sheet (the Close button, Escape, or a click outside it). */
  readonly onClose: () => void;
}

/** What a language field shows beside its code. */
function languageNote(code: string): string {
  if (code === 'und') return 'Undetermined';
  if (code.length < 3) return 'Three letters';
  return languageName(code) || 'Unknown code';
}

/**
 * A three-letter language code with the language's name beside it. Only letters are kept, in lowercase; leaving the
 * field turns anything that is not three letters into `und`.
 */
function LanguageField({ label, value, onChange }: { label: string; value: string; onChange: (code: string) => void }) {
  return (
    <span className="language">
      <input
        type="text"
        className="language-code num"
        aria-label={label}
        value={value}
        maxLength={3}
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value.toLowerCase().replace(/[^a-z]/g, '').slice(0, 3))}
        onBlur={() => {
          const code = languageCode(value);
          if (code !== value) onChange(code);
        }}
      />
      <span className="language-name muted">{languageNote(value)}</span>
    </span>
  );
}

/** One row's content in a reorderable list: what it is called and the fields to edit. */
interface RowView<T> {
  /** The item's name for buttons and screen readers, such as `Japanese audio` or `GroupA signs`. */
  readonly describe: (item: T, position: number) => string;
  /** The row's own fields; `update` replaces the item. */
  readonly fields: (item: T, position: number, update: (next: T) => void) => ReactNode;
}

/**
 * A list of tracks the user puts in order: drag the handle, press Up or Down, or Alt+Arrow keys anywhere in a row.
 * Each row has a tick to include it; the first ticked row is marked Default.
 */
function ReorderList<T extends { readonly included: boolean }>({
  label,
  items,
  keyOf,
  view,
  onChange,
}: {
  label: string;
  items: readonly T[];
  keyOf: (item: T) => string;
  view: RowView<T>;
  onChange: (next: T[]) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const defaultIndex = items.findIndex((t) => t.included);
  const names = items.map((item, i) => view.describe(item, i));
  // two streams in one language would read the same; their position tells them apart
  const unique = names.map((n, i) => (names.indexOf(n) !== names.lastIndexOf(n) ? `${n} ${i + 1}` : n));

  // after a move, focus goes back to the control in the moved row that had it (the browser can drop focus when the
  // row's node is moved); a move button that is now disabled (the row reached an end) hands focus to the row's other
  // move button, so focus never falls to the page
  const refocus = useRef<{ readonly key: string; readonly control: HTMLElement } | null>(null);
  useEffect(() => {
    const wanted = refocus.current;
    refocus.current = null;
    if (wanted === null || !listRef.current) return;
    const row = (Array.from(listRef.current.children) as HTMLElement[]).find((li) => li.dataset.key === wanted.key);
    if (!row || !row.contains(wanted.control)) return;
    const control = wanted.control;
    const dir = control.dataset.dir;
    if (control instanceof HTMLButtonElement && control.disabled && dir !== undefined) {
      row.querySelector<HTMLButtonElement>(`button[data-dir="${dir === 'up' ? 'down' : 'up'}"]`)?.focus();
    } else {
      control.focus();
    }
  }, [items]);

  /** Moves the item at `from` to `to`; `control`, the element in its row that has focus, gets it back after. */
  const moveTo = (from: number, to: number, control: HTMLElement | null) => {
    if (to < 0 || to >= items.length || to === from) return;
    if (control !== null) refocus.current = { key: keyOf(items[from]!), control };
    onChange(move(items, from, to));
  };

  const onRowKey = (e: ReactKeyboardEvent, index: number) => {
    if (!e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    moveTo(index, e.key === 'ArrowUp' ? index - 1 : index + 1, e.target instanceof HTMLElement ? e.target : null);
  };

  const onHandleDown = (e: ReactPointerEvent<HTMLSpanElement>, key: string) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDragging(key);
  };

  const onHandleMove = (e: ReactPointerEvent<HTMLSpanElement>, key: string) => {
    if (dragging !== key || !listRef.current) return;
    const rows = Array.from(listRef.current.children) as HTMLElement[];
    let target = rows.length - 1;
    for (let i = 0; i < rows.length; i++) {
      const box = rows[i]!.getBoundingClientRect();
      if (e.clientY < box.top + box.height / 2) {
        target = i;
        break;
      }
    }
    const from = items.findIndex((item) => keyOf(item) === key);
    if (from >= 0) moveTo(from, target, null);
  };

  const endDrag = () => setDragging(null);

  return (
    <ul ref={listRef} className="reorder" aria-label={label}>
      {items.map((item, i) => {
        const key = keyOf(item);
        const name = unique[i]!;
        const update = (next: T) => onChange(items.map((x, j) => (j === i ? next : x)));
        return (
          <li
            key={key}
            data-key={key}
            className={['track-row', i === defaultIndex ? 'is-default' : '', dragging === key ? 'is-dragging' : '', item.included ? '' : 'is-left-out'].join(' ').trim()}
            onKeyDown={(e) => onRowKey(e, i)}
          >
            <span
              className="grip"
              aria-hidden="true"
              title="Drag to reorder"
              onPointerDown={(e) => onHandleDown(e, key)}
              onPointerMove={(e) => onHandleMove(e, key)}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            />
            <input
              type="checkbox"
              className="tick"
              aria-label={`Include ${name}`}
              checked={item.included}
              onChange={(e) => update({ ...item, included: e.target.checked })}
            />
            <div className="track-fields">{view.fields(item, i, update)}</div>
            <div className="track-order">
              {i === defaultIndex && <span className="default-mark">Default</span>}
              {items.length > 1 && (
                <>
                  <button type="button" className="step-move" data-dir="up" aria-label={`Move ${name} up`} disabled={i === 0} onClick={(e) => moveTo(i, i - 1, e.currentTarget)}>
                    <span aria-hidden="true">↑</span>
                  </button>
                  <button type="button" className="step-move" data-dir="down" aria-label={`Move ${name} down`} disabled={i === items.length - 1} onClick={(e) => moveTo(i, i + 1, e.currentTarget)}>
                    <span aria-hidden="true">↓</span>
                  </button>
                </>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * One episode's chapter titles as free text. The fields start from the draft's names (the episode info's) and a field
 * is sent to `onSave` with the others when it loses focus changed; an emptied field shows the encoder's own name
 * again. When saved names come back, only the fields whose name changed take it, so typing in another field is kept.
 */
function ChapterFields({
  names,
  startsUs,
  disabled,
  onSave,
}: {
  names: readonly string[];
  startsUs: readonly number[];
  disabled: boolean;
  onSave: (fields: readonly string[]) => void;
}) {
  const [fields, setFields] = useState<readonly string[]>(names);
  const shown = useRef(names);
  useEffect(() => {
    const before = shown.current;
    shown.current = names;
    setFields((current) => (current.length !== names.length ? [...names] : current.map((f, i) => (names[i] !== before[i] ? names[i]! : f))));
  }, [names]);
  const firstUs = startsUs[0] ?? 0;

  const leave = (i: number) => {
    const next = fields.map((f, j) => (j === i && f.trim() === '' ? defaultChapterName(i) : f));
    setFields(next);
    if (next.some((f, j) => f !== names[j])) onSave(next);
  };

  return (
    <ol className="chapters">
      {fields.map((name, i) => (
        <li key={i}>
          <span className="chapter-time num muted">{clock(((startsUs[i] ?? firstUs) - firstUs) / 1000)}</span>
          <input
            type="text"
            aria-label={`Chapter ${i + 1} title`}
            value={name}
            maxLength={100}
            disabled={disabled}
            onChange={(e) => {
              const value = e.target.value;
              setFields((current) => current.map((f, j) => (j === i ? value : f)));
            }}
            onBlur={() => leave(i)}
          />
        </li>
      ))}
    </ol>
  );
}

/** What a second-disc subtitle row's empty name stands for: the remux names the streams from their display sets. */
const AUTOMATIC_NAME = 'Automatic (Full Subtitles or Signs & Songs)';

/** The value a forced box goes to on a click: from automatic to forced, to not forced, and back to automatic. */
export function nextForced(forced: boolean | undefined): boolean | undefined {
  return forced === undefined ? true : forced ? false : undefined;
}

/**
 * A forced checkbox with three states: a dash while the row holds no value (the remux decides, "Automatic"), a tick
 * for forced, empty for not forced. Each click moves to the next (`nextForced`), so the third goes back to automatic.
 */
function ForcedBox({ label, forced, onChange }: { label: string; forced: boolean | undefined; onChange: (forced: boolean | undefined) => void }) {
  const state = forced === undefined ? 'Automatic' : forced ? 'Forced' : 'Not forced';
  return (
    <label className="check forced-box" title={`${state}: click to change`}>
      <input
        type="checkbox"
        aria-label={label}
        checked={forced === true}
        ref={(el) => {
          if (el !== null) el.indeterminate = forced === undefined;
        }}
        onChange={() => onChange(nextForced(forced))}
      />
      <span>{forced === undefined ? 'Forced (automatic)' : 'Forced'}</span>
    </label>
  );
}

/** One kept-or-left-out stream: a tick, the name field and what the stream is. Rows keep the disc's order. */
function StreamRow({ tick, name, children }: { tick: ReactNode; name: ReactNode; children?: ReactNode }) {
  return (
    <li className="track-row stream-row">
      {tick}
      <div className="track-fields">
        {name}
        {children}
      </div>
    </li>
  );
}

/** The name a remux of a labelled disc gives a track whose name is untyped, beside its field; nothing without one. */
function RemuxName({ name }: { name: string | null | undefined }) {
  return name === null || name === undefined ? null : <span className="hint remux-name">{`In a remux: ${name}`}</span>;
}

/** The first disc's PG streams, by PID. */
function PgsRows({ rows, remux, onChange }: { rows: readonly RecordAudio[]; remux: ReadonlyMap<number, string> | null; onChange: (next: RecordAudio[]) => void }) {
  const update = (i: number, next: RecordAudio) => onChange(rows.map((r, j) => (j === i ? next : r)));
  return (
    <ul className="reorder" aria-label="Subtitle streams of this disc">
      {rows.map((g, i) => (
        <StreamRow
          key={g.pid}
          tick={<input type="checkbox" className="tick" aria-label={`Include PGS stream ${i + 1}`} checked={g.included} onChange={(e) => update(i, { ...g, included: e.target.checked })} />}
          name={<input type="text" className="track-name" aria-label={`Name of PGS stream ${i + 1}`} value={g.name} placeholder="No name" onChange={(e) => update(i, { ...g, name: e.target.value })} />}
        >
          <LanguageField label={`Language of PGS stream ${i + 1}`} value={g.language} onChange={(language) => update(i, { ...g, language })} />
          <RemuxName name={remux?.get(g.pid)} />
        </StreamRow>
      ))}
    </ul>
  );
}

/**
 * The second disc's audio and PG streams, by language and place. A name left empty is the remux's default under the
 * disc's label at the time it runs, shown as the placeholder (`defaultSecondAudioName`; for subtitles "Automatic"), so
 * a relabelled disc never keeps an old label.
 */
function SecondRows({ second, onChange }: { second: SecondDraft; onChange: (next: SecondDraft) => void }) {
  const audio = (i: number, next: SecondDraft['audio'][number]) => onChange({ ...second, audio: second.audio.map((r, j) => (j === i ? next : r)) });
  const pgs = (i: number, next: SecondChoice) => onChange({ ...second, pgs: second.pgs.map((r, j) => (j === i ? next : r)) });
  const place = (r: { language: string; nth: number }) => `${languageName(r.language) || 'Undetermined'} ${r.nth}`;
  return (
    <>
      <h4>Audio from {second.label}</h4>
      <ul className="reorder" aria-label="Audio streams of the second disc">
        {second.audio.map((a, i) => (
          <StreamRow
            key={`${a.language}/${a.nth}`}
            tick={<input type="checkbox" className="tick" aria-label={`Include second disc audio ${place(a)}`} checked={a.included} onChange={(e) => audio(i, { ...a, included: e.target.checked })} />}
            name={<input type="text" className="track-name" aria-label={`Name of second disc audio ${place(a)}`} value={a.name} placeholder={defaultSecondAudioName(second.label, a.language, a.nth)} onChange={(e) => audio(i, { ...a, name: e.target.value })} />}
          >
            <span className="track-kind muted">{place(a)}</span>
          </StreamRow>
        ))}
      </ul>
      <h4>Subtitles from {second.label}</h4>
      <ul className="reorder" aria-label="Subtitle streams of the second disc">
        {second.pgs.map((g, i) => (
          <StreamRow
            key={`${g.language}/${g.nth}`}
            tick={<input type="checkbox" className="tick" aria-label={`Include second disc subtitles ${place(g)}`} checked={g.included} onChange={(e) => pgs(i, { ...g, included: e.target.checked })} />}
            name={<input type="text" className="track-name" aria-label={`Name of second disc subtitles ${place(g)}`} value={g.name} placeholder={AUTOMATIC_NAME} onChange={(e) => pgs(i, { ...g, name: e.target.value })} />}
          >
            <span className="track-kind muted">{place(g)}</span>
            <ForcedBox
              label={`Forced second disc subtitles ${place(g)}`}
              forced={g.forced}
              onChange={(forced) => {
                const { forced: _old, ...rest } = g;
                pgs(i, forced === undefined ? rest : { ...rest, forced });
              }}
            />
          </StreamRow>
        ))}
      </ul>
    </>
  );
}

/** The fields of one episode. */
function EpisodeFields({
  draft,
  releaseLabel,
  chapterStartsUs,
  chaptersLocked,
  edit,
  saveChapters,
}: {
  draft: EpisodeDraft;
  releaseLabel: string | null;
  chapterStartsUs: readonly number[];
  chaptersLocked: string | null;
  edit: (field: string, value: unknown) => void;
  saveChapters: (fields: readonly string[]) => void;
}) {
  // on a labelled disc, the names a remux gives the tracks left untyped; the record keeps the plain ones for encodes
  const remux = releaseLabel === null ? null : remuxFirstDiscNames(releaseLabel, draft);
  const audioView: RowView<RecordAudio> = {
    describe: (a) => `${languageName(a.language) || 'Undetermined'} audio`,
    fields: (a, i, update) => (
      <>
        <input type="text" className="track-name" aria-label={`Name of audio stream ${i + 1}`} value={a.name} placeholder="No name" onChange={(e) => update({ ...a, name: e.target.value })} />
        <LanguageField label={`Language of audio stream ${i + 1}`} value={a.language} onChange={(language) => update({ ...a, language })} />
        <RemuxName name={remux?.audio.get(a.pid)} />
      </>
    ),
  };
  const trackView: RowView<TrackDraft> = {
    describe: (t) => t.name || `${t.kind} subtitles`,
    fields: (t, i, update) => (
      <>
        <input type="text" className="track-name" aria-label={`Name of subtitle track ${i + 1}`} value={t.name} placeholder="No name" onChange={(e) => update({ ...t, name: e.target.value })} />
        <LanguageField label={`Language of subtitle track ${i + 1}`} value={t.language} onChange={(language) => update({ ...t, language })} />
        <span className="track-kind muted">{t.kind === 'full' ? 'Full dialogue' : 'Signs and songs'}</span>
      </>
    ),
  };
  return (
    <div className="details-fields">
      <label className="field">
        <span className="field-label">MKV title</span>
        <input type="text" value={draft.title} onChange={(e) => edit('title', e.target.value)} />
      </label>

      <section aria-labelledby="details-video">
        <h3 id="details-video">Video</h3>
        <div className="track-row single">
          <div className="track-fields">
            <input type="text" className="track-name" aria-label="Video name" value={draft.video.name} placeholder="No name" onChange={(e) => edit('video', { ...draft.video, name: e.target.value })} />
            <LanguageField label="Video language" value={draft.video.language} onChange={(language) => edit('video', { ...draft.video, language })} />
            <RemuxName name={remux?.video} />
          </div>
        </div>
      </section>

      <section aria-labelledby="details-audio">
        <h3 id="details-audio">Audio</h3>
        {draft.audio.length > 0 ? (
          <ReorderList label="Audio" items={draft.audio} keyOf={(a) => String(a.pid)} view={audioView} onChange={(next) => edit('audio', next)} />
        ) : (
          <p className="muted">The playlist has no audio streams.</p>
        )}
      </section>

      {draft.pgs.length > 0 && (
        <section aria-labelledby="details-pgs">
          <h3 id="details-pgs">Subtitle streams</h3>
          <PgsRows rows={draft.pgs} remux={remux?.pgs ?? null} onChange={(next) => edit('pgs', next)} />
        </section>
      )}

      {draft.second !== null && (
        <section aria-labelledby="details-second">
          <h3 id="details-second">Second release</h3>
          <SecondRows second={draft.second} onChange={(next) => edit('second', next)} />
        </section>
      )}

      <section aria-labelledby="details-subtitles">
        <h3 id="details-subtitles">Subtitles</h3>
        {draft.tracks.length > 0 ? (
          <ReorderList label="Subtitles" items={draft.tracks} keyOf={(t) => t.key} view={trackView} onChange={(next) => edit('tracks', next)} />
        ) : (
          <p className="muted">No subtitle tracks are chosen for this episode. Pick them in Episodes.</p>
        )}
      </section>

      {draft.chapters.length > 0 && (
        <section aria-labelledby="details-chapters">
          <h3 id="details-chapters">Chapters</h3>
          {chaptersLocked !== null && <p className="muted">{chaptersLocked}</p>}
          <ChapterFields names={draft.chapters} startsUs={chapterStartsUs} disabled={chaptersLocked !== null} onSave={saveChapters} />
        </section>
      )}
    </div>
  );
}

/**
 * The Details sheet over the page: for one episode at a time, its MKV title, the video track's name and language, the
 * audio streams and subtitle tracks (names, languages, ticks to include, and their order, the first ticked one marked
 * Default) and the chapter titles. Every change but a chapter title is the user's draft: it is marked edited, so later
 * defaults never replace it. Chapter titles go to `onChapterNames` as a field is left changed; the page saves them to
 * the disc playlist's episode info and reports a failure itself, so one that fails after the sheet closed is still
 * seen. Escape, Close or a click outside closes it, after the field being typed in is left.
 */
export function MetadataPanel({ state, dispatch, episodes, chaptersLocked, onChapterNames, onClose }: MetadataPanelProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const drafts = Object.values(state.metadata.episodes).sort((a, b) => a.index - b.index);
  const [picked, setPicked] = useState<number | null>(null);
  const shown = drafts.find((d) => d.index === picked) ?? drafts[0] ?? null;

  const closeNow = useRef(onClose);
  closeNow.current = onClose;
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // leaving the field being typed in saves it before the sheet goes
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      closeNow.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const edit = (index: number) => (field: string, value: unknown) =>
    dispatch({ type: 'setMetadata', metadata: withUserEdit(state.metadata, `episodes.${index}.${field}`, value) });

  const [copying, setCopying] = useState(false);
  // a subtitle track's original name is the one its release gave it, found by the track's file (its key)
  const originalName = (key: string): string | undefined => {
    for (const pooled of state.releases) for (const file of pooled.release.files) for (const t of file.tracks) if (t.path === key) return t.name;
    return undefined;
  };
  const copyToAll = (from: number) => {
    dispatch({ type: 'setMetadata', metadata: copyTracksToAll(state.metadata, from, originalName) });
    setCopying(false);
  };

  const times = shown === null ? undefined : episodes.episodes.find((e) => e.index === shown.index);

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <aside className="sheet details" role="dialog" aria-modal="true" aria-labelledby="details-heading" onClick={(e) => e.stopPropagation()}>
        <header className="sheet-head">
          <h2 id="details-heading">Details</h2>
          <button ref={closeRef} type="button" className="quiet" aria-label="Close details" onClick={onClose}>
            Close
          </button>
        </header>
        <p className="muted">What each episode's file says about itself: its title, its tracks' names and languages, their order, and its chapters.</p>

        {shown === null ? (
          <p className="details-empty muted">The episodes are still loading.</p>
        ) : (
          <>
            {drafts.length > 1 && (
              <nav className="episode-picker" aria-label="Episodes">
                {drafts.map((d) => (
                  <button
                    key={d.index}
                    type="button"
                    className="num"
                    aria-label={`Episode ${d.index}`}
                    aria-pressed={d.index === shown.index}
                    onClick={() => setPicked(d.index)}
                  >
                    {d.index}
                  </button>
                ))}
              </nav>
            )}
            {drafts.length > 1 && (
              <div className="copy-all">
                {copying ? (
                  <>
                    <span className="muted">
                      Copy episode {shown.index}'s track settings to the other {drafts.length - 1} {drafts.length === 2 ? 'episode' : 'episodes'}? Their titles and chapter names stay.
                    </span>
                    <button type="button" className="quiet" onClick={() => copyToAll(shown.index)}>
                      Copy
                    </button>
                    <button type="button" className="quiet" onClick={() => setCopying(false)}>
                      Cancel
                    </button>
                  </>
                ) : (
                  <button type="button" className="quiet" onClick={() => setCopying(true)}>
                    Copy to all episodes
                  </button>
                )}
              </div>
            )}
            <p className="episode-name">
              <span className="num">Episode {shown.index}</span>
              {shown.episodeTitle !== '' && <span className="muted">{shown.episodeTitle}</span>}
            </p>
            <EpisodeFields
              key={shown.index}
              draft={shown}
              releaseLabel={episodes.releaseLabel ?? null}
              chapterStartsUs={times?.chapters.map((c) => c.startUs) ?? []}
              chaptersLocked={chaptersLocked}
              edit={edit(shown.index)}
              saveChapters={(fields) => onChapterNames(shown.index, fields)}
            />
          </>
        )}
      </aside>
    </div>
  );
}
