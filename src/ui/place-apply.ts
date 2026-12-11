import type { DiscPreferences, FansubPick, FansubPickRequest, PlaceFansub, PlaceSubtitleSource, PlaceTextFile, StoredSubtitle } from '@seikou/nas/nas-api';
import type { PgTrack, SubtitleChoice } from '@seikou/engine/protocol';
import type { PlayerController, PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { isFontName } from '@seikou/engine/controller/drop-files';
import { settingsForPins, settingsForUpNext } from './place-model';
import type { PlaceSaver } from './place-saver';
import type { StoredTextFile } from './place-store';
import { NasHttpError, type NasClient } from './nas/nas-client';
import { PICK_FAILED, sameTrack, type FansubOrigin } from './nas/tosho-search-model';
import { encodePickStartUs, forPlaylist, sameLanguage, STORED_LIST_TIMEOUT_MS } from './nas/subtitle-model';
import { hasSource, type EncodeSubtitleSources } from './nas/encode-subtitles';
import type { PickPlacement } from './nas/stored-subtitle-pick';

const PG_DISPLAY_FLAG = 0x80000000;
/** StoredSubtitlePicker's notice code for an Anime Tosho pick, so a resume's failure replaces (or is replaced by) the menu's. */
const FANSUB_NOTICE_CODE = 'fansub-pick';
/** The engine has this long to list the re-added files; past it they are given up (a later pick is the user's own). */
export const TEXT_WAIT_MS = 10_000;
/** A resumed stored subtitle's download (file and fonts) is given up after this long (a stalled route). */
export const STORED_FETCH_TIMEOUT_MS = 15_000;

/** `p`, or a rejection after `ms` (calling `onLate` then, to stop what `p` waits on). */
function within<T>(p: Promise<T>, ms: number, onLate?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onLate?.();
      reject(new Error(`no answer in ${ms} ms`));
    }, ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** What `LaunchSettingsApplier` works through: the player controller, the place saver and, when a NAS is paired, its subtitle routes and the picks that add a stored or Anime Tosho subtitle to the player. */
export interface LaunchSettingsDeps {
  readonly controller: Pick<
    PlayerController,
    'discOpens' | 'setVolume' | 'toggleMute' | 'selectAudio' | 'selectSubtitle' | 'loadSubtitleFiles' | 'setSubtitleStart' | 'shiftSubtitleFile' | 'scaleSubtitles' | 'showNotice'
  >;
  readonly places: Pick<PlaceSaver, 'takeLaunchSettings' | 'storedTextFiles' | 'addTextFiles' | 'noteStoredSubtitle' | 'noteFansubPick' | 'noteStoredSubtitles' | 'noteFansubPicks'>;
  /** Where subtitles stored on the NAS (and a viewer's Anime Tosho picks) come from; absent with no NAS paired. */
  readonly nas?: Pick<NasClient, 'subtitlesForDisc' | 'subtitleFiles' | 'pickFansub' | 'toshoRelease'>;
  /**
   * Picks a stored subtitle as the Subtitles menu does (StoredSubtitlePicker.pick), for Up next; true once placed. `at`
   * places it on an encoded episode.
   */
  readonly pickStored?: (s: StoredSubtitle, at?: PickPlacement) => Promise<boolean>;
  /**
   * Picks an Anime Tosho track as the search does (StoredSubtitlePicker.pickFansub), for Up next; the pick once placed.
   * `at` places it on an encoded episode.
   */
  readonly pickFansub?: (req: FansubPickRequest, origin: FansubOrigin, at?: PickPlacement) => Promise<FansubPick | null>;
  /**
   * An encoded episode's NAS subtitle sources (its entry's source tags and the stored subtitles they match, placed), for
   * a resume and the next episode; null when the entry is gone. Without it an encode's NAS subtitles are not restored.
   */
  readonly loadEncodeSubtitles?: (encodeId: string) => Promise<EncodeSubtitleSources | null>;
  /** The person's disc preferences: a fresh encode starts on their pinned languages (absent: no pins). */
  readonly discPreferences?: () => DiscPreferences;
  /** A resumed stored subtitle is in the text set again (the menu checks its row). */
  readonly onStoredSubtitle?: (id: string) => void;
  /** A resumed Anime Tosho pick is in the text set again (the search checks its track). */
  readonly onFansubPick?: (pick: FansubPick, fansub: PlaceFansub) => void;
  /** Where a failed fetch or listing is reported (the app logs it); the applier never throws for them. */
  readonly log?: (message: string, err: unknown) => void;
  /** The clock for the engine's window (TEXT_WAIT_MS) to list the re-added text files; `Date.now` by default. */
  readonly nowMs?: () => number;
}

/** The text files being added again, until the engine reports them and their placements and offsets can be set. */
interface PendingText {
  readonly opens: number;
  readonly files: readonly PlaceTextFile[];
  readonly placed: boolean;
  readonly textOn: boolean;
  readonly psr2: number;
  readonly scale: number;
  /** When to give up waiting for the engine's list. */
  readonly untilMs: number;
}

/** PSR2 as a subtitle choice: its PG stream when the display flag is on and the stream exists, else off. */
function pgChoice(psr2: number, pg: readonly PgTrack[]): SubtitleChoice {
  const stream = psr2 & 0xfff;
  return (psr2 & PG_DISPLAY_FLAG) !== 0 && pg.some((t) => t.index === stream) ? { kind: 'pg', stream } : { kind: 'off' };
}

/**
 * A stored subtitle (or a viewer's Anime Tosho pick, with `fansub`) a resumed place names, fetched again: its place
 * entry (under the NAS's file name now) and files.
 */
interface Fetched {
  /** The place's entry it was fetched for. */
  readonly wanted: PlaceTextFile;
  readonly entry: PlaceTextFile;
  readonly subtitle: StoredSubtitle;
  readonly fansub?: PlaceFansub;
  readonly files: readonly File[];
}

/** The disc and playlist a stored subtitle is attached to. */
const sourceOf = (s: StoredSubtitle): PlaceSubtitleSource => ({ discKey: s.attachment.discKey, playlistId: s.attachment.playlistId });

/** A place's entry for a file from the NAS: a stored subtitle's or an Anime Tosho pick's (never on this device). */
const fromNas = (f: PlaceTextFile): boolean => f.subtitleId !== undefined || f.fansub !== undefined;

/** The stored files a place's text files name (by name, and by size when the place knows it), with the stored fonts. */
export function filesToAdd(wanted: readonly PlaceTextFile[], stored: readonly StoredTextFile[]): { readonly subtitles: readonly StoredTextFile[]; readonly fonts: readonly StoredTextFile[] } {
  const subtitles = wanted.flatMap((w) => {
    const f = stored.find((s) => s.name === w.name && !isFontName(s.name) && (w.size === 0 || s.bytes.byteLength === w.size));
    return f ? [f] : [];
  });
  return { subtitles, fonts: subtitles.length > 0 ? stored.filter((s) => isFontName(s.name)) : [] };
}

/**
 * Applies a launch's settings once its disc plays: volume and mute, audio and PG by language for another playlist's settings, and the text subtitle files (this device's, and on a resume
 * those stored on the NAS) with their placements, offsets and scale. A carried file this device has no bytes for (for
 * this disc), or that the NAS no longer has or can't send, is skipped silently. For Up next, a stored subtitle that was
 * shown picks this playlist's stored subtitle in its language instead, and the episode before's other files are left.
 */
export class LaunchSettingsApplier {
  private text: PendingText | null = null;
  /** Bumped by supersede: a re-add started under an older value loads and notes nothing. */
  private generation = 0;
  /** The open (`discOpens`) whose encode the pins were looked at for, so they apply once per open. */
  private pinnedOpen = -1;
  /** The stored subtitles being downloaded for a resume: stopped by supersede (and each by its timeout). */
  private readonly downloads = new Set<AbortController>();

  constructor(private readonly deps: LaunchSettingsDeps) {}

  /**
   * The user replaced the text set (a local pick, or a stored row in the menu): files still being re-added for the
   * launch are dropped, so they never replace the user's pick.
   */
  supersede(): void {
    this.generation++;
    this.text = null;
    for (const d of this.downloads) d.abort();
    this.downloads.clear();
  }

  /**
   * Each snapshot of the player. A place's shader set is never applied: the shader is this device's own choice (Off
   * until chosen here), so a place saved elsewhere doesn't switch one on.
   */
  observe(s: PlayerSnapshot): void {
    if (this.text) this.finishText(s);
    // nothing playing: no playlist to pick a resumed subtitle for, so the launch waits (a pick needs one)
    const playlistId = s.currentPlaylistId;
    if (playlistId === null || (s.engineState !== 'playing' && s.engineState !== 'paused')) return;
    const launch = this.deps.places.takeLaunchSettings();
    const { controller } = this.deps;
    if (s.encodeId !== null && this.pinnedOpen !== controller.discOpens) {
      this.pinnedOpen = controller.discOpens;
      // a fresh encode: the person's pinned languages; a resume, Start from beginning or Up next keeps its own tracks
      if (!launch) this.applyPins(s);
    }
    if (!launch) return;
    const settings = launch.byLanguage ? settingsForUpNext(launch.settings, s.audioTracks, s.subtitles?.pg ?? [], launch.names) : launch.settings;
    controller.setVolume(settings.volume);
    if (settings.muted !== s.muted) controller.toggleMute();
    const pg = s.subtitles?.pg ?? [];
    // Up next: a stored subtitle shown on the episode before carries its language to this one's
    // a pick for one part of a playlist of several episodes isn't carried: the next playlist's parts are its own
    const carried = launch.byLanguage && settings.textOn ? settings.textFiles.find((f) => fromNas(f) && f.language !== undefined && f.fansub?.part === undefined) : undefined;
    // an encode opens with no registers to restore its tracks from, so a resume sets them by number
    if (launch.byLanguage || s.encodeId !== null) {
      controller.selectAudio(settings.psr1);
      if (!settings.textOn) controller.selectSubtitle(pgChoice(settings.psr2, pg));
    }
    const encodeId = s.encodeId;
    if (encodeId !== null && carried) void this.pickNextEncode(encodeId, playlistId, carried, pgChoice(settings.psr2, pg));
    else if (carried?.fansub) void this.pickNextFansub(launch.discKey, playlistId, carried.fansub, carried.language!, pgChoice(settings.psr2, pg));
    else if (carried) void this.pickNext(launch.discKey, playlistId, carried.language!, pgChoice(settings.psr2, pg));
    else if (settings.textFiles.length > 0) void this.addText(launch.discKey, playlistId, settings, !launch.byLanguage, encodeId);
  }

  /** Starts a fresh encode on the person's pinned audio and subtitle languages, where the episode has them. */
  private applyPins(s: PlayerSnapshot): void {
    const prefs = this.deps.discPreferences?.();
    if (!prefs) return;
    const pick = settingsForPins(s.audioTracks, s.subtitles?.pg ?? [], prefs);
    if (pick.audio !== null) this.deps.controller.selectAudio(pick.audio);
    if (pick.subtitle !== null) this.deps.controller.selectSubtitle({ kind: 'pg', stream: pick.subtitle });
  }

  /** An encoded episode's NAS subtitle sources, within STORED_FETCH_TIMEOUT_MS; null when there are none to be had. */
  private async encodeSources(encodeId: string): Promise<EncodeSubtitleSources | null> {
    const load = this.deps.loadEncodeSubtitles;
    if (!this.deps.nas || !load) return null;
    try {
      return await within(load(encodeId), STORED_FETCH_TIMEOUT_MS);
    } catch (err) {
      this.deps.log?.("reading the episode's subtitle sources failed", err);
      return null;
    }
  }

  /**
   * Next episode or Up next onto an encoded episode: its own sources, never the episode before's. An Anime Tosho pick
   * lists its release against this episode's source disc and playlist and takes the track of the same name in the file
   * of this episode's number, placed in the episode as the search places one; a stored subtitle (or a pick with no such
   * track) is this episode's stored subtitle in the same language, placed where the encode says; else PG.
   */
  private async pickNextEncode(encodeId: string, playlistId: string, carried: PlaceTextFile, pg: SubtitleChoice): Promise<void> {
    const { controller, nas, pickStored, pickFansub } = this.deps;
    const opens = controller.discOpens;
    const gen = this.generation;
    const current = (): boolean => controller.discOpens === opens && this.generation === gen;
    const sources = await this.encodeSources(encodeId);
    if (!current()) return;
    const entry = sources?.entry ?? null;
    const fansub = carried.fansub;
    if (fansub && nas && pickFansub && entry && hasSource(entry)) {
      let req: FansubPickRequest | null = null;
      let trackName = '';
      try {
        const listed = await within(nas.toshoRelease(fansub.releaseId, entry.discKey, entry.playlistId), STORED_FETCH_TIMEOUT_MS);
        const file = listed.files.find((f) => f.episode === entry.episode);
        const track = file?.tracks.find((t) => sameTrack(t, fansub.trackName));
        if (file && track) {
          req = { fileId: file.id, track: track.track, discKey: entry.discKey, playlistId: entry.playlistId };
          trackName = track.name;
        }
      } catch (err) {
        this.deps.log?.('listing the Anime Tosho release failed', err);
      }
      if (!current()) return;
      if (req) {
        const source = { discKey: entry.discKey, playlistId: entry.playlistId };
        void pickFansub(req, { releaseId: fansub.releaseId, trackName }, { playlistId, startUs: (p) => encodePickStartUs(p, entry.episodeStartMs), source });
        return;
      }
    }
    const subtitle = sources && pickStored ? sameLanguage(sources.stored.map((x) => x.subtitle), carried.language!) : null;
    const match = subtitle ? sources!.stored.find((x) => x.subtitle === subtitle)! : null;
    if (match) void pickStored!(match.subtitle, { playlistId, startUs: () => match.startUs, source: sourceOf(match.subtitle) });
    else controller.selectSubtitle(pg);
  }

  /**
   * Up next after an Anime Tosho pick: the release is listed for this playlist, and the episode's file there
   * with a track of the same name is picked as the search picks one. With none (or the release not listed), as for a
   * stored subtitle: this playlist's stored subtitle in the pick's language, else PG.
   */
  private async pickNextFansub(discKey: string, playlistId: string, fansub: PlaceFansub, language: string, pg: SubtitleChoice): Promise<void> {
    const { controller, nas, pickFansub } = this.deps;
    const opens = controller.discOpens;
    const gen = this.generation;
    let req: FansubPickRequest | null = null;
    let trackName = '';
    if (nas && pickFansub) {
      try {
        const listed = await within(nas.toshoRelease(fansub.releaseId, discKey, playlistId), STORED_FETCH_TIMEOUT_MS);
        const file = listed.files.find((f) => f.id === listed.matchedFileId);
        const track = file?.tracks.find((t) => sameTrack(t, fansub.trackName));
        if (file && track) {
          req = { fileId: file.id, track: track.track, discKey, playlistId };
          trackName = track.name;
        }
      } catch (err) {
        this.deps.log?.('listing the Anime Tosho release failed', err);
      }
    }
    if (controller.discOpens !== opens || this.generation !== gen) return;
    if (req) void pickFansub!(req, { releaseId: fansub.releaseId, trackName });
    else await this.pickNext(discKey, playlistId, language, pg);
  }

  /**
   * Up next: this playlist's stored subtitle in `language`, picked as the menu picks one (at its default offset); with
   * none (or no list), PG as the language chose it.
   */
  private async pickNext(discKey: string, playlistId: string, language: string, pg: SubtitleChoice): Promise<void> {
    const { controller, nas, pickStored } = this.deps;
    const opens = controller.discOpens;
    const gen = this.generation;
    let match: StoredSubtitle | null = null;
    if (nas && pickStored) {
      try {
        match = sameLanguage(forPlaylist(await nas.subtitlesForDisc(discKey, { timeoutMs: STORED_LIST_TIMEOUT_MS }), discKey, playlistId), language);
      } catch (err) {
        this.deps.log?.('listing the stored subtitles failed', err);
      }
    }
    // another disc, or a pick the user made while the list came (supersede): theirs stands
    if (controller.discOpens !== opens || this.generation !== gen) return;
    if (match) void pickStored!(match);
    else controller.selectSubtitle(pg);
  }

  /**
   * A resume's text files again: local ones from this device's store, stored ones (`subtitleId`, only when `placed`:
   * the place is this playlist's) from the NAS, all in one load so the set is replaced once. A file that can't be had
   * is skipped silently.
   */
  private async addText(discKey: string, playlistId: string, settings: { readonly textFiles: readonly PlaceTextFile[]; readonly textOn: boolean; readonly psr2: number; readonly textScale: number }, placed: boolean, encodeId: string | null): Promise<void> {
    const { controller, places } = this.deps;
    const opens = controller.discOpens;
    const gen = this.generation;
    const current = (): boolean => controller.discOpens === opens && this.generation === gen;
    try {
      const [{ subtitles, fonts }, fetched] = await Promise.all([
        places.storedTextFiles(discKey).then((kept) => filesToAdd(settings.textFiles.filter((f) => !fromNas(f)), kept)),
        !placed
          ? Promise.resolve([])
          : encodeId !== null
            ? this.fetchForEncode(encodeId, settings.textFiles)
            : Promise.all([this.fetchStored(discKey, settings.textFiles), this.fetchPicks(discKey, playlistId, settings.textFiles)]).then(([a, b]) => [...a, ...b]),
      ]);
      if ((subtitles.length === 0 && fetched.length === 0) || !current()) return;
      const local = new Map(subtitles.map((f) => [f.name, f]));
      const toFile = (f: StoredTextFile): File => new File([f.bytes as Uint8Array<ArrayBuffer>], f.name);
      const localFiles = [...subtitles, ...fonts].map(toFile);
      // the place's order (the engine lists the set in load order), then the fonts
      const entries: PlaceTextFile[] = [];
      const files: File[] = [];
      for (const f of settings.textFiles) {
        const got = fromNas(f) ? fetched.find((x) => x.wanted === f) : undefined;
        if (got) {
          entries.push(got.entry);
          files.push(got.files[0]!);
        } else if (!fromNas(f) && local.has(f.name) && !entries.some((e) => e.name === f.name)) {
          entries.push(f);
          files.push(toFile(local.get(f.name)!));
        }
      }
      files.push(...fonts.map(toFile), ...fetched.flatMap((x) => x.files.slice(1)));
      const pending: PendingText = {
        opens, files: entries, placed, textOn: settings.textOn, psr2: settings.psr2, scale: settings.textScale,
        untilMs: this.now() + TEXT_WAIT_MS,
      };
      this.text = pending;
      try {
        await controller.loadSubtitleFiles(files);
      } catch (err) {
        if (this.text === pending) this.text = null;
        throw err;
      }
      if (!current()) return;
      // The local ones kept again for this disc's later places (their sizes); the NAS keeps the stored ones. Keeping
      // them clears the saver's note at once (before its first await), so the note follows the start of the keep, and
      // doesn't wait for (or depend on) the device's write.
      const keeping = subtitles.length > 0 ? places.addTextFiles(localFiles) : Promise.resolve();
      // A stored pick replaces the set, so a place names at most one stored subtitle (the saver keeps one note),
      // except a set of Anime Tosho picks for a playlist of several episodes.
      const stored = fetched[0];
      const set = fetched.filter((x) => x.fansub?.part !== undefined);
      if (set.length > 1) {
        // a playlist of several episodes: one pick for each, all noted
        places.noteFansubPicks(set.map((x) => ({ fileName: x.subtitle.fileName, fansub: x.fansub!, size: x.subtitle.fileSize, language: x.subtitle.language })));
        this.deps.onFansubPick?.(set[0]!.subtitle as FansubPick, set[0]!.fansub!);
      } else if (fetched.length > 1 && fetched.every((x) => !x.fansub)) {
        // stored subtitles picked together, one for each episode of the playlist
        places.noteStoredSubtitles(fetched.map((x) => ({ fileName: x.subtitle.fileName, id: x.subtitle.id, size: x.subtitle.fileSize, language: x.subtitle.language })));
        this.deps.onStoredSubtitle?.(stored!.subtitle.id);
      } else if (stored?.fansub) {
        places.noteFansubPick(stored.subtitle.fileName, stored.fansub, stored.subtitle.fileSize, stored.subtitle.language, stored.entry.source);
        this.deps.onFansubPick?.(stored.subtitle as FansubPick, stored.fansub);
      } else if (stored) {
        places.noteStoredSubtitle(stored.subtitle.fileName, stored.subtitle.id, stored.subtitle.fileSize, stored.subtitle.language, stored.entry.source);
        this.deps.onStoredSubtitle?.(stored.subtitle.id);
      }
      await keeping;
    } catch (err) {
      this.deps.log?.('adding the subtitle files again failed', err);
    }
  }

  /** The stored subtitles a place names, by id, fetched from the NAS; one gone or failing is left out. */
  private async fetchStored(discKey: string, wanted: readonly PlaceTextFile[]): Promise<Fetched[]> {
    const { nas } = this.deps;
    const ids = wanted.filter((f) => f.subtitleId !== undefined);
    if (!nas || ids.length === 0) return [];
    let list: StoredSubtitle[];
    try {
      list = await nas.subtitlesForDisc(discKey, { timeoutMs: STORED_LIST_TIMEOUT_MS });
    } catch (err) {
      this.deps.log?.('listing the stored subtitles failed', err);
      return [];
    }
    const found = await Promise.all(ids.map(async (entry): Promise<Fetched | null> => {
      const subtitle = list.find((x) => x.id === entry.subtitleId);
      if (!subtitle) return null;
      const download = new AbortController();
      this.downloads.add(download);
      try {
        const files = await within(nas.subtitleFiles(subtitle, download.signal), STORED_FETCH_TIMEOUT_MS, () => download.abort());
        return { wanted: entry, entry: { ...entry, name: subtitle.fileName }, subtitle, files };
      } catch (err) {
        this.deps.log?.('fetching the stored subtitle failed', err);
        return null;
      } finally {
        this.downloads.delete(download);
      }
    }));
    return found.filter((x): x is Fetched => x !== null);
  }

  /**
   * The Anime Tosho picks a place names, picked again on the NAS for this playlist (from its cache, or fetched again)
   * with their files, each within STORED_FETCH_TIMEOUT_MS. A NAS that no longer knows the file (404 unknown-file) is
   * asked to list its release first. One that fails shows PICK_FAILED and is left out, so the text set stays as it was.
   */
  private async fetchPicks(discKey: string, playlistId: string, wanted: readonly PlaceTextFile[]): Promise<Fetched[]> {
    const { nas, controller } = this.deps;
    const picks = wanted.filter((f) => f.fansub !== undefined);
    if (!nas || picks.length === 0) return [];
    const opens = controller.discOpens;
    const gen = this.generation;
    const found = await Promise.all(picks.map(async (entry): Promise<Fetched | null> => {
      const fansub = entry.fansub!;
      const req: FansubPickRequest = { fileId: fansub.fileId, track: fansub.track, discKey, playlistId, ...(fansub.part ? { part: fansub.part } : {}) };
      const download = new AbortController();
      this.downloads.add(download);
      const fetchOne = async (): Promise<Fetched> => {
        let subtitle: FansubPick;
        try {
          subtitle = await nas.pickFansub(req);
        } catch (err) {
          if (!(err instanceof NasHttpError && err.status === 404 && err.code === 'unknown-file')) throw err;
          await nas.toshoRelease(fansub.releaseId, discKey, playlistId);
          subtitle = await nas.pickFansub(req);
        }
        const files = await nas.subtitleFiles(subtitle, download.signal);
        return { wanted: entry, entry: { ...entry, name: subtitle.fileName }, subtitle, fansub, files };
      };
      try {
        return await within(fetchOne(), STORED_FETCH_TIMEOUT_MS, () => download.abort());
      } catch (err) {
        this.deps.log?.('picking the Anime Tosho subtitle again failed', err);
        if (controller.discOpens === opens && this.generation === gen) controller.showNotice(FANSUB_NOTICE_CODE, PICK_FAILED);
        return null;
      } finally {
        this.downloads.delete(download);
      }
    }));
    return found.filter((x): x is Fetched => x !== null);
  }

  /**
   * A resumed encoded episode's NAS subtitles, from its own sources (the subtitle store doesn't know its key): a stored
   * subtitle by id, placed where the encode says; an Anime Tosho pick from its release listed against the source disc
   * and playlist (the place's, else the entry's), the file of the episode's number (else the one picked), the track
   * picked (else one of the same name), placed in the episode as the search places one. Each within
   * STORED_FETCH_TIMEOUT_MS; one that can't be had is left out (a pick shows PICK_FAILED).
   */
  private async fetchForEncode(encodeId: string, wanted: readonly PlaceTextFile[]): Promise<Fetched[]> {
    const { nas, controller } = this.deps;
    const fromTheNas = wanted.filter(fromNas);
    if (!nas || fromTheNas.length === 0) return [];
    const opens = controller.discOpens;
    const gen = this.generation;
    const sources = await this.encodeSources(encodeId);
    if (!sources) return [];
    const { entry } = sources;
    const found = await Promise.all(fromTheNas.map(async (want): Promise<Fetched | null> => {
      const download = new AbortController();
      this.downloads.add(download);
      try {
        if (want.subtitleId !== undefined) {
          const hit = sources.stored.find((x) => x.subtitle.id === want.subtitleId);
          if (!hit) return null;
          const files = await within(nas.subtitleFiles(hit.subtitle, download.signal), STORED_FETCH_TIMEOUT_MS, () => download.abort());
          return { wanted: want, entry: { ...want, name: hit.subtitle.fileName, startUs: hit.startUs, source: sourceOf(hit.subtitle) }, subtitle: hit.subtitle, files };
        }
        const fansub = want.fansub!;
        const source = want.source ?? (hasSource(entry) ? { discKey: entry.discKey, playlistId: entry.playlistId } : null);
        const fetchOne = async (): Promise<Fetched> => {
          if (!source) throw new Error('the episode names no source disc');
          const listed = await nas.toshoRelease(fansub.releaseId, source.discKey, source.playlistId);
          const file = listed.files.find((f) => f.episode === entry.episode) ?? listed.files.find((f) => f.id === fansub.fileId);
          const track = file?.id === fansub.fileId ? fansub.track : file?.tracks.find((t) => sameTrack(t, fansub.trackName))?.track;
          if (!file || track === undefined) throw new Error("the release has no such track for this episode");
          const subtitle = await nas.pickFansub({ fileId: file.id, track, discKey: source.discKey, playlistId: source.playlistId });
          const files = await nas.subtitleFiles(subtitle, download.signal);
          const picked: PlaceFansub = { ...fansub, fileId: file.id, track };
          const startUs = encodePickStartUs(subtitle, entry.episodeStartMs ?? 0);
          return { wanted: want, entry: { ...want, name: subtitle.fileName, startUs, fansub: picked, source }, subtitle, fansub: picked, files };
        };
        return await within(fetchOne(), STORED_FETCH_TIMEOUT_MS, () => download.abort());
      } catch (err) {
        this.deps.log?.("fetching the episode's NAS subtitle again failed", err);
        if (want.fansub !== undefined && controller.discOpens === opens && this.generation === gen) controller.showNotice(FANSUB_NOTICE_CODE, PICK_FAILED);
        return null;
      } finally {
        this.downloads.delete(download);
      }
    }));
    return found.filter((x): x is Fetched => x !== null);
  }

  private now(): number {
    return (this.deps.nowMs ?? Date.now)();
  }

  /**
   * Once the engine has the files: their placements (the same playlist's only), offsets and scale, and PG back if text
   * was off. Given up on another disc, past TEXT_WAIT_MS, or at a list without them (a file that didn't parse).
   */
  private finishText(s: PlayerSnapshot): void {
    const t = this.text!;
    const { controller } = this.deps;
    const subs = s.subtitles;
    const loaded = subs?.text?.files;
    if (controller.discOpens !== t.opens || this.now() > t.untilMs) {
      this.text = null;
      return;
    }
    if (!subs || !loaded) return;
    this.text = null;
    if (!t.files.every((f) => loaded.some((l) => l.name === f.name))) return;
    for (const f of t.files) {
      const i = loaded.findIndex((l) => l.name === f.name);
      const now = loaded[i]!;
      if (t.placed && f.startUs !== now.startUs) controller.setSubtitleStart(i, f.startUs);
      if (f.offsetMs !== now.offsetMs) controller.shiftSubtitleFile(i, f.offsetMs - now.offsetMs);
    }
    if (t.scale !== subs.scale) controller.scaleSubtitles(t.scale - subs.scale);
    if (!t.textOn) controller.selectSubtitle(pgChoice(t.psr2, subs.pg));
  }
}
