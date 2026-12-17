/*
 * Original code for Seikou: the loading constraints of the BD-J virtual machine (JVM Specification, Java SE 8, §5.3.4),
 * which keep a class name meaning one class on both sides of every link between two class loaders. Written from the
 * Java Virtual Machine Specification only.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { JObject } from './values';

/** A class loader as the table keys it: a Java class loader, or null for the bootstrap loader. */
type LoaderKey = JObject | null;

/** What the bootstrap loader gives a name: its class, `none` when it can never load one, null when not decided yet. */
export type BootAnswer = object | 'none' | null;

/**
 * One set of loaders that must give a name the same class (§5.3.4's equalities, closed under transitivity), with the
 * class one of them has given it, if any, and whether the bootstrap loader is in the set and can never load the name.
 * A set is never changed once loaders point to it, but for `cls` being filled in: a merge makes a new one, so that a
 * batch of records can be undone.
 */
interface Group {
  readonly loaders: ReadonlySet<LoaderKey>;
  cls: object | null;
  readonly none: boolean;
}

/** The names in a descriptor (§4.3) that a loading constraint is about: each class name, an array's element class's included. */
export function descriptorNames(desc: string): string[] {
  const names: string[] = [];
  for (let i = desc.indexOf('L'); i >= 0; i = desc.indexOf('L', i)) {
    const end = desc.indexOf(';', i);
    if (end < 0) break;
    names.push(desc.slice(i + 1, end));
    i = end + 1;
  }
  return names;
}

const external = (name: string): string => name.replace(/\//g, '.');

/**
 * The loading constraints of one JVM (§5.3.4): per class name, the sets of class loaders that must give the name the
 * same class. A constraint is recorded when a field or method reference of a class of one loader resolves to a member
 * a class of another loader declares, and when a method of a class of one loader overrides or implements one a class
 * of another loader declares, for each class name the member's descriptor holds; it is checked then (each loader that
 * already gives the name a class must give the same one) and whenever a loader of the set comes to give the name a
 * class (`defined`).
 *
 * The bootstrap loader's answer for a name is asked of `boot` when it joins a set: it either gives a class, or can
 * never load the name (the boot jars are fixed), or, for the names the class library defines into it at run time,
 * has not decided yet. A set holding a bootstrap loader that can never load its name admits no class at all: a class
 * of that name from any loader of the set would be a value of a class the class library's code was verified as
 * having no instances of (only null fits a slot of it).
 *
 * Its size: one entry per name and loader recorded, names coming from the descriptors of members that resolved or
 * were overridden across loaders and loaders being the defining loaders of linked classes; so it is bounded by what is
 * loaded. A merge copies the smaller set's loaders, at most the number of loaders.
 */
export class LoadingConstraints {
  private readonly byName = new Map<string, Map<LoaderKey, Group>>();

  /**
   * `lookup` answers the class a Java class loader has defined or loaded under a name (null for none yet); `boot` answers
   * for the bootstrap loader (BootAnswer).
   */
  constructor(
    private readonly lookup: (loader: JObject, name: string) => object | null,
    private readonly boot: (name: string) => BootAnswer,
  ) {}

  /**
   * Records that `a` and `b` must give `name` the same class. Answers the violation's text, or null; on a violation
   * nothing is recorded.
   */
  record(name: string, a: LoaderKey, b: LoaderKey): string | null {
    return this.recordAll([[name, a, b]]);
  }

  /**
   * Records each `[name, a, b]` as `record` does, all or none: on the first violation every one recorded by this call
   * is undone and the violation's text answered. `fresh`, when given, is a class about to be defined by its loader
   * under its name: a set that would hold it and already gives the name a class, or admits none, is a violation too.
   */
  recordAll(pairs: readonly (readonly [string, LoaderKey, LoaderKey])[], fresh?: { readonly name: string; readonly loader: LoaderKey }): string | null {
    return this.recordUndoable(pairs, fresh).violation;
  }

  /**
   * `recordAll`, answering as well a function that undoes what it recorded (nothing, after a violation), for a caller
   * whose own work may still fail after it. Whatever is thrown while the pairs are recorded (the bootstrap loader's
   * answer may be out of memory) undoes them before it goes on.
   */
  recordUndoable(
    pairs: readonly (readonly [string, LoaderKey, LoaderKey])[],
    fresh?: { readonly name: string; readonly loader: LoaderKey },
  ): { readonly violation: string | null; readonly undo: () => void } {
    const log: [Map<LoaderKey, Group>, LoaderKey, Group | undefined][] = [];
    const undo = (): void => {
      for (let i = log.length - 1; i >= 0; i--) {
        const [map, loader, was] = log[i]!;
        if (was === undefined) map.delete(loader);
        else map.set(loader, was);
      }
      log.length = 0;
    };
    let violation: string | null = null;
    try {
      for (const [name, a, b] of pairs) {
        if (a === b) continue;
        violation = this.merge(name, a, b, log);
        if (violation !== null) break;
      }
      if (violation === null && fresh !== undefined) violation = this.defined(fresh.name, fresh.loader, null);
    } catch (e) {
      undo();
      throw e;
    }
    if (violation !== null) undo();
    return { violation, undo };
  }

  /**
   * `loader` comes to give `name` the class `cls` (it defined it, or a loader it asked did); null is a class it is about
   * to define, made after this answers. Answers the violation's text, or null: a set of `loader`'s for the name that
   * gives it another class, or admits none. With no violation and a class given, the set gives the name that class from
   * now on.
   */
  defined(name: string, loader: LoaderKey, cls: object | null): string | null {
    const g = this.byName.get(name)?.get(loader);
    if (g === undefined) return null;
    if (g.none) return `loader constraint violated: ${external(name)} is a class the class library cannot load, linked to code that names it`;
    if (g.cls !== null && g.cls !== cls) return `loader constraint violated: ${external(name)} is not the same class to two class loaders`;
    if (cls !== null) g.cls = cls;
    return null;
  }

  /** The Java class loaders the table names (roots of the collector, as the loader's own table of loaders is). */
  *loaders(): Generator<JObject> {
    const seen = new Set<JObject>();
    for (const map of this.byName.values()) {
      for (const l of map.keys()) {
        if (l === null || seen.has(l)) continue;
        seen.add(l);
        yield l;
      }
    }
  }

  /** How many entries (name and loader) the table holds. */
  get size(): number {
    let n = 0;
    for (const map of this.byName.values()) n += map.size;
    return n;
  }

  /** What `loader` gives `name` now. */
  private current(name: string, loader: LoaderKey): { cls: object | null; none: boolean } {
    if (loader !== null) return { cls: this.lookup(loader, name), none: false };
    const b = this.boot(name);
    return b === 'none' ? { cls: null, none: true } : { cls: b, none: false };
  }

  private merge(name: string, a: LoaderKey, b: LoaderKey, undo: [Map<LoaderKey, Group>, LoaderKey, Group | undefined][]): string | null {
    let map = this.byName.get(name);
    if (map === undefined) this.byName.set(name, (map = new Map()));
    const ga = map.get(a) ?? this.single(name, a);
    const gb = map.get(b) ?? this.single(name, b);
    if (ga === gb) return null;
    if ((ga.none && gb.cls !== null) || (gb.none && ga.cls !== null)) {
      return `loader constraint violated: ${external(name)} is a class the class library cannot load, linked to code that names it`;
    }
    if (ga.cls !== null && gb.cls !== null && ga.cls !== gb.cls) {
      return `loader constraint violated: ${external(name)} is not the same class to two class loaders`;
    }
    const loaders = new Set(ga.loaders);
    for (const l of gb.loaders) loaders.add(l);
    const merged: Group = { loaders, cls: ga.cls ?? gb.cls, none: ga.none || gb.none };
    for (const l of loaders) {
      undo.push([map, l, map.get(l)]);
      map.set(l, merged);
    }
    return null;
  }

  private single(name: string, loader: LoaderKey): Group {
    const { cls, none } = this.current(name, loader);
    return { loaders: new Set([loader]), cls, none };
  }
}
