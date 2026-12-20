// SPDX-License-Identifier: LGPL-3.0-or-later
// Line up a second release that has five frames of a logo card before the same pictures.
import { lineUp, normaliseFingerprint, type Fingerprints } from '@seikou/lineup';

/** Scenes of 12 to 40 frames, each a made-up picture of 64 values. */
function pictures(frames: number): Float32Array[] {
  let seed = 7;
  const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const out: Float32Array[] = [];
  while (out.length < frames) {
    const scene = Float32Array.from({ length: 64 }, () => 16 + next() * 220);
    const length = 12 + Math.floor(next() * 29);
    for (let i = 0; i < length && out.length < frames; i++) out.push(scene.map((v) => v + next() - 0.5));
  }
  return out;
}

const fingerprints = (raw: Float32Array[]): Fingerprints => ({ fpsNum: 24, fpsDen: 1, frames: raw.map(normaliseFingerprint) });

export default async function example(): Promise<void> {
  const episode = pictures(24 * 360);
  const card = Float32Array.from({ length: 64 }, (_, i) => (i % 8 < 4 ? 40 : 200));

  const found = await lineUp(fingerprints(episode), fingerprints([card, card, card, card, card, ...episode]), {
    excused: [],
    labels: { first: 'JPBD', second: 'USBD' },
  });
  console.log(`offset ${found.offsetFrames} frames over ${found.windows.length} windows`);
  if (found.offsetFrames !== 5) throw new Error('wrong offset');
}
