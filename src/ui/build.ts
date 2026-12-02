// SPDX-License-Identifier: LGPL-3.0-or-later
import { formatBuild, type BuildInfo } from '@seikou/nas/build-info';

/** This site's build, written in by `vite.config.ts` from `scripts/build-info.ts` when the site is built. */
export const SITE_BUILD: BuildInfo = __SEIKOU_BUILD__;

/**
 * This site's build as people read it (`1.0.0`, `1.0.0 beta · 12 since · 62b33ff`). Formatted here, in the main chunk,
 * so the lazily loaded help screen imports nothing from another shared chunk: WebKit doesn't retry a failed dynamic
 * import whose module graph spans a second chunk, which breaks the help screen's Reload (tests/e2e/help.spec.ts).
 */
export const SITE_VERSION: string = formatBuild(SITE_BUILD);
