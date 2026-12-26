// SPDX-License-Identifier: LGPL-3.0-or-later
// Prints the library of a made-up NAS with as many titles as asked (1500 without a number), as the app's own library
// screen states it, for `--state-file`: npx tsx tvos/tools/library-state.ts [titles] > <file outside the repository>
import { continuingIn, libraryState } from '../js/fixtures/library-states';
import { manyTitles } from '../js/fixtures/titles';

const count = Number(process.argv[2] ?? 1500);
if (!Number.isInteger(count) || count < 0) {
  console.error('usage: library-state.ts [titles]');
  process.exit(1);
}
const titles = manyTitles(count);
process.stdout.write(`${JSON.stringify(await libraryState(titles, continuingIn(titles, 20)))}\n`);
