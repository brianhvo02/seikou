// SPDX-License-Identifier: LGPL-3.0-or-later

/** `localStorage` key (a kept `bluray-web` name) of the device's Night mode choice: `on`, or absent for off. */
export const NIGHT_MODE_KEY = 'bluray-web:night-mode';

/** What `NightModeSetting` reads from the page, injectable for tests. */
export interface NightModeDeps {
  /** `localStorage`, or null when it is unavailable (it can throw in some privacy modes). */
  readonly storage: () => Storage | null;
}

/**
 * The device's Night mode choice as a small store (for `useSyncExternalStore`): on when saved so, else off. Night
 * mode makes speech louder and loud effects quieter, for watching at low volume; a pick applies while playing.
 */
export class NightModeSetting {
  private on: boolean;
  private readonly listeners = new Set<() => void>();

  /** Reads the saved choice. */
  constructor(private readonly deps: NightModeDeps) {
    this.on = this.saved();
  }

  /** Whether night mode is on. */
  get = (): boolean => this.on;

  /** Turns night mode on or off and saves it; a storage that fails still lets it hold for this page. */
  choose(on: boolean): void {
    this.on = on;
    try {
      const storage = this.deps.storage();
      if (on) storage?.setItem(NIGHT_MODE_KEY, 'on');
      else storage?.removeItem(NIGHT_MODE_KEY);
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

  private saved(): boolean {
    try {
      return this.deps.storage()?.getItem(NIGHT_MODE_KEY) === 'on';
    } catch {
      return false;
    }
  }
}

let shared: NightModeSetting | null = null;

/** The page's one Night mode setting, read from `localStorage` the first time it is asked for. */
export function nightModeSetting(): NightModeSetting {
  shared ??= new NightModeSetting({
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
