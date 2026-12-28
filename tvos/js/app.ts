// SPDX-License-Identifier: LGPL-3.0-or-later
import type { VideoCaps } from '../../src/ui/video-caps';
import { titleCacheOf } from '../../src/ui/nas/title-cache';
import { artAddress } from './art';
import { AppModel, type PlayTarget, type ScreenFactories } from './app-model';
import { makeController, type NativeEngine } from './engine-host';
import type { Host } from './host';
import { forgetSpareKeys, makeNasClient, nasErrorText } from './nas-host';
import { Playback } from './playback';
import { ContinueScreen } from './screens/continue';
import { LibraryScreen } from './screens/library';
import { PairScreen } from './screens/pair';
import { PreflightScreen, type DeviceCaps, type SheetPlayer } from './screens/preflight';
import { TitleScreen } from './screens/title';
import type { Action } from './view-state';

/** What the app is told of the device and the site it belongs to. */
export interface AppOptions {
  /** What the device decodes. Whether its display shows HDR is the engine's to say, each time. */
  readonly videoCaps: () => Promise<Omit<VideoCaps, 'hdrDisplay'>>;
  /** The address pairing codes are looked up at; without it a code cannot be used. */
  readonly rendezvousUrl?: string;
}

/** The app as its native side drives it, besides the engine's own `frame` and `idle`. */
export interface TvApp {
  /**
   * Puts up the first screen. With `invite` the app first pairs with that NAS at its API's address, as a test of the
   * app does; a code the NAS refuses leaves the pairing there was.
   */
  start(invite?: { readonly nas: string; readonly code: string }): Promise<void>;
  /** Takes what the viewer did. */
  act(a: Action): void;
  /** The app has left the screen (false) or is back on it (true). What plays is then held until the viewer plays it. */
  setActive(on: boolean): void;
  /** Where the picture `id` of a view state is fetched from (`artAddress`). */
  art(id: string, size: 'small' | 'large'): Promise<string>;
}

/**
 * The whole app: its screens, the site's NAS client and the player, joined. `host.fetch` is to be `engine.fetch`, and
 * the script's `setTimeout` and `clearTimeout` the engine's timers, before this is called.
 */
export function makeApp(host: Host, engine: NativeEngine, { videoCaps, rendezvousUrl }: AppOptions): TvApp {
  const nas = makeNasClient(host, rendezvousUrl);
  const cache = titleCacheOf(nas);
  const playerFor = ({ disc, title }: PlayTarget): SheetPlayer => ({
    launch: (launch, level, run, signal) => playback.open({ disc, title: title ?? null, launch, level, run, signal }),
    forget: playback.forget,
  });
  const caps: DeviceCaps = async () => ({ ...(await videoCaps()), hdrDisplay: engine.displayHdr() });
  const make: ScreenFactories = {
    pair: (app, error) => new PairScreen(host, nas, app, make.library, error),
    library: (app) => new LibraryScreen(host, nas, cache, app, make),
    title: (app, titleId) => new TitleScreen(host, nas, cache, app, make, titleId),
    continue: (app, item, under) => new ContinueScreen(host, cache, app, make, item, under),
    preflight: (app, target, under) => new PreflightScreen(host, nas, app, make, target, under, playerFor(target), caps),
  };
  const app = new AppModel(host, nas, make);
  // a television's memory limits, with the lossless tracks where the app's own decoders can keep up with them
  const profile = engine.nativeSound ? 'constrained-lossless' : 'constrained';
  const playback = new Playback(host, nas, makeController(engine, engine.audio, profile), engine, app, cache);
  return {
    async start(invite) {
      if (invite) {
        await nas.pair(invite.code, host.deviceName, { nas: invite.nas }).catch((err: unknown) => {
          host.log(`pair failed: ${nasErrorText(err)}`);
          forgetSpareKeys(host);
        });
      }
      await app.start();
    },
    act: (a) => app.act(a),
    setActive: (on) => playback.setActive(on),
    art: (id, size) => artAddress(nas, id, size),
  };
}
