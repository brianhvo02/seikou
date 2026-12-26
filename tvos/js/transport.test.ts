// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { INITIAL_SNAPSHOT, type PlayerSnapshot } from '@seikou/engine/controller/player-controller';
import { fakeHost } from './fake-host';
import { MARK_MS, NO_POPUP_MESSAGE, SCAN_STEP_MS, SKIP_US, Transport, type ActionKey } from './transport';

/** A film with a pop-up menu, playing. */
const FILM: Partial<PlayerSnapshot> = { engineState: 'playing', currentPlaylistId: '00001', durationUs: 1443e6, timeUs: 60e6, popupAvailable: true };
const JAVA: Partial<PlayerSnapshot> = { popupAvailable: false, bdjActive: true };

function setup(first: Partial<PlayerSnapshot> = {}) {
  let s: PlayerSnapshot = { ...INITIAL_SNAPSHOT, ...FILM, ...first };
  const calls: string[] = [];
  const said: string[] = [];
  const seen = { changes: 0, hushed: 0, begun: true };
  const { host, advance } = fakeHost();
  /** What waits for `settled` while a test answers it by hand; null while it answers at once. */
  let waiting: (() => void)[] | null = null;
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
      seek: (us) => void calls.push(`seek ${us / 1e6}`),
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
    host,
    settled: () => (waiting ? new Promise<void>((resolve) => waiting?.push(resolve)) : Promise.resolve()),
    begun: () => seen.begun,
    changed: () => void seen.changes++,
    say: (message) => void said.push(message),
    hush: () => void seen.hushed++,
    stop: note('stop'),
  });
  t.observe(s);
  return {
    t, calls, said, seen, engine, advance,
    /** From here on the commands sent are carried out only when `settle` says so. */
    byHand: () => void (waiting = []),
    /** The player says `next`, and every command sent so far has been carried out. */
    settle: async (next: Partial<PlayerSnapshot> = {}) => {
      s = { ...s, ...next };
      t.observe(s);
      for (const answer of waiting?.splice(0) ?? []) answer();
      await turn();
    },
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

  it('still closes a pop-up a disc’s program was slow to draw, whatever was pressed meanwhile', () => {
    const { t, calls, now, tap, hold } = setup(JAVA);
    hold('select');
    tap('up');
    now({ bdjMenuVisible: true });
    t.back();
    expect([calls, t.view.ask]).toEqual([['menuKey popup', 'menuKey popup'], false]);
    // once that is gone it is forgotten
    now({ bdjMenuVisible: false });
    now({ bdjMenuVisible: true });
    t.back();
    expect([calls.length, t.view.ask]).toEqual([2, true]);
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

  describe('skipping', () => {
    it('skips ten seconds on release, from where the film is', () => {
      expect(SKIP_US).toBe(10_000_000);
      for (const [key, sent] of [['right', 'seek 70'], ['left', 'seek 50']] as const) {
        const { t, calls, up } = setup();
        t.key(key, 'down');
        expect([calls, up()]).toEqual([[], NOTHING]);
        t.key(key, 'up');
        expect([calls, up()]).toEqual([[sent], { ...NOTHING, bar: true }]);
      }
    });

    it('adds up quick presses with one seek on its way', async () => {
      const { t, calls, tap, byHand, settle } = setup();
      byHand();
      for (let i = 0; i < 5; i++) tap('right');
      expect([t.view.aimUs, calls]).toEqual([110e6, ['seek 70']]);
      await settle({ timeUs: 70e6 });
      expect([t.view.aimUs, calls]).toEqual([110e6, ['seek 70', 'seek 110']]);
      await settle({ timeUs: 110e6 });
      expect([t.view.aimUs, calls]).toEqual([null, ['seek 70', 'seek 110']]);
    });

    it('starts no other read while the player still waits for the last one', async () => {
      const { t, calls, tap, now, byHand, settle, advance } = setup();
      byHand();
      tap('right');
      // the engine answers as the read starts, and is at the target by then
      await settle({ timeUs: 70e6, engineState: 'buffering' });
      for (let i = 0; i < 4; i++) {
        tap('right');
        now({});
        advance(500);
      }
      expect([t.view.aimUs, calls]).toEqual([110e6, ['seek 70']]);
      now({ engineState: 'playing' });
      expect(calls).toEqual(['seek 70', 'seek 110']);

      // a read that brings nothing is given three seconds, and the target that waits is kept until then
      await settle({ timeUs: 110e6, engineState: 'buffering' });
      tap('left');
      advance(2999);
      expect([t.view.aimUs, calls.length]).toEqual([100e6, 2]);
      advance(1);
      expect(calls).toEqual(['seek 70', 'seek 110', 'seek 100']);
    });

    it('keeps a target that waits for as long as the seek before it is not carried out', () => {
      const { t, calls, tap, byHand, advance } = setup();
      byHand();
      tap('right');
      tap('right');
      advance(60_000);
      expect([t.view.aimUs, calls]).toEqual([80e6, ['seek 70']]);
    });

    it('goes on after a seek that fails or never arrives', async () => {
      const { t, calls, tap, byHand, settle, advance, seen } = setup();
      byHand();
      tap('right');
      await settle();
      expect(t.view.aimUs).toBe(70e6);
      const { changes } = seen;
      advance(3000);
      expect([t.view.aimUs, seen.changes]).toEqual([null, changes + 1]);
      tap('right');
      expect(calls).toEqual(['seek 70', 'seek 70']);
    });

    it('drops a waiting skip the disc has masked meanwhile', async () => {
      const { t, calls, said, tap, byHand, settle } = setup();
      byHand();
      tap('right');
      tap('right');
      await settle({ timeUs: 70e6, uoMask: ['timeSearch'] });
      expect([t.view.aimUs, calls, said]).toEqual([null, ['seek 70'], ['masked timeSearch']]);
    });

    it('stays between the start and the end', () => {
      const start = setup({ timeUs: 3e6 });
      start.tap('left');
      expect(start.calls).toEqual(['seek 0']);
      const end = setup({ timeUs: 1440e6 });
      end.tap('right');
      expect(end.calls).toEqual(['seek 1443']);
    });

    it('says a masked skip, with the bar up and nothing sent', () => {
      const { t, calls, said, tap } = setup({ uoMask: ['timeSearch'] });
      tap('right');
      expect([t.view.bar, t.view.aimUs, calls, said]).toEqual([true, null, [], ['masked timeSearch']]);
    });

    it('keeps a paused film paused, and ends a hold first', () => {
      const paused = setup({ engineState: 'paused' });
      paused.tap('right');
      expect(paused.calls).toEqual(['seek 70']);
      const held = setup();
      held.engine.held = true;
      held.tap('right');
      expect(held.calls).toEqual(['pause system', 'release', 'seek 70']);
      const refused = setup({ uoMask: ['timeSearch'] });
      refused.engine.held = true;
      refused.tap('right');
      expect(refused.calls).toEqual([]);
    });

    it('sends a waiting skip before a hold begins, as sending it later would end the hold', async () => {
      const left = setup();
      left.byHand();
      left.tap('right');
      left.tap('right');
      left.t.away();
      left.engine.hold();
      await left.settle({ timeUs: 70e6 });
      left.advance(10_000);
      expect([left.calls, left.engine.held]).toEqual([['seek 70', 'seek 80', 'hold'], true]);

      const paused = setup({ uoMask: ['pauseOn'] });
      paused.byHand();
      paused.tap('right');
      paused.tap('right');
      paused.tap('playPause');
      expect(paused.t.view.aimUs).toBe(80e6);
      await paused.settle();
      paused.advance(10_000);
      expect([paused.calls, paused.engine.held]).toEqual([['seek 70', 'seek 80', 'pause', 'hold'], true]);
    });

    it('ends a hold for a skip though the seek before it cannot finish under one', () => {
      const { t, calls, tap, engine, byHand } = setup();
      byHand();
      tap('right');
      tap('right');
      t.away();
      engine.hold();
      calls.length = 0;
      tap('right');
      expect([calls, engine.held, t.view.aimUs]).toEqual([['pause system', 'release', 'seek 90'], false, 90e6]);
    });

    it('ends a hold for a skip though the scan before it cannot end under one', async () => {
      const { t, calls, tap, engine, byHand, settle } = setup();
      byHand();
      t.key('right', 'down');
      t.key('right', 'held');
      await settle({ scanRate: 2, engineState: 'paused' });
      t.away();
      // the pause that ends the scan is on its way as time stops
      await settle();
      engine.hold();
      expect(calls).toEqual(['fastForward', 'pause system', 'hold']);
      tap('right');
      expect([calls.slice(3), engine.held]).toEqual([['release', 'seek 70'], false]);
    });

    it('sends no waiting skip into the menu that was called', async () => {
      const { t, calls, tap, byHand, settle } = setup();
      byHand();
      tap('right');
      tap('right');
      t.act({ do: 'topMenu' });
      await settle({ timeUs: 70e6 });
      expect([t.view.aimUs, calls]).toEqual([null, ['seek 70', 'menuCall']]);
    });
  });

  describe('scrubbing', () => {
    const scrub = (first: Partial<PlayerSnapshot> = {}) => {
      const a = setup(first);
      a.t.act({ do: 'scrub', timeUs: 300e6 });
      return a;
    };

    it('moves a marker and nothing else', () => {
      const { t, calls, up } = scrub();
      expect([t.view.markUs, calls, up()]).toEqual([300e6, [], { ...NOTHING, bar: true }]);
      t.act({ do: 'scrub', timeUs: 9999e6 });
      expect(t.view.markUs).toBe(1443e6);
      t.act({ do: 'scrub', timeUs: -1 });
      expect(t.view.markUs).toBe(0);
    });

    it('sets no marker where the disc masks a time search, and says so', () => {
      const { t, calls, said } = scrub({ uoMask: ['timeSearch'] });
      expect([t.view.markUs, t.view.bar, said]).toEqual([null, true, ['masked timeSearch']]);
      t.act({ do: 'seek', timeUs: 300e6 });
      expect(calls).toEqual([]);
    });

    it('commits once on Select, or with seek', () => {
      const a = scrub();
      a.tap('select');
      a.t.act({ do: 'seek', timeUs: 301e6 });
      expect([a.calls, a.t.view.markUs, a.t.view.aimUs, a.t.view.bar]).toEqual([['seek 300'], null, 300e6, true]);
      const b = scrub();
      b.t.act({ do: 'seek', timeUs: 301e6 });
      expect([b.calls, b.t.view.markUs]).toEqual([['seek 301'], null]);
    });

    it('commits with Play/Pause, which plays a paused film and does not pause a playing one', () => {
      const playing = scrub();
      playing.tap('playPause');
      expect([playing.calls, playing.t.view.markUs]).toEqual([['seek 300'], null]);
      const paused = scrub({ engineState: 'paused' });
      paused.tap('playPause');
      expect(paused.calls).toEqual(['seek 300', 'play']);
      const held = scrub();
      held.engine.held = true;
      held.tap('playPause');
      expect(held.calls).toEqual(['release', 'seek 300']);
    });

    it('says a commit the disc has masked meanwhile, and sends nothing', () => {
      const { t, calls, said, now, tap } = scrub();
      now({ uoMask: ['timeSearch'] });
      tap('select');
      expect([t.view.markUs, t.view.aimUs, calls, said]).toEqual([null, null, [], ['masked timeSearch']]);
    });

    it('moves the marker by ten seconds with Left and Right', () => {
      const { t, calls, tap, hold } = scrub();
      tap('right');
      tap('right');
      tap('left');
      expect(t.view.markUs).toBe(310e6);
      // held, once
      hold('right');
      expect([t.view.markUs, calls]).toEqual([320e6, []]);
    });

    it('gives the marker up on Back, on endScrub, and 5 s after the last touch', () => {
      expect(MARK_MS).toBe(5000);
      const back = scrub();
      back.t.back();
      expect([back.t.view.markUs, back.up()]).toEqual([null, { ...NOTHING, bar: true }]);
      const end = scrub();
      end.t.act({ do: 'endScrub' });
      expect(end.t.view.markUs).toBeNull();
      const left = scrub();
      left.advance(4000);
      left.t.act({ do: 'scrub', timeUs: 310e6 });
      left.advance(4000);
      left.tap('right');
      left.advance(4999);
      expect(left.t.view.markUs).toBe(320e6);
      const { changes } = left.seen;
      left.advance(1);
      expect([left.t.view.markUs, left.seen.changes]).toEqual([null, changes + 1]);
      for (const { calls } of [back, end, left]) expect(calls).toEqual([]);
    });

    it('gives the marker up when a menu comes up or the panel opens', () => {
      const menu = scrub();
      menu.now({ menuActive: true });
      menu.t.act({ do: 'scrub', timeUs: 310e6 });
      expect(menu.t.view.markUs).toBeNull();
      const panel = scrub();
      panel.t.act({ do: 'panel', tab: 'sound' });
      panel.t.act({ do: 'scrub', timeUs: 310e6 });
      expect(panel.t.view.markUs).toBeNull();
    });

    it('gives the marker and the aim up when another playlist plays', async () => {
      const { t, calls, tap, now, byHand, settle } = setup();
      byHand();
      tap('right');
      tap('right');
      t.act({ do: 'scrub', timeUs: 300e6 });
      now({ currentPlaylistId: '00002', timeUs: 0 });
      expect([t.view.markUs, t.view.aimUs]).toEqual([null, null]);
      await settle();
      expect(calls).toEqual(['seek 70']);
      tap('right');
      expect(calls).toEqual(['seek 70', 'seek 10']);
    });
  });

  describe('chapters', () => {
    // a chapter's index is not its place in this list
    const chapters = [{ index: 1, startUs: 240e6 }, { index: 2, startUs: 492e6 }, { index: 3, startUs: 725e6 }];

    it('goes to a chapter from the list and closes the panel and the bar', () => {
      const { t, calls, tap, up } = setup({ chapters });
      tap('select');
      t.act({ do: 'panel', tab: 'chapters' });
      t.act({ do: 'chapter', index: 9 });
      expect([calls, up()]).toEqual([[], { bar: true, panel: 'chapters', ask: false }]);
      t.act({ do: 'chapter', index: 2 });
      expect([calls, up()]).toEqual([['seek 492'], NOTHING]);
    });

    it('leaves the list open where the disc masks a time search', () => {
      const { t, calls, said, up } = setup({ chapters, uoMask: ['timeSearch'] });
      t.act({ do: 'panel', tab: 'chapters' });
      t.act({ do: 'chapter', index: 2 });
      expect([calls, said, up().panel]).toEqual([[], ['masked timeSearch'], 'chapters']);
    });

    it('skips a chapter from its line under its own masks', () => {
      const a = setup({ chapters, uoMask: ['timeSearch'] });
      a.t.act({ do: 'skipChapter', forward: true });
      a.t.act({ do: 'skipChapter', forward: false });
      expect([a.calls, a.said]).toEqual([['nextChapter', 'prevChapter'], []]);
      const b = setup({ chapters, uoMask: ['skipToNextPoint', 'skipBackToPreviousPoint'] });
      b.t.act({ do: 'skipChapter', forward: true });
      b.t.act({ do: 'skipChapter', forward: false });
      expect([b.calls, b.said]).toEqual([[], ['masked skipToNextPoint', 'masked skipBackToPreviousPoint']]);
    });

    it('skips a chapter from where the skips before it lead, and nothing follows it', async () => {
      const { t, calls, tap, byHand, settle } = setup({ chapters });
      byHand();
      tap('right');
      tap('right');
      t.act({ do: 'skipChapter', forward: true });
      await settle({ timeUs: 240e6 });
      expect([t.view.aimUs, calls]).toEqual([null, ['seek 70', 'seek 80', 'nextChapter']]);
    });

    it('ends a hold before a chapter is skipped', () => {
      const { t, calls, engine } = setup({ chapters });
      engine.held = true;
      t.act({ do: 'skipChapter', forward: true });
      expect(calls).toEqual(['pause system', 'release', 'nextChapter']);
    });
  });

  describe('scanning', () => {
    /** Right (or Left) held until the engine scans. */
    const scan = async (first: Partial<PlayerSnapshot> = {}, key: 'left' | 'right' = 'right') => {
      const a = setup(first);
      a.byHand();
      a.t.key(key, 'down');
      a.t.key(key, 'held');
      await a.settle({ scanRate: key === 'right' ? 2 : -2, engineState: 'paused' });
      return a;
    };

    it('scans while the key is held, faster every two seconds', async () => {
      expect(SCAN_STEP_MS).toBe(2000);
      for (const [key, sent] of [['right', 'fastForward'], ['left', 'rewind']] as const) {
        const { t, calls, advance, settle } = await scan({}, key);
        expect([calls, t.view.bar]).toEqual([[sent], true]);
        advance(1999);
        expect(calls).toEqual([sent]);
        advance(1);
        expect(calls).toEqual([sent, sent]);
        // a step the engine takes long over still counts from when it was sent
        advance(500);
        await settle({ scanRate: key === 'right' ? 4 : -4 });
        advance(1499);
        expect(calls.length).toBe(2);
        advance(1);
        await settle();
        expect(calls).toEqual([sent, sent, sent]);
        t.key(key, 'up');
        await settle();
        advance(20_000);
        await settle({ scanRate: 0, engineState: 'playing' });
        advance(20_000);
        expect(calls).toEqual([sent, sent, sent, 'play']);
      }
    });

    it('plays on after a scan from playing, and pauses after one from paused', async () => {
      for (const [first, end] of [[{}, 'play'], [{ engineState: 'buffering' }, 'play'], [{ engineState: 'paused' }, 'pause system']] as const) {
        const { t, calls, settle } = await scan(first);
        t.key('right', 'up');
        await settle();
        expect(calls).toEqual(['fastForward', end]);
      }
    });

    it('takes a film under a hold for paused where the disc lets it pause, and for playing where it does not', async () => {
      for (const [uoMask, sent] of [[[], ['pause system', 'release', 'fastForward', 'pause system']], [['pauseOn'], ['release', 'fastForward', 'play']]] as const) {
        const a = setup({ uoMask: [...uoMask] });
        a.byHand();
        a.engine.held = true;
        a.t.key('right', 'down');
        a.t.key('right', 'held');
        await a.settle({ scanRate: 2, engineState: 'paused' });
        a.t.key('right', 'up');
        await a.settle();
        expect(a.calls).toEqual(sent);
      }
    });

    it('sends nothing more when the scan never began', async () => {
      // a program of the disc took the key, or the engine refused it
      const a = setup(JAVA);
      a.byHand();
      a.t.key('right', 'down');
      a.t.key('right', 'held');
      await a.settle();
      a.advance(10_000);
      await a.settle();
      a.t.key('right', 'up');
      await a.settle();
      expect(a.calls).toEqual(['fastForward']);
    });

    it('does nothing more once the scan reached the end, until the key is pressed again', async () => {
      const { t, calls, now, settle, advance } = await scan();
      now({ scanRate: 0, engineState: 'playing' });
      advance(10_000);
      t.key('right', 'held');
      t.key('right', 'up');
      await settle();
      expect(calls).toEqual(['fastForward']);
      t.key('right', 'down');
      t.key('right', 'held');
      expect(calls).toEqual(['fastForward', 'fastForward']);
    });

    it('ends a scan let go before its command was carried out', async () => {
      const { t, calls, byHand, settle, advance } = setup();
      byHand();
      t.key('right', 'down');
      t.key('right', 'held');
      t.key('right', 'up');
      advance(5000);
      expect(calls).toEqual(['fastForward']);
      await settle({ scanRate: 2, engineState: 'paused' });
      expect(calls).toEqual(['fastForward', 'play']);
      await settle({ scanRate: 0, engineState: 'playing' });
      advance(5000);
      expect(calls).toEqual(['fastForward', 'play']);
    });

    it('ends the scan when a menu comes up, and gives the menu nothing on release', async () => {
      const { t, calls, now, settle, advance } = await scan();
      now({ menuActive: true });
      await settle();
      t.key('right', 'up');
      advance(10_000);
      await settle();
      expect(calls).toEqual(['fastForward', 'play']);
    });

    it('ends the scan when the panel opens, on Back, and when the question comes up', async () => {
      const ways: ((t: Transport) => void)[] = [
        (t) => t.act({ do: 'panel', tab: 'sound' }),
        (t) => t.back(),
        (t) => {
          t.back();
          t.back();
          expect(t.view.ask).toBe(true);
        },
      ];
      for (const way of ways) {
        const { t, calls, settle, advance } = await scan();
        way(t);
        await settle();
        advance(10_000);
        t.key('right', 'up');
        await settle();
        expect(calls).toEqual(['fastForward', 'play']);
      }
    });

    it('ends the scan paused when the app leaves the screen; a late release does nothing', async () => {
      const { t, calls, engine, settle, advance } = await scan();
      t.away();
      engine.hold();
      await settle();
      t.key('right', 'up');
      advance(10_000);
      await settle();
      expect([calls, engine.held]).toEqual([['fastForward', 'hold', 'pause system'], true]);
    });

    it('ends the scan paused as it is disposed, and sends nothing after that', async () => {
      const { t, calls, settle, advance } = await scan();
      t.dispose();
      expect(calls).toEqual(['fastForward', 'pause system']);
      t.key('right', 'up');
      advance(10_000);
      await settle();
      expect(calls).toEqual(['fastForward', 'pause system']);
    });

    it('ends the scan when its key goes down again without a release, or another does', async () => {
      for (const key of ['right', 'left', 'up', 'select'] as const) {
        const { t, calls, settle, advance } = await scan();
        t.key(key, 'down');
        await settle();
        advance(10_000);
        expect(calls).toEqual(['fastForward', 'play']);
      }
    });

    it('leaves a scan to the key it began with', async () => {
      const { t, calls, settle } = await scan();
      t.key('left', 'down');
      await settle();
      await settle({ scanRate: 0, engineState: 'playing' });
      t.key('left', 'held');
      await settle({ scanRate: -2, engineState: 'paused' });
      t.key('right', 'up');
      await settle();
      expect(calls).toEqual(['fastForward', 'play', 'rewind']);
      t.key('left', 'up');
      await settle();
      expect(calls).toEqual(['fastForward', 'play', 'rewind', 'play']);
    });

    it('remembers that the film was playing when the next scan begins before the last has ended', async () => {
      const { t, calls, settle } = await scan();
      t.key('right', 'up');
      t.key('left', 'down');
      t.key('left', 'held');
      await settle({ scanRate: -2 });
      t.key('left', 'up');
      await settle();
      expect(calls).toEqual(['fastForward', 'rewind', 'play']);
    });

    it('plays with Play/Pause during a scan, once, whatever the film did before', async () => {
      for (const first of [{}, { engineState: 'paused' }] as const) {
        const { t, calls, settle } = await scan(first);
        t.key('playPause', 'down');
        t.key('right', 'up');
        await settle();
        expect(calls).toEqual(['fastForward', 'play']);
      }
    });

    it('plays with Play/Pause just after the release, though the scan has not ended yet', async () => {
      const { t, calls, tap, byHand, settle } = setup({ engineState: 'paused' });
      byHand();
      t.key('right', 'down');
      t.key('right', 'held');
      await settle({ scanRate: 2 });
      t.key('right', 'up');
      tap('playPause');
      await settle();
      expect(calls).toEqual(['fastForward', 'play', 'play']);
    });

    it('ends on release a scan that a disc’s program began late', async () => {
      const { t, calls, now, byHand, settle } = setup(JAVA);
      byHand();
      t.key('right', 'down');
      t.key('right', 'held');
      await settle({ scanRate: 0 });
      now({ scanRate: 2, engineState: 'paused' });
      t.key('right', 'up');
      await settle();
      expect(calls).toEqual(['fastForward', 'play']);
    });

    it('sends a skip only after the scan before it has ended', async () => {
      const { t, calls, tap, settle } = await scan();
      t.key('right', 'up');
      tap('right');
      expect(calls).toEqual(['fastForward']);
      await settle();
      expect(calls).toEqual(['fastForward', 'play']);
      await settle({ scanRate: 0, engineState: 'playing' });
      expect(calls).toEqual(['fastForward', 'play', 'seek 70']);
    });

    it('scans from where the skips before it lead, and nothing follows it', async () => {
      const { t, calls, tap, byHand, settle } = setup();
      byHand();
      tap('right');
      tap('right');
      t.key('right', 'down');
      t.key('right', 'held');
      await settle({ scanRate: 2, engineState: 'paused' });
      expect([calls, t.view.aimUs]).toEqual([['seek 70', 'seek 80', 'fastForward'], null]);
    });

    it('does not skip on release after a hold, and does not scan in a still', async () => {
      const a = await scan();
      a.t.key('right', 'up');
      await a.settle();
      expect(a.calls.filter((c) => c.startsWith('seek'))).toEqual([]);
      const still = setup({ stillHeld: true });
      still.hold('right');
      expect([still.calls, still.said, still.t.view.bar]).toEqual([[], [], true]);
    });

    it('says a masked scan and sends nothing', () => {
      const { t, calls, said, hold, engine } = setup({ uoMask: ['forwardPlay', 'backwardPlay'] });
      engine.held = true;
      hold('right');
      hold('left');
      expect([calls, said, t.view.bar]).toEqual([[], ['masked forwardPlay', 'masked backwardPlay'], true]);
    });

    it('goes no faster once the disc masks it', async () => {
      const { t, calls, now, advance, settle } = await scan();
      now({ uoMask: ['forwardPlay'] });
      advance(10_000);
      expect(calls).toEqual(['fastForward']);
      t.key('right', 'up');
      await settle();
      expect(calls).toEqual(['fastForward', 'play']);
    });
  });

  describe('while the film has no place', () => {
    const GONE: Partial<PlayerSnapshot> = { currentPlaylistId: null, durationUs: 0, timeUs: 0, chapters: [] };
    /** The states of a quality switch: asked for, the playlist gone, and open again with its time not known yet; then between two playlists. */
    const PLACELESS: readonly Partial<PlayerSnapshot>[] = [
      { levelSwitch: 'switching' },
      { ...GONE, levelSwitch: 'switching' },
      { levelSwitch: 'switching', timeUs: 0 },
      GONE,
      { durationUs: 0 },
    ];

    it('drops skips, scrubs, chapter skips and scans without a word, also those the disc masks', async () => {
      for (const at of PLACELESS) {
        const { t, calls, said, now, tap, hold } = setup();
        now({ ...at, uoMask: ['timeSearch', 'skipToNextPoint', 'skipBackToPreviousPoint', 'forwardPlay', 'backwardPlay'] });
        for (const key of ['left', 'right'] as const) {
          tap(key);
          hold(key);
        }
        t.act({ do: 'scrub', timeUs: 90e6 });
        t.act({ do: 'seek', timeUs: 90e6 });
        for (const forward of [false, true]) t.act({ do: 'skipChapter', forward });
        await turn();
        expect([calls, said]).toEqual([[], []]);
        expect(t.view).toMatchObject({ markUs: null, aimUs: null });
      }
    });

    it('has Play/Pause go by the film as it was before the quality changes', async () => {
      const a = setup({ engineState: 'paused' });
      a.byHand();
      a.now({ ...GONE, levelSwitch: 'switching', engineState: 'loading' });
      expect(a.t.pauseAsked).toBeNull();
      a.tap('playPause');
      expect([a.calls, a.t.pauseAsked]).toEqual([['play'], false]);
      a.tap('playPause');
      expect([a.calls, a.t.pauseAsked]).toEqual([['play', 'pause'], true]);
      // the switch is over, and what was sent is not carried out yet
      a.now({ ...FILM, levelSwitch: 'idle', engineState: 'buffering' });
      expect(a.t.pauseAsked).toBe(true);
      await a.settle({ engineState: 'paused' });
      expect([a.t.pauseAsked, a.engine.held]).toEqual([null, false]);
      a.tap('playPause');
      expect(a.calls).toEqual(['play', 'pause', 'play']);
    });

    it('releases a still that was up before the quality changes, and holds a film whose disc refuses the pause', async () => {
      const still = setup({ stillHeld: true });
      still.now({ ...GONE, levelSwitch: 'switching', stillHeld: false });
      still.tap('playPause');
      expect(still.calls).toEqual(['play']);
      const masked = setup({ uoMask: ['pauseOn'] });
      masked.byHand();
      masked.now({ ...GONE, levelSwitch: 'switching', engineState: 'loading' });
      masked.tap('playPause');
      await masked.settle({ ...FILM, levelSwitch: 'idle' });
      expect([masked.calls, masked.engine.held, masked.t.pauseAsked]).toEqual([['pause', 'hold'], true, null]);
    });

    it('ends a hold of the app with Play/Pause, and plays a film that was paused under it', () => {
      for (const engineState of ['playing', 'paused'] as const) {
        const { t, calls, engine, now, tap } = setup({ engineState });
        now({ ...GONE, levelSwitch: 'switching', engineState: 'loading' });
        engine.held = true;
        tap('playPause');
        expect([calls, t.pauseAsked]).toEqual(engineState === 'paused' ? [['release', 'play'], false] : [['release'], null]);
      }
    });

    it('ends a scan as the quality changes, the film playing on only if it was playing', async () => {
      for (const { first, ends } of [{ first: {}, ends: 'play' }, { first: { engineState: 'paused' }, ends: 'pause system' }] as const) {
        const { t, calls, now, settle } = setup(first);
        t.key('right', 'down');
        t.key('right', 'held');
        await settle({ scanRate: 2, engineState: 'paused' });
        now({ levelSwitch: 'switching' });
        expect(calls).toEqual(['fastForward', ends]);
        expect(t.lastSettled).toMatchObject({ scanRate: 0, engineState: ends === 'play' ? 'playing' : 'paused' });
        now({ ...GONE, scanRate: 0, engineState: 'loading' });
        now({ ...FILM, levelSwitch: 'idle', engineState: ends === 'play' ? 'buffering' : 'paused' });
        t.key('right', 'up');
        await settle();
        expect(calls).toEqual(['fastForward', ends]);
      }
    });

    it('plays on after a scan the player had not told of when the quality changed', async () => {
      for (const first of [{}, { engineState: 'paused' }] as const) {
        const { t, calls, now, byHand, settle } = setup(first);
        byHand();
        t.key('right', 'down');
        t.key('right', 'held');
        now({ levelSwitch: 'switching' });
        now({ ...GONE, engineState: 'loading' });
        t.key('right', 'up');
        await settle();
        expect(calls).toEqual(['fastForward']);
        now({ ...FILM, levelSwitch: 'idle', engineState: 'paused' });
        await settle();
        expect(calls).toEqual('engineState' in first ? ['fastForward'] : ['fastForward', 'play']);
        // the scan is over: the film can be moved again
        t.key('left', 'down');
        t.key('left', 'up');
        expect(calls.at(-1)).toBe('seek 50');
      }
    });

    it('leaves the hold of the app as it is', () => {
      const { engine, now, tap, hold } = setup();
      engine.held = true;
      now(GONE);
      tap('right');
      hold('right');
      expect(engine.held).toBe(true);
    });

    it('sends no target and no marker from before once the film is back', async () => {
      const a = setup();
      a.byHand();
      a.tap('right');
      a.tap('right');
      const b = setup();
      b.t.act({ do: 'scrub', timeUs: 90e6 });
      expect([a.calls, b.t.view.markUs]).toEqual([['seek 70'], 90e6]);
      for (const { t, now, settle, advance } of [a, b]) {
        now({ ...GONE, levelSwitch: 'switching' });
        now({ ...FILM, timeUs: 70e6, levelSwitch: 'idle' });
        t.act({ do: 'seek', timeUs: 90e6 });
        await settle();
        advance(MARK_MS);
        expect(t.view).toMatchObject({ markUs: null, aimUs: null });
      }
      expect([a.calls, b.calls]).toEqual([['seek 70'], []]);
      a.tap('right');
      expect(a.calls).toEqual(['seek 70', 'seek 80']);
    });
  });

  it('sends no waiting skip and tells of no marker after dispose', async () => {
    const { t, calls, seen, tap, byHand, settle, advance } = setup();
    byHand();
    tap('right');
    tap('right');
    t.act({ do: 'scrub', timeUs: 300e6 });
    const { changes } = seen;
    t.dispose();
    await settle({ timeUs: 70e6 });
    advance(10_000);
    expect([t.view.markUs, t.view.aimUs, calls, seen.changes]).toEqual([null, null, ['seek 70'], changes]);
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
    expect([calls, said, seen.changes, seen.hushed, t.view.pressed]).toEqual([['pause', 'fastForward'], [], changes, 0, false]);
  });
});
