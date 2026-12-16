/*
 * Original code for Seikou: the list of subroutines an instruction is inside, which the bytecode verifier keeps with
 * every frame, and what a jsr, a ret and a meeting of two paths do to it. Written from the Java Virtual Machine
 * Specification, Java SE 8 edition (4.10.2.5, and jsr, jsr_w and ret in chapter 6), only; no other virtual machine's
 * source was read, copied or paraphrased.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

/*
 * A list is one Int32Array of levels, the outermost subroutine first. A level is `levelWords(max_locals)` words: the
 * pc its subroutine starts at (the target of the jsr that entered it), then one bit for each local variable, set
 * when the local was read or written since the subroutine was entered. A method with no jsr only ever has the
 * empty list, NO_SUBROUTINES.
 *
 * What a level means, and what flow.ts proves with it. A subroutine S in the list of a frame says: there is one
 * activation of S (one execution of a jsr S) that this code is in, every slot of the frame typed "return address
 * of S" holds the address after that very jsr, and every local whose bit is clear in S's level still holds the
 * value it had when that jsr ran. A level may always be dropped: that only forgets. So two lists merge to the
 * subroutines both hold (in the order both have them), and nothing in the proof needs the lists to be prefixes of
 * each other.
 */

/** The list of an instruction that is inside no subroutine. */
export const NO_SUBROUTINES = new Int32Array(0);

/**
 * What `mergeLists` reports beside its result: whether the kept list changed, the work it did, and whether the two
 * lists held two subroutines in opposite orders (which the flow never produces: the caller refuses the method).
 */
export interface ListMerge {
  changed: boolean;
  work: number;
  inverted: boolean;
}

/** The words one level of a list takes in a method of `maxLocals` local variables. */
export function levelWords(maxLocals: number): number {
  return 1 + ((maxLocals + 31) >>> 5);
}

/** The level of the subroutine that starts at `sub` in `list` (0 is the outermost); -1 when the list has it not. */
export function subroutineAt(list: Int32Array, level: number, sub: number): number {
  for (let at = 0, i = 0; at < list.length; at += level, i++) if (list[at] === sub) return i;
  return -1;
}

/** Marks `local` as touched in every level of `list`, in place; whether any level had it clear. */
export function touchLocal(list: Int32Array, level: number, local: number): boolean {
  const word = 1 + (local >>> 5);
  const bit = 1 << (local & 31);
  let fresh = false;
  for (let at = 0; at < list.length; at += level) {
    const had = list[at + word]!;
    if ((had & bit) === 0) {
      list[at + word] = had | bit;
      fresh = true;
    }
  }
  return fresh;
}

/** Whether `local` is marked as touched in level `index` of `list`. */
export function touched(list: Int32Array, level: number, index: number, local: number): boolean {
  return (list[index * level + 1 + (local >>> 5)]! & (1 << (local & 31))) !== 0;
}

/**
 * The list of the first instruction of the subroutine that starts at `sub`, entered by a jsr whose own list is
 * `list`: that list, and after it a level for the subroutine with no local touched. A new array; `list` is left as
 * it is. The caller has seen that `list` does not hold the subroutine already.
 */
export function enterSubroutine(list: Int32Array, level: number, sub: number): Int32Array {
  const out = new Int32Array(list.length + level);
  out.set(list);
  out[list.length] = sub;
  return out;
}

/**
 * The list of the instruction after a jsr, reached by the ret that ends the activation the jsr began: the levels of
 * the jsr's own list `site` whose subroutine the ret's list `ret` holds before level `index` (the subroutine
 * returned from), each with the locals the subroutine touched (level `index` of `ret`) added to its own, since
 * whatever the subroutine touched was touched inside every subroutine the jsr was in. A subroutine of the jsr's list
 * that the ret's list has not before the one returned from was abandoned, or entered again, on some path through
 * the subroutine: it is dropped. A new array; `work.work` is what it cost.
 */
export function leaveByRet(ret: Int32Array, site: Int32Array, level: number, index: number, work: ListMerge): Int32Array {
  work.changed = false;
  work.work = 1;
  if (site.length === 0) return NO_SUBROUTINES;
  const from = index * level;
  const out = new Int32Array(site.length);
  let at = 0;
  for (let k = 0; k < site.length; k += level) {
    let q = 0;
    while (q < from && ret[q] !== site[k]) q += level;
    work.work += q / level + level;
    if (q >= from) continue;
    out[at] = site[k]!;
    for (let w = 1; w < level; w++) out[at + w] = site[k + w]! | ret[from + w]!;
    at += level;
  }
  return at === 0 ? NO_SUBROUTINES : at === out.length ? out : out.slice(0, at);
}

/**
 * Merges the list `incoming` of a path into the list `kept` where paths meet: the subroutines both lists hold, in
 * the order both hold them (a subroutine of `kept` that `incoming` has only before one already taken is dropped),
 * each with the locals either list has touched. A subroutine only one path is inside is dropped: on the other path
 * there is no activation of it to return from. The result is `kept` itself, changed in place, when every one of its
 * levels stays; otherwise a new, shorter array. `out.changed` says whether the result differs from `kept` as it
 * was, and `out.work` what the merge cost in the verifier's unit of work. `out.inverted` is set when a subroutine
 * was dropped because the lists have it and another in opposite orders: the merge then depends on which list was
 * kept, and the caller must not go on.
 */
export function mergeLists(kept: Int32Array, incoming: Int32Array, level: number, out: ListMerge): Int32Array {
  out.changed = false;
  out.inverted = false;
  out.work = kept.length + 1;
  if (kept.length === 0) return kept;
  const depth = kept.length / level;
  const deep = incoming.length / level;
  /** For each level of `kept`, the level of `incoming` with the same subroutine; -1 when it is dropped. */
  const pair = new Int32Array(depth);
  let stay = 0;
  let from = 0;
  for (let k = 0; k < depth; k++) {
    const sub = kept[k * level]!;
    let q = from;
    while (q < deep && incoming[q * level] !== sub) q++;
    out.work += q - from + 1;
    if (q < deep) {
      pair[k] = q;
      from = q + 1;
      stay++;
    } else {
      pair[k] = -1;
      // dropped: is it because the other list has it in another place?
      for (q = 0; q < from; q++) if (incoming[q * level] === sub) out.inverted = true;
      out.work += from;
    }
  }
  if (stay === depth) {
    for (let k = 0; k < depth; k++) {
      const a = k * level;
      const b = pair[k]! * level;
      for (let w = 1; w < level; w++) {
        const had = kept[a + w]!;
        const all = had | incoming[b + w]!;
        if (all !== had) {
          kept[a + w] = all;
          out.changed = true;
        }
      }
    }
    return kept;
  }
  out.changed = true;
  if (stay === 0) return NO_SUBROUTINES;
  const merged = new Int32Array(stay * level);
  for (let k = 0, at = 0; k < depth; k++) {
    if (pair[k]! < 0) continue;
    const a = k * level;
    const b = pair[k]! * level;
    merged[at] = kept[a]!;
    for (let w = 1; w < level; w++) merged[at + w] = kept[a + w]! | incoming[b + w]!;
    at += level;
  }
  return merged;
}
