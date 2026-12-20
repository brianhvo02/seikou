// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ToshoReleaseFiles, ToshoSearchResult } from '@seikou/nas/nas-api';
import { ToshoSearchView, type ToshoSearch } from './ToshoSearch';

const results: ToshoSearchResult[] = [{ id: 7001, title: '[grp] Lantern Road (BD 1080p)', date: 1_700_000_000, seadex: 'best' }];
const files: ToshoReleaseFiles['files'] = [
  { id: 7101, name: 'ep1.mkv', episode: 1, tracks: [{ track: 0, language: 'eng', name: 'Full' }, { track: 1, language: 'eng', name: 'Signs' }] },
];

function view(over: Partial<ToshoSearch>) {
  const search: ToshoSearch = {
    query: 'Lantern Road',
    search: vi.fn(async () => results),
    release: vi.fn(async () => ({ release: results[0]!, files, matchedFileId: 7101 })),
    pick: vi.fn(async () => true),
    pickStage: vi.fn(async () => 'none' as const),
    otherEpisodes: vi.fn(async () => 0),
    startBatch: vi.fn(async () => undefined),
    active: null,
    ...over,
  };
  render(
    <ul>
      <ToshoSearchView search={search} onExit={() => {}} />
    </ul>,
  );
  return search;
}

/** Lets the fakes' promises settle and moves the clock on by `ms`. */
const tick = (ms = 0): Promise<void> => act(async () => {
  await vi.advanceTimersByTimeAsync(ms);
});

/** Opens the release; its matched file's tracks show. */
async function toTracks(): Promise<void> {
  await tick();
  fireEvent.click(screen.getByTestId('tosho-release-7001'));
  await tick();
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ToshoSearchView: a pick\'s progress', () => {
  it('steps the bar from Downloading to Lining up as the NAS answers, asking every second', async () => {
    let finish!: (placed: boolean) => void;
    const pickStage = vi.fn<ToshoSearch['pickStage']>().mockResolvedValueOnce('downloading').mockResolvedValue('lining-up');
    const search = view({ pick: vi.fn(() => new Promise<boolean>((r) => (finish = r))), pickStage });
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    const bar = screen.getByRole('progressbar', { name: 'Subtitle pick' }) as HTMLProgressElement;
    expect(bar.max).toBe(2);
    expect(bar.value).toBe(1);
    expect(bar.getAttribute('aria-valuetext')).toBe('Downloading');
    expect(pickStage).toHaveBeenCalledWith(7101, 0);
    await tick(1000);
    expect(bar.value).toBe(2);
    expect(bar.getAttribute('aria-valuetext')).toBe('Lining up');
    expect(screen.getByTestId('tosho-status').textContent).toContain('Lining up');
    finish(true);
    await tick();
    expect(screen.queryByRole('progressbar')).toBeNull();
    const asked = pickStage.mock.calls.length;
    await tick(5000);
    expect(pickStage).toHaveBeenCalledTimes(asked);
    expect(search.pick).toHaveBeenCalledTimes(1);
  });
});

describe('ToshoSearchView: the other episodes', () => {
  it('offers the season once the pick is placed, and starts the batch once', async () => {
    const otherEpisodes = vi.fn(async () => 11);
    const search = view({ otherEpisodes });
    await toTracks();
    expect(screen.queryByTestId('tosho-batch')).toBeNull();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    expect(otherEpisodes).toHaveBeenCalledWith(7001, 'Full');
    const button = screen.getByRole('menuitem', { name: 'Also get the other 11 episodes' });
    fireEvent.click(button);
    fireEvent.click(button);
    await tick();
    expect(search.startBatch).toHaveBeenCalledTimes(1);
    expect(search.startBatch).toHaveBeenCalledWith(7001, 'Full');
    expect(screen.queryByRole('menuitem', { name: /Also get/ })).toBeNull();
    expect(screen.getByTestId('tosho-batch-started').textContent).toBe('Getting the other 11 episodes');
  });

  it('offers nothing when the NAS counts no other episodes', async () => {
    view({ otherEpisodes: vi.fn(async () => 0) });
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    expect(screen.queryByTestId('tosho-batch')).toBeNull();
  });

  it('offers nothing where the player gives no season batch (an encoded episode)', async () => {
    // the player's search without the two calls; the view reads them when it needs them
    const search: Partial<ToshoSearch> = view({});
    delete search.otherEpisodes;
    delete search.startBatch;
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    expect(screen.queryByTestId('tosho-batch')).toBeNull();
  });

  it('offers the season for the pick already in use when the tracks open', async () => {
    const otherEpisodes = vi.fn(async () => 3);
    view({ otherEpisodes, active: { fileId: 7101, track: 1 } });
    await toTracks();
    expect(otherEpisodes).toHaveBeenCalledWith(7001, 'Signs');
    expect(screen.getByTestId('tosho-batch').textContent).toBe('Also get the other 3 episodes');
  });

  it("says so when the batch can't start", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    view({ otherEpisodes: vi.fn(async () => 2), startBatch: vi.fn(async () => { throw new Error('offline'); }) });
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    fireEvent.click(screen.getByTestId('tosho-batch'));
    await tick();
    expect(screen.getByTestId('tosho-batch-started').textContent).toBe("Couldn't get the other episodes.");
    warn.mockRestore();
  });
});

describe('ToshoSearchView on a title of several episodes', () => {
  it("says the other episodes load with the pick, and hands the pick the release's files", async () => {
    const search = view({ episodes: 6 });
    await toTracks();
    // the NAS matched a file to the title's first episode: any track will do
    expect(screen.getByText('Pick a track: every one of the 6 episodes on this title gets its own file')).toBeTruthy();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    expect(search.pick).toHaveBeenCalledWith(7001, 7101, files[0]!.tracks[0], files, 7101);
  });

  it('asks for the episode on screen where the NAS matched no file', async () => {
    const search = view({ episodes: 6 });
    vi.mocked(search.release).mockResolvedValueOnce({ release: results[0]!, files, matchedFileId: null });
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-file-7101'));
    expect(screen.getByText('Pick the track of the episode on screen: the other 5 on this title load with it')).toBeTruthy();
  });

  it('says only that it lines up where the title is one episode', async () => {
    view({});
    await toTracks();
    expect(screen.getByText('Lined up on this disc as it loads')).toBeTruthy();
  });
});

describe("ToshoSearchView: how a pick is timed", () => {
  const timed = { release: vi.fn(async () => ({ release: results[0]!, files, matchedFileId: 7101, timings: true as const })) };

  it('asks before anything is lined up, and lines up when told to', async () => {
    const search = view(timed);
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    expect(search.pick).not.toHaveBeenCalled();
    expect(screen.getByTestId('tosho-timing').textContent).toContain('How should it be timed?');
    fireEvent.click(screen.getByTestId('tosho-timing-line-up'));
    await tick();
    expect(search.pick).toHaveBeenCalledWith(7001, 7101, files[0]!.tracks[0], files, 7101, { kind: 'line-up' });
    expect(screen.queryByTestId('tosho-timing')).toBeNull();
  });

  it("places it on the release's own timing, moved by what was typed, with a one-step bar", async () => {
    let finish!: (placed: boolean) => void;
    const search = view({ ...timed, pick: vi.fn(() => new Promise<boolean>((r) => (finish = r))) });
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-1'));
    fireEvent.change(screen.getByTestId('tosho-timing-offset'), { target: { value: '-1.5' } });
    fireEvent.click(screen.getByTestId('tosho-timing-own'));
    await tick();
    expect(search.pick).toHaveBeenCalledWith(7001, 7101, files[0]!.tracks[1], files, 7101, { kind: 'own', offsetMs: -1500 });
    expect(screen.getByTestId('tosho-status').textContent).toBe('Downloading');
    finish(true);
    await tick();
  });

  it('takes an empty or unreadable move as none, and holds it to ten minutes', async () => {
    const search = view(timed);
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    fireEvent.change(screen.getByTestId('tosho-timing-offset'), { target: { value: '' } });
    fireEvent.click(screen.getByTestId('tosho-timing-own'));
    await tick();
    expect(search.pick).toHaveBeenLastCalledWith(7001, 7101, files[0]!.tracks[0], files, 7101, { kind: 'own', offsetMs: 0 });
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    fireEvent.change(screen.getByTestId('tosho-timing-offset'), { target: { value: '9999' } });
    fireEvent.click(screen.getByTestId('tosho-timing-own'));
    await tick();
    expect(search.pick).toHaveBeenLastCalledWith(7001, 7101, files[0]!.tracks[0], files, 7101, { kind: 'own', offsetMs: 600_000 });
  });

  it("gets the season's other episodes timed as the pick was", async () => {
    const search = view({ ...timed, otherEpisodes: vi.fn(async () => 3) });
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    fireEvent.change(screen.getByTestId('tosho-timing-offset'), { target: { value: '0.25' } });
    fireEvent.click(screen.getByTestId('tosho-timing-own'));
    await tick();
    fireEvent.click(screen.getByTestId('tosho-batch'));
    await tick();
    expect(search.startBatch).toHaveBeenCalledWith(7001, 'Full', { kind: 'own', offsetMs: 250 });
  });

  it('asks nothing of a NAS that takes no timing: the pick is lined up as it always was', async () => {
    const search = view({});
    await toTracks();
    fireEvent.click(screen.getByTestId('tosho-track-7101-0'));
    await tick();
    expect(screen.queryByTestId('tosho-timing')).toBeNull();
    expect(search.pick).toHaveBeenCalledWith(7001, 7101, files[0]!.tracks[0], files, 7101);
  });
});
