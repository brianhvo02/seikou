// SPDX-License-Identifier: LGPL-3.0-or-later
// setTimeout and clearTimeout for a bare JSContext: the native host (main.swift) calls __runTimers in a loop, which
// runs the timers due, one at a time in the order they fall due, and answers the milliseconds to the next (-1: none).
(() => {
  const timers = [];
  let nextId = 1;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const id = nextId++;
    timers.push({ id, at: now() + Math.max(0, Number(ms) || 0), fn, args });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  globalThis.__runTimers = () => {
    if (timers.length === 0) return -1;
    let first = 0;
    for (let i = 1; i < timers.length; i++) if (timers[i].at < timers[first].at) first = i;
    const t = timers[first];
    const wait = t.at - now();
    if (wait > 0) return wait;
    timers.splice(first, 1);
    t.fn(...t.args);
    return 0;
  };
})();
