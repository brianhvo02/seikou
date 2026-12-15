/*
 * Original code for Seikou: a thread's frames as everything outside the interpreters reads them (stack traces, caller
 * lookups, access-control walks, thread dumps, a native's depth for what it holds), whether the TypeScript
 * interpreter keeps the thread's frames in JavaScript or the thread's frames are records in the block.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JMethod } from '../loader';
import type { JThread } from '../threads';

/** A thread's frames in the block, as the readers here need them (threads-native.ts NativeThread). */
export interface NativeFrames {
  /** The frames on the thread. */
  depth(): number;
  /** The method of frame `i` (0 is the outermost). */
  method(i: number): JMethod;
  /** The pc of frame `i`. */
  pc(i: number): number;
}

/** What `frameCount` reads of a thread: its JavaScript frames, or its frames in the block when `native` is set. */
export interface FrameHolder {
  readonly frames: { readonly length: number };
  readonly native: NativeFrames | null;
}

/** The frames on thread `t`, the running one included (a native's marker frame too). */
export function frameCount(t: FrameHolder): number {
  const n = t.native;
  return n === null ? t.frames.length : n.depth();
}

/** The method of frame `i` of thread `t`: 0 is the outermost, frameCount(t) - 1 the one running. */
export function frameMethod(t: JThread, i: number): JMethod {
  const n = t.native;
  return n === null ? t.frames[i]!.method : n.method(i);
}

/**
 * The pc of frame `i` of thread `t`: the instruction running, or the one to run next once the frame resumes (in a
 * caller, the call it is making).
 */
export function framePc(t: JThread, i: number): number {
  const n = t.native;
  return n === null ? t.frames[i]!.pc : n.pc(i);
}
