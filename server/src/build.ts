// SPDX-License-Identifier: LGPL-3.0-or-later
import type { BuildInfo } from '@seikou/nas/build-info';

declare const __SEIKOU_BUILD__: BuildInfo | undefined;

/**
 * This server's build, written in by `server/build.mjs` from `scripts/build-info.ts` when the bundle is made; run
 * unbundled (the tests, `tsx`), it is a dev build of unknown commit.
 */
export const SERVER_BUILD: BuildInfo =
  typeof __SEIKOU_BUILD__ === 'undefined' ? { version: '0.0.0', channel: 'dev', commit: 'unknown', commitsSince: 0 } : __SEIKOU_BUILD__;
