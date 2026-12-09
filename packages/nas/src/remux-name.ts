// SPDX-License-Identifier: LGPL-3.0-or-later

/**
 * The longest folder or file name a remux folder takes, in UTF-8 bytes (file systems cap a name at 255 bytes).
 * @internal
 */
export const REMUX_NAME_MAX_BYTES = 240;

const encoder = new TextEncoder();

/**
 * Why `value` can't be one path segment (a release folder, or a file name with its `.mkv`) of a remux folder, in
 * plain words, or null when it can: 1 to 240 UTF-8 bytes, no `/`, `\`, NUL or control character, and not starting
 * with `.` (so never `.` or `..`). The NAS refuses a name that fails this with 400 `bad-path`; the encoder asks first.
 * @internal
 */
export function remuxSegmentProblem(value: string): string | null {
  if (value === '') return 'is empty';
  if (value.startsWith('.')) return 'starts with a dot';
  if (/[/\\]/.test(value)) return 'holds a slash or backslash';
  if (/[\u0000-\u001f\u007f]/.test(value)) return 'holds a control character';
  const bytes = encoder.encode(value).length;
  if (bytes > REMUX_NAME_MAX_BYTES) return `is ${bytes} bytes long, over the ${REMUX_NAME_MAX_BYTES} the NAS takes`;
  return null;
}
