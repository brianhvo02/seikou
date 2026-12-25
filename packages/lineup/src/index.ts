// SPDX-License-Identifier: LGPL-3.0-or-later
/**
 * Lining two releases of one episode up by their pictures: fingerprints of the frames, and the frame offset between
 * two lists of them.
 */
export { FINGERPRINT_HEIGHT, FINGERPRINT_SIZE, FINGERPRINT_WIDTH, normaliseFingerprint, type Fingerprints } from './fingerprint';
export {
  checkLineUpLength,
  DEFAULT_LINE_UP_THRESHOLDS,
  EXCUSED_EDGE_MS,
  LINE_UP_VERSION,
  lineUp,
  LineUpError,
  MAX_LINE_UP_MS,
  type FrameRange,
  type LineUpResult,
  type LineUpThresholds,
  type LineUpWindow,
} from './lineup';
