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

/** The bar over what plays: where the film is, and the buttons under it. */
export interface PlayerBar {
  readonly title: string;
  /** What of the title plays: "Season 2, Episode 5: The Long Tunnel". */
  readonly line: string | null;
  /** Where the marker stands, and that time as words. */
  readonly timeUs: number;
  readonly time: string;
  readonly durationUs: number;
  readonly length: string;
  readonly chapterStarts: readonly number[];
  readonly canSeek: boolean;
  /** The chapter that plays, and whether one can be skipped either way; null for a playlist without chapters. */
  readonly chapter: { readonly name: string; readonly back: boolean; readonly forward: boolean } | null;
  /** What the marker under the thumb stands on, and where, for a marker the arrows moved. */
  readonly scrub: { readonly timeUs: number; readonly time: string; readonly chapter: string | null } | null;
  /** A scan under way: its direction, and its speed as words. */
  readonly scan: { readonly forward: boolean; readonly rate: string } | null;
  /**
   * The row of buttons. Their keys are `popup`, `chapters`, `sound`, `subtitles`, `quality` and `topMenu`; the four in
   * the middle are the tabs they open.
   */
  readonly buttons: readonly { readonly key: string; readonly label: string; readonly available: boolean; readonly action: Action }[];
  /** Why a part of the bar that is dimmed can't be used, for VoiceOver to say. */
  readonly masked: string;
  /** The bar may hide by itself now. */
  readonly mayHide: boolean;
}

/** The lists of the panel. */
export type PanelTab = 'chapters' | 'sound' | 'subtitles' | 'quality';

/** One row of a list in the panel. */
export interface PanelRow {
  readonly key: string;
  readonly label: string;
  /** A chapter's time, a track's mark, or why the row can't be chosen. */
  readonly detail: string | null;
  /** The row in use. */
  readonly shown: boolean;
  readonly available: boolean;
  readonly action: Action;
}

/** The panel of lists over what plays, every tab with its rows. */
export interface PlayerPanel {
  /** The tab it opens at. */
  readonly tab: PanelTab;
  /** Opened by a button of the bar: the focus starts in the list, not on the tabs. */
  readonly inList: boolean;
  readonly tabs: readonly {
    readonly tab: PanelTab;
    readonly label: string;
    /** What is said in place of the rows; null when there are some. */
    readonly empty: string | null;
    readonly groups: readonly { readonly heading: string | null; readonly rows: readonly PanelRow[] }[];
  }[];
}

/** The question before what plays is stopped. */
export interface PlayerAsk {
  readonly heading: string;
  readonly line: string | null;
  readonly choices: readonly { readonly key: string; readonly label: string; readonly action: Action }[];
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
      /** Each of these is null while it is not up. */
      readonly bar: PlayerBar | null;
      readonly panel: PlayerPanel | null;
      readonly ask: PlayerAsk | null;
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
  /** A button of the remote while something plays: it goes down, has been held for a while, and comes up. */
  | { readonly do: 'key'; readonly key: 'up' | 'down' | 'left' | 'right' | 'select' | 'playPause'; readonly phase: 'down' | 'held' | 'up' }
  /** The marker under the thumb has moved; the film has not. */
  | { readonly do: 'scrub'; readonly timeUs: number }
  /** The film goes to where the marker was put. */
  | { readonly do: 'seek'; readonly timeUs: number }
  /** The marker is given up, and the film stays where it is. */
  | { readonly do: 'endScrub' }
  | { readonly do: 'skipChapter'; readonly forward: boolean }
  | { readonly do: 'chapter'; readonly index: number }
  | { readonly do: 'sound'; readonly track: number }
  /** Null turns the subtitles off. */
  | { readonly do: 'subtitle'; readonly track: number | null }
  | { readonly do: 'panel'; readonly tab: PanelTab }
  | { readonly do: 'popup' }
  | { readonly do: 'topMenu' }
  /** The bar has been left alone long enough to hide. */
  | { readonly do: 'hideControls' }
  | { readonly do: 'stop' }
  | { readonly do: 'keepPlaying' };
