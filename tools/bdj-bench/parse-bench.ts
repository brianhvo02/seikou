// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * The class file parser's speed: every class file of the class library jars, inflated once, then parsed by
 * parseClassFile and by the parser it replaced (tests/helpers/classfile-reference.ts), round after round. Prints counts
 * and times only. In JavaScriptCore with no JIT, as on an Apple TV: sh tools/bdj-bench/run-parse-jsc.sh [rounds]; in
 * Node: npx tsx tools/bdj-bench/parse-bench.ts [rounds]. Run from the repo's root.
 */
import { parseClassFile } from '../../packages/bdj/src/jvm/classfile';
import { ZipArchive } from '../../packages/bdj/src/jvm/zip';
import { parseClassFileReference } from '../../tests/helpers/classfile-reference';

type Host = { readBin(path: string): Uint8Array; log(s: string): void; args: string[] };
const g = globalThis as unknown as { readFile?: (p: string, mode: string) => ArrayBuffer; print?: (s: string) => void; scriptArgs?: string[]; arguments?: string[]; process?: { getBuiltinModule(n: string): { readFileSync(p: string): Uint8Array }; argv: string[] } };
const host: Host = g.readFile
  ? { readBin: (p) => new Uint8Array(g.readFile!(p, 'binary')), log: (s) => g.print!(s), args: g.scriptArgs ?? g.arguments ?? [] }
  : { readBin: (p) => new Uint8Array(g.process!.getBuiltinModule('node:fs').readFileSync(p)), log: (s) => console.log(s), args: g.process!.argv.slice(2) };

const rounds = Number(host.args[0] ?? 3);
const classes: Uint8Array[] = [];
for (const jar of ['rt-bdj.jar', 'libbluray-j2se.jar', 'libbluray-awt-j2se.jar']) {
  const z = ZipArchive.open(host.readBin(`packages/bdj-classlib/${jar}`));
  for (const name of z.names) if (name.endsWith('.class')) classes.push(z.read(name)!);
}

for (let round = 0; round < rounds; round++) {
  for (const [label, parse] of [['parseClassFile', parseClassFile], ['reference', parseClassFileReference]] as const) {
    const t0 = performance.now();
    for (const bytes of classes) parse(bytes);
    const ms = performance.now() - t0;
    host.log(`round ${round} ${label}: ${classes.length} classes in ${ms.toFixed(0)} ms (${((ms * 1000) / classes.length).toFixed(0)} us each)`);
  }
}
