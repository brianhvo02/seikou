// SPDX-License-Identifier: LGPL-3.0-or-later
import { PmtError } from '../disc/pmt';
import { ProbeError } from '../disc/probe';
import { RemuxCutError } from '../remux/cut';
import { RemuxNameError } from '../remux/release';
import { RemuxUnsupportedError } from '../remux/remux';
import { MissingSubtitleFilesError, NoAudioChosenError, RecordMismatchError } from '../subs/encode-record';
import { RecordError } from '../subs/record';

// How the app answers what a remux refuses, the same for its name preview and its queue.

/** A remux's refusal as a 400 answer: its code, its message, and the field at fault when there is one. */
export interface RemuxRefusal {
  /** `bad-release`, `remux-unsupported`, `remux-cut`, `clip-unreadable` or `bad-record`. */
  readonly code: string;
  /** The refusal's own message. */
  readonly message: string;
  /** The request's field the refused name part was given in, when the part is the release base or the tail. */
  readonly field?: string;
}

/**
 * `e` as a 400 answer, or null for an error that is not a remux's refusal: `RemuxNameError` is `bad-release` (with the
 * field `fields` names for its part, none for an extra's label or another naming refusal), `RemuxUnsupportedError`
 * `remux-unsupported`, `RemuxCutError` `remux-cut`, `ProbeError` and `PmtError` `clip-unreadable`, and a saved
 * subtitle record that does not fit or cannot be read `bad-record`.
 */
export function remuxRefusalOf(e: unknown, fields: { readonly release: string; readonly tail: string }): RemuxRefusal | null {
  if (e instanceof RemuxNameError) {
    const field = e.part === 'release' ? fields.release : e.part === 'tail' ? fields.tail : undefined;
    return { code: 'bad-release', message: e.message, ...(field === undefined ? {} : { field }) };
  }
  if (e instanceof RemuxUnsupportedError) return { code: 'remux-unsupported', message: e.message };
  if (e instanceof RemuxCutError) return { code: 'remux-cut', message: e.message };
  if (e instanceof ProbeError || e instanceof PmtError) return { code: 'clip-unreadable', message: e.message };
  if (e instanceof RecordMismatchError || e instanceof NoAudioChosenError || e instanceof MissingSubtitleFilesError || e instanceof RecordError) {
    return { code: 'bad-record', message: e.message };
  }
  return null;
}
