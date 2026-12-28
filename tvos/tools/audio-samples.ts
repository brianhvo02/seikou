// SPDX-License-Identifier: LGPL-3.0-or-later
// The DTS-HD Master Audio test streams that scripts/fetch-dts-samples.sh puts in a cache outside the repository, for
// what runs where they are there: no free encoder makes such streams, and they are not committed.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where the script puts them. */
export const SAMPLES_DIR = process.env.SEIKOU_AUDIO_SAMPLES || join(homedir(), '.cache/bluray-web/audio-samples');

/** Each stream with what its lossless part holds. */
export const SAMPLES: readonly { readonly file: string; readonly channels: number; readonly rate: number }[] = [
  { file: 'xll_51_24_48_768.dts', channels: 6, rate: 48_000 },
  { file: 'xll_71_24_48_768_0.dts', channels: 8, rate: 48_000 },
  { file: 'xll_71_24_96_768.dts', channels: 8, rate: 96_000 },
];

/** Whether all of them are in the cache. */
export const samplesFetched = (): boolean => SAMPLES.every(({ file }) => existsSync(join(SAMPLES_DIR, file)));
