// SPDX-License-Identifier: LGPL-3.0-or-later
import type { VisualizerMode } from '@seikou/engine';

/** `localStorage` key (a kept `bluray-web` name) of the device's Visualizer choice for an album: `beam`, `score` or `off`. */
export const VISUALIZER_KEY = 'bluray-web:visualizer';

/** The Visualizer choices as the settings menu lists them, in order. */
export const VISUALIZER_OPTIONS: ReadonlyArray<{ readonly mode: VisualizerMode; readonly label: string }> = [
  { mode: 'beam', label: 'Beam' },
  { mode: 'score', label: 'Score' },
  { mode: 'off', label: 'Off' },
];

function isMode(value: unknown): value is VisualizerMode {
  return value === 'beam' || value === 'score' || value === 'off';
}

/**
 * The device's Visualizer choice: the saved one, else Off when the system asks for reduced motion, else Beam. A saved
 * value that is none of the three is ignored, and storage that throws counts as nothing saved.
 */
export function readVisualizer(): VisualizerMode {
  try {
    const saved = localStorage.getItem(VISUALIZER_KEY);
    if (isMode(saved)) return saved;
  } catch {
    // unreadable storage: the default
  }
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches ? 'off' : 'beam';
}

/** Saves the device's Visualizer choice; storage that fails leaves the choice to hold for this page only. */
export function saveVisualizer(mode: VisualizerMode): void {
  try {
    localStorage.setItem(VISUALIZER_KEY, mode);
  } catch {
    // not saved: the choice holds until the page closes
  }
}

/** The device's Visualizer choice as a small store (for `useSyncExternalStore`): read once from storage, saved on each `choose`. */
export class VisualizerSetting {
  private mode: VisualizerMode = readVisualizer();
  private readonly listeners = new Set<() => void>();

  /** The choice in force. */
  get = (): VisualizerMode => this.mode;

  /** Takes and saves a choice, and tells the listeners. */
  choose(mode: VisualizerMode): void {
    this.mode = mode;
    saveVisualizer(mode);
    for (const l of [...this.listeners]) l();
  }

  /** Calls `listener` after each `choose`; returns the function that stops it. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
}

let shared: VisualizerSetting | null = null;

/** The page's one Visualizer setting, read from `localStorage` the first time it is asked for. */
export function visualizerSetting(): VisualizerSetting {
  shared ??= new VisualizerSetting();
  return shared;
}
