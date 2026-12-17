/*
 * Original code for Seikou: the closed set of reason codes a refusal (Jvm.refuse) may carry. A reason is a fixed code,
 * never a name from a class, so a report or a notice can print it as it is.
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import type { LoadFailure } from './loader';
import type { VerifyReason } from './verify/types';

/** Reasons of the access rules at resolution and of the caller tests (kind `access`). */
type AccessReason =
  | 'class-not-accessible' | 'field-not-accessible' | 'method-not-accessible' | 'superclass-not-accessible'
  | 'superinterface-not-accessible' | 'protected-across-loaders' | 'final-field-put' | 'package-access'
  | 'prohibited-package' | 'native-outside-library' | 'unsafe-caller' | 'unsafe-member' | 'handle-internals-caller';

/** Reasons of a member used as the kind it is not (kind `class-change`). */
type ClassChangeReason =
  | 'init-not-declared' | 'interface-methodref-names-class' | 'methodref-names-interface' | 'interface-not-implemented'
  | 'invokestatic-instance' | 'invokevirtual-static' | 'invokespecial-static' | 'invokeinterface-static'
  | 'getfield-static-field' | 'getstatic-instance-field' | 'putfield-static-field' | 'putstatic-instance-field';

/** Reasons of the loading constraints and the boot loader's names (kind `loading-constraint`). */
type ConstraintReason =
  | 'initiated-twice' | 'class-loaded' | 'class-defined' | 'override' | 'field-reference' | 'method-reference'
  | 'library-names-run-time-class' | 'boot-name-held' | 'boot-name-not-generated';

/** Reasons of a final class subclassed or a final method overridden (kind `final`). */
type FinalReason = 'final-class-subclassed' | 'final-method-overridden';

/** Reasons of the tests at the boundary of verified code (kind `verify`, beside the verifier's own). */
type BoundaryReason = 'wrong-return' | 'wrong-argument' | 'wrong-hook-local' | 'unsafe-store-class';

/** Every reason code a refusal may carry: the verifier's, a failed load's, and each rule's. */
export type RefusalReason = VerifyReason | LoadFailure | AccessReason | ClassChangeReason | ConstraintReason | FinalReason | BoundaryReason;

/** Each code once; a key missing or extra is a compile error, so the list cannot fall behind the type. */
const CODES: Readonly<Record<RefusalReason, true>> = {
  // the verifier (VerifyReason)
  structure: true, 'stack-underflow': true, 'stack-overflow': true, 'stack-merge': true, 'local-range': true, 'wrong-type': true,
  'not-assignable': true, uninitialised: true, constructor: true, 'return-kind': true, 'return-type': true, 'handler-type': true,
  protected: true, 'return-address': true, 'recursive-jsr': true, subroutine: true, 'jsr-version': true, unsupported: true,
  // a load that failed (LoadFailure)
  'missing-class': true, 'class-format': true, 'class-circularity': true, 'class-change': true, linkage: true,
  'catch-type-not-class': true, 'load-failed': true,
  // access
  'class-not-accessible': true, 'field-not-accessible': true, 'method-not-accessible': true, 'superclass-not-accessible': true,
  'superinterface-not-accessible': true, 'protected-across-loaders': true, 'final-field-put': true, 'package-access': true,
  'prohibited-package': true, 'native-outside-library': true, 'unsafe-caller': true, 'unsafe-member': true,
  'handle-internals-caller': true,
  // class-change
  'init-not-declared': true, 'interface-methodref-names-class': true, 'methodref-names-interface': true,
  'interface-not-implemented': true, 'invokestatic-instance': true, 'invokevirtual-static': true, 'invokespecial-static': true,
  'invokeinterface-static': true, 'getfield-static-field': true, 'getstatic-instance-field': true, 'putfield-static-field': true,
  'putstatic-instance-field': true,
  // loading-constraint
  'initiated-twice': true, 'class-loaded': true, 'class-defined': true, override: true, 'field-reference': true,
  'method-reference': true, 'library-names-run-time-class': true, 'boot-name-held': true, 'boot-name-not-generated': true,
  // final
  'final-class-subclassed': true, 'final-method-overridden': true,
  // the boundary
  'wrong-return': true, 'wrong-argument': true, 'wrong-hook-local': true, 'unsafe-store-class': true,
};

/** Every reason code a refusal may carry (RefusalReason), for a report that prints only codes it knows. */
export const REFUSAL_REASONS: ReadonlySet<string> = new Set(Object.keys(CODES));
