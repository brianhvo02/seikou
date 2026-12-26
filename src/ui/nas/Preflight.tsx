import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import type { DiscEntry, LevelAt } from '@seikou/nas/nas-api';
import type { PlayerController } from '@seikou/engine/controller/player-controller';
import { BUFFER_FAILED_COPY, readAheadCacheBytes, storageRoom, tooBigCopy, waitCopy, watchBufferFailure } from './buffer-model';
import { discBadges, discFacts, formatSize, mainPlaylistId, openFailed, type DiscFacts } from './library-model';
import { audioStarted } from './encode-launch';
import { nasDiscSpec } from './disc-spec';
import { videoCaps, wasmVideoPlayability } from '../video-caps';
import { DEVICE_CHECK_COPY, busyMessage } from './level-model';
import { launchManifest, levelSessionOf } from './level-session';
import { NasBusyError, type NasClient } from './nas-client';
import { useNasRoute, type NasHistory } from './nas-history';
import { nasRoutePath, type NasRoute } from './nas-route';
import { noticeMissingStart } from './missing-start-notice';
import type { PlayingRoute } from './playing-route';
import { LOCAL_DEVICE_NAME, type PlaceSaver } from '../place-saver';
import { pairingKey } from './nas-store';
import { ResumePrompt } from './ResumePrompt';
import { planOpening, playLaunch, resumeLaunch, waitOpening, type Launch, type Opening } from './preflight-model';
import { PreflightRun, preflightError, type PreflightRunDeps } from './preflight-run';
import type { EpisodePart } from './resume-model';

/** The disc to open: a folder listing's row, or a title's disc, whose size is only known from its manifest. */
export type PreflightDisc = Pick<DiscEntry, 'id' | 'name' | 'kind'> & { readonly sizeBytes: number | null };

interface PreflightProps {
  readonly nas: NasClient;
  readonly controller: PlayerController;
  readonly disc: PreflightDisc;
  /** An episode's playlist: the disc opens playing it (StartPoint), without running First Play. */
  readonly playlistId?: string;
  /** For an episode that is one part of `playlistId` (a play-all): the part, where Play and Start from beginning begin. */
  readonly part?: EpisodePart;
  /** The catalogue title it is opened from, which the player's Anime Tosho search starts with; absent from a folder or a link. */
  readonly title?: { readonly id: string; readonly name: string };
  /** A play link's time in the playlist, where it starts (from the beginning past its end, ignored without a playlist). */
  readonly startTimeS?: number;
  /** From a Continue watching card: the place is offered (Resume or Start from beginning) even with `startTimeS` given. */
  readonly resume?: boolean;
  /** Play goes into the address bar as the disc's play route, which `playingRoute` then keeps current. */
  readonly history: NasHistory;
  readonly playingRoute: PlayingRoute;
  /** Saves the launched disc's place, here and on the NAS. */
  readonly places: PlaceSaver;
  /** Play is about to push the play route: the screen holding this pre-flight keeps it shown on that route. */
  readonly onLaunch?: () => void;
  /** Whether the disc is UHD, once its manifest has shown it (for the row's badge). */
  readonly onFacts: (discId: string, facts: DiscFacts) => void;
  readonly onCancel: () => void;
}

const LIBRARY: NasRoute = { kind: 'library', shelf: null, q: '', filters: {} };

/**
 * ?bufferask=1 is test-only (E2E): every wait asks first (no silent buffering), so `ask` shows with a short synthetic disc.
 * Read once at load, from the address the app opened with: the NAS screens' paths leave the query behind.
 */
const ASK_EVERY_WAIT = new URLSearchParams(globalThis.location?.search ?? '').get('bufferask') === '1';

const TIMERS: PreflightRunDeps['timers'] = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

/** The storage a read-ahead cache can use here, counting what it holds now as free. */
const cacheRoom = (): Promise<number> => {
  const storage = globalThis.navigator?.storage;
  const reclaimable = typeof storage?.getDirectory === 'function' ? () => readAheadCacheBytes(() => storage.getDirectory()) : undefined;
  return storageRoom(storage, reclaimable);
};

/**
 * Before a NAS disc plays: its manifest, this connection's throughput against the disc's peak rate, and Play. When the
 * connection is slower than the main title (buffer first), Play buffers ahead first: silently for a short wait, else
 * after asking (Wait, or Play now with pauses); a device that can't hold the wait offers pauses.
 */
export function Preflight(props: PreflightProps): ReactElement | null {
  const { nas, controller, places, disc, playlistId, part, startTimeS, resume } = props;
  const [run, setRun] = useState<PreflightRun | null>(null);
  // Another disc, or another place to play it from, is another run. Made before the first paint.
  useLayoutEffect(() => {
    const made = new PreflightRun(
      {
        nas,
        places,
        videoCaps,
        probeVideoDecoder: () => wasmVideoPlayability(() => controller.probeVideoDecoder()),
        storageRoom: cacheRoom,
        canBuffer: () => controller.getSnapshot().readAheadCache !== false,
        timers: TIMERS,
        language: globalThis.navigator?.language ?? 'en',
        askEveryWait: ASK_EVERY_WAIT,
      },
      {
        discId: disc.id,
        ...(playlistId !== undefined ? { playlistId } : {}),
        ...(part !== undefined ? { part } : {}),
        ...(startTimeS !== undefined ? { startTimeS } : {}),
        ...(resume !== undefined ? { resume } : {}),
      },
    );
    setRun(made);
    return () => made.dispose();
  }, [nas, controller, places, disc.id, playlistId, part, startTimeS, resume]);
  return run && <PreflightScreen {...props} run={run} />;
}

/** The pre-flight as `run` has it: drawn, routed, and launched into the player. */
function PreflightScreen({ nas, controller, disc, title, history, playingRoute, places, onLaunch, onFacts, onCancel, run }: PreflightProps & { readonly run: PreflightRun }): ReactElement {
  const route = useNasRoute(history);
  const inputs = useSyncExternalStore(run.subscribe, run.inputs);
  const view = useSyncExternalStore(run.subscribe, run.view);
  const readError = useSyncExternalStore(run.subscribe, run.error);
  const { manifest, mbps, caps } = inputs;
  const {
    discKey, offer, playButton, originalMbps, levelAudio: levelAudioNumber, wasmCoding, checkingDevice, levelList,
    checkedLevel, rows, lines, selected, cannotBuffer, plan, playsWithPauses, resumeReady, playReady, waitReady,
  } = view;
  const facts = useMemo<DiscFacts | null>(() => (manifest ? discFacts(manifest) : null), [manifest]);
  /** Why the latest launch failed; null otherwise. */
  const [launchError, setLaunchError] = useState<string | null>(null);
  const error = launchError ?? readError;
  /**
   * 'launched' once the engine opens the disc ('buffering' while it buffers first): an open that fails there (shown as
   * the player's error) ends it.
   */
  const [opening, setOpening] = useState<'idle' | 'starting' | 'buffering' | 'launched'>('idle');
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const engineFailed = openFailed(snapshot);
  // What follows from whether this device can buffer (the storage estimate) is asked once the engine has said.
  useEffect(() => run.refresh(), [run, snapshot.readAheadCache]);
  // The manifest tells the screen holding this pre-flight about the disc; a new onFacts callback is no new disc.
  useEffect(() => {
    if (facts) onFacts(disc.id, facts);
  }, [facts]);
  /** Whether the address bar is this disc's play route (a link, or Play pressed here). */
  const onPlayRoute = route?.kind === 'play' && (route.discKey === discKey || route.discKey === `d.${disc.id}`);
  /**
   * Releases the wait for this open's start result (noticeMissingStart). The wait outlives this pre-flight, which
   * unmounts as the disc's playlists arrive, before the engine reports whether it could start there; it is let go when the launch is
   * abandoned, and noticeMissingStart lets go by itself when another disc opens or this one closes.
   */
  const releaseWait = useRef<(() => void) | null>(null);
  /** Bumped when a launch is abandoned, so its pending open (discBase, session) is dropped. */
  const launch = useRef(0);
  /** A launch from Play until it is abandoned or fails: the disc is opening, or open, on this play route. */
  const launched = useRef(false);
  /** Gives up this launch: its pending open, its playlist wait, the address bar's following, and the disc. */
  const abandon = (): void => {
    if (!launched.current) return;
    launched.current = false;
    launch.current++;
    releaseWait.current?.();
    releaseWait.current = null;
    playingRoute.stop();
    controller.closeDisc();
  };
  const abandonRef = useRef(abandon);
  abandonRef.current = abandon;
  /** The keys of this disc's play route, for a check at unmount. */
  const routeKeys = useRef<readonly string[]>([]);
  routeKeys.current = discKey === null ? [`d.${disc.id}`] : [discKey, `d.${disc.id}`];
  // Unmounted while launched: the disc's playlists arrived (the address bar still on its play route), which keeps it;
  // or Back went elsewhere while it opened (a link's pre-flight unmounts with its route), which gives it up.
  useEffect(
    () => () => {
      const r = history.route();
      if (r?.kind !== 'play' || !routeKeys.current.includes(r.discKey)) abandonRef.current();
    },
    [history],
  );
  useEffect(() => {
    if ((opening === 'launched' || opening === 'buffering') && engineFailed) {
      launched.current = false;
      setOpening('idle');
      playingRoute.stop();
    }
  }, [opening, engineFailed, playingRoute]);
  // A link with the disc id's key gets the fingerprint's once the manifest shows it: the link a copy or a move keeps.
  useEffect(() => {
    if (route?.kind === 'play' && discKey !== null && route.discKey === `d.${disc.id}` && route.discKey !== discKey) history.replace({ ...route, discKey });
  }, [route, discKey, disc.id, history]);
  // Back (or Forward) off the play route while the disc opens: it is closed. The screen holding this pre-flight closes
  // it on leaving the play route (and a link's pre-flight unmounts with it), so nothing navigates again here.
  // A launch from a title or folder is off the play route until its disc opens (the push comes with the open).
  const leftRoute = (opening === 'buffering' || opening === 'launched') && !onPlayRoute;
  useEffect(() => {
    if (!leftRoute) return;
    abandonRef.current();
    setOpening('idle');
  }, [leftRoute]);

  const play = ({ launch: launchWith, buffer: bufferFirst, hold }: Opening): void => {
    if (!manifest || discKey === null) return;
    const { start } = launchWith;
    const audio = audioStarted(controller); // inside the click gesture, waited for before the disc opens
    setOpening('starting');
    setLaunchError(null);
    launched.current = true;
    const pushRoute = !onPlayRoute;
    const from = history.route();
    const fromPath = from ? nasRoutePath(from) : null;
    if (!pushRoute) playingRoute.start(discKey, { discName: disc.name, discId: disc.id, title: title ?? null });
    const id = ++launch.current;
    Promise.all([nas.discBase(disc.id), nas.session(), nas.pairing(), audio]).then(
      async ([base, session, pairing]) => {
        if (id !== launch.current) return;
        // The engine asks again only after the NAS refused the token it has, so that one is never handed back.
        let token = session.token;
        const levelSession = levelSessionOf(nas);
        levelSession.end();
        const at: LevelAt = { level: selected.level, audio: levelAudioNumber };
        const atLevel = selected.level !== 'original';
        // a launch superseded while the level's manifest was asked for gives its GPU lease back
        const opened = await launchManifest(nas, disc.id, at, manifest, () => id === launch.current);
        if (opened === null || id !== launch.current) return;
        const here = history.route();
        if (pushRoute && (here ? nasRoutePath(here) : null) !== fromPath) {
          // Back (or a link) left the screen Play was pressed on while the level was asked for: the launch is given up
          if (atLevel) void nas.releaseViewing(disc.id, at);
          abandonRef.current();
          setOpening('idle');
          return;
        }
        if (pushRoute) {
          // The play route, pushed from a title or folder (so Back returns there) once the disc opens: a refusal before
          // (the NAS busy, a failed request) leaves the address bar where the viewer was. A link is already on it.
          playingRoute.start(discKey, { discName: disc.name, discId: disc.id, title: title ?? null });
          onLaunch?.();
          history.push({ kind: 'play', discKey, playlistId: start?.playlistId ?? null, timeS: null, resume: false });
        }
        const { spec, release } = nasDiscSpec(base, token, opened, nas.discFetch, atLevel ? { at, original: manifest } : undefined);
        controller.openRemote(spec, () => nas.freshSession(token).then((s) => (token = s.token)), release, bufferFirst, start);
        levelSession.begin({ discId: disc.id, levels: levelList, at, original: manifest, choice: { connectionMbps: mbps ?? Infinity, phone: caps?.phone ?? false, originalMbps }, wasmVideo: wasmCoding !== null });
        places.begin(
          {
            discKey, discId: disc.id, remote: true, chosen: start?.playlistId ?? null, mainPlaylistId: mainPlaylistId(manifest),
            deviceName: pairing?.deviceName ?? LOCAL_DEVICE_NAME, pairing: pairing ? pairingKey(pairing) : null,
          },
          launchWith.settings,
        );
        if (bufferFirst && !hold) controller.cancelBuffer(); // play now: the queued open doesn't wait for its fill
        releaseWait.current?.();
        releaseWait.current = start === undefined ? null : noticeMissingStart(controller);
        if (bufferFirst) watchBufferFailure(controller); // for as long as this disc is open, past this screen
        setOpening(bufferFirst && hold ? 'buffering' : 'launched');
      },
    ).catch((err: unknown) => {
      if (id !== launch.current) return;
      launched.current = false;
      playingRoute.stop();
      setOpening('idle');
      setLaunchError(preflightError(err));
      if (err instanceof NasBusyError) run.retryLevels();
    });
  };

  /** Play, Resume or Start from beginning, buffered as the plan says. */
  const go = (launchWith: Launch): void => play(planOpening(plan, launchWith));
  const stopWaiting = (): void => {
    abandon(); // the engine drops the disc unopened
    setOpening('idle');
  };
  /** Back: off the play route through the history (to the screen Play came from, else the library), else closed here. */
  const cancel = (): void => (onPlayRoute ? history.back(LIBRARY) : onCancel());
  const buffer = snapshot.buffer;
  const percent = buffer && buffer.targetBytes > 0 ? Math.min(100, Math.floor((buffer.bytes / buffer.targetBytes) * 100)) : 0;

  const busy = busyMessage(levelList);
  const badges = discBadges(disc, facts ?? undefined);
  const size = disc.sizeBytes ?? (manifest ? manifest.files.reduce((sum, f) => sum + f.size, 0) : null);

  return (
    <section className="preflight" data-testid="nas-preflight">
      <h3>{disc.name}</h3>
      <p className="library-meta">
        {size !== null && formatSize(size)}
        {badges.map((b) => (
          <span key={b} className="badge">
            {b}
          </span>
        ))}
      </p>
      {mbps === undefined && !error && <p className="status">Measuring this connection…</p>}
      {checkingDevice && !error && (
        <p className="status" data-testid="nas-device-check">
          {DEVICE_CHECK_COPY}
        </p>
      )}
      {lines.map((line) => (
        <p key={line} className="status" data-testid="nas-preflight-line">
          {line}
        </p>
      ))}
      {error && (
        <div className="error-banner" role="alert" data-testid="nas-error">
          {error}
        </div>
      )}
      {opening === 'buffering' ? (
        <>
          <div className="buffer-progress" data-testid="nas-buffering" role="progressbar" aria-label="Buffering" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <svg viewBox="0 0 36 36" className="buffer-ring" aria-hidden="true">
              <circle cx="18" cy="18" r="15.5" className="buffer-ring-track" />
              <circle cx="18" cy="18" r="15.5" className="buffer-ring-fill" pathLength={100} strokeDasharray={`${percent} 100`} />
            </svg>
            <span>Buffering… {percent}%</span>
          </div>
          <div className="preflight-actions">
            <button type="button" data-testid="nas-play-now" onClick={() => controller.cancelBuffer()}>
              Play now with pauses
            </button>
            <button type="button" onClick={stopWaiting}>
              Back
            </button>
          </div>
        </>
      ) : (
        <>
          {!playButton && offer.kind !== 'none' && (
            <ResumePrompt
              place={offer.place}
              changed={offer.kind === 'changed'}
              disabled={!resumeReady || opening !== 'idle'}
              nowMs={Date.now()}
              onResume={() => go(resumeLaunch(inputs, view))}
              onStartOver={() => go(run.startOver())}
            />
          )}
          {levelList.length > 1 && (
            <>
              {busy && (
                <p className="status" data-testid="level-busy">
                  {busy}
                </p>
              )}
              <fieldset className="level-list" data-testid="level-list" disabled={opening !== 'idle'}>
                <legend>Quality</legend>
                {rows.map((r) => (
                  <label key={r.level} className="level-option">
                    <input type="radio" name="level" data-testid="level-option" data-level={r.level} value={r.level} checked={checkedLevel === r.level} disabled={!r.available} onChange={() => run.pick(r.level)} />
                    <span>{r.label}</span> · <span className="level-note">{r.note}</span>
                  </label>
                ))}
              </fieldset>
            </>
          )}
          {plan?.kind === 'ask' && (
            <p className="status" data-testid="nas-buffer-wait">
              {waitCopy(plan.waitS)}
            </p>
          )}
          {cannotBuffer && (
            <p className="status" data-testid="nas-buffer-unavailable">
              {BUFFER_FAILED_COPY}
            </p>
          )}
          {plan?.kind === 'too-big' && (
            <p className="status" data-testid="nas-buffer-too-big">
              {tooBigCopy(plan.canHoldBytes, plan.bytes)}
            </p>
          )}
          <div className="preflight-actions">
            {plan?.kind === 'ask' && (
              <button type="button" className="primary" data-testid="nas-wait" disabled={!waitReady || opening !== 'idle'} onClick={() => play(waitOpening(plan.bytes, run.waitLaunch()))}>
                Wait
              </button>
            )}
            {playButton && (
              <button
                type="button"
                className={plan?.kind === 'ask' ? undefined : 'primary'}
                data-testid="nas-play"
                disabled={!playReady || opening !== 'idle'}
                onClick={() => go(playLaunch(inputs, view))}
              >
                {playsWithPauses ? 'Play now with pauses' : 'Play'}
              </button>
            )}
            <button type="button" onClick={cancel}>
              Back
            </button>
          </div>
        </>
      )}
    </section>
  );
}
