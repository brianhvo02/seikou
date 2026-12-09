// SPDX-License-Identifier: LGPL-3.0-or-later
import { titlePart, type EncodeTitle } from '@seikou/nas/encode-title';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError } from '../api';
import type { AniListEntry, ChapterInfo, CheckAnswer, EpisodeTitle, NasPrefill, EpisodeTimes, LibraryDiscInfo, PlaylistDetail, TitleHit } from '../api-types';
import { Player } from '../player/Player';
import { showAt, type PlayerLike } from '../player/use-controller';
import type { AppApi } from './app-api';
import { ChapterList } from './ChapterList';
import { formatLength, NotInLibrary, ScanningLibrary } from './DiscPage';
import { EpisodeTitlePicker } from './EpisodeTitlePicker';
import { aniListIdOf, episodeRows, EXTRA_LABEL, FIRST_EXTRA_LABEL, missingTitles, firstNumberFor, ONLY_EXTRAS_LINE, onlyExtras, renumberFrom, savedExtra, toInfo, withTitles, type EpisodeRow } from './episode-info-model';
import { startGroups } from '../../../src/plan/episode-groups';
import { episodeLengths, episodesOf, fromSpec, normalize, toSpec, type Grouping } from './grouping';
import { SCAN_POLL_MS, useDocumentTitle } from './place';
import { Link, navigate, routeHref, type SeasonRef } from './router';
import { SAVE_DELAY_MS, useInfoDraft, type InfoDraft, type InfoDraftState } from './use-info-draft';

/** What the page needs: the backend client, the engine and the playlist to group. */
export interface EpisodesPageProps {
  /** The backend client. */
  readonly api: AppApi;
  /** The library disc. */
  readonly discKey: string;
  /** Five-digit name of the playlist. */
  readonly playlistId: string;
  /** The page's engine; the player shows the playlist in it. */
  readonly controller: PlayerLike;
  /** The season page this was opened from to check the disc: the crumb and a checked disc lead back there. */
  readonly from?: SeasonRef | undefined;
}

interface Loaded {
  readonly disc: LibraryDiscInfo | null;
  readonly playlist: PlaylistDetail;
}

const EMPTY: Grouping = { splits: new Set(), skipped: new Set() };

/** The grouping a page starts from: the saved record's episode list when it reads for this chapter count, else one episode of everything. */
function initialGrouping(record: PlaylistDetail['record'], chapterCount: number): Grouping {
  return (record !== null ? fromSpec(record.episodeSpec, chapterCount) : null) ?? fromSpec('1-', chapterCount) ?? EMPTY;
}

/** The sentence after "Checked." that says what happened on the NAS; `show` is the show's name when the page knows it. */
function checkLine(answer: CheckAnswer, show: string | null): string {
  switch (answer.nasChoice) {
    case 'saved':
      return `Checked. The NAS now files this disc under ${show ?? 'the title you chose'}.`;
    case 'mixed':
      return 'Checked. The episodes span two shows, so the NAS was left as it is.';
    case 'failed':
      return `Checked. ${answer.message ?? 'The NAS refused the change, giving no reason.'}`;
    default:
      return 'Checked.';
  }
}

/** What a check was made on: the episode list and each episode's title and number (not names, which load later). */
function checkKey(spec: string, titles: Readonly<Record<string, EpisodeTitle>>): string {
  return `${spec}|${Object.entries(titles).map(([k, t]) => `${k}:${titlePart(t.title)}:${t.episode}`).sort().join(',')}`;
}

const chaptersText = (from: number, to: number): string => (from === to ? `chapter ${from}` : `chapters ${from} to ${to}`);

/** A show known only by its id and name (the saved record's), until AniList answers for it. */
const nameOnly = (alId: number, title: string): TitleHit => ({ alId, title, nativeTitle: null, year: null, format: null, episodes: null, poster: null });

/** The rows with AniList's episode titles put into those that have none, from the titles fetched so far. */
function withKnownTitles(rows: readonly EpisodeRow[], titles: Readonly<Record<number, Readonly<Record<number, string>>>>): EpisodeRow[] {
  return rows.map((r) => {
    const id = aniListIdOf(r.title);
    const known = id === null || r.title!.name !== null ? undefined : titles[id];
    return known === undefined ? r : withTitles([r], id!, known)[0]!;
  });
}

/** The quiet line that says whether the chapter names and episode titles are saved. */
function SaveLine({ state }: { readonly state: InfoDraftState }) {
  if (state.status === 'failed') {
    return (
      <p className="error info-save" role="alert">
        Chapter names and episode titles could not be read: {state.loadError}
      </p>
    );
  }
  const { save } = state;
  if (save.kind === 'failed') {
    return (
      <p className="info-save info-save-failed" role="status">
        <span className="error">Not saved: {save.message}</span>
        <button type="button" className="quiet" onClick={state.retry}>
          Retry
        </button>
      </p>
    );
  }
  return (
    <p className="info-save muted" role="status">
      {save.kind === 'saving' ? 'Saving…' : save.kind === 'saved' ? 'Saved' : 'Chapter names and episode titles save as you change them.'}
    </p>
  );
}

/** An episode's Extra box and, when ticked, its label (a remux names the file by it), with the label rule's error beside it. */
function ExtraControl({ row, disabled, onToggle, onLabel }: { readonly row: EpisodeRow; readonly disabled: boolean; readonly onToggle: () => void; readonly onLabel: (label: string) => void }) {
  const refused = row.extra !== null && row.extra !== '' && !EXTRA_LABEL.test(row.extra);
  const errorId = `extra-error-${row.index}`;
  return (
    <div className="episode-extra">
      <label className="check">
        <input type="checkbox" checked={row.extra !== null} disabled={disabled} aria-label={`Episode ${row.index} is an extra`} onChange={onToggle} />
        <span>Extra</span>
      </label>
      {row.extra !== null && (
        <div className="field episode-extra-label">
          <input
            type="text"
            className="filter"
            value={row.extra}
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
            placeholder="NCED1, PV, Menu"
            aria-label={`Extra label for episode ${row.index}`}
            aria-invalid={refused}
            aria-describedby={refused || row.extra === '' ? errorId : undefined}
            onChange={(e) => onLabel(e.target.value)}
          />
          {refused && (
            <span className="error field-error" id={errorId} role="alert">
              Letters, digits, - and _, up to 32, starting with a letter or digit
            </span>
          )}
          {row.extra === '' && (
            <span className="hint" id={errorId}>
              Type a label, such as NCOP1.
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** What a release label may be: 1 to 8 letters or digits; the backend's `RELEASE_LABEL`, repeated because the page never imports the backend. */
const RELEASE_LABEL = /^[A-Za-z0-9]{1,8}$/;

/**
 * The disc's release label (`JPBD`, `USBD`): read when the page opens and saved `SAVE_DELAY_MS` after typing stops
 * (an empty field removes it; text that is not 1 to 8 letters or digits is refused beside the field and not saved;
 * a change still waiting when the page goes is sent then).
 */
function ReleaseLabelField({ api, discKey }: { readonly api: AppApi; readonly discKey: string }) {
  const id = useId();
  const [text, setText] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const waiting = useRef<string | null>(null);
  const refused = text !== '' && !RELEASE_LABEL.test(text);
  const send = useCallback(
    (value: string): void => {
      api.saveDiscLabel(discKey, value === '' ? null : value).then(
        () => setFailure(null),
        (e: unknown) => setFailure(e instanceof Error ? e.message : String(e)),
      );
    },
    [api, discKey],
  );
  useEffect(() => {
    let live = true;
    Promise.resolve()
      .then(() => api.discLabel(discKey))
      .then(
        (label) => {
          if (!live) return;
          setText((t) => (waiting.current === null && t === '' ? (label ?? '') : t));
          setLoaded(true);
        },
        (e: unknown) => {
          if (!live) return;
          setFailure(e instanceof Error ? e.message : String(e));
          setLoaded(true);
        },
      );
    return () => {
      live = false;
    };
  }, [api, discKey]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (waiting.current !== null) send(waiting.current);
    },
    [send],
  );
  const change = (value: string): void => {
    setText(value);
    clearTimeout(timer.current);
    if (value !== '' && !RELEASE_LABEL.test(value)) {
      waiting.current = null;
      return;
    }
    waiting.current = value;
    timer.current = setTimeout(() => {
      waiting.current = null;
      send(value);
    }, SAVE_DELAY_MS);
  };
  return (
    <div className="field release-label">
      <label className="field-label" htmlFor={`${id}-label`}>
        Release label
      </label>
      <input
        id={`${id}-label`}
        type="text"
        className="filter num"
        value={text}
        disabled={!loaded}
        spellCheck={false}
        autoComplete="off"
        placeholder="JPBD"
        aria-invalid={refused}
        aria-describedby={refused ? `${id}-error` : `${id}-hint`}
        onChange={(e) => change(e.target.value)}
      />
      {refused ? (
        <span className="error field-error" id={`${id}-error`} role="alert">
          Letters and digits, up to 8
        </span>
      ) : (
        <span className="hint" id={`${id}-hint`}>
          Names this disc's tracks, such as JPBD or USBD. A disc with a label can take another release's English tracks.
        </span>
      )}
      {failure !== null && (
        <span className="error field-error" role="alert">
          {failure}
        </span>
      )}
    </div>
  );
}

/**
 * The Episodes page: a playlist's chapters grouped into episodes while the playlist plays. The player and the chapter
 * list sit side by side on a wide screen (a click on a chapter shows the playlist from there), with a toggle between
 * chapters that cuts an episode, one per chapter that leaves it out, the `--episodes` text (editable, checked as it is
 * typed; a bad text keeps the last good grouping) and the episodes with their lengths. "Choose subtitles" opens the
 * helper for the grouping, "Queue encode" the queue dialog and "Queue without subtitles" the same dialog with that box ticked. When the playlist has saved subtitle choices
 * for another episode list, a warning says they won't match until the subtitles are chosen again. Each chapter has a
 * name picker and each episode its AniList entry and number (`EpisodeTitlePicker`), saved as the playlist's episode info
 * as they change (`useInfoDraft`); with none saved, the record's show is suggested, numbered from 1. An episode can be
 * marked as an extra with a label, which a remux names it by; an extra needs no title. The disc's release label is
 * typed here too, and every save carries the episode groups the page holds. With no record, the grouping the info
 * saved comes back (before the NAS's suggestion); until the page's grouping is settled (the record's, the saved one,
 * or one the user made), a save keeps the saved groups.
 */
export function EpisodesPage({ api, discKey, playlistId, controller, from }: EpisodesPageProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [scanning, setScanning] = useState(false);
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<{ readonly message: string; readonly unknownDisc: boolean } | null>(null);
  const [grouping, setGrouping] = useState<Grouping>(EMPTY);
  const [text, setText] = useState('');
  const [textError, setTextError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [nasPaired, setNasPaired] = useState(false);
  const [prefill, setPrefill] = useState<NasPrefill | null>(null);
  const [check, setCheck] = useState<
    { readonly kind: 'checking' } | { readonly kind: 'failed'; readonly at: string; readonly message: string } | { readonly kind: 'done'; readonly at: string; readonly answer: CheckAnswer; readonly show: string | null } | null
  >(null);
  // whether the user changed the grouping before the NAS's suggestion arrived
  const groupingTouched = useRef(false);
  const playing = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const info = useInfoDraft(api, discKey, playlistId);
  // the episode list the page holds, which every save of the info carries once the grouping is settled
  const groupsRef = useRef('');
  // whether the page's grouping is the one to save: the record's, the info's saved groups, or the user's own; until
  // then a save keeps the groups the info was loaded with
  const groupingSettled = useRef(false);
  // whether the grouping came from the info's saved groups, which the NAS's suggestion must not replace
  const groupsFromInfo = useRef(false);
  // AniList's answers for the entries on the page: entries (with their next season) and shows picked from a search
  const [entries, setEntries] = useState<Readonly<Record<number, AniListEntry | null>>>({});
  const [hits, setHits] = useState<Readonly<Record<number, TitleHit>>>({});
  const [titles, setTitles] = useState<Readonly<Record<number, Readonly<Record<number, string>>>>>({});
  const asked = useRef({ entries: new Set<number>(), titles: new Set<number>() });
  // entries picked or renumbered here whose episode titles go into the saved choices once AniList gives them
  const titlesWanted = useRef(new Set<number>());
  useDocumentTitle(loaded?.disc ? `${loaded.disc.label} · ${playlistId}` : 'Seikou encoder');

  const fail = (e: unknown): void => {
    setScanning(false);
    setError({ message: e instanceof Error ? e.message : String(e), unknownDisc: e instanceof ApiError && e.code === 'disc-changed' });
  };

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = (): void => {
      setScanning(true);
      timer = setTimeout(() => setTick((t) => t + 1), SCAN_POLL_MS);
    };
    Promise.all([api.library(), api.playlist(discKey, playlistId)]).then(
      ([library, playlist]) => {
        if (!live) return;
        const disc = library.discs.find((d) => d.key === discKey) ?? null;
        setNasPaired(library.nas.paired);
        if (disc === null && library.scanning) return again();
        setScanning(false);
        const start = initialGrouping(playlist.record, playlist.chapters.length);
        if (playlist.record !== null) groupingSettled.current = true;
        setGrouping(start);
        setText(toSpec(episodesOf(start, playlist.chapters.length), playlist.chapters.length));
        setLoaded({ disc, playlist });
      },
      (e: unknown) => {
        if (!live) return;
        if (!(e instanceof ApiError && e.code === 'disc-changed')) return fail(e);
        // the disc may only be missing because the scan has not reached it yet
        api.library().then(
          (library) => {
            if (live) library.scanning ? again() : fail(e);
          },
          () => {
            if (live) fail(e);
          },
        );
      },
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [api, discKey, playlistId, tick]);

  // with no record and nothing touched, the grouping the info saved is the page's, once both have loaded; info saved
  // without groups (or with groups that no longer fit) opens on the grouping pairing reads from it, each titled or extra
  // chapter running to the next (`startGroups`), and with none of those the page waits for the user's grouping
  const infoReady = info.status === 'ready';
  const savedGroups = infoReady ? info.draft.groups : undefined;
  useEffect(() => {
    if (loaded === null || !infoReady || groupingSettled.current) return;
    if (loaded.playlist.record !== null || groupingTouched.current) {
      groupingSettled.current = true;
      return;
    }
    const count = loaded.playlist.chapters.length;
    const saved = savedGroups === undefined ? null : fromSpec(savedGroups, count);
    const starts = startGroups([...Object.keys(info.draft.titles), ...Object.keys(info.draft.extras)], count);
    const next = saved ?? (starts.length === 0 ? null : fromSpec(toSpec(starts, count), count));
    if (next === null) return;
    groupingSettled.current = true;
    groupsFromInfo.current = true;
    setGrouping(next);
    setText(toSpec(episodesOf(next, count), count));
    groupsRef.current = toSpec(episodesOf(next, count), count);
  }, [loaded, infoReady, savedGroups]);

  // a NAS disc with no saved titles: suggest what the NAS lists for it (never saved until the user changes or checks)
  const noTitlesSaved = Object.keys(info.draft.titles).length === 0;
  const savedRecord = loaded?.playlist.record != null;
  const asking = loaded !== null && nasPaired && infoReady && noTitlesSaved;
  useEffect(() => {
    if (!asking) return;
    let live = true;
    Promise.resolve()
      .then(() => api.nasPrefill(discKey, playlistId))
      .then(
        (got) => {
          if (!live) return;
          setPrefill(got);
          // the grouping of the NAS's episode count, when nothing else has set one
          if (got.episodeSpec !== null && !savedRecord && !groupingTouched.current && !groupsFromInfo.current) {
            const count = loadedCount.current;
            const next = fromSpec(got.episodeSpec, count);
            if (next !== null) {
              setGrouping(next);
              setText(toSpec(episodesOf(next, count), count));
            }
          }
        },
        () => {
          // a suggestion only: the page goes without it
        },
      );
    return () => {
      live = false;
    };
  }, [asking, api, discKey, playlistId, savedRecord]);

  const chapterCount = loaded?.playlist.chapters.length ?? 0;
  const loadedCount = useRef(0);
  loadedCount.current = chapterCount;
  const nasSuggestion = useMemo(() => (prefill !== null && prefill.title !== null && prefill.episodes.length > 0 ? { title: prefill.title, episodes: prefill.episodes } : null), [prefill]);
  const recordShow = loaded?.playlist.record?.anilist ?? null;
  groupsRef.current = toSpec(episodesOf(grouping, chapterCount), chapterCount);
  const rows = useMemo(() => {
    const starts = episodesOf(grouping, chapterCount).map((e, i) => ({ index: i + 1, first: e.from }));
    const saved = info.status === 'ready' ? { ...info.draft, savedAt: '' } : null;
    return withKnownTitles(episodeRows(starts, saved, recordShow, nasSuggestion), titles);
  }, [grouping, chapterCount, info.status, info.draft, recordShow, nasSuggestion, titles]);
  const ids = [...new Set(rows.flatMap((r) => aniListIdOf(r.title) ?? []))].sort((a, b) => a - b).join(',');

  // look up every entry on the page once: its name, cover and next season, and its episode titles
  useEffect(() => {
    if (ids === '') return;
    for (const id of ids.split(',').map(Number)) {
      if (!asked.current.entries.has(id)) {
        asked.current.entries.add(id);
        Promise.resolve()
          .then(() => api.aniListEntry(id))
          .then(
            (entry) => setEntries((m) => ({ ...m, [id]: entry })),
            () => setEntries((m) => ({ ...m, [id]: null })),
          );
      }
      if (!asked.current.titles.has(id)) {
        asked.current.titles.add(id);
        // a failed lookup leaves the titles empty; it is not worth an error on the page
        Promise.resolve()
          .then(() => api.aniListEpisodes(id))
          .then(
            (got) => setTitles((m) => ({ ...m, [id]: got })),
            () => setTitles((m) => ({ ...m, [id]: {} })),
          );
      }
    }
  }, [api, ids]);

  // titles that arrive for an entry picked here go into the saved choices
  const { update: updateDraft } = info;
  const update = useCallback(
    (change: (draft: InfoDraft) => InfoDraft): void => updateDraft((d) => ({ ...change(d), groups: groupingSettled.current ? groupsRef.current : d.groups })),
    [updateDraft],
  );
  useEffect(() => {
    for (const id of [...titlesWanted.current]) {
      const known = titles[id];
      if (known === undefined) continue;
      titlesWanted.current.delete(id);
      update((d) => {
        const titles = Object.fromEntries(
          Object.entries(d.titles).map(([k, a]) => [k, aniListIdOf(a) === id && a.name === null ? { ...a, name: known[a.episode] ?? null } : a]),
        );
        return { ...d, titles };
      });
    }
  }, [titles, update]);

  const shown = useMemo(() => ({ discKey, playlistId }), [discKey, playlistId]);
  const ready = loaded !== null && loaded.disc !== null;
  useEffect(() => {
    if (!ready) return;
    let live = true;
    showAt(controller, api, shown, 0).catch((e: unknown) => {
      if (live) fail(e);
    });
    return () => {
      live = false;
    };
  }, [ready, controller, api, shown]);

  if (scanning) return <ScanningLibrary />;
  if (error !== null) {
    if (error.unknownDisc) return <NotInLibrary />;
    return (
      <main className="content wide">
        <p className="error" role="alert">
          {error.message}
        </p>
        <p>
          <Link to={{ kind: 'disc', discKey }}>Back to the disc</Link>
        </p>
      </main>
    );
  }
  if (loaded === null) {
    return (
      <main className="content wide">
        <p className="muted">Reading the playlist…</p>
      </main>
    );
  }
  const { disc, playlist } = loaded;
  if (disc === null) return <NotInLibrary />;

  const { chapters } = playlist;
  const count = chapters.length;
  const episodes = episodesOf(grouping, count);
  const spec = toSpec(episodes, count);
  const lengths = episodeLengths(episodes, chapters.map((c) => c.lengthMs));
  const recordCanon = playlist.record === null ? null : fromSpec(playlist.record.episodeSpec, count);
  const recordSpec = playlist.record === null ? null : recordCanon === null ? playlist.record.episodeSpec : toSpec(episodesOf(recordCanon, count), count);
  const mismatch = recordSpec !== null && recordSpec !== spec;

  const apply = (next: Grouping): void => {
    groupingTouched.current = true;
    groupingSettled.current = true;
    const clean = normalize(next, count);
    setGrouping(clean);
    setText(toSpec(episodesOf(clean, count), count));
    setTextError(false);
    groupsRef.current = toSpec(episodesOf(clean, count), count);
    update((d) => d);
  };
  const toggle = (set: ReadonlySet<number>, n: number): Set<number> => {
    const next = new Set(set);
    if (!next.delete(n)) next.add(n);
    return next;
  };
  const type = (value: string): void => {
    groupingTouched.current = true;
    groupingSettled.current = true;
    setText(value);
    const parsed = fromSpec(value, count);
    if (parsed === null) {
      setTextError(true);
      return;
    }
    setTextError(false);
    setGrouping(parsed);
    groupsRef.current = toSpec(episodesOf(parsed, count), count);
    update((d) => d);
  };
  const seek = (c: ChapterInfo): void => {
    showAt(controller, api, shown, c.startMs * 1000).catch(fail);
  };
  const editable = info.status === 'ready';
  /** Saves `next` as the episodes' titles; every row is written, a suggestion included. */
  const saveRows = (next: readonly EpisodeRow[]): void => {
    for (const r of next) {
      const id = aniListIdOf(r.title);
      if (id !== null && r.title!.name === null && titles[id] === undefined) titlesWanted.current.add(id);
    }
    update((d) => ({ ...d, titles: toInfo(withKnownTitles(next, titles), {}, d.titles).titles }));
  };
  const nameChapter = (n: number, name: string): void => {
    update((d) => {
      const chapterNames = { ...d.chapterNames };
      if (name === '') delete chapterNames[String(n)];
      else chapterNames[String(n)] = name;
      return { ...d, chapterNames, titles: toInfo(rows, {}, d.titles).titles };
    });
  };
  /** Marks a row as an extra (the playlist's first extra offered `NCOP1`; with any label already held, kept ones of other groupings included, no label) or unmarks it. */
  const toggleExtra = (row: EpisodeRow): void => {
    update((d) => {
      const extras = { ...d.extras };
      const key = String(row.firstChapter);
      if (key in extras) delete extras[key];
      else extras[key] = Object.keys(d.extras).length > 0 ? '' : FIRST_EXTRA_LABEL;
      return { ...d, extras };
    });
  };
  const labelExtra = (row: EpisodeRow, label: string): void => {
    update((d) => ({ ...d, extras: { ...d.extras, [String(row.firstChapter)]: label } }));
  };
  const pickEntry = (i: number, hit: TitleHit): void => {
    setHits((m) => ({ ...m, [hit.alId]: hit }));
    saveRows(renumberFrom(rows, i, hit.alId, firstNumberFor(rows, i, hit.alId)));
  };
  const pickTitle = (i: number, title: EncodeTitle, showName: string): void => {
    saveRows(renumberFrom(rows, i, title, firstNumberFor(rows, i, title), showName));
  };
  const renumber = (i: number, episode: number): void => {
    const t = rows[i]?.title ?? null;
    if (t !== null) saveRows(renumberFrom(rows, i, t.title, episode, t.showName ?? null));
  };
  const showOf = (id: number): TitleHit | null => entries[id] ?? hits[id] ?? (recordShow !== null && recordShow.id === id ? nameOnly(id, recordShow.title) : null);
  /** The next season to offer a row: of its own entry, else of the episode before's. */
  const sequelFor = (i: number): TitleHit | null => {
    const own = aniListIdOf(rows[i]?.title ?? null) ?? aniListIdOf(rows[i - 1]?.title ?? null);
    return own === null ? null : (entries[own]?.sequel ?? null);
  };

  /** What the page holds now, so a result line for an earlier state is not shown for a changed one. */
  const stateKey = checkKey(spec, info.draft.titles);
  const canCheck = episodes.length > 0 && editable && !mismatch && missingTitles(rows).length === 0 && !onlyExtras(rows) && check?.kind !== 'checking';
  const markChecked = (): void => {
    setCheck({ kind: 'checking' });
    const at = checkKey(spec, toInfo(rows, {}, info.draft.titles).titles);
    // every row is saved first, a suggestion included: the backend checks the titles it holds
    saveRows(rows);
    const firstRow = rows.find((r) => r.title !== null && !savedExtra(r))?.title ?? null;
    const id = aniListIdOf(firstRow);
    const show = firstRow === null ? null : (firstRow.showName ?? (id === null ? null : showOf(id)?.title ?? null));
    info
      .flush()
      .then(() => api.checkPlaylist(discKey, playlistId, spec))
      .then(
        (answer) => setCheck({ kind: 'done', at, answer, show }),
        (e: unknown) => setCheck({ kind: 'failed', at, message: e instanceof Error ? e.message : String(e) }),
      );
  };

  const chooseSubtitles = (): void => {
    setBusy(true);
    api.createSession(discKey, playlistId, spec).then(
      (id) => navigate(routeHref({ kind: 'helper', sessionId: id }, location.search)),
      (e: unknown) => {
        setBusy(false);
        fail(e);
      },
    );
  };
  const encodeWithout = (): void => {
    navigate(routeHref({ kind: 'queueNew', discKey, playlistId, spec, noSubtitles: true }, location.search));
  };
  const queueEncode = (): void => {
    navigate(routeHref({ kind: 'queueNew', discKey, playlistId, spec, noSubtitles: false }, location.search));
  };

  const whole: EpisodeTimes = {
    index: 1,
    startUs: 0,
    durationUs: playlist.durationMs * 1000,
    chapters: chapters.map((c) => ({ startUs: c.startMs * 1000 })),
  };
  const usable = episodes.length > 0;
  let currentIndex: number | null = null;
  for (const c of chapters) if (c.startMs * 1000 <= playing.timeUs) currentIndex = c.index;

  return (
    <main className="content wide episodes-page">
      <p className="crumb">
        {from !== undefined ? (
          <Link to={{ kind: 'season', ...from }}>Back to the season</Link>
        ) : (
          <>
            <Link to={{ kind: 'library' }}>Library</Link> / <Link to={{ kind: 'disc', discKey }}>{disc.label}</Link>
          </>
        )}
      </p>
      <h1 className="page-title disc-title">{disc.label}</h1>
      <p className="muted">
        Playlist <span className="num">{playlistId}</span>, <span className="num">{formatLength(playlist.durationMs)}</span>, {count}{' '}
        {count === 1 ? 'chapter' : 'chapters'}
      </p>
      <ReleaseLabelField api={api} discKey={discKey} />
      <div className="episodes-layout">
        <div className="episodes-watch">
          <Player controller={controller} episode={whole} label={`Playlist ${playlistId} preview`} />
          <div className="episodes-form">
            <label className="episodes-spec-label" htmlFor="episodes-spec">
              Episodes
            </label>
            <input
              id="episodes-spec"
              className="filter episodes-spec num"
              value={text}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={textError}
              aria-describedby="episodes-spec-help"
              onChange={(e) => type(e.target.value)}
            />
            <p id="episodes-spec-help" className={textError ? 'error' : 'muted'}>
              {textError
                ? `Not an episode list for ${count} chapters. Write chapter runs such as 1-4,5-8 or 1-4,5- (the last can end open); the episodes below are the last good list.`
                : 'Group chapters into episodes: 1-4,5-8 makes two episodes, and 1-4,5- runs the second to the last chapter.'}
            </p>
            {mismatch && (
              <p className="warn" role="status">
                Subtitle choices are saved for episodes {recordSpec}. They won't match these episodes unless the subtitles are chosen again.
              </p>
            )}
            {usable ? (
              <ol className="episode-summary" aria-label="Episodes made">
                {episodes.map((e, i) => {
                  const row = rows[i];
                  return (
                    <li key={e.from}>
                      <div className="episode-head">
                        <span className="episode-name">Episode {i + 1}</span>
                        <span className="num">{formatLength(lengths[i] ?? 0)}</span>
                        <span className="muted">{chaptersText(e.from, e.to)}</span>
                      </div>
                      {row !== undefined && <ExtraControl row={row} disabled={!editable} onToggle={() => toggleExtra(row)} onLabel={(label) => labelExtra(row, label)} />}
                      {row !== undefined && row.extra !== null && EXTRA_LABEL.test(row.extra) && <p className="hint">An extra needs no episode number</p>}
                      {row !== undefined && (
                        <EpisodeTitlePicker
                          api={api}
                          row={row}
                          show={aniListIdOf(row.title) === null ? null : showOf(aniListIdOf(row.title)!)}
                          sequel={sequelFor(i)}
                          disabled={!editable || row.extra !== null}
                          nasPaired={nasPaired}
                          onPick={(hit) => pickEntry(i, hit)}
                          onPickTitle={(title, showName) => pickTitle(i, title, showName)}
                          onNumber={(n) => renumber(i, n)}
                        />
                      )}
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="muted">
                {count === 0 ? 'This playlist has no chapters to group.' : 'No chapter is kept. Untick Skip on a chapter to make an episode.'}
              </p>
            )}
            {usable && <SaveLine state={info} />}
            {usable && nasPaired && (
              <div className="check-box">
                <button type="button" className="quiet" disabled={!canCheck} onClick={markChecked} aria-describedby="check-result">
                  {check?.kind === 'checking' ? 'Checking…' : 'Mark checked'}
                </button>
                <p id="check-result" className={check?.kind === 'failed' ? 'error' : 'muted'} role="status">
                  {mismatch
                    ? `The saved subtitles were made for episodes grouped as ${recordSpec}. Group them that way, or line up the subtitles again.`
                    : check === null || check.kind === 'checking'
                    ? onlyExtras(rows)
                      ? ONLY_EXTRAS_LINE
                      : missingTitles(rows).length > 0
                      ? 'Every episode needs a title and a number first.'
                      : 'Confirms these episodes and titles, and files the disc under them on the NAS when they differ.'
                    : check.at !== stateKey
                      ? 'Changed since it was checked.'
                      : check.kind === 'failed'
                        ? check.message
                        : checkLine(check.answer, check.show)}
                </p>
                {from !== undefined && check?.kind === 'done' && check.at === stateKey && (
                  <p>
                    <Link to={{ kind: 'season', ...from }}>Back to the season</Link>
                  </p>
                )}
              </div>
            )}
            <div className="actions">
              <button type="button" className="primary" disabled={!usable || busy} onClick={chooseSubtitles}>
                Choose subtitles
              </button>
              <button type="button" className="quiet" disabled={!usable || busy} onClick={queueEncode}>
                Queue encode
              </button>
              <button type="button" className="quiet" disabled={!usable || busy} onClick={encodeWithout}>
                Queue without subtitles
              </button>
            </div>
          </div>
        </div>
        <ChapterList
          chapters={chapters}
          grouping={normalize(grouping, count)}
          episodes={episodes}
          currentIndex={currentIndex}
          onSeek={seek}
          onToggleSplit={(n) => apply({ ...grouping, splits: toggle(grouping.splits, n) })}
          onToggleSkip={(n) => apply({ ...grouping, skipped: toggle(grouping.skipped, n) })}
          names={info.draft.chapterNames}
          namesDisabled={!editable}
          onName={nameChapter}
        />
      </div>
    </main>
  );
}
