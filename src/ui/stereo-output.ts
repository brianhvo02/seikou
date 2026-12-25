// SPDX-License-Identifier: LGPL-3.0-or-later
// The device's 3D setting: how a 3D Blu-ray's two views are shown, and whether this device decodes them in time.
import type { StereoMode } from '@seikou/engine/protocol';

/** `localStorage` key (a kept `bluray-web` name) of the device's 3D choice. */
export const STEREO_KEY = 'bluray-web:stereo-output';

/** The 3D options with the words the menu shows. */
export const STEREO_OPTIONS: readonly { readonly mode: StereoMode; readonly label: string }[] = [
  { mode: 'off', label: 'Off' },
  { mode: 'side-by-side', label: 'Side by side' },
  { mode: 'top-bottom', label: 'Top and bottom' },
  { mode: 'anaglyph', label: 'Anaglyph (red and cyan glasses)' },
];

function isStereoMode(v: string | null | undefined): v is StereoMode {
  return v === 'off' || v === 'side-by-side' || v === 'top-bottom' || v === 'anaglyph';
}

/** What `StereoSetting` reads from the page, injectable for tests. */
export interface StereoSettingDeps {
  /** `localStorage`, or null when it is unavailable (it can throw in some privacy modes). */
  readonly storage: () => Storage | null;
}

/** The device's 3D choice as a small store (for `useSyncExternalStore`): the saved choice, else `off`. */
export class StereoSetting {
  private value: StereoMode;
  private readonly listeners = new Set<() => void>();

  /** Reads the saved choice. */
  constructor(private readonly deps: StereoSettingDeps) {
    this.value = this.saved();
  }

  /** The choice in force. */
  get = (): StereoMode => this.value;

  /** Makes `mode` the choice and saves it; a storage that fails still lets it hold for this page. */
  choose(mode: StereoMode): void {
    this.value = mode;
    try {
      this.deps.storage()?.setItem(STEREO_KEY, mode);
    } catch {
      // not saved: the choice holds until the page closes
    }
    for (const l of [...this.listeners]) l();
  }

  /** Calls `listener` after each `choose`; returns the function that stops it. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private saved(): StereoMode {
    try {
      const v = this.deps.storage()?.getItem(STEREO_KEY);
      return isStereoMode(v) ? v : 'off';
    } catch {
      return 'off';
    }
  }
}

let shared: StereoSetting | null = null;

/** The page's one 3D setting, read from `localStorage` the first time it is asked for. */
export function stereoSetting(): StereoSetting {
  shared ??= new StereoSetting({
    storage: () => {
      try {
        return window.localStorage;
      } catch {
        return null;
      }
    },
  });
  return shared;
}

/**
 * The pictures a second of the engine's 1080p H.264 clip a device must decode to play a 3D film: 24 pairs a second,
 * a pair costing about 1.34 times one of the clip's pictures (measured on a disc), with a margin of a half.
 */
export const STEREO_NEEDED_FPS = 48;

/** `fast`: plays a 3D film; `slow`: measured, too slow; `unknown`: not measured; `unavailable`: there is no 3D decoder here. */
export type StereoSpeedClass = 'fast' | 'slow' | 'unknown' | 'unavailable';

/** The class of a measured speed (null: not measured). */
export function stereoSpeedClass(fps: number | null): StereoSpeedClass {
  return fps === null ? 'unknown' : fps >= STEREO_NEEDED_FPS ? 'fast' : 'slow';
}

/** The localStorage key of the stored 3D decode speed: `{ build, fps, measuredAt }`. */
export const STEREO_SPEED_KEY = 'bluray-web:stereo-speed';

/** A stored speed is measured again after this long (30 days). */
export const STEREO_SPEED_TTL_MS = 30 * 24 * 3600 * 1000;

/** What measureStereo reads and runs. */
export interface StereoSpeedEnv {
  /** This build of the site: a speed stored by another build is measured again. */
  readonly build: string;
  /** localStorage, or null where it is missing (it may throw: private browsing). */
  storage(): { getItem(key: string): string | null; setItem(key: string, value: string): void } | null;
  /** The time in milliseconds since the epoch. */
  now(): number;
  /** The page is hidden: nothing is measured then. */
  hidden(): boolean;
  /** Runs the engine's 3D decode speed probe (null when it could not run). */
  probe(): Promise<{ readonly fps: number; readonly moduleUrl: string } | null>;
  /** Test-only (`?wasmfast=1`): answers `fast` at once, with nothing probed or stored. */
  readonly forceFast?: boolean;
  /** Test-only (`?nomvc=1`): answers `unavailable` at once. */
  readonly unavailable?: boolean;
}

/**
 * Whether this device decodes a 3D film in time: the speed stored for this build when it is under 30 days old, else a
 * probe, whose answer is stored. `slow`, with nothing stored, when the probe could not decode its clip (it answers 0).
 * `unknown`, with nothing stored, when the page is hidden or the probe gives nothing
 * (the engine does not measure while a disc plays) or throws. Never rejects.
 */
export async function measureStereo(env: StereoSpeedEnv): Promise<StereoSpeedClass> {
  if (env.unavailable) return 'unavailable';
  if (env.forceFast) return 'fast';
  const now = env.now();
  try {
    const raw = env.storage()?.getItem(STEREO_SPEED_KEY);
    const v = raw ? (JSON.parse(raw) as { build?: unknown; fps?: unknown; measuredAt?: unknown } | null) : null;
    if (v && v.build === env.build && typeof v.fps === 'number' && Number.isFinite(v.fps) && typeof v.measuredAt === 'number') {
      const age = now - v.measuredAt;
      if (age >= 0 && age <= STEREO_SPEED_TTL_MS) return stereoSpeedClass(v.fps);
    }
  } catch {
    // unreadable: measure
  }
  let hidden = false;
  try {
    hidden = env.hidden();
  } catch {
    // unreadable: measure
  }
  if (hidden) return 'unknown';
  let speed: { readonly fps: number } | null = null;
  try {
    speed = await env.probe();
  } catch {
    speed = null;
  }
  if (!speed) return 'unknown';
  // the decoder could not decode the clip here (it may load another time, as when offline): not kept
  if (!(speed.fps > 0)) return 'slow';
  try {
    env.storage()?.setItem(STEREO_SPEED_KEY, JSON.stringify({ build: env.build, fps: speed.fps, measuredAt: now }));
  } catch {
    // private mode: the result still counts for this call
  }
  return stereoSpeedClass(speed.fps);
}

/**
 * Sends the 3D choice to the engine with whether the device decodes a 3D film in time. `off` is sent at once. A 3D
 * mode waits for `measure`: a device found fast, or not measured yet (a disc is playing, so nothing can be measured:
 * the engine itself goes back to 2D if its decoder falls behind), counts as able; a slow one, or one with no 3D
 * decoder, plays 3D films in 2D. Nothing is sent when `chosen` (the setting as it is now) no longer names `mode` once
 * the measurement ends: a later choice was sent meanwhile.
 */
export async function applyStereoOutput(
  controller: { setStereoOutput(mode: StereoMode, decodable: boolean): void },
  mode: StereoMode,
  measure: () => Promise<StereoSpeedClass>,
  chosen: () => StereoMode,
): Promise<void> {
  if (mode === 'off') {
    controller.setStereoOutput('off', false);
    return;
  }
  const speed = await measure();
  // another choice made meanwhile was sent, or will be: this one is stale
  if (chosen() !== mode) return;
  controller.setStereoOutput(mode, speed === 'fast' || speed === 'unknown');
}
