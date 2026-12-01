// SPDX-License-Identifier: LGPL-3.0-or-later
// Parse VIDEO_TS.IFO: the titles, the first-play PGC and the menu languages.
import { readFile } from 'node:fs/promises';
import { parseVmg } from '@seikou/dvd';

export default async function example(): Promise<void> {
  const bytes = await readFile(new URL('../../../fixtures/synthetic/disc-dvd/VIDEO_TS/VIDEO_TS.IFO', import.meta.url));
  const vmg = parseVmg(new Uint8Array(bytes));
  console.log('title sets:', vmg.titleSetCount, 'titles:', vmg.titles.length);
  console.log('first-play commands:', vmg.firstPlayPgc?.preCommands.length ?? 0);
  console.log('menu languages:', vmg.menuUnits.map((u) => u.language).join(', '));
  if (!vmg.firstPlayPgc) throw new Error('the synthetic DVD has a first-play PGC');
}
