// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { AppModel } from './app-model';
import type { Navigator, Screen } from './app-model';
import type { NasClient } from '../../src/ui/nas/nas-client';
import { fakeHost } from './fake-host';
import { makeNasClient } from './nas-host';
import type { Action, ViewState } from './view-state';

/** Lets the turn end, with every promise continuation in it. */
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A screen for a test: its state, what it was asked to do, and whether it was disposed. */
interface Fake extends Screen {
  readonly actions: Action[];
  disposed: number;
}

function fake(state: () => ViewState, act: (a: Action) => void | Promise<void> = () => {}): Fake {
  const screen: Fake = {
    actions: [],
    disposed: 0,
    state,
    act(a) {
      screen.actions.push(a);
      return act(a);
    },
    dispose() {
      screen.disposed++;
    },
  };
  return screen;
}

/** Factories for the screens these tests never open. */
const unused = { title: () => fake(() => titleState), continue: () => fake(() => titleState), preflight: () => fake(() => titleState) };

const pairState: ViewState = { screen: 'pair', busy: false, error: null };

const libraryState = (focus: string | null = null): ViewState => ({
  screen: 'library',
  who: 'Robin',
  message: null,
  continuing: [],
  titles: [],
  letters: [],
  leads: {},
  idle: [],
  focus,
});

const titleState: ViewState = {
  screen: 'title',
  lead: { titleId: 't1', name: 'Starfall Wanderer', nameJa: null, facts: [], badges: [], left: null, art: null },
  main: null,
  second: null,
  notPlayable: null,
  seasons: [],
  related: [],
  tabs: [],
  tab: 'episodes',
  episodes: [],
  discs: [],
  editions: [],
  focus: null,
  message: null,
};

/** An app on a fake host, with fake pair and library screens. The library remembers the title last opened as its focus. */
function setUp({ paired = false, libraryAct }: { paired?: boolean; libraryAct?: (a: Action) => void | Promise<void> } = {}) {
  const fh = fakeHost();
  if (paired) {
    fh.kept.set(
      'pairing',
      JSON.stringify({
        base: 'https://nas.invalid/bluray/api/',
        deviceId: 'device-1',
        deviceName: 'Bedroom TV',
        personName: 'Robin',
        owner: true,
        key: { handle: 'key-1' },
      }),
    );
  }
  const made = { pair: [] as Fake[], library: [] as Fake[], title: [] as Fake[] };
  const app = new AppModel(fh.host, makeNasClient(fh.host, undefined), {
    ...unused,
    pair: () => {
      const screen = fake(() => pairState);
      made.pair.push(screen);
      return screen;
    },
    library: (nav: Navigator) => {
      let focus: string | null = null;
      const screen = fake(
        () => libraryState(focus),
        libraryAct ??
          ((a) => {
            if (a.do !== 'openTitle') return;
            focus = a.id;
            const title = fake(() => titleState);
            made.title.push(title);
            nav.push(title);
          }),
      );
      made.library.push(screen);
      return screen;
    },
  });
  return { app, fh, made, last: () => fh.shown[fh.shown.length - 1] };
}

describe('the screen stack', () => {
  it('starts at pair when not paired', async () => {
    const { app, fh, made } = setUp();
    await app.start();
    await turn();
    expect(fh.shown).toEqual([pairState]);
    expect(made.library).toHaveLength(0);
  });

  it('starts at the library when paired', async () => {
    const { app, fh, made } = setUp({ paired: true });
    await app.start();
    await turn();
    expect(fh.shown).toEqual([libraryState()]);
    expect(made.pair).toHaveLength(0);
  });

  it('goes back from a title to the same library, with the focus it had, and disposes the title', async () => {
    const { app, made, last } = setUp({ paired: true });
    await app.start();
    app.act({ do: 'openTitle', id: 't1' });
    await turn();
    expect(last()).toEqual(titleState);

    app.act({ do: 'back' });
    await turn();
    expect(last()).toEqual(libraryState('t1'));
    expect(made.library).toHaveLength(1);
    expect(made.title[0].disposed).toBe(1);
    expect(made.title[0].actions).toEqual([]);
    expect(made.library[0].disposed).toBe(0);
  });

  it.each(['back', 'pop'])('resumes the screen a %s uncovers, after disposing the one above', async (how) => {
    const { app, made } = setUp({ paired: true });
    await app.start();
    const events: string[] = [];
    const below: Screen = { ...fake(() => libraryState()), resume: () => void events.push('resume') };
    app.replaceAll(below);
    app.push({ ...fake(() => titleState), resume: () => void events.push('resumed the top'), dispose: () => void events.push('dispose') });
    expect(events).toEqual([]);
    if (how === 'back') app.act({ do: 'back' });
    else app.pop();
    expect(events).toEqual(['dispose', 'resume']);
    app.pop();
    expect(events).toEqual(['dispose', 'resume']);
    expect(made.library[0].disposed).toBe(1);
  });

  it.each([
    [
      'thrown',
      (): void => {
        throw new Error('The disc is gone.');
      },
    ],
    ['rejected', (): Promise<void> => Promise.reject(new Error('The disc is gone.'))],
  ])('shows the message of an error %s by resuming a screen', async (_, fail) => {
    const { app, fh, last } = setUp({ paired: true });
    await app.start();
    app.replaceAll({ ...fake(() => libraryState()), resume: fail });
    app.push(fake(() => titleState));
    app.act({ do: 'back' });
    await turn();
    expect(last()).toEqual({ ...libraryState(), message: 'The disc is gone.' });
    expect(fh.logged).toEqual(['resume failed: The disc is gone.']);
  });

  it('does nothing on back or pop at the last screen', async () => {
    const { app, fh, made } = setUp({ paired: true });
    await app.start();
    await turn();
    app.act({ do: 'back' });
    app.pop();
    await turn();
    expect(fh.shown).toHaveLength(1);
    expect(made.library[0].disposed).toBe(0);
    expect(made.library[0].actions).toEqual([]);
  });

  it('disposes every screen replaceAll removes', async () => {
    const { app, made, last } = setUp({ paired: true });
    await app.start();
    app.act({ do: 'openTitle', id: 't1' });
    app.replaceAll(fake(() => pairState));
    await turn();
    expect(last()).toEqual(pairState);
    expect(made.library[0].disposed).toBe(1);
    expect(made.title[0].disposed).toBe(1);
  });

  it.each([
    [
      'thrown',
      (): void => {
        throw new Error('The disc is gone.');
      },
    ],
    ['rejected', (): Promise<void> => Promise.reject(new Error('The disc is gone.'))],
  ])('shows the message of an error %s by an action, and keeps the stack', async (_, fail) => {
    const { app, fh, made, last } = setUp({ paired: true });
    await app.start();
    const below = fake(() => libraryState('below'));
    const top = fake(() => titleState, fail);
    app.replaceAll(below);
    app.push(top);
    app.act({ do: 'play' });
    await turn();
    expect(last()).toEqual({ ...titleState, message: 'The disc is gone.' });
    expect(fh.logged).toEqual(['play failed: The disc is gone.']);
    expect(top.disposed).toBe(0);
    expect(below.disposed).toBe(0);
    expect(made.library[0].disposed).toBe(1);
  });

  it('drops the message at the next action', async () => {
    const { app, last } = setUp({
      paired: true,
      libraryAct: (a) => {
        if (a.do === 'play') throw new Error('The disc is gone.');
      },
    });
    await app.start();
    app.act({ do: 'play' });
    await turn();
    expect(last()).toEqual({ ...libraryState(), message: 'The disc is gone.' });
    app.act({ do: 'resume' });
    await turn();
    expect(last()).toEqual(libraryState());
  });

  it('takes unpair itself, from whatever screen is on top, and leaves only pair', async () => {
    const { app, fh, made, last } = setUp({ paired: true });
    await app.start();
    app.act({ do: 'openTitle', id: 't1' });
    app.act({ do: 'unpair' });
    await turn();
    expect(last()).toEqual(pairState);
    expect(fh.kept.size).toBe(0);
    expect(made.library[0].disposed).toBe(1);
    expect(made.title[0].disposed).toBe(1);
    expect(made.title[0].actions).toEqual([]);
  });

  it('gives the pair screen an error as its error', async () => {
    const { app, last } = setUp();
    await app.start();
    app.replaceAll(
      fake(
        () => pairState,
        () => Promise.reject(new Error('That code did not work.')),
      ),
    );
    app.act({ do: 'pair', code: 'K7QM-4XP2-R9TD' });
    await turn();
    expect(last()).toEqual({ ...pairState, error: 'That code did not work.' });
  });

  it('only logs the failure of a screen that has gone', async () => {
    const { app, fh, last } = setUp({ paired: true });
    await app.start();
    let reject: (err: Error) => void = () => {};
    app.push(
      fake(
        () => titleState,
        () =>
          new Promise<void>((_, no) => {
            reject = no;
          }),
      ),
    );
    app.act({ do: 'play' });
    app.act({ do: 'back' });
    await turn();
    reject(new Error('Lantern Road was abandoned.'));
    await turn();
    expect(last()).toEqual(libraryState());
    expect(fh.logged).toEqual(['play failed: Lantern Road was abandoned.']);
  });

  it.each([
    ['pops', 'thrown'],
    ['pops', 'rejected'],
    ['replaces', 'thrown'],
    ['replaces', 'rejected'],
  ])('shows on the screen now on top the failure of an action that %s its own screen (%s)', async (leave, how) => {
    const { app, fh, last } = setUp({ paired: true });
    await app.start();
    const error = new Error('The disc is gone.');
    app.push(
      fake(
        () => titleState,
        () => {
          if (leave === 'pops') app.pop();
          else app.replaceAll(fake(() => libraryState('new')));
          if (how === 'rejected') return Promise.reject(error);
          throw error;
        },
      ),
    );
    app.act({ do: 'play' });
    await turn();
    expect(last()).toEqual({ ...libraryState(leave === 'pops' ? null : 'new'), message: 'The disc is gone.' });
    expect(fh.logged).toEqual(['play failed: The disc is gone.']);
  });

  it('only logs the failure of a screen that unpairing removed', async () => {
    const { app, fh, last } = setUp({ paired: true });
    await app.start();
    let reject: (err: Error) => void = () => {};
    app.push(
      fake(
        () => titleState,
        () =>
          new Promise<void>((_, no) => {
            reject = no;
          }),
      ),
    );
    app.act({ do: 'play' });
    app.act({ do: 'unpair' });
    await turn();
    reject(new Error('Lantern Road was abandoned.'));
    await turn();
    expect(last()).toEqual(pairState);
    expect(fh.logged).toEqual(['play failed: Lantern Road was abandoned.']);
  });

  it('starts at pair, saying why, when the pairing cannot be read', async () => {
    const fh = fakeHost();
    const nas = { pairing: () => Promise.reject(new Error('The store is unreadable.')) } as unknown as NasClient;
    const app = new AppModel(fh.host, nas, { ...unused, pair: () => fake(() => pairState), library: () => fake(() => libraryState()) });
    await app.start();
    await turn();
    expect(fh.shown).toEqual([{ ...pairState, error: 'The store is unreadable.' }]);
    expect(fh.logged).toEqual(['start failed: The store is unreadable.']);
  });

  /** A screen whose `dispose` throws. */
  const stuck = (): Screen => ({
    ...fake(() => titleState),
    dispose() {
      throw new Error('Still busy.');
    },
  });

  it('shows the screen below when the popped one cannot be disposed', async () => {
    const { app, fh, last } = setUp({ paired: true });
    await app.start();
    app.push(stuck());
    await turn();
    app.pop();
    await turn();
    expect(last()).toEqual(libraryState());
    expect(fh.logged).toEqual(['dispose failed: Still busy.']);
  });

  it('puts up the new screen, disposing the rest, when a replaced one cannot be disposed', async () => {
    const { app, fh, made, last } = setUp({ paired: true });
    await app.start();
    app.push(stuck());
    app.replaceAll(fake(() => pairState));
    await turn();
    expect(last()).toEqual(pairState);
    expect(made.library[0].disposed).toBe(1);
    expect(fh.logged).toEqual(['dispose failed: Still busy.']);
  });

  it.each(['state', 'show'])('logs a failing %s of the scheduled show, and shows again later', async (part) => {
    let broken = true;
    const fail = (): void => {
      if (broken) throw new Error('Not drawable.');
    };
    const shown: ViewState[] = [];
    const fh = fakeHost({
      show: (state) => {
        if (part === 'show') fail();
        shown.push(state);
      },
    });
    const app = new AppModel(fh.host, {} as NasClient, { ...unused, pair: () => fake(() => pairState), library: () => fake(() => libraryState()) });
    app.push(
      fake(() => {
        if (part === 'state') fail();
        return titleState;
      }),
    );
    await turn();
    expect(fh.logged).toEqual(['show failed: Not drawable.']);
    broken = false;
    app.refresh();
    await turn();
    expect(shown).toEqual([titleState]);
  });

  it('shows at most once per turn, what the top screen says when the turn ends', async () => {
    const { app, fh } = setUp();
    let focus = 'first';
    app.push(fake(() => libraryState(focus)));
    await turn();
    fh.shown.length = 0;

    app.refresh();
    focus = 'second';
    app.refresh();
    expect(fh.shown).toEqual([]);
    await turn();
    expect(fh.shown).toEqual([libraryState('second')]);

    app.refresh();
    await turn();
    expect(fh.shown).toHaveLength(2);
  });
});

describe('a screen that takes the place of another', () => {
  it('disposes the top screen as replaced, and never resumes the one below', async () => {
    const { app, last } = setUp();
    const disposals: (boolean | undefined)[] = [];
    let resumed = 0;
    const below: Screen = { ...fake(() => libraryState()), resume: () => void resumed++ };
    const sheet: Screen = { ...fake(() => pairState), dispose: (replaced) => void disposals.push(replaced) };
    app.replaceAll(below);
    app.push(sheet);
    app.replaceTop(fake(() => titleState));
    await turn();
    expect(last()).toEqual(titleState);
    expect(disposals).toEqual([true]);
    expect(resumed).toBe(0);
    app.pop();
    await turn();
    expect(last()).toEqual(libraryState());
    expect(resumed).toBe(1);
  });

  it('is the only screen when there was none', async () => {
    const { app, last } = setUp();
    app.replaceTop(fake(() => titleState));
    await turn();
    expect(last()).toEqual(titleState);
  });

  it('tells a screen that leaves in any other way that nothing replaced it', async () => {
    const { app } = setUp();
    const disposals: (boolean | undefined)[] = [];
    app.replaceAll(fake(() => libraryState()));
    app.push({ ...fake(() => titleState), dispose: (replaced) => void disposals.push(replaced) });
    app.act({ do: 'back' });
    expect(disposals).toEqual([undefined]);
  });
});

describe('going back with something to say', () => {
  it('asks the top screen first, and leaves it up when it took Back itself', async () => {
    const { app, last } = setUp();
    let taken = true;
    app.replaceAll(fake(() => libraryState()));
    app.push({ ...fake(() => titleState), back: () => taken });
    app.act({ do: 'back' });
    await turn();
    expect(last()).toEqual(titleState);
    taken = false;
    app.act({ do: 'back' });
    await turn();
    expect(last()).toEqual(libraryState());
  });

  it('hands what the screen came back with to the one uncovered, and says its message there', async () => {
    const { app, last } = setUp();
    const back: unknown[] = [];
    app.replaceAll({ ...fake(() => libraryState()), resume: (r) => void back.push(r) });
    app.push(fake(() => titleState));
    app.pop({ ended: true, message: 'The connection to the NAS was lost.' });
    await turn();
    expect(back).toEqual([{ ended: true, message: 'The connection to the NAS was lost.' }]);
    expect(last()).toEqual({ ...libraryState(), message: 'The connection to the NAS was lost.' });
    app.push(fake(() => titleState));
    app.pop();
    expect(back[1]).toEqual({});
  });
});
