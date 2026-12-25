// SPDX-License-Identifier: LGPL-3.0-or-later
// Check whether a file is a Super Audio CD image.
import { SacdParseError, isSacdImage, type SacdRead } from '@seikou/sacd';

export default async function example(): Promise<void> {
  // An image of 600 sectors with the master table's signature at sector 510, as a ripper writes one.
  const bytes = new Uint8Array(600 * 2048);
  bytes.set(new TextEncoder().encode('SACDMTOC'), 510 * 2048);

  // #region check
  const read: SacdRead = async (offset, length) => bytes.subarray(offset, offset + length);
  console.log(await isSacdImage(read, bytes.length)); // true
  console.log(await isSacdImage(read, 100)); // false: too short to be one
  // #endregion check

  // #region error
  const error = new SacdParseError('The image ends inside sectors 599 to 600.', 'cut-short');
  console.log(error instanceof SacdParseError, error.name, error.code, error.message);
  // #endregion error
}
