// SPDX-License-Identifier: LGPL-3.0-or-later
// Prints the screen of a made-up title, as the app's own title screen states it, for `--state-file`:
// npx tsx tvos/tools/title-state.ts <case> > <file outside the repository>. Without a case it names them. The same states
// are written to tvos/app/Tests/title-states.json, for the app's tests, by `npm run tvos:states`.
import { TITLE_CASES } from '../js/fixtures/title-states';

const name = process.argv[2];
if (name === undefined || !Object.hasOwn(TITLE_CASES, name)) {
  console.error(`usage: title-state.ts ${Object.keys(TITLE_CASES).join('|')}`);
  process.exit(1);
}
process.stdout.write(`${JSON.stringify(await TITLE_CASES[name as keyof typeof TITLE_CASES]())}\n`);
