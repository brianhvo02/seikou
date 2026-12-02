// SPDX-License-Identifier: LGPL-3.0-or-later
import type { BuildInfo } from '@seikou/nas/build-info';

declare global {
  /** The build being made, a `define` in `vite.config.ts` (read it through `SITE_BUILD`). */
  const __SEIKOU_BUILD__: BuildInfo;
}
