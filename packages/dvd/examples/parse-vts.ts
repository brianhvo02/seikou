// SPDX-License-Identifier: LGPL-3.0-or-later
// Parse a title set's IFO: the first title's chapters, its PGC's cells and the streams.
import { readFile } from 'node:fs/promises';
import { parseVts } from '@seikou/dvd';

export default async function example(): Promise<void> {
  const bytes = await readFile(new URL('../../../fixtures/synthetic/disc-dvd/VIDEO_TS/VTS_01_0.IFO', import.meta.url));
  const vts = parseVts(new Uint8Array(bytes));
  const chapters = vts.titles[0] ?? [];
  const pgc = vts.pgcs[(chapters[0]?.pgcn ?? 1) - 1]?.pgc;
  console.log('chapters:', chapters.length, 'cells:', pgc?.cells.length);
  console.log('cell seconds:', pgc?.cells.map((c) => (c.playbackTimeUs / 1e6).toFixed(2)).join(' '));
  console.log('audio:', vts.attributes.audio.map((a) => a.coding).join(', '));
  if (chapters.length !== 3) throw new Error('title 1 has three chapters');
}
