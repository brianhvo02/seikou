// SPDX-License-Identifier: LGPL-3.0-or-later
// Tell why two episodes could not be lined up.
import { lineUp, LineUpError, type Fingerprints } from '@seikou/lineup';

export default async function example(): Promise<void> {
  const film: Fingerprints = { fpsNum: 24000, fpsDen: 1001, frames: [] };
  const video: Fingerprints = { fpsNum: 30000, fpsDen: 1001, frames: [] };

  try {
    await lineUp(film, video, { excused: [], labels: { first: 'JPBD', second: 'USBD' } });
    throw new Error('expected a refusal');
  } catch (e) {
    if (!(e instanceof LineUpError)) throw e;
    console.log(e.code, '-', e.message);
    if (e.code !== 'frame-rate') throw new Error('wrong reason');
  }
}
