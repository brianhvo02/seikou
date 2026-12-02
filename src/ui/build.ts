// SPDX-License-Identifier: LGPL-3.0-or-later
import type { BuildInfo } from '@seikou/nas/build-info';

/** This site's build, written in by `vite.config.ts` from `scripts/build-info.ts` when the site is built. */
export const SITE_BUILD: BuildInfo = __SEIKOU_BUILD__;
