// SPDX-License-Identifier: LGPL-3.0-or-later
// Writes the access units a playlist of `fixtures/synthetic/disc-interlaced` gives the app's decoder to a file, for the
// Swift tests that decode real units (they read its path from INTERLACED_UNITS). The file is never committed:
// npx tsx tvos/tools/interlaced-units.ts <playlist> <file outside the repository>
// For each unit: its length (4 bytes), its time in microseconds (a 64-bit float), 1 for a key unit or 0 (1 byte), then
// its bytes; numbers are big-endian.
import { writeFileSync } from 'node:fs';
import { recordedUnits } from '../js/unit-harness';

/** Two seconds nearly, with a second key unit. */
const UNITS = 48;

const [playlist, file] = process.argv.slice(2);
if (!playlist || !file) {
  console.error('usage: interlaced-units.ts <playlist, such as 00000> <file>');
  process.exit(1);
}
const units = await recordedUnits('disc-interlaced', playlist, UNITS);
const parts = units.flatMap(({ data, us, key }) => {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(data.length, 0);
  head.writeDoubleBE(us, 4);
  head.writeUInt8(key ? 1 : 0, 12);
  return [head, data];
});
writeFileSync(file, Buffer.concat(parts));
console.log(`${units.length} units of ${playlist}, ${units.filter((u) => u.key).length} of them key units`);
process.exit(0);
