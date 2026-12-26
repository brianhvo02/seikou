// SPDX-License-Identifier: LGPL-3.0-or-later
import { DISC_CHANGED_MESSAGE } from '@seikou/engine/disc/http-transport';
import type { LevelId } from '@seikou/nas/nas-api';
import type { PlaceSaver } from '../place-saver';
import type { VideoCaps } from '../video-caps';
import { ORIGINAL_ONLY, levelsQuery, type WasmPlayability } from './level-model';
import { NAS_MESSAGES, NasHttpError, PLACES_READ_TIMEOUT_MS, type NasClient } from './nas-client';
import { playLaunch, preflightView, resumeLaunch, startOverLaunch, type Launch, type PreflightInputs, type PreflightView } from './preflight-model';
import { within, type EpisodePart, type Timers } from './resume-model';

/**
 * The pre-flight of a NAS disc as it runs: it asks the NAS and the device for what `preflightView` decides from, keeps
 * the answers and the viewer's choices, and tells its subscribers of each change. It needs no page: every side effect
 * comes through `PreflightRunDeps`.
 */

/** Over WebRTC abroad a 3 s timeout would drop an MPEG-2/VC-1 disc to Original, while a NAS without levels answers 404 at once. */
export const LEVELS_TIMEOUT_MS = 10_000;

/** A speed probe that didn't answer within the pre-flight's bound (LEVELS_TIMEOUT_MS) counts as no measurement. */
export const UNKNOWN_PLAYABILITY: WasmPlayability = { mpeg2: 'unknown', vc1: 'unknown' };

/** What the pre-flight says of a failed request. A disc gone (or replaced) since its folder was listed answers 404 disc-changed. */
export const preflightError = (err: unknown): string =>
  err instanceof NasHttpError && err.code === 'disc-changed' ? DISC_CHANGED_MESSAGE : err instanceof Error ? err.message : String(err);

/** What the pre-flight runs on. */
export interface PreflightRunDeps {
  readonly nas: Pick<NasClient, 'manifest' | 'probe' | 'playbackPlaces' | 'continueWatching' | 'levels'>;
  /** Where the place a viewer starts over from is forgotten. */
  readonly places: Pick<PlaceSaver, 'forget'>;
  /** What this device plays and shows; never rejects. */
  readonly videoCaps: () => Promise<VideoCaps>;
  /** How fast the app's own decoder runs here; asked only for an MPEG-1/2 or VC-1 title. */
  readonly probeVideoDecoder: () => Promise<WasmPlayability>;
  /** The storage a read-ahead cache can use; asked only when the connection is slower than the title. Never rejects. */
  readonly storageRoom: () => Promise<number>;
  /** Whether this device can keep a read-ahead cache, as known now (see `PreflightRun.refresh`). */
  readonly canBuffer: () => boolean;
  readonly timers: Timers;
  /** The device's language, such as `en-GB`. */
  readonly language: string;
  /** Every wait asks first, none buffers silently (a test flag). */
  readonly askEveryWait?: boolean;
}

/** What is about to play: a disc, and for an episode or a link where in it (see `PreflightInputs`). */
export interface PreflightTarget {
  readonly discId: string;
  readonly playlistId?: string;
  readonly part?: EpisodePart;
  readonly startTimeS?: number;
  readonly resume?: boolean;
}

/** The inputs the run fills in as answers and choices arrive. */
type Known = Pick<PreflightInputs, 'manifest' | 'stored' | 'items' | 'mbps' | 'levels' | 'caps' | 'wasm' | 'picked' | 'auto' | 'quotaBytes'>;

/**
 * One disc's pre-flight, asking from the moment it is made until `dispose`. Another disc, or another place to play it
 * from, takes another run. `inputs`, `view` and `error` keep their values (and identities) between changes, so they
 * serve as an external store's snapshots.
 */
export class PreflightRun {
  private known: Known = {
    manifest: null, stored: undefined, items: undefined, mbps: undefined, levels: undefined, caps: undefined,
    wasm: undefined, picked: null, auto: null, quotaBytes: undefined,
  };
  private failure: string | null = null;
  private levelsFailure: string | null = null;
  private disposed = false;
  private readonly listeners = new Set<() => void>();
  private snapshot: PreflightInputs | null = null;
  private derived: { readonly inputs: PreflightInputs; readonly view: PreflightView } | null = null;
  private placesAsked = false;
  private itemsAsked = false;
  private wasmAsked = false;
  /** Bumped after a busy refusal, so the levels are asked again. */
  private levelsNonce = 0;
  /** What the latest levels request was asked with: a change asks again, and only the latest answer counts. */
  private levelsAsk: readonly unknown[] | null = null;
  /** The same for the storage estimate; null while it isn't wanted. */
  private storageAsk: readonly number[] | null = null;

  constructor(
    private readonly deps: PreflightRunDeps,
    private readonly target: PreflightTarget,
  ) {
    const { nas } = deps;
    nas.manifest(target.discId).then(
      (manifest) => this.learn({ manifest }),
      (err: unknown) => {
        if (this.disposed) return;
        this.failure = preflightError(err);
        this.tell();
      },
    );
    // A disc without a clip answers 404: no throughput line, and playback isn't held up.
    nas.probe(target.discId).then(
      ({ mbps }) => this.learn({ mbps }),
      () => this.learn({ mbps: null }),
    );
    void deps.videoCaps().then((caps) => this.learn({ caps }));
  }

  /** Calls `fn` after each change, until the returned function is called. */
  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** What is known so far. */
  readonly inputs = (): PreflightInputs => {
    if (this.disposed && this.snapshot) return this.snapshot;
    const canBuffer = this.deps.canBuffer();
    if (this.snapshot?.canBuffer !== canBuffer) {
      const { discId, playlistId, part, startTimeS, resume = false } = this.target;
      const { language, askEveryWait } = this.deps;
      this.snapshot = {
        ...this.known, discId, playlistId, part, startTimeS, resume, canBuffer, language,
        ...(askEveryWait !== undefined ? { askEveryWait } : {}),
      };
    }
    return this.snapshot;
  };

  /** What the pre-flight shows and asks for, derived from `inputs`. */
  readonly view = (): PreflightView => {
    const inputs = this.inputs();
    if (this.derived?.inputs !== inputs) this.derived = { inputs, view: preflightView(inputs) };
    return this.derived.view;
  };

  /** Why the manifest could not be read; null otherwise. */
  readonly error = (): string | null => this.failure;

  /**
   * Why the latest levels request brought none, when it failed or was not answered in time: Original then stands alone.
   * Null otherwise, and for a NAS that has no levels.
   */
  readonly levelsError = (): string | null => this.levelsFailure;

  /** The viewer's choice of level, which then stands. */
  pick(level: LevelId): void {
    this.learn({ picked: level });
  }

  /**
   * Asks the levels again: after the NAS refused a launch because it is busy, or after they did not come. In the second
   * case they are unknown until it answers, and the automatic level is chosen anew.
   */
  retryLevels(): void {
    this.levelsNonce++;
    if (this.levelsFailure !== null) {
      this.levelsFailure = null;
      this.set({ levels: undefined, auto: null });
    }
    this.learn({});
  }

  /** To be called when `canBuffer`'s answer has changed: what follows from it is asked. */
  refresh(): void {
    this.learn({});
  }

  /**
   * Start from beginning: where it opens the disc (see `startOverLaunch`), forgetting the place it names so the disc
   * doesn't offer it again.
   */
  startOver(): Launch {
    const launch = startOverLaunch(this.inputs(), this.view());
    if (launch.forget) void this.deps.places.forget(launch.forget);
    return launch;
  }

  /**
   * Where Wait opens the disc: as Resume with a place offered, as Start from beginning (forgetting the place) when the
   * disc has changed since, else as Play.
   */
  waitLaunch(): Launch {
    const view = this.view();
    if (view.offer.kind === 'ask') return resumeLaunch(this.inputs(), view);
    return view.offer.kind === 'changed' ? this.startOver() : playLaunch(this.inputs(), view);
  }

  /** Ends the run: nothing more is asked, and no later answer changes anything. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  private learn(patch: Partial<Known>): void {
    if (this.disposed) return;
    this.set(patch);
    this.ask();
    this.tell();
  }

  private set(patch: Partial<Known>): void {
    this.known = { ...this.known, ...patch };
    this.snapshot = null;
  }

  private tell(): void {
    for (const fn of [...this.listeners]) fn();
  }

  /** Asks whatever the latest answers make wanted: the places, the settings to carry, the speed probe, levels, storage. */
  private ask(): void {
    const { nas, timers } = this.deps;
    const { discId } = this.target;
    let view = this.view();

    // The places once the disc's key is known. A failed or stalled request is no place: Play waits 3 s for it at most.
    if (view.discKey !== null && !this.placesAsked) {
      this.placesAsked = true;
      const asked = nas.playbackPlaces(view.discKey, { timeoutMs: PLACES_READ_TIMEOUT_MS });
      void within(asked, PLACES_READ_TIMEOUT_MS, null, timers).then((stored) => this.learn({ stored }));
    }
    if (view.wantsCarried && !this.itemsAsked) {
      this.itemsAsked = true;
      const asked = nas.continueWatching({ timeoutMs: PLACES_READ_TIMEOUT_MS });
      void within(asked, PLACES_READ_TIMEOUT_MS, null, timers).then((items) => this.learn({ items }));
    }
    const { manifest } = this.known;
    if (!manifest) return;
    if (!this.wasmAsked) {
      this.wasmAsked = true;
      if (view.wasmCoding === null) this.set({ wasm: null });
      // an answer past the bound is kept for the next pre-flight (stored when measured)
      else void within(this.deps.probeVideoDecoder(), LEVELS_TIMEOUT_MS, UNKNOWN_PLAYABILITY, timers).then((wasm) => this.learn({ wasm }));
      view = this.view();
    }

    // Asked alongside the probe (not after the places); asked again when the places change the audio stream.
    const { caps, wasm } = this.known;
    if (view.original !== null && caps && wasm !== undefined) {
      const key = [view.launchPlaylist, view.levelAudio, this.levelsNonce];
      if (!this.levelsAsk || key.some((v, i) => v !== this.levelsAsk![i])) {
        this.levelsAsk = key;
        const asked = nas.levels(discId, { ...levelsQuery(caps, wasm), audio: view.levelAudio }).then(
          (levels) => ({ levels, error: null }),
          (err: unknown) => ({ levels: null, error: preflightError(err) }),
        );
        void within(asked, LEVELS_TIMEOUT_MS, { levels: null, error: NAS_MESSAGES.unreachable }, timers).then(({ levels, error }) => {
          if (this.levelsAsk !== key || this.disposed) return;
          this.levelsFailure = error;
          this.learn({ levels: levels ?? ORIGINAL_ONLY });
        });
      }
    }

    if (this.known.auto === null && view.levelState.auto !== null) {
      this.set({ auto: view.levelState.auto });
      view = this.view();
    }

    const { need, needsStorage } = view;
    if (!needsStorage || need === null) {
      this.storageAsk = null;
      return;
    }
    const key = [need.durationS, need.playlistBytes, need.connectionMbps];
    if (this.storageAsk && key.every((v, i) => v === this.storageAsk![i])) return;
    this.storageAsk = key;
    void this.deps.storageRoom().then((quotaBytes) => {
      if (this.storageAsk === key) this.learn({ quotaBytes });
    });
  }
}
