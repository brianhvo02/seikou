// SPDX-License-Identifier: LGPL-3.0-or-later
/*
 * Writes tests/textst/golden/additions.json: every TextST clip of fixtures/synthetic/disc-textst rendered with Seikou's
 * additions to libbluray on (outline, italic, character codes, continuous dialogs, palette updates, and each user style
 * the clip's dialog style offers), on the repository's freetype.wasm, as per-dialog PG plane hashes (once shown, once
 * over). libbluray draws none of these, so nothing can be compared with it: the hashes pin the behaviour, and
 * tests/textst/textst-additions.test.ts checks them. Rerun it only after a deliberate change to what the additions
 * draw (or to the disc), and never edit the output by hand.
 *
 *   npx tsx scripts/make-textst-goldens.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { additionsCases, ROOT } from '../tests/textst/support';

const disc = new URL('fixtures/synthetic/disc-textst/', ROOT);
const out = new URL('tests/textst/golden/additions.json', ROOT);
const cases = await additionsCases(disc);
mkdirSync(new URL('.', out), { recursive: true });
writeFileSync(out, `${JSON.stringify({ disc: 'disc-textst', cases }, null, 2)}\n`);
console.log(`wrote ${cases.length} cases to ${out.pathname}`);
