// SPDX-License-Identifier: LGPL-3.0-or-later
// List a DVD's titles as the synthetic playlists a Blu-ray-shaped player plays: duration, chapters and streams.
import { readFile } from 'node:fs/promises';
import { dvdPlaylists, openDvd } from '@seikou/dvd';

export default async function example(): Promise<void> {
  const root = new URL('../../../fixtures/synthetic/disc-dvd/', import.meta.url);
  const dvd = await openDvd(async (path) => new Uint8Array(await readFile(new URL(path, root))));
  const { playlists, summaries } = dvdPlaylists(dvd);
  for (const summary of summaries) {
    const stn = playlists.get(summary.id)?.playItems[0]?.stn;
    const audio = stn?.audio.map((a) => `0x${a.pid.toString(16)} ${a.lang}`).join(', ');
    console.log(`${summary.id}: ${(summary.durationUs / 1e6).toFixed(2)} s, ${summary.chapterCount} chapters, audio ${audio}`);
  }
  if (summaries[0]?.id !== 'T01') throw new Error('the longest title of the synthetic DVD is T01');
}
