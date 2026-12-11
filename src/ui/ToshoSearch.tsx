import { useEffect, useRef, useState, type ReactElement } from 'react';
import type { FansubPickStatus, ToshoReleaseFiles, ToshoSearchResult } from '@seikou/nas/nas-api';
import { PICK_POLL_MS, PICK_STEPS, pickStep } from './nas/fansub-batch-model';
import { fileLabel, releaseDate, releaseLabel, sortTracks, trackLabel, type ToshoFile, type ToshoTrack } from './nas/tosho-search-model';

/** What the Subtitles menu's Anime Tosho search needs from the player (a NAS disc's). */
export interface ToshoSearch {
  /** The search box's first words (defaultQuery). */
  readonly query: string;
  search(q: string): Promise<readonly ToshoSearchResult[]>;
  /** A release's files with their tracks, and the file of the episode playing. */
  release(id: number): Promise<ToshoReleaseFiles>;
  /**
   * Lines a track up on the NAS and loads it as the viewer's pick; true once placed (a failure shows its own notice).
   * `files` are the release's, from which a playlist of several episodes takes each other episode's track.
   */
  /** `matchedFileId` is the release's file for the playlist's (first) episode as the NAS matched it, else null. */
  pick(releaseId: number, fileId: number, track: ToshoTrack, files: readonly ToshoFile[], matchedFileId: number | null): Promise<boolean>;
  /** How many episodes the playing playlist holds, when a pick loads a file for each (more than one); absent otherwise. */
  readonly episodes?: number;
  /** How far the NAS has got with the pick of a file's track on the episode playing (`none` from an older NAS). */
  pickStage(fileId: number, track: number): Promise<FansubPickStatus['stage']>;
  /** How many other episodes of the season a batch of the release's track (by its listed name) would get; 0 offers none. Absent where no season batch is offered (an encoded episode). */
  otherEpisodes?(releaseId: number, trackName: string): Promise<number>;
  /** Starts the batch of the release's track for the season's other episodes; its row then shows in the menu. Absent with `otherEpisodes`. */
  startBatch?(releaseId: number, trackName: string): Promise<void>;
  /** The pick in the text set now, checked in its tracks. */
  readonly active: { readonly fileId: number; readonly track: number } | null;
}

type Step =
  | { readonly kind: 'query' }
  | { readonly kind: 'files'; readonly listed: ToshoReleaseFiles }
  /** `viaFiles`: Back goes to the release's files (no file matched the episode), else to the search. */
  | { readonly kind: 'tracks'; readonly listed: ToshoReleaseFiles; readonly file: ToshoFile; readonly viaFiles: boolean };

type Results = { readonly kind: 'idle' } | { readonly kind: 'loading' } | { readonly kind: 'failed' } | { readonly kind: 'done'; readonly items: readonly ToshoSearchResult[] };

/** What the tracks step says once the other episodes' batch has started. */
const gettingOthers = (count: number): string => (count === 1 ? 'Getting the other episode' : `Getting the other ${count} episodes`);

/** The release's group, as its title's leading bracket names it (else the whole title), for the Back rows. */
const shortName = (r: ToshoSearchResult): string => /^\s*\[([^\]]+)\]/.exec(r.title)?.[1] ?? r.title;

/**
 * The search's steps inside the Subtitles menu (mockup A, one step per view so it fits a phone): the search box and the
 * releases, then the release's files when none matched the episode, then the file's tracks. Each step's first row goes
 * back a step; from the search, back to the menu (`onExit`). Renders the menu's rows (`li`) only.
 */
export function ToshoSearchView({ search, onExit }: { readonly search: ToshoSearch; onExit(): void }): ReactElement {
  const [step, setStep] = useState<Step>({ kind: 'query' });
  const [query, setQuery] = useState(search.query);
  // nothing to search with (no title or disc name): the empty box waits for words
  const [results, setResults] = useState<Results>(search.query.trim() === '' ? { kind: 'idle' } : { kind: 'loading' });
  const [opening, setOpening] = useState<number | null>(null);
  const [openFailed, setOpenFailed] = useState(false);
  /** The pick going now (its row's key, file and track), and the step its bar is at (of PICK_STEPS). */
  const [liningUp, setLiningUp] = useState<{ readonly key: string; readonly fileId: number; readonly track: number } | null>(null);
  const [pickAt, setPickAt] = useState(1);
  /** The track picked here and placed, for the other episodes' button. */
  const [placed, setPlaced] = useState<{ readonly fileId: number; readonly track: number } | null>(null);
  /** The other episodes the NAS counts for a track (keyed `release:file:track`), and what came of starting their batch. */
  const [others, setOthers] = useState<{ readonly key: string; readonly count: number } | null>(null);
  const [batch, setBatch] = useState<{ readonly key: string; readonly state: 'starting' | 'started' | 'failed' } | null>(null);
  const live = useRef(true);
  const asked = useRef(0);
  const boxRef = useRef<HTMLInputElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  /** The release row to focus when the search shows again. */
  const returnTo = useRef<number | null>(null);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const run = (q: string): void => {
    const words = q.trim();
    const n = ++asked.current;
    if (words === '') {
      setResults({ kind: 'idle' });
      return;
    }
    setResults({ kind: 'loading' });
    search.search(words).then(
      (items) => {
        if (live.current && n === asked.current) setResults({ kind: 'done', items });
      },
      (err: unknown) => {
        console.warn('searching Anime Tosho failed', err);
        if (live.current && n === asked.current) setResults({ kind: 'failed' });
      },
    );
  };
  // the first search, with the box's first words, once as the step opens
  useEffect(() => run(search.query), []);

  useEffect(() => {
    if (step.kind !== 'query') {
      backRef.current?.focus();
      return;
    }
    const back = returnTo.current;
    returnTo.current = null;
    const row = back === null ? null : document.querySelector<HTMLButtonElement>(`[data-testid="tosho-release-${back}"]`);
    (row ?? boxRef.current)?.focus();
  }, [step]);

  const open = (r: ToshoSearchResult): void => {
    setOpening(r.id);
    setOpenFailed(false);
    search.release(r.id).then(
      (listed) => {
        if (!live.current) return;
        setOpening(null);
        returnTo.current = r.id;
        const file = listed.files.find((f) => f.id === listed.matchedFileId);
        setStep(file ? { kind: 'tracks', listed, file, viaFiles: false } : { kind: 'files', listed });
      },
      (err: unknown) => {
        console.warn('listing the Anime Tosho release failed', err);
        if (!live.current) return;
        setOpening(null);
        setOpenFailed(true);
      },
    );
  };

  const pick = (listed: ToshoReleaseFiles, file: ToshoFile, t: ToshoTrack): void => {
    // one pick at a time; the rows stay enabled so the focus stays on the one picked
    if (liningUp !== null) return;
    const key = `${file.id}-${t.track}`;
    setLiningUp({ key, fileId: file.id, track: t.track });
    setPickAt(1);
    void search.pick(listed.release.id, file.id, t, listed.files, listed.matchedFileId).then(
      (ok) => {
        if (live.current && ok) setPlaced({ fileId: file.id, track: t.track });
      },
      () => undefined, // the player shows its own notice
    ).finally(() => {
      if (live.current) setLiningUp((p) => (p?.key === key ? null : p));
    });
  };

  // the pick's bar follows the NAS: asked at once, then every second until the pick ends
  useEffect(() => {
    if (liningUp === null) return;
    let on = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = (): void => {
      search.pickStage(liningUp.fileId, liningUp.track).then(
        (stage) => on && setPickAt((at) => pickStep(stage, at)),
        (err: unknown) => console.warn("reading the pick's progress failed", err),
      ).finally(() => {
        if (on) timer = setTimeout(ask, PICK_POLL_MS);
      });
    };
    ask();
    return () => {
      on = false;
      clearTimeout(timer);
    };
  }, [liningUp]);

  // the track in use in the tracks step (placed here, else the player's), whose other episodes the NAS is asked to count
  const inUse =
    step.kind !== 'tracks'
      ? null
      : (() => {
          const at = placed?.fileId === step.file.id ? placed : search.active?.fileId === step.file.id ? search.active : null;
          const t = at && step.file.tracks.find((x) => x.track === at.track);
          return t ? { key: `${step.listed.release.id}:${step.file.id}:${t.track}`, releaseId: step.listed.release.id, name: t.name } : null;
        })();
  const inUseKey = inUse?.key ?? null;
  useEffect(() => {
    if (inUse === null || others?.key === inUse.key || !search.otherEpisodes) return;
    const { key } = inUse;
    search.otherEpisodes(inUse.releaseId, inUse.name).then(
      (count) => live.current && setOthers({ key, count }),
      (err: unknown) => {
        console.warn("counting the season's other episodes failed", err);
        if (live.current) setOthers({ key, count: 0 });
      },
    );
  }, [inUseKey]);

  const getOthers = (releaseId: number, name: string, key: string): void => {
    if (batch?.key === key || !search.startBatch) return;
    setBatch({ key, state: 'starting' });
    search.startBatch(releaseId, name).then(
      () => live.current && setBatch({ key, state: 'started' }),
      (err: unknown) => {
        console.warn('starting the other episodes failed', err);
        if (live.current) setBatch({ key, state: 'failed' });
      },
    );
  };

  const back = (label: string, onClick: () => void): ReactElement => (
    <li role="none" className="tosho-back">
      <button ref={backRef} type="button" role="menuitem" data-testid="tosho-back" onClick={onClick}>
        ‹ {label}
      </button>
    </li>
  );
  const message = (text: string): ReactElement => (
    <li role="none" className="subtitle-group tosho-message" data-testid="tosho-message">
      {text}
    </li>
  );

  if (step.kind === 'files') {
    const toSearch = (): void => setStep({ kind: 'query' });
    return (
      <>
        {back(shortName(step.listed.release), toSearch)}
        {step.listed.files.length === 0 && message('No subtitle tracks in this release')}
        {step.listed.files.map((f) => (
          <li key={f.id} role="none">
            <button type="button" role="menuitem" data-testid={`tosho-file-${f.id}`} onClick={() => setStep({ kind: 'tracks', listed: step.listed, file: f, viaFiles: true })}>
              {fileLabel(f)}
            </button>
          </li>
        ))}
      </>
    );
  }

  if (step.kind === 'tracks') {
    const { listed, file } = step;
    const up = (): void => setStep(step.viaFiles ? { kind: 'files', listed } : { kind: 'query' });
    return (
      <>
        {back(`${shortName(listed.release)} · ${fileLabel(file)}`, up)}
        {sortTracks(file.tracks).map((t) => {
          const key = `${file.id}-${t.track}`;
          return (
            <li key={key} role="none">
              <button
                type="button"
                role="menuitemradio"
                aria-checked={search.active?.fileId === file.id && search.active.track === t.track}
                data-testid={`tosho-track-${key}`}
                aria-busy={liningUp?.key === key}
                onClick={() => pick(listed, file, t)}
              >
                {trackLabel(t)}
              </button>
            </li>
          );
        })}
        {liningUp !== null ? (
          <li role="status" className="subtitle-group tosho-pick" data-testid="tosho-status">
            <progress className="subtitle-progress" aria-label="Subtitle pick" max={PICK_STEPS.length} value={pickAt} aria-valuetext={PICK_STEPS[pickAt - 1]} />
            <span className="tosho-steps">
              {PICK_STEPS.map((name, i) => (
                <span key={name} aria-current={i + 1 === pickAt ? 'step' : undefined}>
                  {name}
                </span>
              ))}
            </span>
          </li>
        ) : (
          message(search.episodes === undefined || file.episode === null ? 'Lined up on this disc as it loads'
            : listed.matchedFileId !== null ? `Pick a track: every one of the ${search.episodes} episodes on this title gets its own file`
            : `Pick the track of the episode on screen: the other ${search.episodes - 1} on this title load with it`)
        )}
        {liningUp === null && inUse !== null && batch?.key === inUse.key && batch.state !== 'starting' ? (
          <li role="status" className="subtitle-group tosho-message" data-testid="tosho-batch-started">
            {batch.state === 'started' ? gettingOthers(others?.key === inUse.key ? others.count : 0) : "Couldn't get the other episodes."}
          </li>
        ) : (
          liningUp === null &&
          inUse !== null &&
          others?.key === inUse.key &&
          others.count > 0 && (
            <li role="none" className="tosho-batch">
              <button type="button" role="menuitem" data-testid="tosho-batch" aria-busy={batch?.key === inUse.key} onClick={() => getOthers(inUse.releaseId, inUse.name, inUse.key)}>
                {others.count === 1 ? 'Also get the other episode' : `Also get the other ${others.count} episodes`}
              </button>
            </li>
          )
        )}
      </>
    );
  }

  return (
    <>
      {back('Search Anime Tosho', onExit)}
      <li role="none" className="tosho-query">
        <form
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            run(query);
          }}
        >
          <input
            ref={boxRef}
            type="search"
            aria-label="Search Anime Tosho"
            data-testid="tosho-query"
            value={query}
            maxLength={200}
            onChange={(e) => setQuery(e.target.value)}
          />
        </form>
      </li>
      {results.kind === 'loading' && message('Searching…')}
      {results.kind === 'failed' && message("Couldn't reach Anime Tosho.")}
      {results.kind === 'done' && results.items.length === 0 && message('No releases found')}
      {openFailed && message("Couldn't list that release.")}
      {results.kind === 'done' &&
        results.items.map((r) => {
          const { text, badge } = releaseLabel(r);
          return (
            <li key={r.id} role="none">
              <button type="button" role="menuitem" className="tosho-release" data-testid={`tosho-release-${r.id}`} disabled={opening !== null} aria-busy={opening === r.id} onClick={() => open(r)}>
                <span className="tosho-release-title">{text}</span>
                {badge && <span className="tosho-badge">{badge}</span>}
                <span className="tosho-sub">{opening === r.id ? 'Loading…' : releaseDate(r)}</span>
              </button>
            </li>
          );
        })}
    </>
  );
}
