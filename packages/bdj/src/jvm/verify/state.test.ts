/*
 * Original code for Seikou: the verifier's slot types, their merge and assignability, on a hand-made hierarchy.
 * Written from the Java Virtual Machine Specification, Java SE 8 edition (4.10.1.2, 4.10.2.2), only.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { describe, expect, it } from 'vitest';
import { handFacts } from '../../../../../tests/helpers/verify-facts';
import type { ClassInfo } from './types';
import {
  ClassTable, T_DOUBLE, T_DOUBLE2, T_FLOAT, T_INT, T_LONG, T_LONG2, T_NULL, T_TOP, T_UNINIT_THIS, assignable, assignableName, isClassWord,
  deadWord, isAddressWord, isReturnWord, isUninitWord, mergeWord, returnWord, uninitWord, wordPayload,
} from './state';

const HIERARCHY = {
  'p/Number': {},
  'p/Integer': { superName: 'p/Number' },
  'p/Long': { superName: 'p/Number' },
  'p/Small': { superName: 'p/Integer' },
  'p/Text': {},
  'p/Comparable': { isInterface: true },
  'p/Runnable': { isInterface: true },
  'p/Gone': { opaque: true },
  'p/Gone2': { opaque: true },
};

const table = (unloaded: readonly string[] = []): { classes: ClassTable; facts: ReturnType<typeof handFacts> } => {
  const facts = handFacts(HIERARCHY, unloaded);
  return { classes: new ClassTable(facts), facts };
};
const info = (facts: ReturnType<typeof handFacts>, name: string): ClassInfo => facts.lookup(name) as ClassInfo;

describe('slot types', () => {
  it('are distinct words, and the tagged ones carry their payload', () => {
    const plain = [T_TOP, T_INT, T_FLOAT, T_LONG, T_LONG2, T_DOUBLE, T_DOUBLE2, T_NULL, T_UNINIT_THIS];
    expect(new Set(plain).size).toBe(plain.length);
    const { classes } = table();
    const c = classes.word('p/Integer');
    expect(isClassWord(c)).toBe(true);
    expect(classes.nameOf(c)).toBe('p/Integer');
    expect(classes.word('p/Integer')).toBe(c);
    expect(isUninitWord(uninitWord(65535)) && wordPayload(uninitWord(65535)) === 65535).toBe(true);
    expect(isReturnWord(returnWord(12)) && wordPayload(returnWord(12)) === 12).toBe(true);
    expect(isClassWord(uninitWord(3)) || isClassWord(returnWord(3)) || isUninitWord(c) || isReturnWord(c)).toBe(false);
    for (const w of plain) expect(isClassWord(w) || isUninitWord(w) || isReturnWord(w)).toBe(false);
    expect((c | 0) === c && (uninitWord(9) | 0) === uninitWord(9) && (returnWord(9) | 0) === returnWord(9)).toBe(true);
  });
});

describe('mergeWord', () => {
  it('gives two sibling classes their common superclass', () => {
    const { classes } = table();
    expect(classes.nameOf(mergeWord(classes.word('p/Integer'), classes.word('p/Long'), classes))).toBe('p/Number');
    expect(classes.nameOf(mergeWord(classes.word('p/Small'), classes.word('p/Long'), classes))).toBe('p/Number');
    expect(classes.nameOf(mergeWord(classes.word('p/Small'), classes.word('p/Integer'), classes))).toBe('p/Integer');
    expect(classes.nameOf(mergeWord(classes.word('p/Integer'), classes.word('p/Text'), classes))).toBe('java/lang/Object');
    expect(classes.needed).toBeNull();
  });

  it('gives a class and an interface Object, and two interfaces Object', () => {
    const { classes } = table();
    expect(classes.nameOf(mergeWord(classes.word('p/Integer'), classes.word('p/Comparable'), classes))).toBe('java/lang/Object');
    expect(classes.nameOf(mergeWord(classes.word('p/Runnable'), classes.word('p/Comparable'), classes))).toBe('java/lang/Object');
    expect(classes.nameOf(mergeWord(classes.word('p/Comparable'), classes.word('p/Comparable'), classes))).toBe('p/Comparable');
  });

  it('gives an int and a reference an unusable value, and any two different primitives', () => {
    const { classes } = table();
    expect(mergeWord(T_INT, classes.word('p/Integer'), classes)).toBe(T_TOP);
    expect(mergeWord(T_NULL, T_INT, classes)).toBe(T_TOP);
    expect(mergeWord(T_INT, T_FLOAT, classes)).toBe(T_TOP);
    expect(mergeWord(T_LONG, T_DOUBLE, classes)).toBe(T_TOP);
    expect(mergeWord(T_LONG2, T_DOUBLE2, classes)).toBe(T_TOP);
    expect(mergeWord(T_INT, T_INT, classes)).toBe(T_INT);
    expect(mergeWord(T_TOP, T_INT, classes)).toBe(T_TOP);
  });

  it('gives two different uninitialised objects an unusable value, and the same one itself', () => {
    const { classes } = table();
    expect(mergeWord(uninitWord(4), uninitWord(9), classes)).toBe(T_TOP);
    expect(mergeWord(uninitWord(4), uninitWord(4), classes)).toBe(uninitWord(4));
    expect(mergeWord(uninitWord(4), T_UNINIT_THIS, classes)).toBe(T_TOP);
    expect(mergeWord(uninitWord(4), classes.word('p/Integer'), classes)).toBe(T_TOP);
    expect(mergeWord(uninitWord(4), T_NULL, classes)).toBe(T_TOP);
    expect(mergeWord(T_UNINIT_THIS, T_UNINIT_THIS, classes)).toBe(T_UNINIT_THIS);
  });

  it('keeps a return address by its subroutine: a dead one of the same wins, another subroutine has nothing in common', () => {
    const { classes } = table();
    expect(mergeWord(returnWord(4), returnWord(9), classes)).toBe(T_TOP);
    expect(mergeWord(returnWord(4), deadWord(9), classes)).toBe(T_TOP);
    expect(mergeWord(deadWord(4), deadWord(9), classes)).toBe(T_TOP);
    expect(mergeWord(returnWord(4), deadWord(4), classes)).toBe(deadWord(4));
    expect(mergeWord(deadWord(4), returnWord(4), classes)).toBe(deadWord(4));
    expect(mergeWord(deadWord(4), deadWord(4), classes)).toBe(deadWord(4));
    expect(mergeWord(deadWord(4), T_NULL, classes)).toBe(T_TOP);
    expect(isAddressWord(deadWord(4)) && isAddressWord(returnWord(4)) && !isReturnWord(deadWord(4)) && !isAddressWord(T_NULL)).toBe(true);
    expect(wordPayload(deadWord(4))).toBe(4);
    expect(mergeWord(returnWord(4), returnWord(4), classes)).toBe(returnWord(4));
    expect(mergeWord(returnWord(4), uninitWord(4), classes)).toBe(T_TOP);
  });

  it('keeps a class merged with null, and null with null', () => {
    const { classes } = table();
    const c = classes.word('p/Text');
    expect(mergeWord(T_NULL, c, classes)).toBe(c);
    expect(mergeWord(c, T_NULL, classes)).toBe(c);
    expect(mergeWord(T_NULL, T_NULL, classes)).toBe(T_NULL);
  });

  it('merges arrays by component', () => {
    const { classes } = table();
    const m = (a: string, b: string): string => classes.nameOf(mergeWord(classes.word(a), classes.word(b), classes));
    expect(m('[Lp/Integer;', '[Lp/Long;')).toBe('[Lp/Number;');
    expect(m('[[Lp/Integer;', '[[Lp/Long;')).toBe('[[Lp/Number;');
    expect(m('[I', '[F')).toBe('java/lang/Object');
    expect(m('[[I', '[[F')).toBe('[Ljava/lang/Object;');
    expect(m('[I', '[Lp/Text;')).toBe('java/lang/Object');
    expect(m('[[Lp/Text;', '[Lp/Text;')).toBe('[Ljava/lang/Object;');
    expect(m('[[I', '[I')).toBe('java/lang/Object');
    expect(m('[I', 'p/Text')).toBe('java/lang/Object');
    expect(m('[Lp/Integer;', '[Lp/Comparable;')).toBe('[Ljava/lang/Object;');
    expect(m('[I', '[I')).toBe('[I');
    expect(classes.needed).toBeNull();
  });

  it('gives an opaque class and another class the other class, as null does', () => {
    const { classes } = table();
    const merged = (a: string, b: string): string => classes.nameOf(mergeWord(classes.word(a), classes.word(b), classes));
    expect([merged('p/Gone', 'p/Integer'), merged('p/Integer', 'p/Gone')]).toEqual(['p/Integer', 'p/Integer']);
    expect([merged('p/Gone', 'p/Comparable'), merged('p/Comparable', 'p/Gone')]).toEqual(['p/Comparable', 'p/Comparable']);
    expect([merged('p/Gone', 'java/lang/Object'), merged('p/Gone', 'p/Gone')]).toEqual(['java/lang/Object', 'p/Gone']);
    // two opaque classes: one of them, the same whichever path came first, so that a loop's merge settles
    expect([merged('p/Gone', 'p/Gone2'), merged('p/Gone2', 'p/Gone')]).toEqual(['p/Gone', 'p/Gone']);
    expect([merged('[Lp/Gone;', '[Lp/Text;'), merged('[Lp/Text;', '[Lp/Gone;')]).toEqual(['[Lp/Text;', '[Lp/Text;']);
  });

  it('names the class it needs loaded, and loads nothing for equal names or Object', () => {
    const { classes, facts } = table(['p/Long']);
    const obj = classes.word('java/lang/Object');
    expect(mergeWord(classes.word('p/Long'), classes.word('p/Long'), classes)).toBe(classes.word('p/Long'));
    expect(mergeWord(classes.word('p/Long'), obj, classes)).toBe(obj);
    expect(classes.needed).toBeNull();
    expect(facts.asked).toEqual([]);
    mergeWord(classes.word('p/Integer'), classes.word('p/Long'), classes);
    expect(classes.needed).toBe('p/Long');
    classes.needed = null;
    facts.load('p/Long');
    expect(classes.nameOf(mergeWord(classes.word('p/Integer'), classes.word('p/Long'), classes))).toBe('p/Number');
    expect(classes.needed).toBeNull();
  });
});

describe('assignable', () => {
  it('follows the superclass chain to a class target', () => {
    const { classes, facts } = table();
    expect(assignable(classes.word('p/Small'), info(facts, 'p/Number'), classes)).toBe(true);
    expect(assignable(classes.word('p/Integer'), info(facts, 'p/Integer'), classes)).toBe(true);
    expect(assignable(classes.word('p/Number'), info(facts, 'p/Integer'), classes)).toBe(false);
    expect(assignable(classes.word('p/Text'), info(facts, 'p/Number'), classes)).toBe(false);
    expect(assignable(T_NULL, info(facts, 'p/Number'), classes)).toBe(true);
    expect(assignable(T_INT, info(facts, 'java/lang/Object'), classes)).toBe(false);
    expect(assignable(uninitWord(3), info(facts, 'java/lang/Object'), classes)).toBe(false);
    expect(assignable(T_UNINIT_THIS, info(facts, 'java/lang/Object'), classes)).toBe(false);
  });

  it('takes any object of a class for an interface, and of arrays those of a primitive type', () => {
    const { classes, facts } = table();
    expect(assignable(classes.word('p/Text'), info(facts, 'p/Comparable'), classes)).toBe(true);
    expect(assignable(classes.word('[I'), info(facts, 'p/Comparable'), classes)).toBe(true);
    expect(assignable(classes.word('[Lp/Text;'), info(facts, 'p/Comparable'), classes)).toBe(false);
    expect(assignable(classes.word('[[I'), info(facts, 'p/Comparable'), classes)).toBe(false);
    expect(assignableName('[[Lp/Text;', '[Lp/Comparable;', classes)).toBe(false);
    expect(assignableName('[Lp/Text;', '[Lp/Comparable;', classes)).toBe(true);
    expect(assignable(classes.word('p/Comparable'), info(facts, 'p/Text'), classes)).toBe(false);
    expect(assignable(classes.word('p/Comparable'), info(facts, 'java/lang/Object'), classes)).toBe(true);
  });

  it('compares arrays by component', () => {
    const { classes } = table();
    expect(assignableName('[Lp/Small;', '[Lp/Number;', classes)).toBe(true);
    expect(assignableName('[Lp/Number;', '[Lp/Small;', classes)).toBe(false);
    expect(assignableName('[[Lp/Small;', '[Ljava/lang/Object;', classes)).toBe(true);
    expect(assignableName('[I', '[Ljava/lang/Object;', classes)).toBe(false);
    expect(assignableName('[I', '[F', classes)).toBe(false);
    expect(assignableName('[I', '[I', classes)).toBe(true);
    expect(assignableName('[I', 'java/lang/Object', classes)).toBe(true);
    expect(assignableName('[I', 'p/Text', classes)).toBe(false);
    expect(assignableName('p/Text', '[I', classes)).toBe(false);
    expect(assignableName('[Lp/Text;', '[Lp/Comparable;', classes)).toBe(true);
  });

  it('takes a value of an opaque class as any class, as null is, and lets only null or such a value be one', () => {
    const { classes, facts } = table();
    for (const to of ['p/Gone', 'java/lang/Object', 'p/Text', 'p/Small', 'p/Comparable', 'p/Gone2']) {
      expect(assignable(classes.word('p/Gone'), info(facts, to), classes), to).toBe(true);
    }
    for (const from of ['p/Text', 'p/Small', 'java/lang/Object', '[I', '[Lp/Gone;']) {
      expect(assignable(classes.word(from), info(facts, 'p/Gone'), classes), from).toBe(false);
    }
    expect(assignable(T_NULL, info(facts, 'p/Gone'), classes)).toBe(true);
    expect(assignable(T_INT, info(facts, 'p/Gone'), classes)).toBe(false);
    expect(assignableName('p/Gone', 'p/Text', classes)).toBe(true);
    expect(assignableName('p/Text', 'p/Gone', classes)).toBe(false);
    expect(assignableName('[Lp/Gone;', '[Lp/Text;', classes)).toBe(true);
    expect(assignableName('[Lp/Text;', '[Lp/Gone;', classes)).toBe(false);
  });

  it('answers unloaded, naming the class, only when the answer depends on it', () => {
    const { classes, facts } = table(['p/Small', 'p/Number']);
    expect(assignableName('p/Small', 'p/Small', classes)).toBe(true);
    expect(assignableName('p/Small', 'java/lang/Object', classes)).toBe(true);
    expect(facts.asked).toEqual([]);
    expect(assignableName('p/Small', 'p/Number', classes)).toBe('unloaded');
    expect(classes.needed).toBe('p/Number');
    classes.needed = null;
    facts.load('p/Number');
    expect(assignableName('p/Small', 'p/Number', classes)).toBe('unloaded');
    expect(classes.needed).toBe('p/Small');
    classes.needed = null;
    facts.load('p/Small');
    expect(assignableName('p/Small', 'p/Number', classes)).toBe(true);
    // an interface target is loaded, the value's class is not
    const other = table(['p/Text']);
    expect(assignableName('p/Text', 'p/Comparable', other.classes)).toBe(true);
    expect(other.facts.asked).toEqual(['p/Comparable']);
  });
});

describe('ClassTable: types by number', () => {
  it('gives equal names one word, and an array type its component\'s', () => {
    const { classes } = table();
    const text = classes.word('p/Text');
    const texts = classes.word('[Lp/Text;');
    const grid = classes.word('[[Lp/Text;');
    expect(classes.word('[[Lp/Text;')).toBe(grid);
    expect([classes.component(grid), classes.component(texts), classes.component(text)]).toEqual([texts, text, 0]);
    expect([classes.arrayOf(text), classes.arrayOf(texts)]).toEqual([texts, grid]);
    expect([classes.isArray(grid), classes.isArray(text)]).toEqual([true, false]);
    expect([classes.dimensions(grid), classes.dimensions(texts), classes.dimensions(text)]).toEqual([2, 1, 0]);
    // a primitive component is no class word, and arrays of two primitives differ
    const ints = classes.word('[I');
    expect([classes.component(ints), classes.isArray(ints), classes.dimensions(classes.word('[[J'))]).toEqual([0, true, 2]);
    expect(classes.component(classes.word('[[I'))).toBe(ints);
    expect(classes.word('[J')).not.toBe(ints);
    expect(classes.object).toBe(classes.word('java/lang/Object'));
  });

  it('names an array type it made from its component, and finds it again by that name', () => {
    const { classes } = table();
    const made = classes.arrayOf(classes.arrayOf(classes.word('p/Integer')));
    expect(classes.nameOf(made)).toBe('[[Lp/Integer;');
    expect(classes.word('[[Lp/Integer;')).toBe(made);
    const longs = classes.arrayOf(classes.word('[J'));
    expect(classes.nameOf(longs)).toBe('[[J');
    // a merge's result is such a type
    const merged = mergeWord(classes.word('[[Lp/Integer;'), classes.word('[[Lp/Long;'), classes);
    expect(classes.nameOf(merged)).toBe('[[Lp/Number;');
    expect(classes.word('[[Lp/Number;')).toBe(merged);
  });

  it('finds a class the facts gave by the class itself, and counts a name once', () => {
    const { classes, facts } = table();
    const number = info(facts, 'p/Number');
    const word = classes.wordOf(number);
    expect(word).toBe(classes.word('p/Number'));
    const before = classes.steps;
    expect(classes.wordOf(number)).toBe(word);
    expect(classes.word('p/Number')).toBe(word);
    expect(classes.steps).toBe(before);
    // a check between two types costs the same whatever their names' length, once both were read
    const long = `p/${'n'.repeat(5000)}`;
    const a = classes.word(`[[[L${long}a;`);
    const b = classes.word(`[[[L${long}b;`);
    expect(b).not.toBe(a);
    expect(classes.steps - before).toBeGreaterThan(4 * 5000);
    const read = classes.steps;
    expect(assignableName('[[[Lp/Integer;', '[[[Lp/Number;', classes)).toBe(true);
    const short = classes.steps - read;
    const then = classes.steps;
    mergeWord(a, a, classes);
    expect(classes.steps).toBe(then);
    expect(short).toBeLessThan(200);
  });
});

describe('what the facts answer', () => {
  const mk = (name: string, superclass: ClassInfo | null, extra: Partial<ClassInfo> = {}): ClassInfo => ({ name, isInterface: false, superclass, component: null, opaque: false, ...extra });
  const OBJECT_INFO = mk('java/lang/Object', null);
  const tableOf = (infos: readonly ClassInfo[]): ClassTable => {
    const by = new Map<string, ClassInfo>([[OBJECT_INFO.name, OBJECT_INFO], ...infos.map((i) => [i.name, i] as const)]);
    return new ClassTable({ lookup: (name) => by.get(name) ?? 'unloaded', protectedIn: () => null });
  };

  it('is not refused while it has the shape of classes', () => {
    const { classes } = table();
    mergeWord(classes.word('p/Small'), classes.word('p/Long'), classes);
    assignableName('p/Small', 'p/Number', classes);
    mergeWord(classes.word('p/Gone'), classes.word('p/Runnable'), classes);
    expect(classes.refused).toBeNull();
  });

  it('never makes an array type of a superclass: the merge is refused, and is Object at most', () => {
    for (const array of ['[I', '[Lp/Q;', '[[J']) {
      const named = mk(array, OBJECT_INFO);
      const classes = tableOf([named, mk('p/X', named), mk('p/W', named)]);
      const merged = mergeWord(classes.word('p/X'), classes.word('p/W'), classes);
      expect(classes.refused, array).not.toBeNull();
      expect(merged === 0 || merged === classes.object, array).toBe(true);
      expect(classes.needed).toBeNull();
    }
  });

  it('never takes a class the caller hands it for an array type', () => {
    const named = mk('[I', OBJECT_INFO);
    const classes = tableOf([]);
    expect(assignable(classes.word('[I'), named, classes)).toBe(false);
    expect(classes.refused).not.toBeNull();
    const again = tableOf([]);
    expect(again.wordOf(named)).toBe(again.object);
    expect(again.refused).not.toBeNull();
    expect(again.wordOf(mk('p/K', OBJECT_INFO))).toBe(again.word('p/K'));
  });

  it('refuses a chain that does not end, without walking it for ever, and one with an interface or an opaque class on it', () => {
    const loop: { -readonly [K in keyof ClassInfo]: ClassInfo[K] } = mk('p/Loop', null);
    loop.superclass = loop;
    for (const up of [loop, mk('p/I', OBJECT_INFO, { isInterface: true }), mk('p/Gone', null, { opaque: true }), mk('p/Rootless', null)]) {
      const classes = tableOf([up, mk('p/X', up), mk('p/W', OBJECT_INFO)]);
      expect(assignableName('p/X', 'p/W', classes), up.name).toBe('unloaded');
      expect(classes.refused, up.name).not.toBeNull();
      expect(classes.needed, up.name).toBeNull();
    }
  });

  it('refuses a class answered under another name', () => {
    const w = mk('p/W', OBJECT_INFO);
    const classes = new ClassTable({ lookup: () => w, protectedIn: () => null });
    expect(classes.lookup('p/X')).toBeNull();
    expect(classes.refused).not.toBeNull();
  });

  it('refuses a class whose fields contradict each other', () => {
    const text = mk('p/Text', OBJECT_INFO);
    const contradictions: readonly ClassInfo[] = [
      mk('p/G', null, { opaque: true, isInterface: true }),
      mk('p/G', text, { isInterface: true }),
      mk('p/G', null, { isInterface: true }),
      mk('p/G', OBJECT_INFO, { component: text }),
      mk('p/G', null, { opaque: true, component: text }),
      mk('java/lang/Object', null, { opaque: true }),
      mk('java/lang/Object', null, { isInterface: true }),
      mk('[I', null, { opaque: true }),
      mk('p/G', OBJECT_INFO, { opaque: true }),
    ];
    for (const [i, g] of contradictions.entries()) {
      const classes = tableOf([text]);
      expect(classes.admit(g, null), String(i)).toBe(false);
      expect(classes.refused, String(i)).not.toBeNull();
    }
    for (const g of [mk('p/G', OBJECT_INFO, { isInterface: true }), mk('p/G', null, { opaque: true }), mk('a.b', null, { opaque: true }), mk('p/G', text)]) {
      const classes = tableOf([text]);
      expect(classes.admit(g, null), g.name).toBe(true);
      expect(classes.refused).toBeNull();
    }
  });

  it('refuses a merge over a chain that changed after it was admitted: an opaque class or an interface on it, or no end', () => {
    type Loose = { -readonly [K in keyof ClassInfo]: ClassInfo[K] };
    const gone = mk('p/Gone', null, { opaque: true });
    const iface = mk('p/I', OBJECT_INFO, { isInterface: true });
    for (const what of ['opaque', 'interface', 'cycle', 'cycle above'] as const) {
      const up = mk('p/Up', OBJECT_INFO);
      const x: Loose = mk('p/X', up);
      const w: Loose = mk('p/W', up);
      const classes = tableOf([up, x, w, gone, iface]);
      expect(classes.lookup('p/X')).toBe(x);
      expect(classes.lookup('p/W')).toBe(w);
      expect(classes.lookup('p/Gone')).toBe(gone);
      expect(classes.lookup('p/I')).toBe(iface);
      if (what === 'cycle') x.superclass = x;
      else if (what === 'cycle above') (up as Loose).superclass = up;
      else x.superclass = w.superclass = what === 'opaque' ? gone : iface;
      const merged = mergeWord(classes.word('p/X'), classes.word('p/W'), classes);
      expect(classes.refused, what).not.toBeNull();
      expect(merged === 0 || merged === classes.object, what).toBe(true);
      // and assignability over the same chain ends
      const again = tableOf([up, x, w, gone, iface]);
      if (what.startsWith('cycle')) {
        again.lookup('p/W');
        const sound = mk('p/Up2', OBJECT_INFO);
        x.superclass = sound;
        again.lookup('p/X');
        x.superclass = x;
        expect(assignable(again.word('p/X'), w, again), what).not.toBe(true);
        expect(again.refused, what).not.toBeNull();
      }
    }
  });
});
