import type { MemoryProfileName } from '@seikou/engine/memory-profile';

/** What `chooseMemoryProfile` reads, so tests can pass them in: the query string, `(pointer: coarse)`, `navigator.maxTouchPoints` and `navigator.platform`. */
export interface MemoryProfileEnv {
  readonly search: string;
  readonly coarsePointer: boolean;
  readonly maxTouchPoints: number;
  readonly platform: string;
}

/** The profiles the site runs: the engine's others are for hosts that are not a browser page. */
export type SiteMemoryProfileName = Extract<MemoryProfileName, 'desktop' | 'constrained'>;

/** Picks the engine's memory profile. `?memory=desktop|constrained` (a manual override, also used by tests) wins. Otherwise touch devices are constrained; iPadOS reports a Mac, so it is told apart by its touch points (the one place the platform string is read). */
export function chooseMemoryProfile(env: MemoryProfileEnv): SiteMemoryProfileName {
  const forced = new URLSearchParams(env.search).get('memory');
  if (forced === 'desktop' || forced === 'constrained') return forced;
  if (env.coarsePointer || (env.maxTouchPoints > 1 && env.platform === 'MacIntel')) return 'constrained';
  return 'desktop';
}
