// SPDX-License-Identifier: LGPL-3.0-or-later
// Catch the DvdParseError a parser throws for bytes that are not the IFO they claim to be.
import { DvdParseError, parseVts } from '@seikou/dvd';

export default async function example(): Promise<void> {
  // #region construct
  let caught: unknown;
  try {
    parseVts(new Uint8Array(4096)); // no DVDVIDEO-VTS identifier
  } catch (error) {
    if (error instanceof DvdParseError) caught = error;
    else throw error;
  }
  console.log(caught instanceof DvdParseError && caught.message);
  // #endregion
  if (!caught) throw new Error('parseVts accepted garbage');
}
