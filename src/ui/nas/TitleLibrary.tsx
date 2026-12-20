import { seasonBefore } from './release-model';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { EditionSummary, SeasonDetail, TitleDetail, TitleKind, TitleSummary } from '@seikou/nas/nas-api';
import { EditionReloadError, pickKey as editionPickKey } from './edition-model';
import { FormatBadges } from './DynamicRangeBadge';
import { LanguageMarks } from './LanguageMarks';
import { languageChips } from './language-model';
import type { PlayerController } from '@seikou/engine/controller/player-controller';
import { AdminScreen } from './AdminScreen';
import { artistIndex, artistNames, groupArtists, searchArtists, type ArtistGroup } from './artist-model';
import type { MusicOwner } from './ArtistPage';
import { AlphabetRail } from './AlphabetRail';
import { ContinueRow } from './ContinueRow';
import { HiddenScreen } from './HiddenScreen';
import { discCountText, discTotal } from './library-model';
import { rememberedFolder } from './LibraryScreen';
import { MusicScreen } from './MusicScreen';
import { NasHttpError, type NasClient } from './nas-client';
import { useNasRoute, type NasHistory } from './nas-history';
import { nasRoutePath, seasonIdOf, seasonKeyOf, type NasRoute } from './nas-route';
import { Poster } from './Poster';
import type { PlayingRoute } from './playing-route';
import type { PlaceSaver } from '../place-saver';
import { Preflight, type PreflightDisc } from './Preflight';
import { preflightDisc, SeasonScreen } from './SeasonScreen';
import type { EpisodePart } from './resume-model';
import { SeriesScreen } from './SeriesScreen';
import { ENGLISH_KEYS, englishKey, firstOfEach, japaneseOrder, KANA_ROWS, kanaRow } from './title-index';
import type { OwnerFiling } from './FileDifferently';
import { displayName, emptyLibraryText, recentlyAdded, searchTitles, seasonLabel, secondaryName, shelf, watchable, watchableLabel } from './title-model';
import { UnsortedScreen } from './UnsortedScreen';
import { FoldSection } from './FoldSection';
import { FilterBar } from './FilterBar';
import { FilterLine } from './FilterLine';
import { FilterMarker } from './FilterMarker';
import type { WatchScrolledPast } from './scrolled-past';
import { detailMatches, filterTitles, filtersAvailable } from './filter-model';
import { anyFilter, writeOfferFilters, type OfferFilters } from '@seikou/nas/offers';
import { nameLang } from '../name-lang';

interface TitleLibraryProps {
  readonly nas: NasClient;
  readonly controller: PlayerController;
  /** The screen shown is the address bar's route; every move goes through it. */
  readonly history: NasHistory;
  /** Kept current by playback once a pre-flight here launches a disc. */
  readonly playingRoute: PlayingRoute;
  /** Saves the place of the disc Play opens. */
  readonly places: PlaceSaver;
  /** A pre-flight here is launching its disc: its play route is about to be pushed, with this screen still shown. */
  readonly onLaunch: () => void;
  /** From `GET me`: owners get the settings and the Unsorted shelf. */
  readonly owner: boolean;
  /** This device is no longer an owner (the NAS refused the settings): the caller asks `me` again. */
  readonly onOwnerLost?: () => void;
  /** The title routes answered 404 to this guest (the gate closed since `me` answered): the caller shows the folders. */
  readonly onGateClosed: () => void;
  /** The open title answered 404 on a link (no app entry behind it): the caller shows its not-found screen. */
  readonly onTitleMissing: (path: string) => void;
  readonly onClose: () => void;
  /** How the filter row is watched for scrolling off under the pinned header; the browser's unless a test passes a fake. */
  readonly watchFilterRow?: WatchScrolledPast;
}

type Shelf = TitleKind | 'unsorted';

const LIBRARY: NasRoute = { kind: 'library', shelf: null, q: '', filters: {} };
/** No filter set. */
const NO_FILTERS: OfferFilters = {};
/**
 * The filters a route carries: the library's, a title's and those of the screens under it; none on any other. The
 * Music shelf keeps them in its address, for the shelves it goes back to, but they count as not set there.
 */
function filtersOf(route: NasRoute | null): OfferFilters {
  if (route?.kind === 'library') return route.shelf === 'music' ? NO_FILTERS : route.filters;
  return route !== null && (route.kind === 'title' || route.kind === 'season' || route.kind === 'extras') ? route.filters : NO_FILTERS;
}
/** The filters a route keeps in its address, the Music shelf's too: what a shelf chip carries to the next shelf. */
function keptFilters(route: NasRoute | null): OfferFilters {
  return route?.kind === 'library' ? route.filters : filtersOf(route);
}
/** The filters as their query string, `''` with none set: what a title's detail is cached and compared by. */
function filterQuery(filters: OfferFilters): string {
  const params = new URLSearchParams();
  writeOfferFilters(params, filters);
  return params.toString();
}
const MUSIC_SHELF: NasRoute = { kind: 'library', shelf: 'music', q: '', filters: {} };
const HEADING = '[data-focus-heading]';
/** The search goes into the address bar this long after the last keystroke. */
const SEARCH_WRITE_DELAY_MS = 300;
const byAttr = (name: string, value: string): string => `[${name}="${CSS.escape(value)}"]`;

/** The item on the screen below `route` that opens it, which takes focus when going back from it. */
function openerOf(route: NasRoute): string | null {
  switch (route.kind) {
    case 'title':
      return `button${byAttr('data-title-id', route.titleId)}`;
    case 'artist':
      return `button${byAttr('data-artist-id', route.artistId)}`;
    case 'season':
      return byAttr('data-season-id', seasonIdOf(route.titleId, route.seasonKey));
    case 'extras':
      return '[data-testid="extras-row"]';
    case 'unsorted':
      return '[data-shelf="unsorted"]';
    case 'hidden':
      return '[data-testid="open-hidden"]';
    case 'settings':
      return '[data-testid="nas-settings"]';
    default:
      return null;
  }
}

const SHELVES: readonly { readonly id: Shelf; readonly label: string }[] = [
  { id: 'series', label: 'Series' },
  { id: 'movie', label: 'Movies' },
  { id: 'music', label: 'Music' },
  { id: 'unsorted', label: 'Unsorted' },
];

/** A title's seasons' ids, the same array for the same detail (a season screen's memo depends on it). */
const seasonIdCache = new WeakMap<TitleDetail, readonly string[]>();
function seasonIdsOf(detail: TitleDetail): readonly string[] {
  let ids = seasonIdCache.get(detail);
  if (!ids) seasonIdCache.set(detail, (ids = detail.seasons.map((s) => s.id)));
  return ids;
}

/**
 * What the library fetched this session (the title list and each title's detail), per NAS client, so leaving and
 * coming back, or going back from a title, doesn't fetch again.
 */
const sessionCache = new WeakMap<NasClient, { titles?: Promise<TitleSummary[]>; details: Map<string, Promise<TitleDetail>> }>();
function cacheOf(nas: NasClient): { titles?: Promise<TitleSummary[]>; details: Map<string, Promise<TitleDetail>> } {
  let cache = sessionCache.get(nas);
  if (!cache) sessionCache.set(nas, (cache = { details: new Map() }));
  return cache;
}
/** A cached request, forgotten if it fails so the next visit asks again. */
function cached<T>(get: () => Promise<T> | undefined, set: (p: Promise<T> | undefined) => void, load: () => Promise<T>): Promise<T> {
  const hit = get();
  if (hit) return hit;
  const p = load();
  set(p);
  p.catch(() => {
    if (get() === p) set(undefined);
  });
  return p;
}
const loadTitles = (nas: NasClient): Promise<TitleSummary[]> => {
  const c = cacheOf(nas);
  return cached(() => c.titles, (p) => (c.titles = p), () => nas.titles());
};
/** A title's detail, asked for with `filters` (each set of filters its own entry). */
const loadTitle = (nas: NasClient, id: string, filters: OfferFilters): Promise<TitleDetail> => {
  const { details } = cacheOf(nas);
  const key = `${id}?${filterQuery(filters)}`;
  return cached(() => details.get(key), (p) => (p ? details.set(key, p) : details.delete(key)), () => nas.title(id, filters));
};
/** After a change to one title: its details, with any filters, are fetched again. */
const forgetTitle = (nas: NasClient, id: string): void => {
  const { details } = cacheOf(nas);
  for (const key of [...details.keys()]) if (key.startsWith(`${id}?`)) details.delete(key);
};
/** After an owner change: the titles and their details are fetched again. */
const forgetTitles = (nas: NasClient): void => {
  const c = cacheOf(nas);
  c.titles = undefined;
  c.details.clear();
};

/** While the first matching run fills an empty library, owners see its progress refreshed this often. */
const PROGRESS_POLL_MS = 10_000;

/** Title routes answer 404 to a guest once the gate is closed. */
const isGateClosed = (err: unknown): boolean => err instanceof NasHttpError && err.status === 404;
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Pseudo-season holding a title's own extras, shown like a season without episodes. */
const extrasSeason = (d: TitleDetail): SeasonDetail => ({ id: `${d.title.id}#extras`, label: 'Extras', number: null, seasonNumber: null, part: null, joins: null, prequelId: null, seriesId: d.seriesId, discs: d.extras, episodes: null, extras: [], editions: [] });

/** A title card's or row's title and what it opens. */
interface TitleCardProps {
  readonly nas: NasClient;
  readonly title: TitleSummary;
  readonly onOpen: (id: string) => void;
  /** The alphabet bar key this title is the first of, in the list's order: where a tap on that key jumps. */
  readonly jump?: string;
}

/** A title's languages as two-letter chips, filled for audio and outlined for subtitles; nothing when none is known. */
function LanguageChips({ languages }: { readonly languages: TitleSummary['languages'] }): ReactElement | null {
  const chips = languageChips(languages);
  if (chips.length === 0) return null;
  return (
    <span className="title-language-chips" data-testid="title-language-chips">
      {chips.map((c) => (
        <span key={`${c.kind}:${c.code}`} className={`language-chip language-chip-${c.kind}`} title={c.label}>
          {c.code}
          <span className="visually-hidden"> {c.label}</span>
        </span>
      ))}
    </span>
  );
}

/** A title as a poster card of the library grid: its poster, name, native name, HDR badge and languages. */
export function TitleCard({ nas, title, onOpen, jump }: TitleCardProps): ReactElement {
  const name = displayName(title);
  const native = secondaryName(title);
  return (
    <li>
      <button type="button" className="title-card" data-testid="title-card" data-name={name} data-title-id={title.id} data-jump={jump} onClick={() => onOpen(title.id)}>
        <Poster nas={nas} artId={title.poster} name={name} size="large" className="title-poster" />
        <span className="title-card-name" lang={nameLang(name)}>
          {name}
        </span>
        <FormatBadges range={title.dynamicRange} threeD={title.threeD} dvd={title.dvd} />
        <LanguageChips languages={title.languages} />
        {native && (
          <span className="title-muted title-card-native" lang="ja">
            {native}
          </span>
        )}
      </button>
    </li>
  );
}

/** A title as a row of the library list: its thumbnail, name, native name, HDR badge and languages. */
export function TitleRow({ nas, title, onOpen, jump, kindTag }: TitleCardProps & { /** In a list of series and movies together: a movie says so. */ readonly kindTag?: boolean }): ReactElement {
  const name = displayName(title);
  const native = secondaryName(title);
  return (
    <li>
      <button type="button" className="title-row" data-testid="title-row" data-name={name} data-title-id={title.id} data-jump={jump} onClick={() => onOpen(title.id)}>
        <Poster nas={nas} artId={title.poster} name={name} size="small" className="title-thumb" />
        <span className="title-row-text">
          <span className="title-row-name" lang={nameLang(name)}>
            {name}
          </span>
          {native && (
            <span className="title-muted" lang="ja">
              {native}
            </span>
          )}
          <FormatBadges range={title.dynamicRange} threeD={title.threeD} dvd={title.dvd} />
          <LanguageMarks languages={title.languages} max={Infinity} />
        </span>
        {kindTag && title.kind === 'movie' && <span className="title-kind" data-testid="title-kind">Movie</span>}
        <span className="title-chevron" aria-hidden="true">›</span>
      </button>
    </li>
  );
}

/** The NAS by title: search, shelves, recently added and A–Z, then a title's seasons and discs. */
export function TitleLibrary({ nas, controller, history, playingRoute, places, onLaunch, owner, onOwnerLost, onGateClosed, onTitleMissing, onClose, watchFilterRow }: TitleLibraryProps): ReactElement {
  const routed = useNasRoute(history);
  // The play route a pre-flight here pushed keeps the screen it was opened on (and the pre-flight on it).
  const beforePlay = useRef<NasRoute>(LIBRARY);
  const onPlayRoute = routed?.kind === 'play';
  if (routed !== null && !onPlayRoute && routed.kind !== 'folders') beforePlay.current = routed;
  const route: NasRoute = routed === null || routed.kind === 'folders' ? LIBRARY : onPlayRoute ? beforePlay.current : routed;
  const routeKey = nasRoutePath(route);
  const query = route.kind === 'library' ? route.q : '';
  /**
   * The search field's text. The route takes it 300 ms after the last keystroke, or when the field loses focus: Safari
   * refuses more than about 100 history changes in 30 s, so not every keystroke can be one.
   */
  const [draft, setDraft] = useState(query);
  const searchTimer = useRef<number | null>(null);
  const cancelSearchWrite = (): void => {
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    searchTimer.current = null;
  };
  // The route changed (Back, Forward or a link): a write still pending was for the entry that is gone.
  useEffect(() => {
    cancelSearchWrite();
    setDraft(query);
  }, [query, routeKey]);
  useEffect(() => cancelSearchWrite, []);
  /** Puts `q` in the address bar, if the library is still the screen shown. */
  const writeSearch = (q: string, shelf: TitleKind | null): void => {
    cancelSearchWrite();
    const current = history.route();
    if (current?.kind === 'library') history.replace({ kind: 'library', shelf, q, filters: current.filters });
  };
  const picked = route.kind === 'library' ? route.shelf : null;
  /** The open title, and its open season, or 'extras' for its own extras. */
  const openId = route.kind === 'title' || route.kind === 'season' || route.kind === 'extras' ? route.titleId : null;
  const seasonKey = route.kind === 'season' ? route.seasonKey : route.kind === 'extras' ? 'extras' : null;
  const ownerOnly = route.kind === 'unsorted' || route.kind === 'hidden' || route.kind === 'settings';
  const [titles, setTitles] = useState<TitleSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unsorted, setUnsorted] = useState<number | null>(null);
  /** How many discs the NAS holds, each once, from its top folder's listing; null until it answers, or when it can't. */
  const [discs, setDiscs] = useState<number | null>(null);
  /** Whether the NAS has a TMDB key (owners' searches skip TMDB without one). */
  const [tmdb, setTmdb] = useState(false);
  /** The matching run's progress, for an owner's empty library. */
  const [progress, setProgress] = useState<{ running: boolean; groupsDone: number; groupsTotal: number; filed: number; music: number } | null>(null);
  /** Bumped after an owner change, so the titles and the Unsorted count are fetched again. */
  const [version, setVersion] = useState(0);
  /**
   * The open title's detail, with the id and the filters it was fetched for: the filter line and the marks always say
   * what this detail was asked with, while a detail for other filters is on its way.
   */
  const [loaded, setLoaded] = useState<{ id: string; filters: OfferFilters; detail: TitleDetail } | null>(null);
  /**
   * Titles the person chose an edition of by hand on this visit: an entry of theirs with filters, reached again by Back
   * or Forward, loses the filters in place, so it shows the pick. Opening the title anew from a list carries them again.
   */
  const handPicked = useRef(new Set<string>());
  /** The title and version the detail was last asked for: a change of filters alone keeps the detail shown until the next arrives. */
  const lastAsked = useRef<{ id: string | null; version: number } | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  /** An owner's title that answered 404 (its last disc filed differently): its screens are left, back to the library. */
  const [gone, setGone] = useState<string | null>(null);
  /** The disc whose pre-flight is open, at an episode's playlist, with the title it was opened from. */
  const [selected, setSelected] = useState<{ disc: PreflightDisc; playlistId?: string; part?: EpisodePart; title?: { id: string; name: string } } | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  /** The indexed list's order: A–Z by the displayed name, or gojūon by reading; the alphabet bar last used sets it. */
  const [order, setOrder] = useState<'en' | 'ja'>('en');
  /** The key an alphabet bar picked, jumped to once the list is rendered in that bar's order. */
  const jumpTo = useRef<string | null>(null);
  const [jumps, setJumps] = useState(0);
  const pickKey = (bar: 'en' | 'ja', key: string): void => {
    jumpTo.current = key;
    setOrder(bar);
    setJumps((n) => n + 1);
  };
  useLayoutEffect(() => {
    const key = jumpTo.current;
    jumpTo.current = null;
    if (key === null) return;
    const target = document.querySelector<HTMLElement>(`[data-jump="${CSS.escape(key)}"]`);
    if (!target) return;
    // under the sticky header, with a little room
    const header = document.querySelector<HTMLElement>('.titles-sticky')?.offsetHeight ?? 0;
    window.scrollTo({ top: target.getBoundingClientRect().top + window.scrollY - header - 8 });
  }, [jumps]);
  /**
   * Keeps `--titles-sticky-h` on the library at the sticky header's height, for the alphabet bars under it, and
   * `stickyHeight` for the filter marker, which watches the filter row scroll under it.
   */
  const stickyObserver = useRef<ResizeObserver | null>(null);
  const [stickyHeight, setStickyHeight] = useState(0);
  const stickyHeader = useCallback((el: HTMLDivElement | null) => {
    stickyObserver.current?.disconnect();
    stickyObserver.current = null;
    const section = el?.parentElement;
    if (!el || !section || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      section.style.setProperty('--titles-sticky-h', `${el.offsetHeight}px`);
      setStickyHeight(el.offsetHeight);
    });
    observer.observe(el);
    stickyObserver.current = observer;
  }, []);
  /** The filter row while it is shown, for the marker in the pinned header. */
  const [filterRow, setFilterRow] = useState<HTMLDivElement | null>(null);

  // The owner screens are an owner's: anyone else on their paths gets the library.
  useEffect(() => {
    if (ownerOnly && !owner) history.replace(LIBRARY);
  }, [ownerOnly, owner, history]);

  useEffect(() => {
    let live = true;
    loadTitles(nas).then(
      (list) => {
        if (live) {
          setTitles(list);
          setError(null);
        }
      },
      (err: unknown) => {
        if (!live) return;
        // The gate closed since `me` answered: the folder browser, as for any guest.
        if (isGateClosed(err)) onGateClosed();
        else setError(message(err));
      },
    );
    return () => {
      live = false;
    };
  }, [nas, onGateClosed, version]);

  useEffect(() => {
    let live = true;
    nas.library('').then(
      (l) => {
        if (live) setDiscs(discTotal(l));
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [nas, version]);

  useEffect(() => {
    if (!owner) return;
    let live = true;
    nas.admin.titleStatus().then(
      (s) => {
        if (!live) return;
        setUnsorted(s.unsorted);
        setTmdb(s.tmdb);
        setProgress(s);
      },
      () => {},
    );
    nas.pairing().then(
      (p) => {
        if (live) setDeviceId(p?.deviceId ?? null);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [nas, owner, version]);

  /** The filters in the address; they count only once the library is known to send offers (an older NAS sends none). */
  const routeFilters = filtersOf(route);
  const available = titles !== null && filtersAvailable(titles);
  const filters = available ? routeFilters : NO_FILTERS;
  const filtersKey = filterQuery(filters);
  /** Whether the filters a title is asked for with are known: at once with none in the address, else once the library is. */
  const filtersSettled = !anyFilter(routeFilters) || titles !== null || error !== null;

  const changed = useCallback(() => {
    forgetTitles(nas);
    // A title that went may be back after this change.
    setGone(null);
    setVersion((v) => v + 1);
  }, [nas]);

  // An empty library while the first run matches: its progress is asked again every so often, and the titles once
  // the run has published some (it does at each checkpoint)
  const empty = titles !== null && titles.length === 0;
  useEffect(() => {
    if (!owner || !empty || !progress?.running) return;
    const timer = setInterval(() => {
      nas.admin.titleStatus().then(
        (s) => {
          if (s.filed + s.music > 0 || !s.running) changed();
          else setProgress(s);
        },
        () => {},
      );
    }, PROGRESS_POLL_MS);
    return () => clearInterval(timer);
  }, [nas, owner, empty, progress?.running, changed]);
  const loadDetail = useCallback((id: string) => loadTitle(nas, id, NO_FILTERS), [nas]);
  /** The Music shelf as artist tiles. */
  const musicGroups = useMemo(() => (titles === null ? [] : groupArtists(shelf(titles, 'music'))), [titles]);
  const artistId = route.kind === 'artist' ? route.artistId : null;

  useEffect(() => {
    const sameTitle = lastAsked.current !== null && lastAsked.current.id === openId && lastAsked.current.version === version;
    lastAsked.current = { id: openId, version };
    if (!sameTitle) setLoaded(null);
    setDetailError(null);
    if (openId === null || !filtersSettled) return;
    // an entry of a title picked by hand loses its filters at once (below): no detail is asked for with them
    if (handPicked.current.has(openId) && anyFilter(filters)) return;
    let live = true;
    const route = history.route();
    const requestPath = route === null ? '' : nasRoutePath(route);
    const asked = filters;
    loadTitle(nas, openId, asked).then(
      (d) => {
        if (!live) return;
        setLoaded({ id: openId, filters: asked, detail: d });
        // Filed again since it went: it opens.
        setGone((g) => (g === openId ? null : g));
      },
      (err: unknown) => {
        if (!live) return;
        if (isGateClosed(err) && history.depth() === 0) onTitleMissing(requestPath);
        else if (isGateClosed(err)) {
          // An owner's title is gone, its last disc filed differently: back to where it was opened from.
          if (owner) setGone(openId);
          // As for the list: the gate closed meanwhile, so the folder browser, with no raw error.
          else onGateClosed();
        } else setDetailError(message(err));
      },
    );
    return () => {
      live = false;
    };
  }, [nas, openId, onGateClosed, onTitleMissing, history, version, owner, filtersKey, filtersSettled]); // `filters` is a new object each render; `filtersKey` is its identity
  useEffect(() => {
    if (openId !== null && openId === gone) history.back(LIBRARY);
  }, [routeKey, openId, gone, history]);
  const detail = loaded !== null && loaded.id === openId && openId !== gone ? loaded.detail : null;

  // A pre-flight belongs to the screen it was opened on: any move (Back, Forward) closes it, and so does leaving the
  // play route its Play pushed.
  useEffect(() => setSelected(null), [routeKey]);
  useEffect(() => {
    if (!onPlayRoute) setSelected(null);
  }, [onPlayRoute]);

  /**
   * Focus follows the screens: a screen opened in the app focuses its heading, and going back focuses the item that
   * opened the screen left (the button that had focus is gone with its screen); going forward through the browser's
   * history focuses the heading. `focusNext` holds the selectors to try, applied once one of them renders.
   */
  const shownRoute = useRef(route);
  const focusNext = useRef<string[] | null>(null);
  useEffect(() => {
    const from = shownRoute.current;
    shownRoute.current = route;
    if (nasRoutePath(from) === routeKey) return;
    const move = history.lastMove();
    // the same screen with other filters (Show all, a hand pick): the focus stays where it is, and a move still to be
    // made for the step that led here (a Back onto an entry that then loses its filters) is kept
    if (move === 'replace' && nasRoutePath(from).split('?')[0] === routeKey.split('?')[0] && from.kind === route.kind) return;
    const opener = openerOf(from);
    if (move === 'push') focusNext.current = route.kind === 'library' ? null : [HEADING];
    else if (move === 'pop') focusNext.current = opener ? [opener, HEADING] : [HEADING];
    else focusNext.current = opener ? [opener] : null;
  }, [routeKey, history]); // `route` is a new object each render; `routeKey` is its identity
  useEffect(() => {
    const next = focusNext.current;
    if (next === null) return;
    for (const selector of next) {
      const el = document.querySelector<HTMLElement>(selector);
      if (el) {
        focusNext.current = null;
        el.focus();
        return;
      }
    }
    // not rendered yet (a title still loading)
  });

  /**
   * Opens a title with the filters of the screen it is opened from, when the library offers filters at all and the
   * title's summary matches them (a related title that doesn't opens without them).
   */
  const openTitle = useCallback((id: string) => {
    const from = available ? filtersOf(history.route()) : NO_FILTERS;
    const summary = titles?.find((t) => t.id === id);
    const carried = anyFilter(from) && summary !== undefined && filterTitles([summary], from).length > 0 ? from : NO_FILTERS;
    handPicked.current.delete(id);
    history.push({ kind: 'title', titleId: id, filters: carried });
  }, [history, available, titles]);
  const back = (): void => history.back(LIBRARY);
  const openSeason = (id: string): void => {
    if (openId === null) return;
    history.push(id === 'extras' ? { kind: 'extras', titleId: openId, filters: routeFilters } : { kind: 'season', titleId: openId, seasonKey: seasonKeyOf(openId, id), filters: routeFilters });
  };
  const closeSeason = (): void => {
    if (openId !== null) history.back({ kind: 'title', titleId: openId, filters: routeFilters });
  };
  /**
   * A title as the person normally sees it: the screen shown with no filters, in place of this entry, when it is one of
   * `titleId`'s screens (the open title's with none given).
   */
  const dropFilters = useCallback((titleId?: string): void => {
    const current = history.route();
    if (current === null || (current.kind !== 'title' && current.kind !== 'season' && current.kind !== 'extras') || !anyFilter(current.filters)) return;
    if (titleId !== undefined && current.titleId !== titleId) return;
    history.replace({ ...current, filters: NO_FILTERS });
  }, [history]);
  const showAll = (): void => dropFilters();
  // an entry of a title picked by hand, reached by Back or Forward with filters: shown without them
  useEffect(() => {
    if (openId !== null && handPicked.current.has(openId)) dropFilters(openId);
  }, [routeKey, openId, dropFilters]);
  const openDisc = (disc: PreflightDisc, playlistId?: string, part?: EpisodePart): void => {
    const title = loaded !== null && loaded.id === openId ? { id: loaded.id, name: displayName(loaded.detail.title) } : undefined;
    setSelected({ disc, ...(playlistId === undefined ? {} : { playlistId }), ...(part === undefined ? {} : { part }), ...(title ? { title } : {}) });
  };
  /**
   * Saves this person's edition of the open title and shows the title again with it, in place (the screen stays, with
   * its tab), with the filters dropped from the address, since the person chose; a failure rejects, for the switch to
   * say (`EditionReloadError` when the pick saved but the title didn't load again).
   */
  const pickEdition = async (edition: EditionSummary): Promise<void> => {
    if (loaded === null || loaded.id !== openId) return;
    const id = loaded.id;
    await nas.setEditionPick(loaded.detail.title.id, editionPickKey(edition));
    forgetTitle(nas, id);
    handPicked.current.add(id);
    let d: TitleDetail;
    try {
      d = await loadTitle(nas, id, NO_FILTERS);
    } catch (err) {
      throw new EditionReloadError(err);
    }
    setLoaded((l) => (l !== null && l.id === id ? { id, filters: NO_FILTERS, detail: d } : l));
    // only while one of this title's screens is shown: the person may have moved on while the pick saved
    dropFilters(id);
  };
  const openArtist = (id: string): void => history.push({ kind: 'artist', artistId: id });
  const artistGone = useCallback(() => history.back(MUSIC_SHELF), [history]);
  /**
   * A release with one disc opens that disc's pre-flight; one with more, or with several copies of its disc, opens its
   * title page, which lists them.
   */
  const openRelease = (t: TitleSummary): void => {
    if (t.discs !== 1) return openTitle(t.id);
    const from = routeKey;
    loadTitle(nas, t.id, NO_FILTERS).then(
      (d) => {
        if (history.route() === null || nasRoutePath(history.route()!) !== from) return;
        const slots = [...d.seasons.flatMap((s) => [...s.discs, ...s.extras]), ...d.extras];
        const copies = slots.flatMap((slot) => slot.copies);
        const playlistId = slots[0]?.playlistId;
        if (copies.length === 1) setSelected({ disc: preflightDisc(copies[0]!), ...(playlistId !== undefined ? { playlistId } : {}), title: { id: t.id, name: displayName(t) } });
        else openTitle(t.id);
      },
      () => openTitle(t.id),
    );
  };
  const musicOwner: MusicOwner | undefined = owner ? { tmdb, artists: artistNames(musicGroups), onChanged: changed, loadDetail } : undefined;
  const filing: OwnerFiling | undefined = owner ? { nas, tmdb, onChanged: changed } : undefined;

  if (owner && route.kind === 'settings') {
    return (
      <AdminScreen
        nas={nas}
        thisDeviceId={deviceId}
        onClose={() => history.back(LIBRARY)}
        onAccessLost={() => {
          history.back(LIBRARY);
          onOwnerLost?.();
        }}
        onTitlesChanged={changed}
      />
    );
  }

  if (owner && route.kind === 'hidden') {
    return <HiddenScreen nas={nas} tmdb={tmdb} onBack={() => history.back({ kind: 'unsorted' })} onChanged={changed} />;
  }
  if (owner && route.kind === 'unsorted') {
    return <UnsortedScreen nas={nas} tmdb={tmdb} onBack={() => history.back(LIBRARY)} onHidden={() => history.push({ kind: 'hidden' })} onChanged={changed} />;
  }

  if (selected) {
    return (
      <section className="titles" data-testid="title-library">
        <Preflight
          nas={nas}
          controller={controller}
          disc={selected.disc}
          playlistId={selected.playlistId}
          part={selected.part}
          title={selected.title}
          history={history}
          playingRoute={playingRoute}
          places={places}
          onLaunch={onLaunch}
          onFacts={() => {}}
          onCancel={() => setSelected(null)}
        />
      </section>
    );
  }

  if (artistId !== null) {
    if (titles === null) {
      return (
        <section className="titles" data-testid="title-library">
          <button type="button" className="title-back" aria-label="Back to Music" onClick={() => history.back(MUSIC_SHELF)}>
            <span aria-hidden="true">‹</span>
          </button>
          {error ? (
            <div className="error-banner" role="alert" data-testid="nas-error">
              {error}
            </div>
          ) : (
            <p className="status">Loading…</p>
          )}
        </section>
      );
    }
    return (
      <MusicScreen
        nas={nas}
        groups={musicGroups}
        artistId={artistId}
        onOpenArtist={openArtist}
        onBack={() => history.back(MUSIC_SHELF)}
        onArtistGone={artistGone}
        onOpenRelease={openRelease}
        owner={musicOwner}
      />
    );
  }

  if (openId !== null) {
    // a detail for other filters that failed to come shows its error, not the detail before it
    if (!detail || detailError) {
      return (
        <section className="titles" data-testid="title-library">
          <button type="button" className="title-back" aria-label="Back" onClick={back}>
            <span aria-hidden="true">‹</span>
          </button>
          {detailError ? (
            <div className="error-banner" role="alert" data-testid="nas-error">
              {detailError}
            </div>
          ) : (
            <p className="status">Loading…</p>
          )}
        </section>
      );
    }
    const season = seasonKey === 'extras' ? extrasSeason(detail) : detail.seasons.find((s) => seasonKey !== null && openId !== null && s.id === seasonIdOf(openId, seasonKey));
    // the filters this detail was asked with, which may be a step behind the address while the next detail comes
    const shownFilters = loaded?.filters ?? NO_FILTERS;
    const filterLine = <FilterLine filters={shownFilters} matched={detailMatches(detail, shownFilters)} onShowAll={showAll} />;
    if (season) {
      return (
        <SeasonScreen nas={nas} titleId={detail.title.id} seriesName={displayName(detail.title)} heading={seasonLabel(season)} season={season} seasonIds={seasonIdsOf(detail)} seasonsBefore={seasonBefore(detail.seasons, season.id)} onBack={closeSeason} onOpen={openDisc} owner={filing} onPickEdition={pickEdition} filterLine={filterLine} />
      );
    }
    return <SeriesScreen nas={nas} detail={detail} onBack={back} onSeason={openSeason} onExtras={() => openSeason('extras')} onTitle={openTitle} onOpen={openDisc} owner={filing} onPickEdition={pickEdition} filterLine={filterLine} />;
  }

  const filtering = anyFilter(filters);
  /** The titles the filters leave (all of them with none set); music is never filtered and comes from `titles`. */
  const listed = titles === null ? null : filtering ? filterTitles(titles, filters) : titles;
  const counts: Record<Shelf, number | null> = {
    series: listed ? shelf(listed, 'series').length : null,
    movie: listed ? shelf(listed, 'movie').length : null,
    music: titles ? shelf(titles, 'music').length : null,
    unsorted,
  };
  const searching = draft.trim() !== '';
  const onMusic = picked === 'music';
  const results = listed && searching && !onMusic ? searchTitles(listed, draft) : [];
  /** The pickers' titles: the shelf shown (series and movies together on the front page), never narrowed by the search or the filters. */
  const barTitles = titles === null || onMusic ? [] : picked === 'series' || picked === 'movie' ? shelf(titles, picked) : watchable(titles);
  /** With a filter set, nothing on the shelf shown matches it. */
  const noMatch = filtering && listed !== null && !onMusic && (picked === 'series' || picked === 'movie' ? counts[picked] === 0 : counts.series! + counts.movie! === 0);
  /** What the live region says: how many titles the filters leave, or that none does; nothing with none set. */
  const shownCount = picked === 'series' || picked === 'movie' ? counts[picked] : (counts.series ?? 0) + (counts.movie ?? 0);
  const statusText = !filtering || listed === null ? '' : noMatch ? 'No titles match these filters.' : `${shownCount} ${shownCount === 1 ? 'title matches' : 'titles match'} these filters.`;
  const setFilters = (next: OfferFilters): void => {
    cancelSearchWrite();
    history.push({ kind: 'library', shelf: picked, q: draft, filters: next });
  };
  /** The filter row scrolled back under the pinned header, with a little room, and its first picker focused. */
  const showFilterRow = (): void => {
    if (filterRow === null) return;
    const header = document.querySelector<HTMLElement>('.titles-sticky')?.offsetHeight ?? 0;
    window.scrollTo({ top: Math.max(0, filterRow.getBoundingClientRect().top + window.scrollY - header - 8) });
    filterRow.querySelector<HTMLSelectElement>('select')?.focus({ preventScroll: true });
  };
  /** Every filter cleared from the marker, which then goes: the focus moves to the shelves beside it, not to the page. */
  const clearFromMarker = (): void => {
    setFilters(NO_FILTERS);
    document.querySelector<HTMLElement>('.titles-sticky .title-shelves button')?.focus();
  };
  const setCount = [filters.audio, filters.subtitles, filters.country].filter((v) => v !== undefined).length;
  /** On the Music shelf the search finds artists, by their names or a release's title. */
  const artistResults = onMusic && searching ? searchArtists(musicGroups, draft) : [];
  /**
   * The list the alphabet bars index: a Series or Movies shelf, the Music shelf's artists, or the library's series and movies A–Z;
   * none under a search.
   */
  const indexBase =
    titles === null || listed === null || searching
      ? null
      : picked === 'series' || picked === 'movie'
        ? shelf(listed, picked)
        : onMusic
          ? musicGroups.map((g) => g.index)
          : picked === null && counts.series! + counts.movie! > 0
            ? watchable(listed)
            : null;
  const indexing = indexBase !== null && indexBase.length > 0;
  const indexed = !indexing ? null : onMusic ? artistIndex(musicGroups, order) : order === 'ja' ? japaneseOrder(indexBase) : indexBase;
  /** Each title id that is the first of its key in the shown order, with that key. */
  const jumpOf = new Map<string, string>();
  if (indexed) for (const [key, id] of firstOfEach(indexed, order === 'ja' ? kanaRow : englishKey)) jumpOf.set(id, key);
  const orderLabel = order === 'ja' ? '五十音順' : 'A–Z';
  /** The Music shelf's artists in the shown order. */
  let shownArtists: readonly ArtistGroup[] = musicGroups;
  if (onMusic && indexed) {
    const byIndex = new Map(musicGroups.map((g) => [g.index.id, g]));
    shownArtists = indexed.map((t) => byIndex.get(t.id)!);
  }
  const musicScreen = (groups: readonly ArtistGroup[], emptyText?: string): ReactElement => (
    <MusicScreen
      nas={nas}
      groups={groups}
      artistId={null}
      onOpenArtist={openArtist}
      onBack={() => {}}
      onArtistGone={artistGone}
      onOpenRelease={openRelease}
      jumpOf={jumpOf}
      owner={musicOwner}
      emptyText={emptyText}
    />
  );

  return (
    <section className="titles title-library" data-testid="title-library">
      <div className="titles-sticky" ref={stickyHeader} data-testid="titles-sticky">
        <header className="titles-head">
          <div className="titles-heading">
            <h2>Library</h2>
            {discs !== null && (
              <span className="title-muted" data-testid="library-disc-count">
                {discCountText(discs)}
              </span>
            )}
          </div>
          <div className="titles-actions">
            {available && !onMusic && (
              <FilterMarker count={setCount} row={filterRow} topInset={stickyHeight} onShow={showFilterRow} onClear={clearFromMarker} {...(watchFilterRow ? { watch: watchFilterRow } : {})} />
            )}
            {owner && (
              <button type="button" className="title-icon-button" data-testid="nas-settings" aria-label="NAS settings" onClick={() => history.push({ kind: 'settings' })}>
                <span aria-hidden="true">⚙</span>
              </button>
            )}
            <button type="button" className="title-icon-button" onClick={onClose}>
              Close
            </button>
          </div>
        </header>
        <input
          type="search"
          className="title-search"
          data-testid="title-search"
          placeholder="Search in English, romaji or Japanese"
          aria-label="Search titles"
          value={draft}
          // The shelf stays picked under a search, as before paths: clearing the search shows it again.
          onChange={(e) => {
            const q = e.target.value;
            setDraft(q);
            cancelSearchWrite();
            searchTimer.current = window.setTimeout(() => writeSearch(q, picked), SEARCH_WRITE_DELAY_MS);
          }}
          onBlur={() => {
            if (searchTimer.current !== null) writeSearch(draft, picked);
          }}
        />
        <div className="title-shelves" role="group" aria-label="Shelves">
          {SHELVES.filter((s) => s.id !== 'unsorted' || owner).map((s) => (
            <button
              key={s.id}
              type="button"
              className={`title-chip${picked === s.id ? ' selected' : ''}`}
              aria-pressed={picked === s.id}
              data-testid="title-shelf"
              data-shelf={s.id}
              onClick={() => {
                const id = s.id;
                if (id === 'unsorted') history.push({ kind: 'unsorted' });
                else {
                  cancelSearchWrite();
                  // the Music shelf keeps the filters in its address, unused, for the shelf it goes back to
                  history.push({ kind: 'library', shelf: picked === id ? null : id, q: draft, filters: keptFilters(route) });
                }
              }}
            >
              {s.label}
              {counts[s.id] !== null && <span className="title-chip-count">{counts[s.id]}</span>}
            </button>
          ))}
        </div>
      </div>
      {/* below the pinned header at every width, so it scrolls with the list it narrows */}
      {available && !onMusic && <FilterBar titles={barTitles} filters={filters} onChange={setFilters} barRef={setFilterRow} />}
      {available && !onMusic && (
        <p className="visually-hidden" role="status" data-testid="filter-status">
          {statusText}
        </p>
      )}
      <div className={indexing ? 'titles-main indexed' : 'titles-main'}>
        {indexing && (
          <AlphabetRail keys={ENGLISH_KEYS} present={new Set(indexed!.map(englishKey))} active={order === 'en'} side="left" label="Jump to a letter" onPick={(k) => pickKey('en', k)} />
        )}
        <div className="titles-body">
          {error && (
            <div className="error-banner" role="alert" data-testid="nas-error">
              {error}
            </div>
          )}
          {titles === null ? (
            !error && <p className="status">Loading…</p>
          ) : noMatch ? (
            <div className="filter-empty" data-testid="filter-empty">
              <p className="status">No titles match these filters.</p>
              <button type="button" className="title-link" onClick={() => setFilters(NO_FILTERS)}>
                Clear filters
              </button>
            </div>
          ) : searching && onMusic ? (
            musicScreen(artistResults, `No artists match “${draft.trim()}”.`)
          ) : searching ? (
            results.length === 0 ? (
              <p className="status">No titles match “{draft.trim()}”.</p>
            ) : (
              <ul className="title-list" data-testid="title-results">
                {results.map((t) => (
                  <TitleRow key={t.id} nas={nas} title={t} onOpen={openTitle} kindTag />
                ))}
              </ul>
            )
          ) : onMusic ? (
            <>
              <h3 className="title-section">
                Music{indexed && ` · ${orderLabel}`}
              </h3>
              {musicScreen(shownArtists)}
            </>
          ) : picked !== null ? (
            <>
              <h3 className="title-section">
                {SHELVES.find((s) => s.id === picked)!.label}
                {filtering && ` · ${counts[picked]}`}
                {indexed && ` · ${orderLabel}`}
              </h3>
              {indexed === null ? (
                <p className="status">Nothing here yet.</p>
              ) : (
                <ul className="title-grid">
                  {indexed.map((t) => (
                    <TitleCard key={t.id} nas={nas} title={t} onOpen={openTitle} jump={jumpOf.get(t.id)} />
                  ))}
                </ul>
              )}
            </>
          ) : titles.length === 0 ? (
            <p className="status" data-testid="library-empty">
              {emptyLibraryText(owner, progress)}
            </p>
          ) : (
            <>
              {!filtering && (
                <>
                  <ContinueRow nas={nas} history={history} />
                  <FoldSection id="recent" title="Recently added">
                    <ul className="title-grid">
                      {recentlyAdded(titles).map((t) => (
                        <TitleCard key={t.id} nas={nas} title={t} onOpen={openTitle} />
                      ))}
                    </ul>
                  </FoldSection>
                </>
              )}
              {counts.series! + counts.movie! > 0 && (
                <>
                  <h3 className="title-section">
                    {watchableLabel(counts.series!, counts.movie!)}
                    {filtering && ` · ${counts.series! + counts.movie!}`}
                    {` · ${orderLabel}`}
                  </h3>
                  <ul className="title-list">
                    {(indexed ?? []).map((t) => (
                      <TitleRow key={t.id} nas={nas} title={t} onOpen={openTitle} jump={jumpOf.get(t.id)} kindTag={counts.series! > 0 && counts.movie! > 0} />
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
          <button type="button" className="title-link" data-testid="browse-folders" onClick={() => history.push({ kind: 'folders', path: rememberedFolder() })}>
            Browse by folder instead
          </button>
        </div>
        {indexing && (
          <AlphabetRail keys={KANA_ROWS} present={new Set(indexed!.map(kanaRow))} active={order === 'ja'} side="right" label="五十音で移動" lang="ja" onPick={(k) => pickKey('ja', k)} />
        )}
      </div>
    </section>
  );
}
