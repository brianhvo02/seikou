// SPDX-License-Identifier: LGPL-3.0-or-later
// Refuse an episode too long to fingerprint before decoding any of it.
import { checkLineUpLength, LineUpError, MAX_LINE_UP_MS } from '@seikou/lineup';

export default async function example(): Promise<void> {
  const video = { fpsNum: 24000, fpsDen: 1001 };
  checkLineUpLength({ frameCount: 34_000, video }); // about 24 minutes: fine

  try {
    checkLineUpLength({ frameCount: 300_000, video }); // about three and a half hours
    throw new Error('expected a refusal');
  } catch (e) {
    if (!(e instanceof LineUpError)) throw e;
    console.log(`${e.code}: over ${MAX_LINE_UP_MS / 3_600_000} hours`);
  }
}
