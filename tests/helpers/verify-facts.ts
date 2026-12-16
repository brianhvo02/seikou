/*
 * Original code for Seikou: a hand-made set of class facts for the bytecode verifier's unit tests.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */
import type { ClassFacts, ClassInfo } from '@seikou/bdj/jvm/verify/types';

/** One class of a hand-made hierarchy. */
export interface HandClass {
  /** The superclass's name; `java/lang/Object` when absent. */
  readonly superName?: string;
  readonly isInterface?: boolean;
  readonly opaque?: boolean;
  /** Its protected members, as `name:descriptor`. */
  readonly protectedMembers?: readonly string[];
}

/** The facts made by `handFacts`: classes can be marked unloaded and loaded again. */
export interface HandFacts extends ClassFacts {
  /** Names `lookup` answers `unloaded` for until `load` is called. */
  readonly unloaded: Set<string>;
  /** The names `lookup` was asked for, in order. */
  readonly asked: string[];
  load(name: string): void;
}

/**
 * Class facts over the given hierarchy (name to class), with `java/lang/Object` and `java/lang/Throwable` always
 * there. A name outside the hierarchy is answered `unloaded` for ever; a name in `unloaded` until it is loaded.
 */
export function handFacts(classes: Readonly<Record<string, HandClass>>, unloaded: readonly string[] = []): HandFacts {
  const all: Record<string, HandClass> = { 'java/lang/Throwable': {}, ...classes };
  const infos = new Map<string, ClassInfo>();
  const object: ClassInfo = { name: 'java/lang/Object', isInterface: false, superclass: null, component: null, opaque: false };
  infos.set(object.name, object);
  const info = (name: string): ClassInfo | null => {
    const hit = infos.get(name);
    if (hit) return hit;
    const c = all[name];
    if (!c) return null;
    const made: ClassInfo = {
      name,
      isInterface: c.isInterface === true,
      superclass: c.opaque ? null : info(c.superName ?? 'java/lang/Object'),
      component: null,
      opaque: c.opaque === true,
    };
    infos.set(name, made);
    return made;
  };
  const pending = new Set(unloaded);
  const asked: string[] = [];
  return {
    unloaded: pending,
    asked,
    load: (name) => void pending.delete(name),
    lookup: (name) => {
      asked.push(name);
      if (pending.has(name)) return 'unloaded';
      return info(name) ?? 'unloaded';
    },
    protectedIn: (owner, name, desc) => {
      for (let c: ClassInfo | null = owner; c !== null; c = c.superclass) {
        if (all[c.name]?.protectedMembers?.includes(`${name}:${desc}`)) return c;
      }
      return null;
    },
  };
}
