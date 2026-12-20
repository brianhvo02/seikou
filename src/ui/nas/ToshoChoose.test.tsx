// @vitest-environment jsdom
// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FansubChosenRun, ToshoReleaseFiles, ToshoSearchResult } from '@seikou/nas/nas-api';
import { NasHttpError } from './nas-client';
import { ToshoChoose, type ToshoChooseNas } from './ToshoChoose';

const SEASON = 'anilist:900001#season';
const results: ToshoSearchResult[] = [{ id: 7001, title: '[grp] Lantern Road (BD 1080p)', date: 1_700_000_000, seadex: 'best' }];
const tracks = [{ track: 0, language: 'eng', name: 'Full' }, { track: 1, language: 'spa', name: 'Español' }];
const files: ToshoReleaseFiles['files'] = [
  { id: 7101, name: '[grp] Lantern Road - 01.mkv', episode: 1, tracks },
  { id: 7102, name: '[grp] Lantern Road - 02.mkv', episode: 2, tracks },
  { id: 7103, name: '[grp] Lantern Road - NCED.mkv', episode: null, tracks },
];
const episodes = [{ number: 1, name: 'Setting Out' }, { number: 2, name: null }, { number: 3, name: null }];
const item = (fileId: number, episode: number, state: FansubChosenRun['items'][number]['state']) => ({ fileId, seasonId: SEASON, episode, state });

function view(over: Partial<ToshoChooseNas> = {}, season: Parameters<typeof ToshoChoose>[0]['season'] = { id: SEASON, episodes, before: 0 }) {
  const nas: ToshoChooseNas = {
    searchTosho: vi.fn(async () => results),
    toshoFiles: vi.fn(async () => ({ release: results[0]!, files, matchedFileId: null, timings: true as const })),
    chooseRelease: vi.fn<ToshoChooseNas['chooseRelease']>(async (_t, body) => ({ id: 'r', state: 'running' as const, items: body.items.map((i) => item(i.fileId, i.episode, 'waiting')) })),
    chosenRun: vi.fn(async () => null),
    fansubLanguages: vi.fn(async () => []),
    ...over,
  };
  const onChanged = vi.fn();
  render(<ToshoChoose nas={nas} titleId="anilist:900001" query="Lantern Road" season={season} movieSeasonId="anilist:900001#discs" onChanged={onChanged} />);
  return { nas, onChanged };
}
const tick = (ms = 0): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function toRelease(): Promise<void> {
  await tick();
  fireEvent.click(screen.getByTestId('tosho-choose-release-7001'));
  await tick();
}
const episodeOf = (fileId: number): HTMLSelectElement => screen.getByTestId(`tosho-choose-episode-${fileId}`) as HTMLSelectElement;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ToshoChoose', () => {
  it("searches from the title's name and lists a release's files with the episode each name gives", async () => {
    const { nas } = view();
    await tick();
    expect(nas.searchTosho).toHaveBeenCalledWith('Lantern Road', 'anilist:900001');
    expect(screen.getByTestId('tosho-choose-release-7001').textContent).toContain('SeaDex best');
    await toRelease();
    expect([episodeOf(7101).value, episodeOf(7102).value, episodeOf(7103).value]).toEqual(['1', '2', '']);
    expect(episodeOf(7101).options[1]!.textContent).toBe('Episode 1 · Setting Out');
    const ticks = screen.getAllByTestId('tosho-choose-track') as HTMLInputElement[];
    // a skipped file shows no tracks
    expect(ticks.map((t) => t.checked)).toEqual([true, false, true, false]);
  });

  it('sends each file where the owner put it, with the ticked tracks and the timing chosen', async () => {
    const { nas } = view();
    await toRelease();
    // the batch's numbers are off by one: the first file is episode 2, the second 3
    fireEvent.change(episodeOf(7101), { target: { value: '2' } });
    expect((screen.getByTestId('tosho-choose-get') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('tosho-choose-problem').textContent).toContain('episode 2');
    fireEvent.change(episodeOf(7102), { target: { value: '3' } });
    fireEvent.click(screen.getAllByTestId('tosho-choose-track')[3]!);
    fireEvent.click(screen.getByTestId('tosho-choose-own'));
    fireEvent.change(screen.getByTestId('tosho-choose-offset'), { target: { value: '0.5' } });
    fireEvent.click(screen.getByTestId('tosho-choose-get'));
    await tick();
    expect(nas.chooseRelease).toHaveBeenCalledWith('anilist:900001', {
      releaseId: 7001, timing: { kind: 'own', offsetMs: 500 },
      items: [{ fileId: 7101, tracks: [0], seasonId: SEASON, episode: 2 }, { fileId: 7102, tracks: [0, 1], seasonId: SEASON, episode: 3 }],
    });
  });

  it('lines up unless told otherwise, follows the run file by file, and tells the screen when tracks land', async () => {
    const runs: FansubChosenRun[] = [
      { id: 'r', state: 'running', items: [item(7101, 1, 'attached'), item(7102, 2, 'working')] },
      { id: 'r', state: 'done', items: [item(7101, 1, 'attached'), { ...item(7102, 2, 'failed'), reason: 'no-tracks' }] },
    ];
    const chosenRun = vi.fn<ToshoChooseNas['chosenRun']>().mockResolvedValueOnce(runs[0]!).mockResolvedValue(runs[1]!);
    const { nas, onChanged } = view({ chosenRun });
    await toRelease();
    fireEvent.click(screen.getByTestId('tosho-choose-get'));
    await tick();
    expect((nas.chooseRelease as ReturnType<typeof vi.fn>).mock.calls[0]![1].timing).toEqual({ kind: 'line-up' });
    expect(screen.getByTestId('tosho-choose-state-7101').textContent).toBe('Waiting');
    await tick(1500);
    expect([screen.getByTestId('tosho-choose-state-7101').textContent, screen.getByTestId('tosho-choose-state-7102').textContent]).toEqual(['Added', 'Getting…']);
    expect(onChanged).toHaveBeenCalledTimes(1);
    await tick(1500);
    expect(screen.getByTestId('tosho-choose-state-7102').textContent).toBe("Anime Tosho didn't have these tracks.");
    expect(screen.getByTestId('tosho-choose-status').textContent).toBe('1 of 2 files added.');
    await tick(5000);
    expect(chosenRun).toHaveBeenCalledTimes(2);
  });

  it("says why the NAS wouldn't start, and keeps the rows", async () => {
    view({ chooseRelease: vi.fn(async () => { throw new NasHttpError(409, 'chosen-refused'); }) });
    await toRelease();
    fireEvent.click(screen.getByTestId('tosho-choose-get'));
    await tick();
    expect(screen.getByTestId('tosho-choose-problem').textContent).toBe('Another release is still on its way for this title; try again when it is done.');
    expect(episodeOf(7101).value).toBe('1');
  });

  it('stops following a run the NAS no longer has, and says what was not added', async () => {
    const chosenRun = vi.fn<ToshoChooseNas['chosenRun']>().mockResolvedValue(null);
    view({ chosenRun });
    await toRelease();
    fireEvent.click(screen.getByTestId('tosho-choose-get'));
    await tick();
    await tick(1500);
    expect(screen.getByTestId('tosho-choose-status').textContent).toBe('0 of 2 files added.');
    expect(screen.getByTestId('tosho-choose-state-7101').textContent).toBe("Couldn't get this file's subtitles.");
    await tick(5000);
    expect(chosenRun).toHaveBeenCalledTimes(1);
  });

  it("offers a film's files the film or nothing", async () => {
    const { nas } = view({}, null);
    await toRelease();
    expect([...episodeOf(7101).options].map((o) => o.textContent)).toEqual(['Skip', 'The film']);
    expect([episodeOf(7101).value, episodeOf(7102).value]).toEqual(['1', '']);
    fireEvent.click(screen.getByTestId('tosho-choose-get'));
    await tick();
    expect((nas.chooseRelease as ReturnType<typeof vi.fn>).mock.calls[0]![1].items).toEqual([{ fileId: 7101, tracks: [0], seasonId: 'anilist:900001#discs', episode: 1 }]);
  });
});
