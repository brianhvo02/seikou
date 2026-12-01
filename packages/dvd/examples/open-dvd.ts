// SPDX-License-Identifier: LGPL-3.0-or-later
// Open a DVD folder's IFO files and list its titles with their chapters and audio.
import { readFile } from 'node:fs/promises';
import { openDvd } from '@seikou/dvd';

export default async function example(): Promise<void> {
  const root = new URL('../../../fixtures/synthetic/disc-dvd/', import.meta.url);
  const dvd = await openDvd(async (path) => new Uint8Array(await readFile(new URL(path, root))));
  for (const [i, title] of dvd.vmg.titles.entries()) {
    const vts = dvd.titleSets[title.vtsNumber - 1];
    const audio = vts?.attributes.audio.map((a) => `${a.coding} ${a.language ?? '?'}`).join(', ');
    console.log(`title ${i + 1}: ${title.chapterCount} chapters, audio ${audio}`);
  }
  if (dvd.vmg.titles.length !== 2) throw new Error('the synthetic DVD has two titles');
}
