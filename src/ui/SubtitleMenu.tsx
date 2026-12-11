import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { FansubBatch, StoredSubtitle } from '@seikou/nas/nas-api';
import type { UoOp } from '@seikou/engine/hdmv/uo-mask';
import type { Chapter } from '@seikou/engine/nav/timeline';
import type { SubtitleChoice } from '@seikou/engine/protocol';
import { languageName, subtitleLabel } from '@seikou/engine/controller/language';
import { parseSubtitleOffset } from './subtitle-offset';
import { formatSubtitleOffset, MAX_SUBTITLE_SCALE, MIN_SUBTITLE_SCALE, type SubtitlesState } from '@seikou/engine/controller/player-controller';
import { FONT_EXTENSIONS, SUBTITLE_EXTENSIONS } from '@seikou/engine/controller/drop-files';
import type { MkvListedTrack } from './mkv-pick';
import { startChoices, startLabel } from './subtitle-starts';
import { ToshoSearchView, type ToshoSearch } from './ToshoSearch';
import { batchFailures, batchSummary } from './nas/fansub-batch-model';
import { useMenu } from './use-menu';

const OFFSET_STEP_MS = 100;
const SCALE_STEP = 0.1;
const MASKED_TOOLTIP = "The disc doesn't allow this here";
const PICK_ACCEPT = [...SUBTITLE_EXTENSIONS, ...FONT_EXTENSIONS].join(',');

/** The subtitles stored on the NAS for the playing playlist, and the one picked (null: none, or a local pick since). */
export interface StoredSubtitles {
  readonly items: readonly StoredSubtitle[];
  readonly activeId: string | null;
  onPick(s: StoredSubtitle): void;
}

/** A season batch of Anime Tosho picks, shown as one row while it runs and until the viewer dismisses it. */
export interface SubtitleBatch {
  readonly batch: FansubBatch;
  /** Stops the batch on the NAS; what is ready stays ready. */
  onStop(): void;
  /** Takes the row away once the batch has ended. */
  onDismiss(): void;
}

interface SubtitleMenuProps {
  readonly subtitles: SubtitlesState | null;
  /** The disc's UO mask: picks it does not allow here are disabled with a tooltip. */
  isMasked(op: UoOp): boolean;
  /** The playlist's chapters and the playback time, for the start picker. */
  readonly chapters: readonly Chapter[];
  readonly nowUs: number;
  /** Index of the set's file showing now, or null. */
  readonly showingFile: number | null;
  /** A NAS disc's stored subtitles ("From the NAS"); null for other discs. */
  readonly stored?: StoredSubtitles | null;
  /** A NAS disc's Anime Tosho search ("Search Anime Tosho…"); null for other discs. */
  readonly search?: ToshoSearch | null;
  /** The viewer's season batch from the search, its row beside the search's; null without one. */
  readonly batch?: SubtitleBatch | null;
  /** The picked MKVs' text tracks (the loaded one current), listed under the files; choosing another loads it as a pick. */
  readonly mkvTracks?: readonly MkvListedTrack[];
  onPickMkvTrack?(t: MkvListedTrack): void;
  onSelect(choice: SubtitleChoice): void;
  /** Picks a text subtitle (TextST) user style by its index in the labels, or null for the disc's own. */
  onTextStStyle?(index: number | null): void;
  onLoadFiles(files: readonly File[]): void;
  onAddFonts(files: readonly File[]): void;
  onShift(file: number, deltaMs: number): void;
  onStart(file: number, startUs: number | null): void;
  onScale(delta: number): void;
  onRemove(): void;
  /** While open, the player keeps its controls up. */
  onOpenChange(open: boolean): void;
}

/**
 * A file's delay: shown as its offset, and typed after a click. Enter or leaving the field sets it (seconds, or
 * milliseconds with `ms`); Escape, or text that reads as neither, leaves it as it was.
 */
function OffsetField({ name, offsetMs, testId, onSet }: { readonly name: string; readonly offsetMs: number; readonly testId: string; readonly onSet: (ms: number) => void }): ReactElement {
  const [text, setText] = useState<string | null>(null);
  if (text === null) {
    return (
      <button type="button" className="subtitle-offset" data-testid={testId} aria-label={`Delay of ${name}: ${formatSubtitleOffset(offsetMs)}. Type another`} title="Type a delay" onClick={() => setText((offsetMs / 1000).toFixed(1))}>
        {formatSubtitleOffset(offsetMs)}
      </button>
    );
  }
  const done = (apply: boolean): void => {
    const ms = apply ? parseSubtitleOffset(text) : null;
    setText(null);
    if (ms !== null && ms !== offsetMs) onSet(ms);
  };
  return (
    <input
      className="subtitle-offset"
      data-testid={`${testId}-input`}
      aria-label={`Delay of ${name}, in seconds`}
      inputMode="text"
      autoFocus
      size={6}
      value={text}
      onFocus={(e) => e.target.select()}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => done(true)}
      onKeyDown={(e) => {
        // the field's keys are its own: the menu's arrows and the player's shortcuts stay out
        e.stopPropagation();
        if (e.key === 'Enter') done(true);
        else if (e.key === 'Escape') done(false);
      }}
    />
  );
}

/**
 * Disc PG tracks, the user's subtitle files (each placed at an episode start, with its own timing), size, fonts,
 * Off, and loading files. Keyboard handling as AudioMenu.
 */
export function SubtitleMenu({ subtitles, chapters, nowUs, showingFile, stored = null, search = null, batch = null, mkvTracks = [], onPickMkvTrack, isMasked, onSelect, onTextStStyle, onLoadFiles, onAddFonts, onShift, onStart, onScale, onRemove, onOpenChange }: SubtitleMenuProps): ReactElement | null {
  /** The menu's own rows, or the Anime Tosho search's steps in their place. */
  const [view, setView] = useState<'main' | 'tosho'>('main');
  const toshoRef = useRef<HTMLButtonElement>(null);
  /** Back from the search: the focus goes to its entry once the menu's rows are back. */
  const backFromSearch = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const fontRef = useRef<HTMLInputElement>(null);
  const shown = subtitles !== null;

  const { open, rootRef, buttonRef, listRef, toggle, close, moveFocus } = useMenu({ onOpenChange, available: shown, rows: 'button:not(:disabled), input[type="search"]' });
  const choose = (choice: SubtitleChoice): void => {
    close(true);
    onSelect(choice);
  };

  useEffect(() => {
    if (!open || search === null) setView('main');
  }, [open, search]);

  useEffect(() => {
    if (view !== 'main' || !backFromSearch.current) return;
    backFromSearch.current = false;
    toshoRef.current?.focus();
  }, [view]);

  if (!subtitles) return null;
  const { pg, text, selected, scale, textStStyleLabels = [], textStStyle = null } = subtitles;
  const hasAss = text?.files.some((f) => f.format === 'ass') ?? false;
  // file 0 keeps the single-file test ids
  const tid = (name: string, i: number): string => (i === 0 ? name : `${name}-${i}`);
  const currentPg = typeof selected === 'object' ? selected.pg : null;
  // moving to another PG stream is pgChange; leaving a shown PG stream for Off or the file turns PG's display off
  const pgMasked = (stream: number): boolean => currentPg !== null && stream !== currentPg && isMasked('pgChange');
  const offMasked = currentPg !== null && isMasked('pgEnableDisable');
  return (
    <div className="audio-menu subtitle-menu" ref={rootRef}>
      <button ref={buttonRef} type="button" aria-haspopup="menu" aria-expanded={open} data-testid="subtitle-menu" onClick={toggle}>
        Subtitles
      </button>
      <input
        ref={fileRef}
        type="file"
        accept={PICK_ACCEPT}
        multiple
        hidden
        data-testid="subtitle-file-input"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = ''; // the same files can be picked again
          if (files.length) onLoadFiles(files);
        }}
      />
      <input
        ref={fontRef}
        type="file"
        accept={FONT_EXTENSIONS.join(',')}
        multiple
        hidden
        data-testid="subtitle-font-input"
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = '';
          if (files.length) onAddFonts(files);
        }}
      />
      {open && view === 'tosho' && search && (
        <ul ref={listRef} role="menu" aria-label="Search Anime Tosho" className="audio-menu-list tosho-menu" onKeyDown={moveFocus}>
          <ToshoSearchView
            search={search}
            onExit={() => {
              backFromSearch.current = true;
              setView('main');
            }}
          />
        </ul>
      )}
      {open && view === 'main' && (
        <ul ref={listRef} role="menu" className="audio-menu-list" onKeyDown={moveFocus}>
          <li role="none">
            <button type="button" role="menuitemradio" aria-checked={selected === 'off'} data-testid="subtitle-off" disabled={offMasked} title={offMasked ? MASKED_TOOLTIP : undefined} onClick={() => choose({ kind: 'off' })}>
              Off
            </button>
          </li>
          {pg.map((t) => (
            <li key={t.index} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={typeof selected === 'object' && selected.pg === t.index}
                data-testid={`subtitle-pg-${t.index}`}
                disabled={pgMasked(t.index) || t.playable === false}
                title={t.playable === false ? "Seikou can't show this kind of subtitle yet" : pgMasked(t.index) ? MASKED_TOOLTIP : undefined}
                onClick={() => choose({ kind: 'pg', stream: t.index })}
              >
                {subtitleLabel(t)}
              </button>
            </li>
          ))}
          {textStStyleLabels.length > 0 && (
            <li role="presentation" className="subtitle-group" data-testid="textst-style-group">
              Text style
            </li>
          )}
          {textStStyleLabels.length > 0 && (
            <li role="none">
              <button type="button" role="menuitemradio" aria-checked={textStStyle === null} data-testid="textst-style-default" onClick={() => { close(true); onTextStStyle?.(null); }}>
                As the disc sets it
              </button>
            </li>
          )}
          {textStStyleLabels.map((label, i) => (
            <li key={i} role="none">
              <button type="button" role="menuitemradio" aria-checked={textStStyle === i} data-testid={`textst-style-${i}`} onClick={() => { close(true); onTextStStyle?.(i); }}>
                {label}
              </button>
            </li>
          ))}
          {text && (
            <li role="none">
              <button type="button" role="menuitemradio" aria-checked={selected === 'text'} data-testid="subtitle-text" disabled={offMasked} title={offMasked ? MASKED_TOOLTIP : `${text.files.reduce((n, f) => n + f.cues, 0)} subtitles`} onClick={() => choose({ kind: 'text' })}>
                {text.files.length === 1 ? text.files[0]!.name : `${text.files.length} subtitle files`}
              </button>
            </li>
          )}
          {text?.files.map((f, i) => (
            <li key={`${i}:${f.name}`} role="none" className="subtitle-file" aria-current={showingFile === i ? 'true' : undefined} data-testid={`subtitle-file-${i}`}>
              <span className="subtitle-file-name">{showingFile === i ? '▶ ' : ''}{f.name}</span>
              <select
                aria-label={`Start of ${f.name}`}
                data-testid={`subtitle-start-${i}`}
                value={f.startUs === null ? '' : String(f.startUs)}
                onChange={(e) => onStart(i, e.target.value === '' ? null : Number(e.target.value))}
              >
                {f.startUs !== null && !startChoices(text.episodeStarts, chapters, nowUs).some((c) => c.startUs === f.startUs) && (
                  <option value={String(f.startUs)}>{startLabel(f.startUs, text.episodeStarts, chapters)}</option>
                )}
                {startChoices(text.episodeStarts, chapters, nowUs).map((c) => (
                  <option key={c.label} value={c.startUs === null ? '' : String(c.startUs)}>{c.label}</option>
                ))}
              </select>
              <span className="subtitle-adjust">
                <button type="button" aria-label={`Show ${f.name} earlier`} data-testid={tid('subtitle-offset-minus', i)} onClick={() => onShift(i, -OFFSET_STEP_MS)}>
                  −
                </button>
                <OffsetField name={f.name} offsetMs={f.offsetMs} testId={tid('subtitle-offset', i)} onSet={(ms) => onShift(i, ms - f.offsetMs)} />
                <button type="button" aria-label={`Show ${f.name} later`} data-testid={tid('subtitle-offset-plus', i)} onClick={() => onShift(i, OFFSET_STEP_MS)}>
                  +
                </button>
              </span>
            </li>
          ))}
          {mkvTracks.map((t) => (
            <li key={`${t.source}:${t.track.number}`} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={t.current}
                aria-current={t.current ? 'true' : undefined}
                data-testid="mkv-track"
                data-track={t.track.number}
                disabled={offMasked || t.current}
                title={offMasked ? MASKED_TOOLTIP : t.source}
                onClick={() => {
                  close(true);
                  onPickMkvTrack?.(t);
                }}
              >
                {t.track.name ?? (t.track.language ? languageName(t.track.language) || t.track.language : `Track ${t.track.number}`)}
                {t.track.name && t.track.language ? ` · ${languageName(t.track.language) || t.track.language}` : ''}
              </button>
            </li>
          ))}
          {text && text.missingFonts.length > 0 && (
            <li role="none" className="subtitle-warning" data-testid="subtitle-missing-fonts">
              Missing fonts: {text.missingFonts.join(', ')}
            </li>
          )}
          {hasAss && (
            <li role="none">
              <button type="button" role="menuitem" data-testid="subtitle-add-fonts" onClick={() => { close(false); fontRef.current?.click(); }}>
                Add fonts…
              </button>
            </li>
          )}
          {text && (
            <li role="none" className="subtitle-adjust">
              <span>Size</span>
              <button type="button" aria-label="Smaller subtitles" data-testid="subtitle-size-minus" disabled={scale <= MIN_SUBTITLE_SCALE} onClick={() => onScale(-SCALE_STEP)}>
                −
              </button>
              <output data-testid="subtitle-size">{Math.round(scale * 100)}%</output>
              <button type="button" aria-label="Larger subtitles" data-testid="subtitle-size-plus" disabled={scale >= MAX_SUBTITLE_SCALE} onClick={() => onScale(SCALE_STEP)}>
                +
              </button>
            </li>
          )}
          {text && (
            <li role="none">
              <button type="button" role="menuitem" data-testid="subtitle-remove" onClick={() => { close(true); onRemove(); }}>
                Remove subtitle files
              </button>
            </li>
          )}
          {((stored && stored.items.length > 0) || search) && (
            <li role="presentation" className="subtitle-group" data-testid="subtitle-stored">
              From the NAS
            </li>
          )}
          {stored?.items.map((s) => (
            <li key={s.id} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={stored.activeId === s.id}
                data-testid={`subtitle-stored-${s.id}`}
                disabled={offMasked}
                title={offMasked ? MASKED_TOOLTIP : undefined}
                onClick={() => {
                  close(true);
                  stored.onPick(s);
                }}
              >
                {s.name} · {languageName(s.language) || s.language}
              </button>
            </li>
          ))}
          {search && stored?.items.length === 0 && (
            <li role="none" className="subtitle-group" data-testid="subtitle-stored-none">
              Nothing for this episode
            </li>
          )}
          {search && (
            <li role="none">
              <button ref={toshoRef} type="button" role="menuitem" data-testid="subtitle-tosho" onClick={() => setView('tosho')}>
                Search Anime Tosho…
              </button>
            </li>
          )}
          {batch && <BatchRow row={batch} />}
          <li role="none">
            <button type="button" role="menuitem" data-testid="subtitle-load" onClick={() => { close(false); fileRef.current?.click(); }}>
              Load subtitle files…
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}

/** A season batch's row: what it gets, a bar of the episodes ready, the counts, the failed episodes with why, and Stop (Dismiss once ended). */
function BatchRow({ row }: { readonly row: SubtitleBatch }): ReactElement {
  const sum = batchSummary(row.batch);
  const failures = batchFailures(row.batch);
  const running = row.batch.state === 'running';
  return (
    <li role="none" className="subtitle-batch" data-testid="subtitle-batch">
      <span className="subtitle-batch-main">
        <span className="subtitle-batch-title">{sum.title}</span>
        <button type="button" role="menuitem" onClick={running ? row.onStop : row.onDismiss}>
          {running ? 'Stop' : 'Dismiss'}
        </button>
      </span>
      <progress className="subtitle-progress" aria-label={sum.title} max={Math.max(sum.total, 1)} value={sum.ready} />
      <span className="subtitle-batch-text" data-testid="subtitle-batch-text">
        {sum.text}
      </span>
      {failures.length > 0 && (
        <span className="subtitle-batch-failures">
          {failures.map((f) => (
            <span key={f}>{f}</span>
          ))}
        </span>
      )}
    </li>
  );
}
