// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import type { TitleDetail } from '@seikou/nas/nas-api';
import { NAS_LOST_MESSAGE } from '@seikou/engine/disc/http-transport';
import { NAS_MESSAGES } from '../../../src/ui/nas/nas-client';
import { AppModel, type PlayTarget, type Screen, type ScreenFactories } from '../app-model';
import { fakeHost } from '../fake-host';
import { continueItem, discRef, discSlot, episodeRef, seasonDetail, titleDetail } from '../fixtures/titles';
import { NOT_PLAYABLE_TEXT } from '../playable';
import type { ViewState } from '../view-state';
import { ContinueScreen } from './continue';

const SEASON = 'anilist:1#two';
const detail = titleDetail({
  seasons: [seasonDetail(SEASON, 2, { discs: [discSlot(1, 'disc-1')], episodes: [episodeRef(5, 'disc-1', '00001', { startS: 60, endS: 120 })] })],
});
const item = continueItem({ titleId: 'anilist:1', seasonId: SEASON, seasonNumber: 2, episode: 5, discId: 'disc-1', playlistId: '00001', discKey: 'f.lantern' });
const under: ViewState = { screen: 'pair', busy: false, error: 'library' };
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function setUp(over: Partial<typeof item> = {}, title: () => Promise<TitleDetail> = async () => detail) {
  const fh = fakeHost();
  const targets: PlayTarget[] = [];
  const stub = (error: string): Screen => ({ state: () => ({ screen: 'pair', busy: false, error }), act: () => {} });
  const asked: string[] = [];
  const make = {
    pair: (_: unknown, error?: string) => stub(error ?? 'pair'),
    preflight: (_: unknown, target: PlayTarget, below: () => ViewState) => {
      targets.push(target);
      expect(below()).toBe(under);
      return stub('sheet');
    },
  } as unknown as ScreenFactories;
  const app = new AppModel(fh.host, {} as never, make);
  app.replaceAll({ state: () => under, act: () => {} });
  const cache = { title: (id: string) => (asked.push(id), title()) };
  app.push(new ContinueScreen(fh.host, cache, app, make, { ...item, ...over }, () => under));
  await turn();
  return { app, fh, targets, asked, last: () => fh.shown.at(-1) };
}

describe('ContinueScreen', () => {
  it('opens the sheet for the card’s place, with the part of the playlist its episode is', async () => {
    const t = await setUp();
    expect(t.last()).toMatchObject({ error: 'sheet' });
    expect(t.targets).toHaveLength(1);
    expect(t.targets[0]).toMatchObject({ discId: 'disc-1', playlistId: '00001', resume: true, title: { id: 'anilist:1' } });
    t.app.pop();
    await turn();
    expect(t.last()).toBe(under);
  });

  it('asks for no title for a disc that has none', async () => {
    const t = await setUp({ titleId: null, titleName: null });
    expect(t.asked).toEqual([]);
    expect(t.targets).toHaveLength(1);
  });

  it('shows the library as it is until the title is in, and nothing after Back', async () => {
    let come = (_: TitleDetail): void => {};
    const t = await setUp({}, () => new Promise((resolve) => (come = resolve)));
    expect(t.last()).toBe(under);
    t.app.act({ do: 'back' });
    come(detail);
    await turn();
    expect(t.targets).toEqual([]);
  });

  it('goes back saying why the title did not come', async () => {
    const t = await setUp({}, () => Promise.reject(new Error(NAS_MESSAGES.unreachable)));
    expect(t.last()).toEqual({ ...under, error: NAS_LOST_MESSAGE });
  });

  it('gives way to pairing when the NAS has forgotten the device', async () => {
    const t = await setUp({}, () => Promise.reject(new Error(NAS_MESSAGES.unpaired)));
    expect(t.last()).toMatchObject({ error: NAS_MESSAGES.unpaired });
    t.app.pop();
    await turn();
    expect(t.last()).toMatchObject({ error: NAS_MESSAGES.unpaired });
  });

  it('goes back when the television cannot play the disc', async () => {
    const dvd = titleDetail({ seasons: [seasonDetail(SEASON, 2, { discs: [discSlot(1, 'disc-1', { copies: [discRef('disc-1', { format: 'dvd' })] })] })] });
    const t = await setUp({}, async () => dvd);
    expect(t.last()).toEqual({ ...under, error: NOT_PLAYABLE_TEXT });
    expect(t.targets).toEqual([]);
  });
});
