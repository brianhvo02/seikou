// SPDX-License-Identifier: LGPL-3.0-or-later
// Times loop.wasm's seven programs: node bench.mjs, or JavaScriptCore's shell (run.sh), with its JIT on or off.
const names = ['empty loop (4 instructions)', 'iload iconst iadd istore', 'static call of a 4-instruction method', 'virtual call of a 4-instruction method', 'getfield', 'getstatic', 'new Object'];
const counts = [0, 4, 6, 7, 3, 2, 2];
const jsc = typeof readFile === 'function';
const bytes = jsc ? new Uint8Array(readFile(arguments[0], 'binary')) : (await import('node:fs')).readFileSync(new URL('./loop.wasm', import.meta.url).pathname.replace('/c-loop/', '/c-loop/build/'));
const say = jsc ? print : console.log;
const turns = Number((jsc ? arguments[1] : process.argv[2]) ?? 2_000_000);
const { instance } = await WebAssembly.instantiate(bytes, { env: { abort: () => { throw new Error('abort'); } }, wasi_snapshot_preview1: { proc_exit: () => {} } });
const { setup, bench } = instance.exports;
setup();
let empty = 0;
for (let i = 0; i < 7; i++) {
  let best = Infinity;
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();
    bench(i, turns);
    best = Math.min(best, (performance.now() - t0) * 1e6 / turns);
  }
  if (i === 0) empty = best;
  say(names[i].padEnd(40) + ' ' + best.toFixed(1).padStart(6) + (i === 0 ? ` ns a turn, ${(best / 4).toFixed(1)} ns an instruction` : ` ns a turn, ${(best - empty).toFixed(1)} ns over the empty loop for ${counts[i]} instructions`));
}
