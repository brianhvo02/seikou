// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dvdPlaylists, type Dvd } from '@seikou/dvd/model';
import { openDvd } from '@seikou/dvd/open-dvd';
import { parsePci, type Pci } from '@seikou/dvd/ps/nav';
import { PsReader } from '@seikou/dvd/ps/ps-reader';
import type { Rect } from '@seikou/pg';
import type { DiscModel } from '../disc/open-disc';
import { BdVk } from '../graphics/graphics-controller';
import { PSR, RegisterFile } from '../hdmv/registers';
import { DvdNavigator, type DvdNavigatorEvent } from './dvd-navigator';
import type { PlayAt } from './navigator';
import { Timeline } from './timeline';

const root = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd');
const file = (path: string): Uint8Array => new Uint8Array(readFileSync(resolve(root, path)));

/** The first PCI of the VMG menu's VOB: the menu's two buttons. */
async function menuPci(): Promise<Pci> {
  const vob = file('VIDEO_TS/VIDEO_TS.VOB');
  const reader = new PsReader(async (_p, offset, length) => vob.slice(offset, offset + length), [{ path: 'v', size: vob.length }]);
  for await (const u of reader.units(0, vob.length / 2048 - 1)) {
    if (u.kind === 'nav' && u.substream === 0) return parsePci(u.data);
  }
  throw new Error('no NAV pack in the menu VOB');
}

interface Highlighted {
  readonly rect: Rect | null;
  readonly colors: readonly number[];
  readonly contrast: readonly number[];
}

/**
 * A fake player on the fixture: it records the playlists the navigator opens and tells the navigator of the start at
 * once, as the player does; the test drives presentation (item ends, playlist ends, NAV packs) by hand.
 */
async function setup(options: { dvd?: (dvd: Dvd) => Dvd } = {}) {
  const opened = await openDvd(async (p) => file(p));
  const dvd = options.dvd ? options.dvd(opened) : opened;
  const { playlists, summaries } = dvdPlaylists(dvd);
  const disc = { format: 'dvd', dvd, playlists, summaries, clips: new Map(), movieObjects: null, sounds: null, warnings: [], usesBdj: false } as unknown as DiscModel;
  const regs = new RegisterFile();
  const events: DvdNavigatorEvent[] = [];
  const plays: Array<{ id: string; at: PlayAt }> = [];
  const highlights: Highlighted[] = [];
  const holds: boolean[] = [];
  let now = 0;
  let stopped = 0;
  let nav: DvdNavigator;
  const create = (): DvdNavigator =>
    new DvdNavigator({
      disc,
      regs,
      port: {
        playPlaylist: (id, at) => {
          plays.push({ id, at });
          if (!playlists.has(id)) return Promise.resolve(false);
          nav.playlistStarted(id, at.item ?? 0);
          return Promise.resolve(true);
        },
        seekPlayItem: () => undefined,
        seekMark: () => undefined,
        stopPlaylist: () => {
          stopped++;
        },
        hold: (on) => holds.push(on),
        currentClipTime45: () => 0,
      },
      emit: (e) => events.push(e),
      nowMs: () => now,
      spu: () => ({ highlight: (rect, colors = [], contrast = []) => highlights.push({ rect, colors: [...colors], contrast: [...contrast] }) }),
    });
  nav = create();
  return {
    dvd,
    playlists,
    regs,
    events,
    plays,
    highlights,
    holds,
    get nav() {
      return nav;
    },
    renew() {
      nav = create();
      return nav;
    },
    advance(ms: number) {
      now += ms;
    },
    get stopped() {
      return stopped;
    },
  };
}

/** Starts the disc and shows its menu: the menu's NAV pack arrives and the clock reaches it. */
async function atMenu(t: Awaited<ReturnType<typeof setup>>, pci?: Pci): Promise<void> {
  t.nav.start();
  t.nav.pushNav(pci ?? (await menuPci()), 0);
  t.nav.tick(0);
}

describe('DvdNavigator on the synthetic DVD', () => {
  it('opening shows the VMG menu with button 1 highlighted', async () => {
    const t = await setup();
    t.nav.start();
    // the first-play PGC jumps to the VMG menu's PGC 1, which plays its one still cell
    expect(t.plays.map((p) => p.id)).toEqual(['Men-1']);
    expect(t.regs.psrRead(PSR.PG_STREAM)).toBe(0x80000001); // the menu's subpicture stream, shown
    t.nav.pushNav(await menuPci(), 0);
    t.nav.tick(0);
    expect(t.events).toContainEqual({ type: 'menu', active: true });
    expect(t.highlights.at(-1)).toEqual({ rect: { x: 160, y: 140, w: 400, h: 70 }, colors: [0, 1, 0, 0], contrast: [0, 15, 0, 0] });
    // the cell's still is held until the user acts
    t.nav.playItemEnded(0);
    expect(t.holds.at(-1)).toBe(true);
    t.advance(60_000);
    t.nav.tick(0);
    expect(t.holds.at(-1)).toBe(true);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
  });

  it('Down then OK plays title 2', async () => {
    const t = await setup();
    await atMenu(t);
    t.nav.playItemEnded(0);
    expect(t.nav.userInput(BdVk.DOWN)).toBeGreaterThan(0);
    expect(t.highlights.at(-1)?.rect).toEqual({ x: 160, y: 260, w: 400, h: 70 });
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)).toEqual({ id: 'T02', at: { item: 0 } });
    expect(t.holds.at(-1)).toBe(false); // the menu's still is let go
    expect(t.highlights.at(-1)?.rect).toBeNull();
    expect(t.events.at(-1)).toEqual({ type: 'menu', active: false });
  });

  it('a click on button 1 in the 1920x1080 menu space plays title 1', async () => {
    const t = await setup();
    await atMenu(t);
    // button 1 spans x 160-559, y 140-209 of the 720x480 picture shown 16:9 over 1920x1080
    expect(t.nav.hitTest(1000, 400)).toBe(1);
    expect(t.nav.hitTest(1000, 50)).toBeNull();
    expect(t.nav.mouseSelect(1000, 400)).toBe(1);
    t.nav.userInput(BdVk.MOUSE_ACTIVATE);
    expect(t.plays.at(-1)?.id).toBe('T01');
  });

  it("at title 2's end the post command returns to the menu", async () => {
    const t = await setup();
    await atMenu(t);
    t.nav.userInput(BdVk.DOWN);
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)?.id).toBe('T02');
    expect(t.regs.psrRead(PSR.PG_STREAM)).not.toBe(0x80000001); // a title gets back its own subtitle choice
    t.nav.playlistEnded();
    expect(t.plays.at(-1)?.id).toBe('Men-1');
    t.nav.pushNav(await menuPci(), 0);
    t.nav.tick(0);
    expect(t.events.at(-1)).toEqual({ type: 'menu', active: true });
  });

  it('the Title and Menu keys call the VMG title menu from a title', async () => {
    const t = await setup();
    await atMenu(t);
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)?.id).toBe('T01');
    expect(t.nav.titleMenu()).toBe(true);
    expect(t.plays.at(-1)?.id).toBe('Men-1');
    t.nav.pushNav(await menuPci(), 0);
    t.nav.tick(0);
    t.nav.userInput(BdVk.ENTER); // back to title 1 by its button
    expect(t.plays.at(-1)?.id).toBe('T01');
    // the disc has no title set root menu: Menu falls back to the title menu
    expect(t.nav.menuCall()).toBe(true);
    expect(t.plays.at(-1)?.id).toBe('Men-1');
  });

  it('a VM error falls back to the picker', async () => {
    const t = await setup();
    const pci = await menuPci();
    const bad = new Uint8Array(8).fill(0xff); // command type 7: no such command
    const broken: Pci = { ...pci, highlight: { ...pci.highlight, buttons: pci.highlight.buttons.map((b, i) => (i === 0 ? { ...b, command: bad } : b)) } };
    await atMenu(t, broken);
    t.nav.userInput(BdVk.ENTER);
    const fallback = t.events.find((e) => e.type === 'fallback');
    expect(fallback).toMatchObject({ type: 'fallback' });
    expect(t.events.at(-1)).toEqual(fallback);
    // nothing more runs after the fallback
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.map((p) => p.id)).toEqual(['Men-1']);
  });

  it('no menu within 10 s of opening falls back to the picker', async () => {
    // the menu's NAV packs never arrive: no buttons show
    const t = await setup();
    t.nav.start();
    t.nav.tick(0);
    // a slow read: the clock doesn't move, so the wait doesn't count
    t.advance(30_000);
    t.nav.tick(0);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
    t.advance(1_000);
    t.nav.tick(1_000_000);
    t.nav.playItemEnded(0); // the still, held: it counts
    t.advance(8_000);
    t.nav.tick(2_000_000);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
    t.advance(1_500);
    t.nav.tick(2_000_000);
    expect(t.events.filter((e) => e.type === 'fallback')).toHaveLength(1);
  });

  it('a place saved in title 1 at 4 s resumes there with the VM registers', async () => {
    const t = await setup();
    await atMenu(t);
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)?.id).toBe('T01');
    const place = t.nav.placeState();
    expect(place.title).toBe(1);
    // a disc program's own value, to see it come back
    const registers = { ...place.registers, 3: 7 };
    const mpls = t.playlists.get('T01')!;
    const { item, clipTime45 } = new Timeline(mpls.playItems, mpls.marks).locate(4_000_000);
    const at: PlayAt = { item: item.index, clipTime45 };

    const nav = t.renew();
    expect(nav.resumeTitle(1, at, registers)).toBe(true);
    expect(t.plays.at(-1)).toEqual({ id: 'T01', at });
    const back = nav.placeState();
    expect(back.title).toBe(1);
    expect(back.registers[3]).toBe(7);
    // the program goes on with them: the title's post command calls the menu
    nav.playlistEnded();
    expect(t.plays.at(-1)?.id).toBe('Men-1');
  });
});
