// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ContinueItem, DiscRef, DiscSlot, EpisodeRef, PlaylistProgress, SeasonDetail, TitleDetail, TitleSummary } from '@seikou/nas/nas-api';
import {
  EditionReloadError,
  editionLanguages,
  editionPickFailure,
  hasEditions,
  originalLanguage,
  pickKey,
} from '../../../src/ui/nas/edition-model';
import { NAS_MESSAGES, type NasClient } from '../../../src/ui/nas/nas-client';
import { mainAction, playDiscLabel, watched, type MainAction } from '../../../src/ui/nas/next-episode-model';
import { continueTarget, episodePart, episodeProgress, UNTITLED_DISC } from '../../../src/ui/nas/resume-model';
import type { TitleCache } from '../../../src/ui/nas/title-cache';
import { discEpisodes, displayName, episodeDisc, relatedLine, runtimeText, seasonLabel } from '../../../src/ui/nas/title-model';
import {
  episodePreflightDisc,
  extrasSeason,
  preflightDisc,
  seasonTabs,
  type PreflightDisc,
  type SeasonTab,
} from '../../../src/ui/nas/title-screen-model';
import type { Navigator, PlayTarget, Result, Screen, ScreenFactories } from '../app-model';
import type { Host } from '../host';
import { nasErrorText } from '../nas-host';
import { NOT_PLAYABLE_TEXT, playableOnTv } from '../playable';
import type { Action, DiscRow, EpisodeRow, Lead, ViewState } from '../view-state';
import { leadOf } from './library';

type TitleState = Extract<ViewState, { screen: 'title' }>;
type Button = NonNullable<TitleState['main']>;
type Progress = Record<string, Record<string, PlaylistProgress>>;
/** A button of the screen, with what has the focus once it has been chosen. */
type Choice = Button & { readonly focus: string };

/** The title's season discs, extras of seasons and extras of the title. */
function slotsOf(detail: TitleDetail): readonly DiscSlot[] {
  return [...detail.seasons.flatMap((s) => [...s.discs, ...s.extras]), ...detail.extras];
}

/** The related titles there is something to open of: one with no disc in the library has no screen of its own. */
function openable(detail: TitleDetail): readonly TitleSummary[] {
  return detail.related.filter((r) => r.discs > 0);
}

/** The copy of a disc to open: the first, the preferred one, that the television plays. */
function playableCopy(slot: DiscSlot): DiscRef | undefined {
  return slot.copies.find(playableOnTv);
}

/** What a disc is called in a list, in an action: the copy it opens, and the film on it where it plays one. */
function slotKey(slot: DiscSlot): string {
  const discId = (playableCopy(slot) ?? slot.copies[0])?.discId ?? slot.label;
  return slot.playlistId === undefined ? discId : `${discId}/${slot.playlistId}`;
}

/** Whether the disc with this id is one the television plays; a disc the detail doesn't list is taken to be. */
export function playableDisc(detail: TitleDetail, discId: string): boolean {
  const copy = slotsOf(detail).flatMap((s) => s.copies).find((c) => c.discId === discId);
  return copy === undefined || playableOnTv(copy);
}

const episodeKey = (season: SeasonDetail, e: EpisodeRef): string => `${season.id}#${e.number}`;

/** A season as the sheet's second line says it: "season 2", or the source's own label for one with no number. */
function seasonWords(s: SeasonDetail): string {
  return s.seasonNumber === null ? s.label : seasonLabel(s).replace(/^Season/, 'season').replace(' · Part', ', part');
}

/** What an episode of `season` opens, with the part of its playlist it is. */
function episodeTarget(detail: TitleDetail, season: SeasonDetail, e: EpisodeRef): PlayTarget {
  const name = displayName(detail.title);
  const disc = episodePreflightDisc(season, e);
  const part = episodePart(e);
  return {
    discId: disc.id,
    playlistId: e.playlistId,
    ...(part ? { part } : {}),
    disc,
    heading: e.name ?? `Episode ${e.number}`,
    sub: [name, seasonWords(season), `episode ${e.number}`].filter((w) => w !== '').join(', '),
    title: { id: detail.title.id, name },
    returnFocus: episodeKey(season, e),
  };
}

/** What a disc of a title opens: the disc as it starts, or the film on it that is this title's. */
function discTarget(detail: TitleDetail, slot: DiscSlot, copy: DiscRef): PlayTarget {
  const name = displayName(detail.title);
  return {
    discId: copy.discId,
    ...(slot.playlistId === undefined ? {} : { playlistId: slot.playlistId }),
    disc: preflightDisc(copy),
    heading: name,
    sub: detail.title.kind === 'movie' && slotsOf(detail).length === 1 ? '' : slot.label,
    title: { id: detail.title.id, name },
    returnFocus: slotKey(slot),
  };
}

/**
 * What a Continue watching item opens: its own place (`continueTarget`) on the copy of the disc it was saved on, with
 * the part of its playlist the episode is when `detail` lists it on any copy of that disc. `detail` is null for an item
 * of no title.
 */
export function continuePlayTarget(item: ContinueItem, detail: TitleDetail | null): PlayTarget {
  const target = continueTarget(item);
  const season = detail?.seasons.find((s) => s.id === item.seasonId);
  const onItsDisc = (e: EpisodeRef): boolean => e.discId === item.discId || (episodeDisc(season!, e)?.copies.some((c) => c.discId === item.discId) ?? false);
  const episode = season?.episodes?.find((e) => e.number === item.episode && e.playlistId === item.playlistId && onItsDisc(e));
  const slot = detail ? slotsOf(detail).find((d) => d.copies.some((c) => c.discId === item.discId)) : undefined;
  const copy = slot?.copies.find((c) => c.discId === item.discId);
  const disc: PreflightDisc = copy ? preflightDisc(copy) : { id: item.discId, name: '', kind: 'folder', sizeBytes: null };
  const name = detail ? displayName(detail.title) : (item.titleName ?? UNTITLED_DISC);
  // the row it was watched from: its episode's, else its disc's
  const returnFocus =
    item.seasonId !== null && item.episode !== null ? `${item.seasonId}#${item.episode}` : slot ? slotKey(slot) : `${target.discKey}/${target.playlistId}`;
  const base: PlayTarget =
    detail && season && episode
      ? episodeTarget(detail, season, { ...episode, discId: item.discId })
      : {
          discId: item.discId,
          disc,
          heading: name,
          sub: item.episode === null ? '' : `Episode ${item.episode}`,
          ...(detail ? { title: { id: detail.title.id, name } } : {}),
          returnFocus,
        };
  return {
    ...base,
    playlistId: target.playlistId,
    ...(target.timeS === null ? {} : { startTimeS: target.timeS }),
    ...(target.resume ? { resume: true } : {}),
  };
}

/**
 * One series or film: what it is, its main button and its related titles, and of a series the season in view as episodes or discs, of a
 * film its discs when it has more than one. It loads when made; a load that failed leaves what was shown, and `retry`
 * loads again. Each time the screen is uncovered it asks the viewer's place and progress again. A NAS that has
 * forgotten this device gives way to pairing.
 */
export class TitleScreen implements Screen {
  private detail: TitleDetail | null = null;
  /** The Continue watching list and this title's places as the NAS last gave them; null until it has. */
  private items: readonly ContinueItem[] | null = null;
  private progress: Progress | null = null;
  private seasonId: string | null = null;
  private tab: SeasonTab = 'discs';
  private focus: string | null = null;
  private message: string | null = null;
  private loading = false;
  private picking = false;
  /** Counts what has been asked of the NAS about the viewer's place, so that only the latest answer is taken. */
  private asks = 0;
  private disposed = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly host: Host,
    private readonly nas: NasClient,
    private readonly cache: TitleCache,
    private readonly app: Navigator,
    private readonly make: Pick<ScreenFactories, 'pair' | 'title' | 'preflight'>,
    private readonly titleId: string,
  ) {
    this.unsubscribe = nas.onUnpaired(() => this.toPair());
    void this.load();
  }

  state(): ViewState {
    const { detail, message, focus } = this;
    if (!detail) return { ...this.blank(), message, focus };
    const film = detail.title.kind === 'movie';
    const season = this.season(detail);
    const unplayable = this.notPlayable(detail);
    const { main, second } = this.buttons(detail);
    const button = (c: Choice | null): Button | null => (c ? { label: c.label, action: c.action } : null);
    return {
      screen: 'title',
      lead: this.lead(detail),
      main: button(main),
      second: button(second),
      notPlayable: unplayable ? NOT_PLAYABLE_TEXT : null,
      seasons: film ? [] : this.seasonList(detail),
      related: openable(detail).map((r) => ({ id: r.id, name: displayName(r), what: relatedLine(r), action: { do: 'openTitle', id: r.id } })),
      tabs: film || !season ? [] : seasonTabs(season),
      tab: film ? 'discs' : this.tab,
      episodes: film || !season ? [] : this.episodes(detail, season),
      discs: film ? this.filmDiscs(detail) : season ? this.seasonDiscs(season) : [],
      editions: season ? this.editions(detail, season) : [],
      focus,
      message,
    };
  }

  act(a: Action): void | Promise<void> {
    if (this.disposed) return;
    if (a.do === 'retry') return this.load();
    const { detail } = this;
    if (!detail) return;
    if (a.do === 'season') return this.showSeason(detail, a.id);
    if (a.do === 'openTitle') return this.openRelated(detail, a.id);
    if (a.do === 'tab') {
      const season = this.season(detail);
      if (!season || !seasonTabs(season).includes(a.tab)) return;
      this.tab = a.tab;
      this.app.refresh();
      return;
    }
    // what is shown is the edition being left
    if (this.picking) return;
    if (a.do === 'edition') return this.pickEdition(detail, a.key);
    if (a.do === 'episode') this.playEpisode(detail, a.key);
    else if (a.do === 'disc') this.playDisc(detail, a.key);
    else if (a.do === 'continue') this.playContinue(detail, a.discKey, a.playlistId);
    else if (a.do === 'play') this.playFilm(detail);
    else if (a.do === 'startOver') this.playFromFirst(detail);
  }

  /** Asks the NAS for the title and the viewer's place in it; one asked for while loading is the load under way. */
  async load(): Promise<void> {
    if (this.disposed || this.loading) return;
    this.loading = true;
    try {
      const [detail] = await Promise.all([this.cache.title(this.titleId), this.readPlace()]);
      if (this.disposed) return;
      this.take(detail);
      this.message = null;
    } catch (err) {
      if (this.disposed) return;
      const message = nasErrorText(err);
      // a pairing gone from this device, which the NAS client tells no listener of
      if (message === NAS_MESSAGES.unpaired) return this.toPair();
      this.host.log(`title failed: ${message}`);
      this.message = message;
    } finally {
      this.loading = false;
    }
    this.app.refresh();
  }

  /**
   * Asks the viewer's place and progress again, as what was played from here may have changed them. After something
   * that played to its end, what the main button now plays has the focus.
   */
  async resume(result: Result = {}): Promise<void> {
    if (this.disposed || this.loading || !this.detail) return;
    if (!(await this.readPlace()) || this.disposed) return;
    if (result.ended) this.focusNext(this.detail);
    this.app.refresh();
  }

  /** The episode the main button plays in focus, with its season in view. */
  private focusNext(detail: TitleDetail): void {
    const next = this.next(detail, this.season(detail)?.id ?? '');
    if (next?.kind !== 'resume' && next?.kind !== 'play') return;
    const season = detail.seasons.find((s) => s.id === next.seasonId);
    const episode = season?.episodes?.find((e) => e.number === next.episode);
    if (!season || !episode) return;
    if (season.id !== this.seasonId) {
      this.seasonId = season.id;
      this.tab = seasonTabs(season)[0]!;
    }
    this.focus = episodeKey(season, episode);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
  }

  private toPair(): void {
    if (!this.disposed) this.app.replaceAll(this.make.pair(this.app, NAS_MESSAGES.unpaired));
  }

  /** Takes the Continue watching list and the progress; as on the site, one that doesn't come is no error. */
  private async readPlace(): Promise<boolean> {
    const ask = ++this.asks;
    const [items, progress] = await Promise.all([
      this.nas.continueWatching().catch(() => this.items),
      this.nas.titleProgress(this.titleId).catch(() => this.progress),
    ]);
    if (this.disposed || ask !== this.asks) return false;
    this.items = items;
    this.progress = progress;
    return true;
  }

  /** Shows `detail`, with the focus on something it has. */
  private take(detail: TitleDetail): void {
    this.view(detail);
    this.keepFocus(detail);
  }

  /**
   * Moves the focus off a disc or an episode the title no longer has, as after a change of edition: to what the main
   * button plays, or the first row where the list in view doesn't have that.
   */
  private keepFocus(detail: TitleDetail): void {
    const episodesOf = (s: SeasonDetail): string[] => (s.episodes ?? []).map((e) => episodeKey(s, e));
    const has = [...detail.seasons.flatMap(episodesOf), ...slotsOf(detail).map(slotKey), ...openable(detail).map((r) => r.id)];
    if (this.focus === null || has.includes(this.focus)) return;
    const season = this.season(detail);
    const film = detail.title.kind === 'movie';
    const rows = film || !season ? this.filmDiscs(detail).map((d) => d.key) : this.tab === 'episodes' ? episodesOf(season) : this.seasonDiscs(season).map((d) => d.key);
    const main = this.buttons(detail).main?.focus ?? null;
    this.focus = main !== null && (rows.length === 0 || rows.includes(main)) ? main : (rows[0] ?? null);
  }

  /** Puts `detail` in view, on the season in view where it has it; the first one shown is the main button's. */
  private view(detail: TitleDetail): void {
    const first = !this.detail;
    this.detail = detail;
    const has = (id: string | null): boolean => this.allSeasons(detail).some((s) => s.id === id);
    if (has(this.seasonId)) {
      const season = this.season(detail)!;
      if (!seasonTabs(season).includes(this.tab)) this.tab = seasonTabs(season)[0]!;
      return;
    }
    const start = detail.seasons[0]?.id;
    const next = start === undefined ? null : this.next(detail, start);
    this.seasonId = next && next.kind !== 'film' ? next.seasonId : (this.allSeasons(detail)[0]?.id ?? null);
    const season = this.season(detail);
    this.tab = season ? seasonTabs(season)[0]! : 'discs';
    if (!first || !season || !next || (next.kind !== 'resume' && next.kind !== 'play')) return;
    this.focus = season.episodes?.some((e) => e.number === next.episode) ? `${season.id}#${next.episode}` : null;
  }

  /** A title's seasons, with its own extras as one more. */
  private allSeasons(detail: TitleDetail): readonly SeasonDetail[] {
    return detail.extras.length > 0 ? [...detail.seasons, extrasSeason(detail)] : detail.seasons;
  }

  private season(detail: TitleDetail): SeasonDetail | undefined {
    if (detail.title.kind === 'movie') return detail.seasons[0];
    return this.allSeasons(detail).find((s) => s.id === this.seasonId);
  }

  /** What the main button plays with `seasonId` in view (`mainAction`). */
  private next(detail: TitleDetail, seasonId: string): MainAction | null {
    return mainAction({ detail, seasonId, continueItems: this.items, progress: this.progress });
  }

  private blank(): TitleState {
    const lead: Lead = { titleId: this.titleId, name: '', nameJa: null, facts: [], badges: [], left: null, art: null };
    return {
      screen: 'title', lead, main: null, second: null, notPlayable: null, seasons: [], related: [], tabs: [], tab: 'discs',
      episodes: [], discs: [], editions: [], focus: null, message: null,
    };
  }

  private lead(detail: TitleDetail): Lead {
    return leadOf(detail.title, this.items?.find((i) => i.titleId === detail.title.id) ?? null);
  }

  private notPlayable(detail: TitleDetail): boolean {
    const slots = slotsOf(detail);
    return slots.length > 0 && !slots.some(playableCopy);
  }

  /** The Continue watching item `next` was answered from, if it was from one. */
  private continued(detail: TitleDetail, next: MainAction): ContinueItem | undefined {
    const items = this.items?.filter((i) => i.titleId === detail.title.id) ?? [];
    if (next.kind === 'film') return next.label === 'Resume' ? items[0] : undefined;
    if (next.kind === 'disc') return undefined;
    const kind = next.kind === 'resume' ? 'resume' : 'up-next';
    return items.find((i) => i.kind === kind && i.seasonId === next.seasonId && i.episode === next.episode);
  }

  /**
   * The two buttons. The second stands by itself where only the main one would play nothing. Where both would, as with
   * extras in view, the main one plays the first disc in view that the television can play, if there is one.
   */
  private buttons(detail: TitleDetail): { readonly main: Choice | null; readonly second: Choice | null } {
    if (this.notPlayable(detail)) return { main: null, second: null };
    const second = this.second(detail);
    return { main: this.main(detail) ?? (second ? null : this.anyDisc(detail)), second };
  }

  /** Plays the first disc in view that the television can play. */
  private anyDisc(detail: TitleDetail): Choice | null {
    const season = this.season(detail);
    const inView = detail.title.kind === 'movie' ? slotsOf(detail) : season ? [...season.discs, ...season.extras] : [];
    const slot = inView.find(playableCopy);
    if (!slot) return null;
    const key = slotKey(slot);
    return { label: playDiscLabel(slot), action: { do: 'disc', key }, focus: key };
  }

  /** What the main button is by the site's rule, or null when there is nothing it names that the television plays. */
  private main(detail: TitleDetail): Choice | null {
    const next = this.next(detail, this.season(detail)?.id ?? '');
    if (!next) return null;
    const { label } = next;
    const item = this.continued(detail, next);
    if (item) {
      if (!playableDisc(detail, item.discId)) return null;
      const { discKey, playlistId } = continueTarget(item);
      return { label, action: { do: 'continue', discKey, playlistId }, focus: continuePlayTarget(item, detail).returnFocus };
    }
    if (next.kind === 'film') {
      const slot = slotsOf(detail).find(playableCopy);
      return slot ? { label, action: { do: 'play' }, focus: slotKey(slot) } : null;
    }
    const season = detail.seasons.find((s) => s.id === next.seasonId);
    if (!season) return null;
    if (next.kind === 'disc') {
      const slot = season.discs[0];
      if (!slot) return null;
      const key = slotKey(slot);
      return playableCopy(slot) ? { label, action: { do: 'disc', key }, focus: key } : null;
    }
    const episode = season.episodes?.find((e) => e.number === next.episode);
    if (!episode) return null;
    const key = episodeKey(season, episode);
    return playableDisc(detail, episode.discId) ? { label, action: { do: 'episode', key }, focus: key } : null;
  }

  /** The first episode of the main button's season, when that button is a place or a later episode. */
  private firstEpisode(detail: TitleDetail): { readonly season: SeasonDetail; readonly episode: EpisodeRef } | null {
    const next = this.next(detail, this.season(detail)?.id ?? '');
    if (!next || next.kind === 'film' || next.kind === 'disc') return null;
    const season = detail.seasons.find((s) => s.id === next.seasonId);
    const episode = season?.episodes?.[0];
    if (!season || !episode || (next.kind === 'play' && next.episode <= episode.number)) return null;
    return playableDisc(detail, episode.discId) ? { season, episode } : null;
  }

  private second(detail: TitleDetail): Choice | null {
    const first = this.firstEpisode(detail);
    if (!first) return null;
    return {
      label: `Play from episode ${first.episode.number}`,
      action: { do: 'startOver' },
      focus: episodeKey(first.season, first.episode),
    };
  }

  /** The seasons, then the title's extras. */
  private seasonList(detail: TitleDetail): TitleState['seasons'] {
    const entry = (id: string, label: string) => ({ id, label, shown: id === this.seasonId });
    return [
      ...detail.seasons.map((s) => entry(s.id, seasonLabel(s))),
      ...(detail.extras.length > 0 ? [extrasSeason(detail)].map((s) => entry(s.id, s.label)) : []),
    ];
  }

  private episodes(detail: TitleDetail, season: SeasonDetail): EpisodeRow[] {
    return (season.episodes ?? []).map((e): EpisodeRow => {
      const key = episodeKey(season, e);
      return {
        key,
        number: String(e.number),
        name: e.name ?? `Episode ${e.number}`,
        length: runtimeText(e) ?? '',
        percent: episodeProgress(this.progress, e.discId, e.playlistId, episodePart(e)),
        seen: watched(e, this.progress),
        note: playableDisc(detail, e.discId) ? null : NOT_PLAYABLE_TEXT,
        action: { do: 'episode', key },
      };
    });
  }

  private discRow(slot: DiscSlot, holds: string | null): DiscRow {
    const key = slotKey(slot);
    const playable = playableCopy(slot) !== undefined;
    return { key, label: slot.label, holds, action: playable ? { do: 'disc', key } : null, note: playable ? null : NOT_PLAYABLE_TEXT };
  }

  private seasonDiscs(season: SeasonDetail): DiscRow[] {
    const holds = (slot: DiscSlot): string | null => {
      const range = discEpisodes(season, slot);
      if (!range) return null;
      return range.first === range.last ? `Episode ${range.first}` : `Episodes ${range.first} to ${range.last}`;
    };
    return [...season.discs.map((d) => this.discRow(d, holds(d))), ...season.extras.map((d) => this.discRow(d, 'Extras'))];
  }

  private filmDiscs(detail: TitleDetail): DiscRow[] {
    const slots = slotsOf(detail);
    if (slots.length < 2) return [];
    const extras = new Set<DiscSlot>([...detail.seasons.flatMap((s) => s.extras), ...detail.extras]);
    return slots.map((d) => this.discRow(d, extras.has(d) ? 'Extras' : null));
  }

  private editions(detail: TitleDetail, season: SeasonDetail): TitleState['editions'] {
    if (!hasEditions(season)) return [];
    const original = originalLanguage(detail.title.id, season.editions);
    return season.editions.map((e) => {
      const languages = editionLanguages(e.languages, original);
      return { key: e.key, label: languages ? `${e.label} · ${languages}` : e.label, shown: e.shown };
    });
  }

  /** A related title over this one, which keeps the focus for the way back. */
  private openRelated(detail: TitleDetail, id: string): void {
    if (!openable(detail).some((r) => r.id === id)) return;
    this.focus = id;
    this.app.push(this.make.title(this.app, id));
  }

  /** A season in view, on its first tab. */
  private showSeason(detail: TitleDetail, id: string): void {
    const season = this.allSeasons(detail).find((s) => s.id === id);
    if (!season || id === this.seasonId) return;
    this.seasonId = id;
    this.tab = seasonTabs(season)[0]!;
    this.focus = null;
    this.app.refresh();
  }

  /** Saves the viewer's edition and shows the title with it, keeping what is shown when either fails. */
  private async pickEdition(detail: TitleDetail, key: string): Promise<void> {
    const edition = this.season(detail)?.editions.find((e) => e.key === key);
    if (!edition || edition.shown) return;
    this.picking = true;
    this.message = null;
    try {
      await this.nas.setEditionPick(detail.title.id, pickKey(edition));
      this.cache.forgetTitle(this.titleId);
      if (this.disposed) return;
      const next = await this.cache.title(this.titleId).catch((err: unknown) => {
        throw new EditionReloadError(err);
      });
      if (this.disposed) return;
      this.take(next);
    } catch (err) {
      if (this.disposed) return;
      const why = nasErrorText(err instanceof EditionReloadError ? err.reason : err);
      if (why === NAS_MESSAGES.unpaired) return this.toPair();
      const said = new Error(why);
      this.message = editionPickFailure(err instanceof EditionReloadError ? new EditionReloadError(said) : said);
      this.host.log(`edition failed: ${this.message}`);
    } finally {
      this.picking = false;
    }
    this.app.refresh();
  }

  /** Puts the sheet for `target` over this screen, which keeps the focus for the way back. */
  private play(target: PlayTarget): void {
    this.focus = target.returnFocus;
    this.app.push(this.make.preflight(this.app, target, () => this.state()));
  }

  private playEpisode(detail: TitleDetail, key: string): void {
    const season = this.season(detail);
    const episode = season?.episodes?.find((e) => episodeKey(season, e) === key);
    if (season && episode && playableDisc(detail, episode.discId)) this.play(episodeTarget(detail, season, episode));
  }

  private playDisc(detail: TitleDetail, key: string): void {
    const slot = slotsOf(detail).find((s) => slotKey(s) === key);
    const copy = slot && playableCopy(slot);
    if (slot && copy) this.play(discTarget(detail, slot, copy));
  }

  private playFilm(detail: TitleDetail): void {
    const slot = slotsOf(detail).find(playableCopy);
    if (slot) this.play(discTarget(detail, slot, playableCopy(slot)!));
  }

  private playContinue(detail: TitleDetail, discKey: string, playlistId: string): void {
    const item = this.items?.find((i) => {
      const target = continueTarget(i);
      return i.titleId === detail.title.id && target.discKey === discKey && target.playlistId === playlistId;
    });
    if (item && playableDisc(detail, item.discId)) this.play(continuePlayTarget(item, detail));
  }

  private playFromFirst(detail: TitleDetail): void {
    const first = this.firstEpisode(detail);
    if (!first) return;
    const target = episodeTarget(detail, first.season, first.episode);
    // a time of its own is played at once, with no question of where from
    this.play({ ...target, startTimeS: target.part?.startS ?? 0 });
  }
}
