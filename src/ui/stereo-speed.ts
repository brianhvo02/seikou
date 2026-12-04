// SPDX-License-Identifier: LGPL-3.0-or-later
// Whether this device decodes a 3D film in time, for the page: the stored answer, or the engine's probe.
import { SITE_VERSION } from './build';
import { measureStereo, type StereoSpeedClass } from './stereo-output';

/** Whether a page address's query carries a flag. */
const flag = (name: string): boolean => typeof location !== 'undefined' && new URLSearchParams(location.search).has(name);
/** `?wasmfast=1` and `?nomvc=1` (test-only), read once as the app loads: the answer is `fast`, or `unavailable`, with nothing probed. */
const FORCE_FAST = flag('wasmfast');
const UNAVAILABLE = flag('nomvc');

let known: Promise<StereoSpeedClass> | null = null;

/**
 * Whether this device plays a 3D film in 3D: the speed stored for this build when it is under 30 days old, else the
 * engine's probe (`controller.probeStereoDecoder`), whose answer is stored. Kept for the page's life once measured;
 * an `unknown` (a hidden page, a disc playing) is asked again on the next call. Never rejects.
 */
export function stereoPlayability(controller: { probeStereoDecoder(): Promise<{ readonly fps: number; readonly moduleUrl: string } | null> }): Promise<StereoSpeedClass> {
  if (known) return known;
  const run = measureStereo({
    build: SITE_VERSION,
    storage: () => {
      try {
        return window.localStorage;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    hidden: () => typeof document !== 'undefined' && document.visibilityState === 'hidden',
    probe: () => controller.probeStereoDecoder(),
    forceFast: FORCE_FAST,
    unavailable: UNAVAILABLE,
  }).then((speed) => {
    if (speed === 'unknown' && known === run) known = null;
    return speed;
  });
  known = run;
  return run;
}
