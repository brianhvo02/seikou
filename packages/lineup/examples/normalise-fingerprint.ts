// SPDX-License-Identifier: LGPL-3.0-or-later
// A picture and a darker, flatter copy of it have the same fingerprint.
import { FINGERPRINT_SIZE, normaliseFingerprint } from '@seikou/lineup';

export default async function example(): Promise<void> {
  const picture = Float32Array.from({ length: FINGERPRINT_SIZE }, (_, i) => 16 + ((i * 37) % 220));
  const darker = picture.map((v) => v * 0.5 + 4);

  const a = normaliseFingerprint(picture);
  const b = normaliseFingerprint(darker);
  const differing = a.filter((v, i) => Math.abs(v - b[i]!) > 1).length;
  console.log(`${differing} of ${a.length} values differ by more than one step`);
  if (differing !== 0) throw new Error('the fingerprints differ');
}
