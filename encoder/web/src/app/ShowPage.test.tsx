// SPDX-License-Identifier: LGPL-3.0-or-later
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render as rtlRender, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job, LibraryAnswer, NasSeason, NasShowAnswer } from '../api-types';
import type { AppApi } from './app-api';
import type { JobsStore } from './job-events';
import { JobsProvider } from './jobs-context';
import { DEFAULT_TEST_SETTINGS, makeJob, UNUSED_ANILIST_API, UNUSED_JOB_API, UNUSED_LABEL_API, UNUSED_NAS_API } from './job-test-support';
import { ApiError } from '../api';
import { QUEUE_WAIT_MS, SeasonPage, SeasonQueue, ShowPage } from './ShowPage';
import { checked3, disc, groups, KEY, played, season } from './shows-test-support';

afterEach(cleanup);

/** Renders `ui` under a queue holding `jobs` (null: a queue not read yet, with `problem`). */
function render(ui: ReactElement, jobs: readonly Job[] | null = [], problem: string | null = null) {
  const snapshot = { jobs, progress: {}, problem };
  const store: JobsStore = { subscribe: () => () => {}, getSnapshot: () => snapshot, applyJob: () => {}, dropJob: () => {} };
  return rtlRender(<JobsProvider store={store}>{ui}</JobsProvider>);
}
beforeEach(() => history.replaceState(null, '', '/?t=tok'));

const TITLE = 'anilist:990001';

function answer(seasons: NasSeason[], over: Partial<NasShowAnswer> = {}): NasShowAnswer {
  return {
    title: {
      titleId: TITLE,
      name: 'Starfall Wanderer',
      poster: null,
      kind: 'series',
    },
    seasons,
    reachable: true,
    stale: false,
    encodedKnown: true,
    ...over,
  };
}

const library: LibraryAnswer = {
  roots: [],
  savedRoots: [],
  runRoots: [],
  unreadableRoots: [],
  scanning: false,
  nas: { paired: true, scanning: false, reachable: true },
  discs: [2, 3].map((n) => ({
    key: KEY(n),
    label: `STARFALL_D${n}`,
    relPath: `starfall/D${n}`,
    root: 'NAS',
    source: 'nas' as const,
    playlistCount: 3,
    recordPlaylists: [],
    otherPaths: [],
  })),
};

function fakeApi(show: NasShowAnswer | Error): AppApi {
  return {
    library: vi.fn(async () => library),
    rescan: vi.fn(),
    setRoots: vi.fn(),
    playlists: vi.fn(),
    playlist: vi.fn(),
    createSession: vi.fn(),
    remuxPreview: vi.fn(),
    episodeInfo: vi.fn(),
    saveEpisodeInfo: vi.fn(),
    profiles: vi.fn(async () => []),
    createProfile: vi.fn(),
    updateProfile: vi.fn(),
    deleteProfile: vi.fn(),
    remoteDisc: vi.fn(),
    ...UNUSED_JOB_API,
    ...UNUSED_ANILIST_API,
    ...UNUSED_LABEL_API,
    ...UNUSED_NAS_API,
    nas: vi.fn(async () => ({
      paired: true as const,
      host: 'nas.example',
      personName: 'Owner',
      reachable: true,
      encodes: 'ready' as const,
    })),
    nasShow: vi.fn(async () => {
      if (show instanceof Error) throw show;
      return show;
    }),
  } as AppApi;
}

const queueButton = (): HTMLButtonElement => screen.getByRole('button', { name: /^Queue \d+ episodes? to the NAS$/ });

describe('SeasonPage', () => {
  it('lists the season disc by disc with Encoded and To encode, and blocks Queue until disc 3 is checked', async () => {
    render(<SeasonPage api={fakeApi(answer([season()]))} titleId={TITLE} seasonId="anilist:990001#season" />);
    expect(await screen.findByRole('heading', { name: 'Season 2' })).toBeTruthy();
    const disc2 = screen.getByRole('region', { name: 'Disc 2' });
    expect(within(disc2).getByText('Checked')).toBeTruthy();
    expect(within(disc2).getAllByText('To encode')).toHaveLength(3);
    expect(within(disc2).getAllByText('Encoded')).toHaveLength(1);
    const disc3 = screen.getByRole('region', { name: 'Disc 3' });
    const check = within(disc3).getByRole('link', { name: 'Check episodes' });
    expect(new URL(check.getAttribute('href')!, 'http://x').pathname).toBe(`/disc/${KEY(3)}/00001`);
    expect(new URL(check.getAttribute('href')!, 'http://x').searchParams.get('season')).toBe('anilist:990001#season');
    expect(queueButton().disabled).toBe(true);
    expect(queueButton().textContent).toBe('Queue 7 episodes to the NAS');
    expect(screen.getByText('Check disc 3 first')).toBeTruthy();
    expect(queueButton().getAttribute('aria-describedby')).toBe(screen.getByText('Check disc 3 first').id);
  });

  it('warns about a checked disc that misses episodes to encode, offers Check episodes again and blocks Queue', async () => {
    const short = season({}, { checkedPlaylists: [played('00001', '1-2,3-', groups([9, 12]), 8)] });
    render(<SeasonPage api={fakeApi(answer([short]))} titleId={TITLE} seasonId="anilist:990001#season" />);
    await screen.findByRole('heading', { name: 'Season 2' });
    const disc3 = screen.getByRole('region', { name: 'Disc 3' });
    expect(within(disc3).getByText("Disc 3's checked episodes don't include 10 and 11: check it again.")).toBeTruthy();
    expect(within(disc3).getByRole('link', { name: 'Check episodes' })).toBeTruthy();
    expect(within(disc3).queryByText('Checked')).toBeNull();
    expect(queueButton().disabled).toBe(true);
  });

  it('marks what a NAS job in the queue already encodes as Queued and leaves it out', async () => {
    const job = makeJob({ disc: { key: KEY(3), label: 'D3', dir: '/x' }, playlist: '00001', episodeSpec: '1-2,3-4,5-6,7-', state: 'queued' });
    const nasJob: Job = { ...job, settings: { ...DEFAULT_TEST_SETTINGS, destination: 'nas' } };
    render(<SeasonPage api={fakeApi(answer([season({}, checked3)]))} titleId={TITLE} seasonId="anilist:990001#season" />, [nasJob]);
    await screen.findByRole('heading', { name: 'Season 2' });
    expect(within(screen.getByRole('region', { name: 'Disc 3' })).getAllByText('Queued')).toHaveLength(4);
    expect(queueButton().textContent).toBe('Queue 3 episodes to the NAS');
  });

  it('claims no count while a disc of a season with no episode list is unchecked, and lists checked groups', async () => {
    const own = { source: 'own', ownId: '5f0c2a1e-0000-4000-8000-000000000001', season: 1 } as const;
    const s: NasSeason = {
      id: `own:${own.ownId}#s1`,
      label: 'Season 1',
      number: 1,
      title: own,
      discs: [disc(1, { checked: true, checkedPlaylists: [played('00003', '1-4,5-', groups([1, 2], [1], own), 8)] }), disc(2)],
    };
    render(<SeasonPage api={fakeApi(answer([s]))} titleId={TITLE} seasonId={s.id} />);
    await screen.findByRole('heading', { name: 'Season 1' });
    const button = screen.getByRole('button', { name: 'Queue to the NAS' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.queryByText(/\d+ to encode/)).toBeNull();
    const disc1 = screen.getByRole('region', { name: 'Disc 1' });
    expect(within(disc1).getByText('Encoded')).toBeTruthy();
    expect(within(disc1).getByText('To encode')).toBeTruthy();
  });

  it('enables Queue once every disc is checked, and opens the batch queue', async () => {
    render(<SeasonPage api={fakeApi(answer([season({}, checked3)]))} titleId={TITLE} seasonId="anilist:990001#season" />);
    await screen.findByRole('heading', { name: 'Season 2' });
    expect(queueButton().disabled).toBe(false);
    fireEvent.click(queueButton());
    expect(location.pathname).toBe(`/shows/${encodeURIComponent(TITLE)}/${encodeURIComponent('anilist:990001#season')}/queue`);
    expect(new URLSearchParams(location.search).get('t')).toBe('tok');
  });

  it('keeps Queue disabled with the reason while the NAS is not answering', async () => {
    render(<SeasonPage api={fakeApi(answer([season()], { reachable: false, stale: true }))} titleId={TITLE} seasonId="anilist:990001#season" />);
    await screen.findByRole('heading', { name: 'Season 2' });
    expect(queueButton().disabled).toBe(true);
    expect(screen.getByText("The NAS isn't answering: this is its last listing")).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Check episodes' })).toBeNull();
  });

  it('keeps Queue disabled while the NAS has not said which episodes it holds', async () => {
    render(<SeasonPage api={fakeApi(answer([season({}, checked3)], { stale: true, encodedKnown: false }))} titleId={TITLE} seasonId="anilist:990001#season" />);
    await screen.findByRole('heading', { name: 'Season 2' });
    expect(queueButton().disabled).toBe(true);
    expect(screen.getByText("Can't read which episodes the NAS already has. Try again in a moment")).toBeTruthy();
    expect(screen.getByText(/didn't say which episodes its Encodes library holds/)).toBeTruthy();
  });

  it('keeps Queue disabled until the queue is read, and says when it cannot be', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<SeasonPage api={fakeApi(answer([season({}, checked3)]))} titleId={TITLE} seasonId="anilist:990001#season" />, null);
      await screen.findByRole('heading', { name: 'Season 2' });
      expect(queueButton().disabled).toBe(true);
      expect(screen.getByText('Reading the queue…')).toBeTruthy();
      await act(async () => {
        vi.advanceTimersByTime(QUEUE_WAIT_MS);
      });
      expect(screen.getByText("Can't read the queue")).toBeTruthy();
      expect(queueButton().disabled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the NAS isn't answering, not that the show is gone, when nothing of it is kept", async () => {
    render(<SeasonPage api={fakeApi(new ApiError(503, 'nas-unreachable', 'down'))} titleId={TITLE} seasonId="anilist:990001#season" />);
    expect((await screen.findByRole('alert')).textContent).toBe("The NAS isn't answering, and this app has no earlier listing of it. Try again in a moment.");
  });
});

describe('SeasonQueue', () => {
  it('opens the batch dialog with both jobs', async () => {
    render(<SeasonQueue api={fakeApi(answer([season({}, checked3)]))} titleId={TITLE} seasonId="anilist:990001#season" />);
    const list = await screen.findByRole('list', { name: 'Encodes to queue' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([expect.stringContaining('STARFALL_D2'), expect.stringContaining('STARFALL_D3')]);
    expect(items[0]!.textContent).toContain('Episodes 2, 3 and 4');
    expect(items[1]!.textContent).toContain('Episodes 1, 2, 3 and 4');
  });

  it('leaves out of the batch what a NAS job in the queue already encodes', async () => {
    const job = makeJob({ disc: { key: KEY(3), label: 'D3', dir: '/x' }, playlist: '00001', episodeSpec: '1-2,3-4,5-6,7-', only: [1, 2], state: 'running' });
    render(<SeasonQueue api={fakeApi(answer([season({}, checked3)]))} titleId={TITLE} seasonId="anilist:990001#season" />, [
      { ...job, settings: { ...DEFAULT_TEST_SETTINGS, destination: 'nas' } },
    ]);
    const items = within(await screen.findByRole('list', { name: 'Encodes to queue' })).getAllByRole('listitem');
    expect(items[1]!.textContent).toContain('Episodes 3 and 4');
  });

  it('refuses to queue a season that is not ready, saying why', async () => {
    render(<SeasonQueue api={fakeApi(answer([season()]))} titleId={TITLE} seasonId="anilist:990001#season" />);
    expect(await screen.findByText('Check disc 3 first')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Encodes to queue' })).toBeNull();
  });

  it("says the queue can't be read when it never arrives, instead of waiting for ever", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<SeasonQueue api={fakeApi(answer([season({}, checked3)]))} titleId={TITLE} seasonId="anilist:990001#season" />, null);
      await act(async () => {
        vi.advanceTimersByTime(QUEUE_WAIT_MS);
      });
      expect((await screen.findByRole('alert')).textContent).toBe("Can't read the queue");
      expect(screen.queryByRole('list', { name: 'Encodes to queue' })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the queue stream's problem at once", async () => {
    render(<SeasonQueue api={fakeApi(answer([season({}, checked3)]))} titleId={TITLE} seasonId="anilist:990001#season" />, null, 'The app stopped answering.');
    expect((await screen.findByRole('alert')).textContent).toBe("Can't read the queue: The app stopped answering.");
  });
});

describe('ShowPage', () => {
  it('lists the seasons and films, each leading to its page', async () => {
    const film: NasSeason = {
      id: 'anilist:990002#discs',
      label: 'Starfall Wanderer: The Film',
      number: null,
      title: { source: 'anilist', anilistId: 990002 },
      discs: [],
    };
    render(<ShowPage api={fakeApi(answer([season(), film]))} titleId={TITLE} />);
    expect(await screen.findByRole('heading', { name: 'Starfall Wanderer' })).toBeTruthy();
    const s2 = screen.getByRole('link', { name: /Season 2/ });
    expect(s2.textContent).toContain('5 of 12 encoded');
    expect(new URL(s2.getAttribute('href')!, 'http://x').pathname).toBe(`/shows/${encodeURIComponent(TITLE)}/${encodeURIComponent('anilist:990001#season')}`);
    expect(screen.getByRole('link', { name: /The Film/ })).toBeTruthy();
  });
});
