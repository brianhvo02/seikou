import { isFansub } from '@seikou/nas/nas-api';
import type { FansubPick, FansubPickRequest, PlaceSubtitleSource, StoredSubtitle } from '@seikou/nas/nas-api';
import { pickedSubtitles } from '@seikou/engine/controller/drop-files';
import type { PlayerController, PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import type { PlaceSaver } from '../place-saver';
import { TEXT_WAIT_MS } from '../place-apply';
import { NasHttpError, type NasClient } from './nas-client';
import { startFor } from './subtitle-model';
import { EPISODE_CHANGED, PICK_FAILED, placeTrackName, type FansubOrigin } from './tosho-search-model';

/** The notice shown when a subtitle from the NAS can't be fetched or loaded. */
export const STORED_PICK_FAILED = "Couldn't load the subtitles from the NAS.";
const NOTICE_CODE = 'stored-subtitle';
const FANSUB_NOTICE_CODE = 'fansub-pick';

/** What `StoredSubtitlePicker` works through: the NAS client's file calls, the player controller, the place saver, a snapshot reader and how long to wait for the text set. */
export interface StoredPickDeps {
  readonly nas: Pick<NasClient, 'subtitleFiles' | 'pickFansub'>;
  readonly controller: Pick<PlayerController, 'discOpens' | 'encodingCancels' | 'loadSubtitleFiles' | 'setSubtitleStart' | 'shiftSubtitleFile' | 'selectSubtitle' | 'showNotice' | 'dismissNotice' | 'subscribe'>;
  readonly places: Pick<PlaceSaver, 'noteStoredSubtitle' | 'noteStoredSubtitles' | 'noteFansubPick' | 'noteFansubPicks'>;
  readonly snapshot: () => PlayerSnapshot;
  readonly log?: (message: string, err: unknown) => void;
  /** TEXT_WAIT_MS by default. */
  readonly waitMs?: number;
}

/** Whether files picked or dropped replace the text set (as `loadSubtitleFiles` takes them): fonts alone don't. */
export function replacesTextSet(files: readonly File[]): boolean {
  return pickedSubtitles(files).length > 0;
}

type WaitResult = 'listed' | 'timeout' | 'abandoned';

/** One episode of a set of picks: the track asked for (its `part` the episode's stretch of the playlist) and where it goes. */
export interface SetPick {
  readonly req: FansubPickRequest;
  readonly startUs: number;
}

/** The notice while a set of picks is fetched, and the one when some episodes got none. */
export const setProgress = (done: number, total: number): string => `Getting subtitles: episode ${done} of ${total}…`;
/** The notice when some episodes of a set got no subtitles; `limited` when the NAS's hourly allowance of picks ran out. */
export const setPartly = (placed: number, total: number, limited = false): string =>
  `Subtitles loaded for ${placed} of ${total} episodes${limited ? ': you have reached the hourly limit of picks. Pick again later for the rest' : ''}.`;
/** The engine's notice asking for each file to be placed, which a set places itself. */
const PLACE_NOTICE_CODE = 'subtitle-file';
/** The notice when the hourly allowance was gone before any episode of a set was picked. */
export const TOO_MANY_PICKS = 'You have reached the hourly limit of Anime Tosho picks. Try again later.';

/**
 * Where a pick goes when it is not placed on its own attachment's playlist: an encoded episode's, whose one playlist
 * (`playlistId`) is not the source disc's. `startUs` is the subtitle's place in it (`storedForEncode`,
 * `encodePickStartUs`). `source`, the disc and playlist the subtitle belongs to, is noted with the pick, so a resume
 * and the next episode can find it again from the encode's own sources.
 */
export interface PickPlacement {
  readonly playlistId: string;
  startUs(s: StoredSubtitle): number | null;
  readonly source?: PlaceSubtitleSource;
}

/**
 * Picks subtitles stored on the NAS in the player, one at a time: the newest pick (or a local pick, `supersede`)
 * abandons an older one still fetching or waiting, which then applies nothing.
 */
export class StoredSubtitlePicker {
  private generation = 0;
  private abandonWait: (() => void) | null = null;

  constructor(private readonly deps: StoredPickDeps) {}

  /** A local pick replaced the text set: a stored pick in flight applies nothing. */
  supersede(): void {
    this.generation++;
    this.abandonWait?.();
    this.abandonWait = null;
  }

  /**
   * The subtitle's file and fonts become the text set (replacing any, as a local pick does), placed at its episode's
   * or chapter's start with its default offset, shown, and noted for the place. A failed fetch, or an engine that
   * doesn't list the file in time (the encoding prompt aside), shows a notice. True once placed. A viewer's Anime Tosho
   * pick (`s.pick`) is noted with `origin`, the release it was listed from (so a resume can list it again) and its
   * track's listed name (so Up next can find it).
   */
  pick(s: StoredSubtitle, origin?: FansubOrigin, at?: PickPlacement): Promise<boolean> {
    this.supersede();
    return this.load(this.generation, s, origin, at);
  }

  /**
   * A viewer's pick from the Anime Tosho search: the NAS fetches the track and lines it up on this playlist, then it
   * loads as `pick` does. A refusal (too many fetches this hour, a file the NAS didn't list) shows PICK_FAILED and
   * leaves the text set as it was; another playlist playing than `req`'s (or `at`'s), before or after, shows
   * EPISODE_CHANGED. The pick once placed, else null.
   */
  async pickFansub(req: FansubPickRequest, origin: FansubOrigin, at?: PickPlacement): Promise<FansubPick | null> {
    this.supersede();
    const gen = this.generation;
    const opens = this.deps.controller.discOpens;
    const playlistId = at?.playlistId ?? req.playlistId;
    if (this.deps.snapshot().currentPlaylistId !== playlistId) {
      this.deps.controller.showNotice(FANSUB_NOTICE_CODE, EPISODE_CHANGED);
      return null;
    }
    let picked: FansubPick;
    try {
      picked = await this.deps.nas.pickFansub(req);
    } catch (err) {
      this.log('lining up the Anime Tosho pick failed', err);
      if (gen === this.generation && this.deps.controller.discOpens === opens) this.deps.controller.showNotice(FANSUB_NOTICE_CODE, PICK_FAILED);
      return null;
    }
    if (gen !== this.generation || this.deps.controller.discOpens !== opens) return null;
    if (this.deps.snapshot().currentPlaylistId !== playlistId) {
      this.deps.controller.showNotice(FANSUB_NOTICE_CODE, EPISODE_CHANGED);
      return null;
    }
    return (await this.load(gen, picked, origin, at)) ? picked : null;
  }

  /**
   * Stored subtitles of a playlist of several episodes picked together (`storedSet`): all loaded as one text set, each
   * at its chapter's start with its default offset, and all noted for the place. One that can't be fetched is left out,
   * and the notice says how many loaded; false when none was placed.
   */
  async pickSet(subs: readonly StoredSubtitle[]): Promise<boolean> {
    this.supersede();
    const gen = this.generation;
    const { nas, controller, places } = this.deps;
    const opens = controller.discOpens;
    const current = (): boolean => gen === this.generation && controller.discOpens === opens;
    const playlistId = subs[0]?.attachment.playlistId;
    const files: File[] = [];
    const got: StoredSubtitle[] = [];
    for (const s of subs) {
      try {
        const own = await nas.subtitleFiles(s);
        for (const f of own) if (!files.some((x) => x.name === f.name)) files.push(f);
        got.push(s);
      } catch (err) {
        this.log('fetching a stored subtitle of the set failed', err);
      }
      if (!current()) return false;
    }
    if (got.length === 0) {
      controller.showNotice(NOTICE_CODE, STORED_PICK_FAILED);
      return false;
    }
    const before = this.deps.snapshot().subtitles?.text ?? null;
    const listed = this.waitFor(current, () => {
      const text = this.deps.snapshot().subtitles?.text;
      return text != null && text !== before && text.files.length === got.length && got.every((s) => text.files.some((f) => f.name === s.fileName));
    });
    try {
      await controller.loadSubtitleFiles(files);
    } catch (err) {
      if (gen === this.generation) this.supersede();
      this.log('loading the stored subtitles failed', err);
      return false;
    }
    const result = await listed;
    if (result === 'timeout' && current()) controller.showNotice(NOTICE_CODE, STORED_PICK_FAILED);
    if (result !== 'listed' || !current()) return false;
    const snap = this.deps.snapshot();
    if (snap.currentPlaylistId !== playlistId) return false;
    const loaded = snap.subtitles!.text!.files;
    for (const s of got) {
      const at = loaded.findIndex((f) => f.name === s.fileName);
      const start = startFor(s, snap.chapters);
      if (start !== null && start !== loaded[at]!.startUs) controller.setSubtitleStart(at, start);
      if (s.offsetMs !== loaded[at]!.offsetMs) controller.shiftSubtitleFile(at, s.offsetMs - loaded[at]!.offsetMs);
    }
    controller.selectSubtitle({ kind: 'text' });
    controller.dismissNotice(PLACE_NOTICE_CODE);
    if (got.length < subs.length) controller.showNotice(NOTICE_CODE, setPartly(got.length, subs.length));
    places.noteStoredSubtitles(got.map((s) => ({ fileName: s.fileName, id: s.id, size: s.fileSize, language: s.language })));
    return true;
  }

  /**
   * A viewer's pick for a playlist of several episodes: one track for each (`picks`, in episode order, null where the
   * release has none), each lined up by the NAS with its own part of the playlist, then all loaded as one text set with
   * each file at its episode's start. An episode whose track can't be fetched or lined up is left without; the notice
   * says how many loaded when not all did (and why, when the hourly allowance ran out, after which no more are asked
   * for). The place notes every pick with its part, so a resume brings the set back. `onStep` hears each request as it
   * starts. The picks placed, in episode order with null for the ones left out; null when nothing was placed;
   * `'unsupported'` when the NAS refuses the first request as malformed (an older NAS, which knows no parts), with
   * nothing changed.
   */
  async pickFansubSet(picks: readonly (SetPick | null)[], origin: FansubOrigin, onStep?: (req: FansubPickRequest) => void): Promise<readonly (FansubPick | null)[] | null | 'unsupported'> {
    this.supersede();
    const gen = this.generation;
    const { nas, controller, places } = this.deps;
    const opens = controller.discOpens;
    const current = (): boolean => gen === this.generation && controller.discOpens === opens;
    const playlistId = picks.find((p) => p !== null)?.req.playlistId;
    if (playlistId === undefined) return null;
    if (this.deps.snapshot().currentPlaylistId !== playlistId) {
      controller.showNotice(FANSUB_NOTICE_CODE, EPISODE_CHANGED);
      return null;
    }
    const got: (FansubPick | null)[] = [];
    const files: File[] = [];
    let limited = false;
    let asked = 0;
    for (const [i, p] of picks.entries()) {
      let picked: FansubPick | null = null;
      if (p !== null && !limited) {
        controller.showNotice(FANSUB_NOTICE_CODE, setProgress(i + 1, picks.length));
        onStep?.(p.req);
        asked++;
        try {
          picked = await nas.pickFansub(p.req);
          const own = await nas.subtitleFiles(picked);
          for (const f of own) if (!files.some((x) => x.name === f.name)) files.push(f);
        } catch (err) {
          this.log(`lining up episode ${i + 1} of the Anime Tosho set failed`, err);
          picked = null;
          if (err instanceof NasHttpError && err.status === 400 && asked === 1 && current()) {
            controller.dismissNotice(FANSUB_NOTICE_CODE);
            return 'unsupported';
          }
          if (err instanceof NasHttpError && err.status === 429) limited = true;
        }
        if (!current()) return null;
      }
      got.push(picked);
    }
    const placed = got.filter((p) => p !== null);
    if (placed.length === 0 || this.deps.snapshot().currentPlaylistId !== playlistId) {
      controller.showNotice(FANSUB_NOTICE_CODE, placed.length > 0 ? EPISODE_CHANGED : limited ? TOO_MANY_PICKS : PICK_FAILED);
      return null;
    }
    const before = this.deps.snapshot().subtitles?.text ?? null;
    const listed = this.waitFor(current, () => {
      const text = this.deps.snapshot().subtitles?.text;
      return text != null && text !== before && text.files.length === placed.length && placed.every((p) => text.files.some((f) => f.name === p.fileName));
    });
    try {
      await controller.loadSubtitleFiles(files);
    } catch (err) {
      if (gen === this.generation) this.supersede();
      this.log('loading the Anime Tosho set failed', err);
      return null;
    }
    const result = await listed;
    if (result === 'timeout' && current()) controller.showNotice(FANSUB_NOTICE_CODE, PICK_FAILED);
    if (result !== 'listed' || !current()) return null;
    const snap = this.deps.snapshot();
    if (snap.currentPlaylistId !== playlistId) return null;
    const loaded = snap.subtitles!.text!.files;
    const notes: Parameters<PlaceSaver['noteFansubPicks']>[0][number][] = [];
    for (const [i, p] of got.entries()) {
      if (p === null) continue;
      const at = loaded.findIndex((f) => f.name === p.fileName);
      const { startUs, req } = picks[i]!;
      if (loaded[at]!.startUs !== startUs) controller.setSubtitleStart(at, startUs);
      if (p.offsetMs !== loaded[at]!.offsetMs) controller.shiftSubtitleFile(at, p.offsetMs - loaded[at]!.offsetMs);
      const fansub = { releaseId: origin.releaseId, fileId: p.source.toshoFileId, track: p.source.track, trackName: placeTrackName(origin.trackName), ...(req.part ? { part: req.part } : {}) };
      notes.push({ fileName: p.fileName, fansub, size: p.fileSize, language: p.language });
    }
    controller.selectSubtitle({ kind: 'text' });
    controller.dismissNotice(PLACE_NOTICE_CODE);
    controller.showNotice(FANSUB_NOTICE_CODE, placed.length === picks.length ? `Subtitles loaded for ${placed.length} episodes.` : setPartly(placed.length, picks.length, limited));
    places.noteFansubPicks(notes);
    return got;
  }

  private async load(gen: number, s: StoredSubtitle, origin: FansubOrigin | undefined, at: PickPlacement | undefined): Promise<boolean> {
    const { nas, controller, places } = this.deps;
    const opens = controller.discOpens;
    const current = (): boolean => gen === this.generation && controller.discOpens === opens;
    const fansub = s.pick === true && isFansub(s) && origin !== undefined
      ? { releaseId: origin.releaseId, fileId: s.source.toshoFileId, track: s.source.track, trackName: placeTrackName(origin.trackName) }
      : null;
    const [code, failed] = s.pick === true ? [FANSUB_NOTICE_CODE, PICK_FAILED] : [NOTICE_CODE, STORED_PICK_FAILED];
    let files: File[];
    try {
      files = await nas.subtitleFiles(s);
    } catch (err) {
      this.log('fetching the stored subtitle failed', err);
      if (current()) controller.showNotice(code, failed);
      return false;
    }
    if (!current()) return false;
    // the set before the load: the engine's answer is a new set holding just this file
    const before = this.deps.snapshot().subtitles?.text ?? null;
    const listed = this.waitFor(current, () => {
      const text = this.deps.snapshot().subtitles?.text;
      return text != null && text !== before && text.files.length === 1 && text.files[0]!.name === s.fileName;
    });
    try {
      await controller.loadSubtitleFiles(files);
    } catch (err) {
      if (gen === this.generation) this.supersede();
      this.log('loading the stored subtitle failed', err);
      return false;
    }
    const result = await listed;
    if (result === 'timeout' && current()) controller.showNotice(code, failed);
    if (result !== 'listed' || !current()) return false;
    const snap = this.deps.snapshot();
    // the playlist it is for has given way to another (a disc program moved on): nothing to place it on
    if (snap.currentPlaylistId !== (at?.playlistId ?? s.attachment.playlistId)) return false;
    const loaded = snap.subtitles!.text!.files[0]!;
    const start = at ? at.startUs(s) : startFor(s, snap.chapters);
    if (start !== null && start !== loaded.startUs) controller.setSubtitleStart(0, start);
    if (s.offsetMs !== loaded.offsetMs) controller.shiftSubtitleFile(0, s.offsetMs - loaded.offsetMs);
    controller.selectSubtitle({ kind: 'text' });
    if (fansub) places.noteFansubPick(s.fileName, fansub, s.fileSize, s.language, at?.source);
    else if (s.pick !== true) places.noteStoredSubtitle(s.fileName, s.id, s.fileSize, s.language, at?.source);
    return true;
  }

  /**
   * Waits for `ready` after a snapshot. Gives up ('abandoned') once `current` fails, the pick is superseded or the
   * encoding prompt is cancelled (the user chose not to load it: nothing to report), and times out after waitMs without
   * the encoding prompt open: while it is open the clock stops, and starts over once it is answered.
   */
  private waitFor(current: () => boolean, ready: () => boolean): Promise<WaitResult> {
    const waitMs = this.deps.waitMs ?? TEXT_WAIT_MS;
    const cancels = this.deps.controller.encodingCancels;
    return new Promise<WaitResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (result: WaitResult): void => {
        if (settled) return;
        settled = true;
        stop();
        if (timer !== null) clearTimeout(timer);
        if (this.abandonWait === abandon) this.abandonWait = null;
        resolve(result);
      };
      const abandon = (): void => finish('abandoned');
      const clock = (): void => {
        const prompt = this.deps.snapshot().encodingPrompt !== null;
        if (prompt && timer !== null) {
          clearTimeout(timer);
          timer = null;
        } else if (!prompt && timer === null) timer = setTimeout(() => finish('timeout'), waitMs);
      };
      const stop = this.deps.controller.subscribe(() => {
        if (!current() || this.deps.controller.encodingCancels !== cancels) finish('abandoned');
        else if (ready()) finish('listed');
        else clock();
      });
      this.abandonWait = abandon;
      clock();
    });
  }

  private log(message: string, err: unknown): void {
    (this.deps.log ?? ((m, e) => console.warn(m, e)))(message, err);
  }
}
