// SPDX-License-Identifier: LGPL-3.0-or-later
// What tools/bdj-bench/interp-bench.ts asks of a JavaScriptCore host (as the Mac's native host gives it), over the
// app's own functions: readFile(path, 'binary') reads the bundled file of the path's last name (the app bundles every
// file the benchmark reads under its own name), print says a line, scriptArgs are the launch's --bench-args, and
// hostExit says the code the benchmark ended with. setTimeout comes from tools/bdj-bench/native-host/timers.js, run by
// the app's loop through __runTimers.
globalThis.readFile = (path, _mode) => {
  const name = String(path).split('/').pop();
  const bytes = readBin(name);
  if (bytes === null) throw new Error('readFile: the app bundles no ' + name);
  return bytes.slice().buffer;
};
globalThis.print = (s) => say(String(s));
globalThis.scriptArgs = typeof BENCH_ARGS === 'string' && BENCH_ARGS !== '' ? BENCH_ARGS.split(' ') : [];
globalThis.hostExit = (code) => say('bench exit ' + code);
