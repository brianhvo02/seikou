// SPDX-License-Identifier: LGPL-3.0-or-later
// Times the picture fingerprints of one playlist of a disc folder, as the NAS makes them for a line-up:
//   npx tsx scripts/lineup-speed.ts <disc folder> <playlist id> [--decode qsv] [--from <s> --to <s>]
// Prints frames, seconds and frames a second, and nothing that names the disc. FFMPEG_PATH names the ffmpeg to run.
import { resolve } from 'node:path';
import { folderDiscSource } from '../server/src/levels/level-discs';
import { loadDisc } from '../server/src/levels/level-version';
import { fingerprintSide } from '../server/src/lineups/ffmpeg-fingerprint';

const [folder, playlistId, ...rest] = process.argv.slice(2);
if (!folder || !playlistId || !/^\d{5}$/.test(playlistId)) {
  console.error('usage: tsx scripts/lineup-speed.ts <disc folder> <playlist id> [--decode qsv] [--from <s> --to <s>]');
  process.exit(1);
}
const option = (name: string): string | undefined => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
const decode = option('--decode') === 'qsv' ? 'qsv' : 'software';
const from = option('--from');
const to = option('--to');

async function main(): Promise<void> {
  const disc = await loadDisc('disc', folderDiscSource(resolve(folder!), { id: 'disc', name: 'disc' }));
  const started = performance.now();
  const prints = await fingerprintSide({
    disc,
    side: { discId: 'disc', playlistId: playlistId!, ...(from !== undefined && to !== undefined ? { startS: Number(from), endS: Number(to) } : {}) },
    ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
    decode,
    signal: new AbortController().signal,
  });
  const seconds = (performance.now() - started) / 1000;
  console.log(`${decode}: ${prints.frames.length} frames in ${seconds.toFixed(1)} s, ${(prints.frames.length / seconds).toFixed(0)} frames a second`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
