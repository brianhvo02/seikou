/*
 * Original code for Seikou: the BD-J C module's bytes for tests, read from the repository (Node only).
 *
 * Copyright (C) 2026 Seikou contributors
 *
 * SPDX-License-Identifier: LGPL-3.0-or-later
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The committed packages/bdj/native/bdj.wasm, as `loadNativeModule` takes it. */
export function readNativeModule(): Uint8Array<ArrayBuffer> {
  return new Uint8Array(readFileSync(fileURLToPath(new URL('../../packages/bdj/native/bdj.wasm', import.meta.url))));
}
