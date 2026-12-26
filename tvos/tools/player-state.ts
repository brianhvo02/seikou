// SPDX-License-Identifier: LGPL-3.0-or-later
// Prints the sheet before something plays, or the player's screen, as the app's own code states it, for `--state-file`:
// npx tsx tvos/tools/player-state.ts sheet|player <case> > <file outside the repository>. Without a case it names them.
// The same states are written to tvos/app/Tests/player-states.json, for the app's tests, by `npm run tvos:states`.
import { recordedPlayers } from '../js/fixtures/player-states';

const [kind, name] = process.argv.slice(2);
const all = await recordedPlayers();
const state = kind === 'sheet' || kind === 'player' ? all[kind][name ?? ''] : undefined;
if (state === undefined) {
  console.error(`usage: player-state.ts sheet ${Object.keys(all.sheet).join('|')}\n       player-state.ts player ${Object.keys(all.player).join('|')}`);
  process.exit(1);
}
process.stdout.write(`${JSON.stringify(state)}\n`);
