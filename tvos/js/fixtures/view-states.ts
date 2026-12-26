// SPDX-License-Identifier: LGPL-3.0-or-later
import type { Action, Card, Lead, PanelTab, PlayerPanel, ViewState } from '../view-state';

type States = { readonly [S in ViewState['screen']]: Extract<ViewState, { screen: S }> };

const open: Action = { do: 'openTitle', id: 't1' };
const lead: Lead = {
  titleId: 't1',
  name: 'Starfall Wanderer',
  nameJa: '星降る旅人',
  facts: ['2021', '2 seasons'],
  badges: ['HDR10'],
  left: { line: 'Up next', percent: 40 },
  art: { id: 'a1' },
};
const card: Card = { id: 't1', name: 'Starfall Wanderer', nameJa: '星降る旅人', poster: { id: 'a2' }, action: open };

/** A tab of the panel with a row that can be chosen and one that the disc masks. */
const panelTab = (tab: PanelTab, label: string, empty: string, action: Action): PlayerPanel['tabs'][number] => ({
  tab,
  label,
  empty,
  groups: [{
    heading: 'On the disc',
    rows: [
      { key: '1', label: `${label} 1`, detail: '0:00', shown: true, available: true, action },
      { key: '2', label: `${label} 2`, detail: 'The disc doesn\'t allow this here', shown: false, available: false, action },
    ],
  }],
});

/**
 * One state of each screen, with made-up names and nothing left null or empty: a property either side of the contract
 * loses is then missed. The type makes a screen without one an error.
 */
export const sampleStates: States = {
  starting: { screen: 'starting', message: 'The app could not start.' },
  pair: { screen: 'pair', busy: true, error: 'That code did not work.' },
  library: {
    screen: 'library',
    who: 'Living room',
    message: 'The NAS did not answer.',
    continuing: [{ ...card, action: { do: 'continue', discKey: 'd1', playlistId: '00001' } }],
    titles: [card],
    letters: [{ letter: 'S', index: 0 }],
    leads: { t1: lead },
    idle: ['t1'],
    focus: 't1',
  },
  title: {
    screen: 'title',
    lead,
    main: { label: 'Resume', action: { do: 'resume' } },
    second: { label: 'Start over', action: { do: 'startOver' } },
    notPlayable: 'Not playable on Apple TV yet',
    seasons: [{ id: 's1', label: 'Season 1', shown: true }],
    related: [{ id: 't2', name: 'Lantern Road', what: 'Movie · 2023', action: { do: 'openTitle', id: 't2' } }],
    tabs: ['episodes', 'discs'],
    tab: 'episodes',
    episodes: [{ key: 'e1', number: '1', name: 'The Long Tunnel', length: '24 min', percent: 40, seen: true, note: 'On disc 1', action: { do: 'episode', key: 'e1' } }],
    discs: [{ key: 'd1', label: 'Disc 1', holds: 'Episodes 1 to 3', action: { do: 'disc', key: 'd1' }, note: 'Bonus disc' }],
    editions: [{ key: 'x', label: 'Remaster', shown: false }],
    focus: 'e1',
    message: 'The disc could not be opened.',
  },
  preflight: {
    screen: 'preflight',
    under: { screen: 'starting', message: 'The app could not start.' },
    heading: 'Lantern Road',
    sub: 'Episode 1',
    choices: [{ key: 'play', label: 'Play', detail: 'From the start', action: { do: 'play' } }],
    focus: 'play',
    quality: [{ level: 'original', label: 'Original', detail: '38 Mbps', shown: true, available: true }],
    status: 'opening',
    busy: 'Opening…',
    message: 'The connection is slow.',
  },
  playing: {
    screen: 'playing',
    paused: true,
    menuUp: true,
    busy: 'Loading…',
    message: 'Lost the NAS.',
    bar: {
      title: 'Starfall Wanderer',
      line: 'Season 2, Episode 5: The Long Tunnel',
      timeUs: 761_000_000,
      time: '12:41',
      durationUs: 1_443_000_000,
      length: '24:03',
      chapterStarts: [0, 492_000_000, 725_000_000],
      canSeek: true,
      chapter: { name: 'Chapter 3', back: true, forward: true },
      scrub: { timeUs: 500_000_000, time: '8:20', chapter: 'Chapter 2' },
      scan: { forward: true, rate: '×4' },
      buttons: [
        { key: 'popup', label: 'Pop-up menu', available: true, action: { do: 'popup' } },
        { key: 'chapters', label: 'Chapters', available: true, action: { do: 'panel', tab: 'chapters' } },
        { key: 'sound', label: 'Sound', available: true, action: { do: 'panel', tab: 'sound' } },
        { key: 'subtitles', label: 'Subtitles', available: true, action: { do: 'panel', tab: 'subtitles' } },
        { key: 'quality', label: 'Quality', available: true, action: { do: 'panel', tab: 'quality' } },
        { key: 'topMenu', label: 'Top menu', available: false, action: { do: 'topMenu' } },
      ],
      masked: "The disc doesn't allow this here",
      mayHide: true,
    },
    panel: {
      tab: 'sound',
      inList: true,
      tabs: [
        panelTab('chapters', 'Chapters', 'No chapters here.', { do: 'chapter', index: 1 }),
        panelTab('sound', 'Sound', 'No sound tracks here.', { do: 'sound', track: 2 }),
        panelTab('subtitles', 'Subtitles', 'No subtitles here.', { do: 'subtitle', track: 1 }),
        panelTab('quality', 'Quality', 'No other quality here.', { do: 'level', level: 'original' }),
      ],
    },
    ask: {
      heading: 'Stop playing?',
      line: 'Starfall Wanderer',
      choices: [
        { key: 'stop', label: 'Stop', action: { do: 'stop' } },
        { key: 'keepPlaying', label: 'Keep playing', action: { do: 'keepPlaying' } },
      ],
    },
  },
};

/** The same screens with every value null, and every list empty, that may be. */
export const bareStates: States = {
  starting: { screen: 'starting', message: null },
  pair: { screen: 'pair', busy: false, error: null },
  library: { screen: 'library', who: 'Living room', message: null, continuing: [], titles: [{ ...card, nameJa: null, poster: null }], letters: [], leads: {}, idle: [], focus: null },
  title: {
    screen: 'title',
    lead: { ...lead, nameJa: null, facts: [], badges: [], left: null, art: null },
    main: null,
    second: null,
    notPlayable: null,
    seasons: [],
    related: [],
    tabs: [],
    tab: 'discs',
    episodes: [{ ...sampleStates.title.episodes[0]!, percent: null, note: null }],
    discs: [{ key: 'd1', label: 'Disc 1', holds: null, action: null, note: null }],
    editions: [],
    focus: null,
    message: null,
  },
  preflight: {
    screen: 'preflight',
    under: { screen: 'starting', message: null },
    heading: 'Lantern Road',
    sub: '',
    choices: [{ key: 'play', label: 'Play', detail: null, action: { do: 'play' } }],
    focus: null,
    quality: [],
    status: 'checking',
    busy: null,
    message: null,
  },
  playing: { screen: 'playing', paused: false, menuUp: false, busy: null, message: null, bar: null, panel: null, ask: null },
};

/** One action of each kind; the type makes a kind without one an error. */
export const sampleActions: { readonly [D in Action['do']]: Extract<Action, { do: D }> } = {
  pair: { do: 'pair', code: 'ABCD-EFGH' },
  unpair: { do: 'unpair' },
  openTitle: { do: 'openTitle', id: 't1' },
  season: { do: 'season', id: 's1' },
  tab: { do: 'tab', tab: 'discs' },
  edition: { do: 'edition', key: 'x' },
  episode: { do: 'episode', key: 'e1' },
  disc: { do: 'disc', key: 'd1' },
  continue: { do: 'continue', discKey: 'd1', playlistId: '00001' },
  resume: { do: 'resume' },
  startOver: { do: 'startOver' },
  play: { do: 'play' },
  level: { do: 'level', level: 'original' },
  back: { do: 'back' },
  retry: { do: 'retry' },
  key: { do: 'key', key: 'playPause', phase: 'down' },
  scrub: { do: 'scrub', timeUs: 500_000_000 },
  seek: { do: 'seek', timeUs: 500_000_000 },
  endScrub: { do: 'endScrub' },
  skipChapter: { do: 'skipChapter', forward: true },
  chapter: { do: 'chapter', index: 1 },
  sound: { do: 'sound', track: 2 },
  subtitle: { do: 'subtitle', track: 1 },
  panel: { do: 'panel', tab: 'subtitles' },
  popup: { do: 'popup' },
  topMenu: { do: 'topMenu' },
  hideControls: { do: 'hideControls' },
  stop: { do: 'stop' },
  keepPlaying: { do: 'keepPlaying' },
};
