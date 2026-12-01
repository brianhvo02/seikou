// SPDX-License-Identifier: LGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ByteSource } from '@seikou/bdmv/byte-source';
import { dvdPlaylists, openDvd } from '@seikou/dvd';
import type { Dsi, Pci } from '@seikou/dvd/ps/nav';
import { Timeline } from '../nav/timeline';
import { DvdPipeline } from './dvd-pipeline';
import type { PipelineSinks } from './pipeline';

// every DSI of the disc fails to parse, as on a disc with an odd DSI
vi.mock('@seikou/dvd/ps/nav', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@seikou/dvd/ps/nav')>()),
  parseDsi: () => {
    throw new Error('odd DSI');
  },
}));

const dir = resolve(__dirname, '../../../../fixtures/synthetic/disc-dvd/VIDEO_TS');
const files = new Map<string, Uint8Array>(readdirSync(dir).map((n) => [`VIDEO_TS/${n}`, new Uint8Array(readFileSync(resolve(dir, n)))]));
const source: ByteSource = {
  exists: (p) => files.has(p),
  size: (p) => files.get(p)?.length ?? 0,
  list: (d) => [...files.keys()].filter((p) => p.startsWith(`${d}/`)).map((p) => p.slice(d.length + 1)),
  read: async (p, offset, length) => files.get(p)!.slice(offset, offset + length),
};

describe('DvdPipeline with a DSI that does not parse', () => {
  it('still hands on each NAV pack’s PCI (buttons, UOP masks), with no DSI', async () => {
    const dvd = await openDvd(async (p) => files.get(p)!);
    const mpls = dvdPlaylists(dvd).playlists.get('Men-1')!;
    const nav: Array<{ pci: Pci; dsi: Dsi | null }> = [];
    let finish!: () => void;
    const done = new Promise<void>((r) => (finish = r));
    const sinks: PipelineSinks = {
      video: () => undefined,
      audio: () => undefined,
      nav: (pci, dsi) => nav.push({ pci, dsi }),
      itemStarted: () => undefined,
      isFull: () => false,
      ended: () => finish(),
      failed: () => finish(),
    };
    new DvdPipeline({ dvd, playlistId: 'Men-1', playlist: mpls, timeline: new Timeline(mpls.playItems, mpls.marks), source, audioStream: 1 }, sinks, async () => undefined).start(0);
    await done;
    expect(nav.length).toBeGreaterThan(0);
    expect(nav.every((n) => n.dsi === null)).toBe(true);
    expect(nav[0]!.pci.highlight.buttons.length).toBe(2);
  });
});
