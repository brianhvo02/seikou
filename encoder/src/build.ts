// SPDX-License-Identifier: LGPL-3.0-or-later
import { fileURLToPath } from 'node:url';
import type { BuildInfo } from '@seikou/nas/build-info';
import { readBuildInfo } from '../../scripts/build-info';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
let cached: BuildInfo | undefined;

/** The encoder's build, read once from the checkout it runs from (it runs from source, so a dev build unless `SEIKOU_CHANNEL` says otherwise). */
export function encoderBuild(): BuildInfo {
  cached ??= readBuildInfo({ cwd: REPO_ROOT });
  return cached;
}
