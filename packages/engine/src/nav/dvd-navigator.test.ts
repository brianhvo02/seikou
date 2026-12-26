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
async function setup(options: { dvd?: (dvd: Dvd) => Dvd; highlight?: () => void } = {}) {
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
  let hidden = false;
  let waiting = false;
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
      hidden: () => hidden,
      waiting: () => waiting,
      spu: () => ({
        highlight: (rect, colors = [], contrast = []) => {
          options.highlight?.();
          highlights.push({ rect, colors: [...colors], contrast: [...contrast] });
        },
      }),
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
    hide(on: boolean) {
      hidden = on;
    },
    wait(on: boolean) {
      waiting = on;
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

  /** Ticks once a second for `seconds` at playlist time `clockUs`. */
  const wait = (t: Awaited<ReturnType<typeof setup>>, seconds: number, clockUs = 0): void => {
    for (let i = 0; i < seconds; i++) {
      t.advance(1000);
      t.nav.tick(clockUs);
    }
  };

  it('nothing played within 10 s of visible wall time falls back to the picker (a stalled menu read)', async () => {
    const t = await setup();
    t.nav.start();
    t.nav.tick(0);
    wait(t, 9);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
    wait(t, 1);
    expect(t.events.filter((e) => e.type === 'fallback')).toHaveLength(1);
    expect(t.events.at(-1)).toMatchObject({ type: 'fallback', message: expect.stringContaining('nothing played') });
  });

  it('hidden time does not count toward the start-up deadline', async () => {
    const t = await setup();
    t.nav.start();
    t.nav.tick(0);
    t.hide(true);
    wait(t, 30);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
    t.hide(false);
    wait(t, 10);
    expect(t.events.filter((e) => e.type === 'fallback')).toHaveLength(1);
  });

  it('time the player spends opening or buffering a playlist does not count toward the start-up deadline', async () => {
    const t = await setup();
    t.nav.start();
    t.nav.tick(0);
    // a NAS disc whose drive spins up: the first playlist takes 25 s to open
    t.wait(true);
    wait(t, 25);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
    t.wait(false);
    wait(t, 9);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
    wait(t, 1);
    expect(t.events.filter((e) => e.type === 'fallback')).toHaveLength(1);
  });

  it('a wait for the disc that never ends falls back after 60 s of visible time, hidden time not counted', async () => {
    const t = await setup();
    t.nav.start();
    t.nav.tick(0);
    // a NAS read that never answers: the player waits for good
    t.wait(true);
    t.hide(true);
    wait(t, 120);
    t.hide(false);
    wait(t, 59);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
    wait(t, 1);
    expect(t.events.filter((e) => e.type === 'fallback')).toHaveLength(1);
    expect(t.events.at(-1)).toMatchObject({ type: 'fallback', message: expect.stringContaining('60 seconds') });
  });

  it('a logo that plays longer than 10 s before the menu does not fall back', async () => {
    const t = await setup();
    t.nav.start();
    t.nav.tick(0);
    wait(t, 1, 500_000); // the clock moved: something played
    wait(t, 30, 500_000);
    expect(t.events.some((e) => e.type === 'fallback')).toBe(false);
  });

  it('cell-less PGCs linking each other fall back to the picker instead of looping', async () => {
    const link = (pgc: number): Uint8Array => Uint8Array.of(0x20, 0x04, 0, 0, 0, 0, 0, pgc);
    const t = await setup({
      dvd: (dvd) => {
        const unit = dvd.vmg.menuUnits[0]!;
        const empty = (to: number) => ({ ...unit.pgcs[0]!.pgc, cells: [], cellPositions: [], programs: [], preCommands: [link(to)] });
        const pgcs = [{ ...unit.pgcs[0]!, pgc: empty(2) }, { ...unit.pgcs[0]!, entry: false, menuType: null, pgc: empty(1) }];
        return { ...dvd, vmg: { ...dvd.vmg, menuUnits: [{ ...unit, pgcs }] } };
      },
    });
    expect(() => t.nav.start()).not.toThrow();
    expect(t.events.filter((e) => e.type === 'fallback')).toEqual([{ type: 'fallback', message: expect.stringContaining('64 program chains') }]);
    expect(t.plays).toEqual([]);
  });

  it('anything an entry point throws falls back to the picker', async () => {
    const t = await setup({
      highlight: () => {
        throw new Error('the plane is gone');
      },
    });
    t.nav.start();
    t.nav.pushNav(await menuPci(), 0);
    expect(() => t.nav.tick(0)).not.toThrow();
    expect(t.events.at(-1)).toMatchObject({ type: 'fallback', message: expect.stringContaining('the plane is gone') });
  });

  it('waits while it holds a still, and in a title while its navigation timer runs', async () => {
    // 3 s, then the title's PGC 1 again
    const setTimer = Uint8Array.of(0x52, 0, 0, 3, 0, 1, 0, 0);
    const timed = {
      dvd: (dvd: Dvd): Dvd => {
        const vts = dvd.titleSets[1]!;
        const entry = vts.pgcs[0]!;
        return { ...dvd, titleSets: [dvd.titleSets[0]!, { ...vts, pgcs: [{ ...entry, pgc: { ...entry.pgc, preCommands: [setTimer, ...entry.pgc.preCommands] } }] }] };
      },
    };
    let t = await setup(timed);
    await atMenu(t);
    expect(t.nav.waiting).toBe(false);
    t.nav.playItemEnded(0); // the menu's still, held until the user acts
    expect(t.nav.waiting).toBe(true);
    t.nav.userInput(BdVk.ENTER); // title 1, which sets no timer
    expect(t.plays.at(-1)?.id).toBe('T01');
    expect(t.nav.waiting).toBe(false);
    t = await setup(timed);
    await atMenu(t);
    t.nav.userInput(BdVk.DOWN);
    t.nav.userInput(BdVk.ENTER); // title 2, whose pre command sets the timer
    expect(t.plays.at(-1)?.id).toBe('T02');
    expect(t.nav.waiting).toBe(true);
    t.nav.tick(0);
    t.advance(3500);
    t.nav.tick(0);
    // the timer ran out and linked to the PGC, whose pre command set it again
    expect(t.plays.filter((p) => p.id === 'T02')).toHaveLength(2);
    expect(t.nav.waiting).toBe(true);
    t.nav.stop();
    expect(t.nav.waiting).toBe(false);
  });

  it("a title's pre command SetSTN reaches the player's audio and subtitle registers", async () => {
    // audio stream 1 (LPCM, the table's second entry) and subpicture 0 shown
    const setStn = Uint8Array.of(0x51, 0, 0, 0x81, 0xc0, 0, 0, 0);
    const t = await setup({
      dvd: (dvd) => {
        const vts = dvd.titleSets[0]!;
        const entry = vts.pgcs[0]!;
        return { ...dvd, titleSets: [{ ...vts, pgcs: [{ ...entry, pgc: { ...entry.pgc, preCommands: [setStn, ...entry.pgc.preCommands] } }] }, dvd.titleSets[1]!] };
      },
    });
    await atMenu(t);
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)?.id).toBe('T01');
    expect(t.regs.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2);
    expect(t.regs.psrRead(PSR.PG_STREAM)).toBe(0x80000001);
  });

  it('stopping the program while a menu shows gives the title streams back (a pick from the picker)', async () => {
    const t = await setup();
    const psr1 = t.regs.psrRead(PSR.PRIMARY_AUDIO_ID);
    const psr2 = t.regs.psrRead(PSR.PG_STREAM);
    await atMenu(t);
    expect(t.regs.psrRead(PSR.PG_STREAM)).toBe(0x80000001);
    t.nav.stop();
    expect(t.regs.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(psr1);
    expect(t.regs.psrRead(PSR.PG_STREAM)).toBe(psr2);
  });

  it('stopping the program in a title keeps the streams the title plays by', async () => {
    const t = await setup();
    await atMenu(t);
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)?.id).toBe('T01');
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000001); // the viewer turned the subtitles on
    t.nav.stop();
    expect(t.regs.psrRead(PSR.PG_STREAM)).toBe(0x80000001);
  });

  it("a menu's SetSTN carries into the title it jumps to", async () => {
    // the menu's own pre commands choose LPCM and the subtitles shown, as an audio and subtitle setup menu does
    const setStn = Uint8Array.of(0x51, 0, 0, 0x81, 0xc0, 0, 0, 0);
    const t = await setup({
      dvd: (dvd) => {
        const unit = dvd.vmg.menuUnits[0]!;
        const first = unit.pgcs[0]!;
        const pgcs = [{ ...first, pgc: { ...first.pgc, preCommands: [setStn, ...first.pgc.preCommands] } }];
        return { ...dvd, vmg: { ...dvd.vmg, menuUnits: [{ ...unit, pgcs }] } };
      },
    });
    const before = t.regs.psrRead(PSR.PRIMARY_AUDIO_ID);
    await atMenu(t);
    expect(t.regs.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(before); // in the menu the title's choice waits
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)?.id).toBe('T01');
    expect(t.regs.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2);
    expect(t.regs.psrRead(PSR.PG_STREAM)).toBe(0x80000001);
  });

  it("the viewer's track picks reach the VM's SPRM 1 and 2, so the program and a saved place see them", async () => {
    const t = await setup();
    await atMenu(t);
    t.nav.userInput(BdVk.ENTER);
    expect(t.plays.at(-1)?.id).toBe('T01');
    const stn = t.playlists.get('T01')!.playItems[0]!.stn;
    const lpcm = (stn.audio[1] as unknown as { dvdStream: number }).dvdStream;
    const sub = (stn.pg[0] as unknown as { dvdStream: number }).dvdStream;
    t.regs.psrWrite(PSR.PRIMARY_AUDIO_ID, 2);
    t.regs.psrWrite(PSR.PG_STREAM, 0x80000001);
    const place = t.nav.placeState();
    expect(place.registers[33] ?? 0).toBe(lpcm); // SPRM 1 at 32 + 1
    expect(place.registers[34] ?? 0).toBe(0x40 | sub); // SPRM 2, shown
  });

  it("a resume keeps the place's tracks when the saved SPRM 1 and 2 differ from the VM's start", async () => {
    const t = await setup();
    await atMenu(t);
    t.nav.userInput(BdVk.ENTER);
    const stn = t.playlists.get('T01')!.playItems[0]!.stn;
    const ac3 = (stn.audio[0] as unknown as { dvdStream: number }).dvdStream;
    // a disc command once set AC-3 (SPRM 1), and the place's own choice is the LPCM track (PSR1 2)
    const registers = { ...t.nav.placeState().registers, 33: ac3 };
    const mpls = t.playlists.get('T01')!;
    const { item, clipTime45 } = new Timeline(mpls.playItems, mpls.marks).locate(1_000_000);
    t.regs.psrWrite(PSR.PRIMARY_AUDIO_ID, 2);
    const nav = t.renew();
    expect(nav.resumeTitle(1, { item: item.index, clipTime45 }, registers)).toBe(true);
    expect(t.regs.psrRead(PSR.PRIMARY_AUDIO_ID)).toBe(2);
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
