// SPDX-License-Identifier: LGPL-3.0-or-later
// The BD-J C module compiled into the app (Sources/NativeLoop.swift). The app's `__bdjNative` is the Mac native host's
// (tools/bdj-bench/native-host/main.swift), function for function, so the TypeScript that makes the NativeModule of it
// is that host's own: hostModule lays the process's heap on the app's block and offers the plane copy over the plane
// the app maps; sessionPlane gives each BD-J session that plane made new.
import { hostNative, type HostNative } from '../../tools/bdj-bench/native-host/native-module';

export { hostModule, sessionPlane, type HostNative } from '../../tools/bdj-bench/native-host/native-module';

/**
 * The app's C module functions, or the reason there are none: the app reserved no memory or was launched with
 * `--bdj-ts` (`__bdjNativeStatus` says which). hostModule refuses C compiled from another layout than this script's
 * (module.ts nativeModuleFrom), naming both versions.
 */
export function appNative(): HostNative | string {
  return hostNative() ?? `no native module: ${(globalThis as { __bdjNativeStatus?: string }).__bdjNativeStatus ?? 'the app installed none'}`;
}

/** The exit kinds of host.h's counters by number (packages/bdj/native/bdj.h's EXIT_ values; 15 counts any larger). */
const EXIT_NAMES = ['NONE', 'NEEDS_STACK', 'BUDGET', 'RETURNED', 'CALL', 'RESOLVE', 'INIT_CLASS', 'THROW_NEW', 'THROW', 'MONITOR', 'NO_ROOM', 'UNSUPPORTED', 'HOOK', '13', '14', 'OTHER'];
/** host.h: the stats' values are the wall time, the time in C, the calls, the instructions, then 16 exit counts, then 20 times. */
const EXIT_KINDS = 16;

/**
 * One line of host.c's counters between two readings (stats_peek or stats_read): the calls of the C loop, its time
 * and the instructions it ran, then the exits of each kind with the milliseconds of JavaScript each kind's exits
 * caused, the most first; then the time charged to collections and to the time between Java's slices.
 */
/** Java's milliseconds between two readings of the loop's statistics: inside the loop, in every kind of exit's handling, between slices and collecting. */
export function javaParts(before: readonly number[] | null, after: readonly number[]): { inside: number; call: number; otherExits: number; between: number; collecting: number } {
  const d = (i: number): number => (after[i]! - (before?.[i] ?? 0)) / 1e6;
  let call = 0; let otherExits = 0;
  for (let k = 0; k < EXIT_KINDS; k++) { if (EXIT_NAMES[k] === 'CALL') call += d(4 + EXIT_KINDS + k); else otherExits += d(4 + EXIT_KINDS + k); }
  return { inside: d(1), call, otherExits, between: d(4 + EXIT_KINDS + 16), collecting: d(4 + EXIT_KINDS + 18) };
}

export function exitsLine(before: readonly number[] | null, after: readonly number[]): string {
  const d = (i: number): number => after[i]! - (before?.[i] ?? 0);
  const kinds: string[] = [];
  for (let k = 0; k < EXIT_KINDS; k++) {
    const exits = d(4 + k);
    if (exits > 0) kinds.push(`${EXIT_NAMES[k]} ${exits} (${(d(4 + EXIT_KINDS + k) / 1e6).toFixed(0)} ms)`);
  }
  kinds.sort((a, b) => Number(/\((\d+) ms/.exec(b)![1]) - Number(/\((\d+) ms/.exec(a)![1]));
  const mark = (k: number): string => (d(4 + EXIT_KINDS + k) / 1e6).toFixed(0);
  return `C loop ${d(2)} calls, ${(d(1) / 1e6).toFixed(0)} ms, ${(d(3) / 1e6).toFixed(2)} M instructions; exits ${kinds.join(', ') || 'none'}; collecting ${mark(18)} ms, between slices ${mark(16)} ms`;
}
