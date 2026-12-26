// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { INITIAL_SNAPSHOT, type PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { fakeHost } from './fake-host';
import { NO_POPUP_MESSAGE, Transport, type ActionKey } from './transport';

/** A film with a pop-up menu, playing. */
const FILM: Partial<PlayerSnapshot> = { engineState: 'playing', currentPlaylistId: '00001', durationUs: 1443e6, timeUs: 60e6, popupAvailable: true };
const JAVA: Partial<PlayerSnapshot> = { popupAvailable: false, bdjActive: true };

function setup(first: Partial<PlayerSnapshot> = {}) {
  let s: PlayerSnapshot = { ...INITIAL_SNAPSHOT, ...FILM, ...first };
  const calls: string[] = [];
  const said: string[] = [];
  const seen = { changes: 0, hushed: 0, begun: true };
  const note = (name: string) => (arg?: unknown): void => void calls.push(typeof arg === 'string' ? `${name} ${arg}` : name);
  const engine = {
    held: false,
    hold: () => {
      engine.held = true;
      calls.push('hold');
    },
    release: () => {
      engine.held = false;
      calls.push('release');
    },
    drawHeld: note('drawHeld'),
  };
  const t = new Transport({
    controller: {
      getSnapshot: () => s,
      play: note('play'),
      pause: (system) => void calls.push(system ? 'pause system' : 'pause'),
      seek: note('seek'),
      fastForward: note('fastForward'),
      rewind: note('rewind'),
      nextChapter: note('nextChapter'),
      prevChapter: note('prevChapter'),
      menuKey: note('menuKey'),
      menuCall: note('menuCall'),
      isMasked: (op) => s.uoMask.includes(op),
      allow: (op) => {
        if (!s.uoMask.includes(op)) return true;
        said.push(`masked ${op}`);
        return false;
      },
    },
    engine,
    host: fakeHost().host,
    settled: () => Promise.resolve(),
    begun: () => seen.begun,
    changed: () => void seen.changes++,
    say: (message) => void said.push(message),
    hush: () => void seen.hushed++,
    stop: note('stop'),
  });
  t.observe(s);
  return {
    t, calls, said, seen, engine,
    /** The next snapshot, given to the transport as the player's screen does. */
    now: (next: Partial<PlayerSnapshot>) => {
      s = { ...s, ...next };
      t.observe(s);
    },
    /** A snapshot nobody has told the transport of yet. */
    quietly: (next: Partial<PlayerSnapshot>) => void (s = { ...s, ...next }),
    tap: (key: ActionKey) => {
      t.key(key, 'down');
      t.key(key, 'up');
    },
    hold: (key: ActionKey) => {
      t.key(key, 'down');
      t.key(key, 'held');
      t.key(key, 'up');
    },
    up: () => ({ bar: t.view.bar, panel: t.view.panel?.tab ?? null, ask: t.view.ask }),
  };
}

const NOTHING = { bar: false, panel: null, ask: false };
const turn = () => new Promise<void>((resolve) => setTimeout(resolve));

describe('the transport', () => {
  it('shows the bar on a tap of Select, and pauses on the next', () => {
    const { t, calls, tap } = setup();
    t.key('select', 'down');
    expect(t.view.bar).toBe(false);
    t.key('select', 'up');
    expect([t.view.bar, calls]).toEqual([true, []]);
    tap('select');
    expect([t.view.bar, calls]).toEqual([true, ['pause']]);
  });

  it('shows the bar with Up and with Play/Pause, which act as they go down', () => {
    const a = setup();
    a.t.key('up', 'down');
    expect([a.up(), a.calls]).toEqual([{ ...NOTHING, bar: true }, []]);
    const b = setup();
    b.t.key('playPause', 'down');
    expect([b.up(), b.calls]).toEqual([{ ...NOTHING, bar: true }, ['pause']]);
    b.t.key('playPause', 'held');
    b.t.key('playPause', 'up');
    expect(b.calls).toEqual(['pause']);
  });

  it('opens the pop-up on a held Select, once', () => {
    for (const bar of [false, true]) {
      const { t, calls, tap, up } = setup();
      if (bar) tap('select');
      t.key('select', 'down');
      t.key('select', 'held');
      t.key('select', 'held');
      t.key('select', 'up');
      expect([calls, up()]).toEqual([['menuKey popup'], NOTHING]);
    }
  });

  it('says there is no pop-up on an HDMV disc without one', () => {
    const { calls, said, hold } = setup({ popupAvailable: false });
    hold('select');
    expect([calls, said]).toEqual([[], [NO_POPUP_MESSAGE]]);
  });

  it('always sends the pop-up key under BD-J', () => {
    const { calls, said, hold } = setup(JAVA);
    hold('select');
    expect([calls, said]).toEqual([['menuKey popup'], []]);
  });

  it('opens the panel at Chapters, on the tabs, with Down; from a button, in the list', () => {
    const { t, tap, hold, calls } = setup();
    t.key('down', 'down');
    expect(t.view).toMatchObject({ bar: false, panel: { tab: 'chapters', inList: false } });
    t.back();
    tap('select');
    // with the bar up, Down only moves the focus
    tap('down');
    expect(t.view.panel).toBeNull();
    t.act({ do: 'panel', tab: 'sound' });
    expect(t.view).toMatchObject({ bar: true, panel: { tab: 'sound', inList: true } });
    // the lists have the focus: a key of the picture is late
    for (const key of ['select', 'up', 'down', 'left', 'right'] as const) hold(key);
    expect([t.view.panel, calls]).toEqual([{ tab: 'sound', inList: true }, []]);
  });

  it('gives a menu its arrows and Select as they go down, once, whatever the phases say', () => {
    for (const menu of [{ menuActive: true }, { ...JAVA, bdjMenuVisible: true }]) {
      const { t, calls, up } = setup(menu);
      for (const key of ['up', 'down', 'left', 'right', 'select'] as const) {
        const before = calls.length;
        t.key(key, 'down');
        expect(calls.length).toBe(before + 1);
        t.key(key, 'held');
        t.key(key, 'up');
        expect(calls.length).toBe(before + 1);
      }
      expect([calls, up()]).toEqual([['menuKey up', 'menuKey down', 'menuKey left', 'menuKey right', 'menuKey ok'], NOTHING]);
    }
  });

  it('gives a menu nothing while the app holds the engine', () => {
    const { calls, engine, tap } = setup({ menuActive: true });
    engine.held = true;
    tap('right');
    tap('select');
    expect(calls).toEqual([]);
  });

  it('keeps the arrows from a BD-J program that has drawn nothing', () => {
    const { calls, up, tap } = setup(JAVA);
    tap('up');
    expect([up(), calls]).toEqual([{ ...NOTHING, bar: true }, []]);
  });

  it('gives the release of a key to nobody when a menu came up under it', () => {
    for (const how of ['now', 'quietly'] as const) {
      for (const key of ['select', 'left', 'right'] as const) {
        const a = setup();
        a.t.key(key, 'down');
        a[how]({ menuActive: true });
        a.t.key(key, 'held');
        a.t.key(key, 'up');
        expect([a.calls, a.up()]).toEqual([[], NOTHING]);
      }
    }
    // and the menu that has gone again does not give it back
    const b = setup();
    b.t.key('select', 'down');
    b.now({ menuActive: true });
    b.now({ menuActive: false });
    b.t.key('select', 'up');
    expect(b.up()).toEqual(NOTHING);
  });

  it('gives the release of a key that began in a menu to nobody', () => {
    const { t, calls, now, up } = setup({ menuActive: true });
    t.key('select', 'down');
    now({ menuActive: false, currentPlaylistId: '00002' });
    t.key('select', 'held');
    t.key('select', 'up');
    expect([calls, up()]).toEqual([['menuKey ok'], NOTHING]);
  });

  it('takes a second press for a new one, and a release without a press for none', () => {
    const { t, calls, up } = setup();
    t.key('select', 'up');
    t.key('select', 'held');
    expect([calls, up()]).toEqual([[], NOTHING]);
    t.key('select', 'down');
    t.key('select', 'held');
    t.key('select', 'down');
    t.key('select', 'up');
    expect([calls, up()]).toEqual([['menuKey popup'], { ...NOTHING, bar: true }]);
  });

  it('counts a key as held from its hold to its release, and forgets it when the app leaves the screen', () => {
    const { t, seen } = setup();
    t.key('up', 'down');
    expect(t.view.pressed).toBe(false);
    t.key('up', 'held');
    expect(t.view.pressed).toBe(true);
    t.key('up', 'up');
    expect(t.view.pressed).toBe(false);

    t.key('right', 'down');
    t.key('right', 'held');
    const before = seen.changes;
    t.away();
    expect([t.view.pressed, seen.changes]).toEqual([false, before + 1]);
    // with the bar closed, the release would show it
    t.back();
    t.key('select', 'down');
    t.away();
    t.key('select', 'up');
    expect(t.view.bar).toBe(false);
  });

  it('closes the bar and the panel when a menu comes up, and keeps them over a new playlist', () => {
    const { t, now, tap, up } = setup();
    tap('select');
    t.act({ do: 'panel', tab: 'subtitles' });
    now({ currentPlaylistId: '00002' });
    expect(up()).toEqual({ bar: true, panel: 'subtitles', ask: false });
    now({ menuActive: true });
    expect(up()).toEqual(NOTHING);
    // and nothing late opens them over it
    t.act({ do: 'panel', tab: 'sound' });
    t.key('playPause', 'down');
    expect(up()).toEqual(NOTHING);
  });

  it('closes one thing at a time: the panel, the bar, a pop-up the viewer opened, then asks', () => {
    const { t, calls, now, tap, hold, up, engine } = setup();
    tap('select');
    t.act({ do: 'panel', tab: 'chapters' });
    t.back();
    expect(up()).toEqual({ ...NOTHING, bar: true });
    t.back();
    expect(up()).toEqual(NOTHING);
    hold('select');
    now({ menuActive: true });
    t.back();
    expect([calls, up()]).toEqual([['menuKey popup', 'menuKey popup'], NOTHING]);
    // a menu that stays up all the same does not keep the viewer here
    t.back();
    expect([calls.length, up()]).toEqual([2, { ...NOTHING, ask: true }]);
    t.back();
    now({ menuActive: false });

    // held, what the key changed is drawn
    hold('select');
    now({ menuActive: true });
    engine.held = true;
    t.back();
    expect(calls.slice(2)).toEqual(['menuKey popup', 'menuKey popup', 'drawHeld']);
  });

  it('forgets the pop-up it opened once that is gone or another playlist plays', () => {
    for (const gone of [{ menuActive: false }, { currentPlaylistId: '00002' }]) {
      const { t, calls, now, hold } = setup();
      hold('select');
      now({ menuActive: true });
      now(gone);
      now({ menuActive: true });
      t.back();
      expect([calls, t.view.ask]).toEqual([['menuKey popup'], true]);
    }
  });

  it('forgets a pop-up that never came once another key is pressed over the film', () => {
    const { t, calls, now, tap, hold } = setup({ engineState: 'paused' });
    hold('select');
    tap('playPause');
    now({ engineState: 'playing' });
    now({ menuActive: true });
    t.back();
    expect([calls, t.view.ask]).toEqual([['menuKey popup', 'play'], true]);
  });

  it('asks every time, and in a menu that is not a pop-up; Back again or Keep playing takes the question away', () => {
    for (const s of [{}, { timeUs: 0 }, { engineState: 'paused' as const }, { menuActive: true }]) {
      const { t, calls, tap, up } = setup(s);
      t.back();
      expect(up()).toEqual({ ...NOTHING, ask: true });
      for (const key of ['select', 'left', 'up', 'down'] as const) tap(key);
      t.act({ do: 'panel', tab: 'sound' });
      t.act({ do: 'popup' });
      expect([up(), calls]).toEqual([{ ...NOTHING, ask: true }, []]);
      t.back();
      expect(up()).toEqual(NOTHING);
      t.back();
      t.act({ do: 'keepPlaying' });
      expect([up(), calls]).toEqual([NOTHING, []]);
      t.back();
      t.act({ do: 'stop' });
      expect(calls).toEqual(['stop']);
    }
  });

  it('stops only from the question', () => {
    const { t, calls } = setup();
    t.act({ do: 'stop' });
    expect(calls).toEqual([]);
  });

  it('pauses under the question, which stays, and with no bar behind it', () => {
    const { t, calls, up, tap } = setup();
    t.back();
    tap('playPause');
    expect([calls, up()]).toEqual([['pause'], { ...NOTHING, ask: true }]);
  });

  it('leaves the release of a key to nobody when the question or the panel came up under it', () => {
    const { t, up } = setup();
    t.key('select', 'down');
    t.back();
    t.key('select', 'up');
    expect(up()).toEqual({ ...NOTHING, ask: true });
    t.back();
    t.key('select', 'down');
    t.key('down', 'down');
    t.key('select', 'up');
    expect(up()).toEqual({ ...NOTHING, panel: 'chapters' });
  });

  it('leaves at once while nothing has begun', () => {
    const { t, calls, seen, up, hold } = setup({ engineState: 'loading', currentPlaylistId: null });
    seen.begun = false;
    for (const key of ['select', 'up', 'down', 'left', 'right', 'playPause'] as const) hold(key);
    t.act({ do: 'panel', tab: 'sound' });
    t.act({ do: 'popup' });
    t.act({ do: 'topMenu' });
    expect([calls, up()]).toEqual([[], NOTHING]);
    t.back();
    expect([calls, up()]).toEqual([['stop'], NOTHING]);
  });

  it('ends a hold with Play/Pause while nothing has begun, and does nothing else', () => {
    const { calls, engine, seen, tap, hold, up } = setup({ engineState: 'loading', currentPlaylistId: null });
    seen.begun = false;
    // the app was left while the disc opened: held, nothing would ever begin
    engine.held = true;
    for (const key of ['select', 'up', 'down', 'left', 'right'] as const) hold(key);
    expect([calls, seen.changes]).toEqual([[], 0]);
    tap('playPause');
    expect([calls, seen.changes, up()]).toEqual([['release'], 1, NOTHING]);
    tap('playPause');
    expect(calls).toEqual(['release']);
  });

  it('releases a still with Play/Pause and with Select on the timeline', () => {
    const { calls, tap, now } = setup({ stillHeld: true });
    tap('playPause');
    tap('select');
    expect(calls).toEqual(['play', 'play']);
    now({ menuActive: true });
    tap('playPause');
    expect(calls).toEqual(['play', 'play', 'pause']);
  });

  it('plays a paused film', () => {
    const { calls, tap, up } = setup({ engineState: 'paused' });
    tap('playPause');
    expect([calls, up()]).toEqual([['play'], { ...NOTHING, bar: true }]);
  });

  it('holds a disc that refuses to pause, and plays on from the hold', async () => {
    const { calls, tap, seen } = setup({ uoMask: ['pauseOn'] });
    tap('playPause');
    await turn();
    expect([calls, seen.hushed]).toEqual([['pause', 'hold'], 1]);
    tap('playPause');
    expect(calls).toEqual(['pause', 'hold', 'release']);
  });

  it('does not hold a disc that paused', async () => {
    const { calls, tap, now, seen } = setup();
    tap('playPause');
    now({ engineState: 'paused' });
    await turn();
    expect([calls, seen.hushed]).toEqual([['pause'], 0]);
  });

  it('plays a film paused by the disc under a hold, and a still under one', () => {
    for (const s of [{ engineState: 'paused' as const }, { stillHeld: true }]) {
      const { calls, tap, engine } = setup(s);
      engine.held = true;
      tap('playPause');
      expect(calls).toEqual(['release', 'play']);
    }
  });

  it('asks for a real pause before a command under a hold', () => {
    const run = (s: Partial<PlayerSnapshot>, held = true) => {
      const a = setup(s);
      a.engine.held = held;
      a.t.withTime(() => a.calls.push('command'));
      return a.calls;
    };
    expect(run({})).toEqual(['pause system', 'release', 'command']);
    expect(run({ uoMask: ['pauseOn'] })).toEqual(['release', 'command']);
    expect(run({ engineState: 'paused' })).toEqual(['release', 'command']);
    expect(run({}, false)).toEqual(['command']);
  });

  it('gives a menu asked for under a hold time to come up', () => {
    const { t, calls, engine } = setup();
    engine.held = true;
    t.act({ do: 'popup' });
    expect(calls).toEqual(['pause system', 'release', 'menuKey popup']);
  });

  it('hides only when it may: not paused, not with the panel up', () => {
    const { t, now, tap, engine } = setup();
    const hides = (): boolean => {
      t.act({ do: 'hideControls' });
      return !t.view.bar;
    };
    tap('select');
    now({ engineState: 'paused' });
    expect(hides()).toBe(false);
    now({ engineState: 'playing' });
    engine.held = true;
    expect(hides()).toBe(false);
    engine.held = false;
    t.act({ do: 'panel', tab: 'quality' });
    expect(hides()).toBe(false);
    t.back();
    t.key('left', 'down');
    t.key('left', 'held');
    expect(hides()).toBe(false);
    t.key('left', 'up');
    expect(hides()).toBe(true);
  });

  it('closes the bar for either menu button; a masked one says so', () => {
    const open = (s: Partial<PlayerSnapshot> = {}) => {
      const a = setup(s);
      a.tap('select');
      return a;
    };
    const popup = open();
    popup.t.act({ do: 'popup' });
    expect([popup.calls, popup.up()]).toEqual([['menuKey popup'], NOTHING]);
    const top = open();
    top.t.act({ do: 'topMenu' });
    expect([top.calls, top.up()]).toEqual([['menuCall'], NOTHING]);
    const masked = open({ uoMask: ['popupOn', 'menuCall'] });
    masked.t.act({ do: 'popup' });
    masked.t.act({ do: 'topMenu' });
    masked.hold('select');
    expect([masked.calls, masked.said, masked.up()]).toEqual([[], ['masked popupOn', 'masked menuCall', 'masked popupOn'], { ...NOTHING, bar: true }]);
  });

  it('tells of a change only when there is one', () => {
    const { t, seen, tap, now } = setup();
    t.key('select', 'down');
    now({ timeUs: 61e6 });
    expect(seen.changes).toBe(0);
    t.key('select', 'up');
    expect(seen.changes).toBe(1);
    tap('up');
    expect(seen.changes).toBe(1);
    t.back();
    expect(seen.changes).toBe(2);
  });

  it('does nothing after dispose', async () => {
    const { t, calls, said, seen, tap, hold, now } = setup({ uoMask: ['pauseOn'], popupAvailable: false });
    tap('playPause');
    t.key('right', 'down');
    t.key('right', 'held');
    const { changes } = seen;
    t.dispose();
    await turn();
    tap('playPause');
    hold('select');
    t.act({ do: 'topMenu' });
    t.back();
    t.withTime(() => calls.push('command'));
    now({ menuActive: true });
    t.away();
    expect([calls, said, seen.changes, seen.hushed, t.view.pressed]).toEqual([['pause'], [], changes, 0, false]);
  });
});
