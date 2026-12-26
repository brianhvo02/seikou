// SPDX-License-Identifier: LGPL-3.0-or-later
import type { SeasonTab } from '../../src/ui/nas/title-screen-model';

// The contract between the screen controllers and SwiftUI: a view state says what a screen shows, an action what the
// viewer did. Both cross as JSON. The Swift types are generated from this file (`npm run tvos:states`), which reads only
// the shapes used here.

/** A picture on the NAS, named by its art id; the app asks for its address when it fetches it and caches by id. */
export interface Art {
  readonly id: string;
}

/** What the top of a screen says about one title. */
export interface Lead {
  readonly titleId: string;
  readonly name: string;
  readonly nameJa: string | null;
  readonly facts: readonly string[];
  readonly badges: readonly string[];
  /** Where a started title was left; `percent` is null when how far that is isn't known. */
  readonly left: { readonly line: string; readonly percent: number | null } | null;
  readonly art: Art | null;
}

/** One poster in a row or the grid, and what choosing it does. */
export interface Card {
  readonly id: string;
  readonly name: string;
  readonly nameJa: string | null;
  readonly poster: Art | null;
  readonly action: Action;
}

/** One episode in a season's list. */
export interface EpisodeRow {
  readonly key: string;
  readonly number: string;
  readonly name: string;
  readonly length: string;
  readonly percent: number | null;
  readonly seen: boolean;
  readonly note: string | null;
  readonly action: Action;
}

/** One disc in a season's list; a disc with no action can't be opened, and its note says why. */
export interface DiscRow {
  readonly key: string;
  readonly label: string;
  readonly holds: string | null;
  readonly action: Action | null;
  readonly note: string | null;
}

/** Everything a screen shows, worded and ordered; `screen` names which. */
export type ViewState =
  /** The app's own, before the script's first screen; `message` when the script could not start, and there will be none. */
  | { readonly screen: 'starting'; readonly message: string | null }
  | { readonly screen: 'pair'; readonly busy: boolean; readonly error: string | null }
  | {
      readonly screen: 'library';
      readonly who: string;
      readonly message: string | null;
      readonly continuing: readonly Card[];
      readonly titles: readonly Card[];
      readonly letters: readonly { readonly letter: string; readonly index: number }[];
      readonly leads: Readonly<Record<string, Lead>>;
      readonly idle: readonly string[];
      readonly focus: string | null;
    }
  | {
      readonly screen: 'title';
      readonly lead: Lead;
      readonly main: { readonly label: string; readonly action: Action } | null;
      readonly second: { readonly label: string; readonly action: Action } | null;
      readonly notPlayable: string | null;
      readonly seasons: readonly { readonly id: string; readonly label: string; readonly shown: boolean }[];
      /** The titles that belong with this one and can be opened; `what` says what each is. */
      readonly related: readonly { readonly id: string; readonly name: string; readonly what: string; readonly action: Action }[];
      readonly tabs: readonly SeasonTab[];
      readonly tab: SeasonTab;
      readonly episodes: readonly EpisodeRow[];
      readonly discs: readonly DiscRow[];
      readonly editions: readonly { readonly key: string; readonly label: string; readonly shown: boolean }[];
      readonly focus: string | null;
      readonly message: string | null;
    }
  | {
      readonly screen: 'preflight';
      readonly under: ViewState;
      readonly heading: string;
      readonly sub: string;
      readonly choices: readonly { readonly key: string; readonly label: string; readonly detail: string | null; readonly action: Action }[];
      /** The key of the choice to focus first; null when there is no choice. */
      readonly focus: string | null;
      readonly quality: readonly {
        readonly level: string;
        readonly label: string;
        readonly detail: string;
        readonly shown: boolean;
        readonly available: boolean;
      }[];
      readonly status: 'checking' | 'ready' | 'opening';
      /** What is being waited for; null when `ready`. */
      readonly busy: string | null;
      readonly message: string | null;
    }
  | {
      readonly screen: 'playing';
      readonly paused: boolean;
      readonly menuUp: boolean;
      /** What is being waited for with nothing moving on the screen, once that has taken a moment. */
      readonly busy: string | null;
      readonly message: string | null;
    };

/** What the viewer did; `do` names it. */
export type Action =
  | { readonly do: 'pair'; readonly code: string }
  | { readonly do: 'unpair' }
  | { readonly do: 'openTitle'; readonly id: string }
  | { readonly do: 'season'; readonly id: string }
  | { readonly do: 'tab'; readonly tab: SeasonTab }
  | { readonly do: 'edition'; readonly key: string }
  | { readonly do: 'episode'; readonly key: string }
  | { readonly do: 'disc'; readonly key: string }
  | { readonly do: 'continue'; readonly discKey: string; readonly playlistId: string }
  | { readonly do: 'resume' }
  | { readonly do: 'startOver' }
  | { readonly do: 'play' }
  | { readonly do: 'level'; readonly level: string }
  | { readonly do: 'back' }
  /** Ask again after a failed load. */
  | { readonly do: 'retry' }
  | { readonly do: 'key'; readonly key: 'up' | 'down' | 'left' | 'right' | 'select' | 'playPause' };
