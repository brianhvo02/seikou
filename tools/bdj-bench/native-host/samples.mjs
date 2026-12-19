// SPDX-License-Identifier: LGPL-3.0-or-later
/*
 * PROFILE=sample's reader of the native host's output (run.sh pipes the host's output through it): every line is
 * passed on. Each `SAMPLES <label>` the disc bench says is paired, in order, with the `Dumped sampling profiler samples
 * to <path>` line JavaScriptCore writes for that dump; the dump is summed up as `SAMPLED <label> <json>` and deleted.
 * Only samples whose stack holds the interpreter's step (Java running) count: their milliseconds, and those under
 * driveLoop (the C loop's driver) and under nativeAtMarker (a native's call), by the function called from there. A
 * sample costs nothing to the code it lands in, unlike a timer read around each call, which costs about as much as a
 * short native call where there is no JIT.
 */

import { readFileSync, unlinkSync } from 'node:fs';
import { createInterface } from 'node:readline';

const DUMPED = 'Dumped sampling profiler samples to ';
const PARENTS = ['driveLoop', 'nativeAtMarker'];
const TOP = 12;

/** The summary of the dump at `path`: the milliseconds of Java and, under each of PARENTS, by callee, the most first. */
function summary(path) {
  const dump = JSON.parse(readFileSync(path, 'utf8'));
  const ms = dump.interval * 1000;
  const under = Object.fromEntries(PARENTS.map((p) => [p, new Map()]));
  let java = 0;
  for (const trace of dump.traces) {
    const names = trace.frames.map((f) => f.name || '(anonymous)');
    if (!names.includes('step')) continue;
    java++;
    for (const p of PARENTS) {
      const i = names.indexOf(p);
      if (i < 0) continue;
      const callee = i === 0 ? '(self)' : names[i - 1];
      under[p].set(callee, (under[p].get(callee) ?? 0) + 1);
    }
  }
  const round = (n) => Math.round(n * ms * 10) / 10;
  return {
    ms: round(java),
    under: Object.fromEntries(PARENTS.map((p) => [p, [...under[p]].sort((a, b) => b[1] - a[1]).slice(0, TOP).map(([k, n]) => [k, round(n)])])),
  };
}

const labels = [];
const paths = [];
const pair = () => {
  while (labels.length > 0 && paths.length > 0) {
    const label = labels.shift();
    const path = paths.shift();
    try {
      console.log(`SAMPLED ${label} ${JSON.stringify(summary(path))}`);
    } finally {
      unlinkSync(path);
    }
  }
};
for await (const line of createInterface({ input: process.stdin })) {
  console.log(line);
  if (line.startsWith('SAMPLES ')) labels.push(line.slice('SAMPLES '.length));
  else if (line.startsWith(DUMPED)) paths.push(line.slice(DUMPED.length).trim());
  pair();
}
if (labels.length > 0 || paths.length > 0) console.log(`samples: ${labels.length} label(s) and ${paths.length} dump(s) left unpaired`);
