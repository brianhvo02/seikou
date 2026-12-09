// SPDX-License-Identifier: LGPL-3.0-or-later
/** The English names of the disc's language codes, as the encoder names tracks with them. */

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });

/** The English name of an ISO 639-2 code (`jpn` is `Japanese`), `Unknown` for `und`, else the code itself. */
export function languageName(code: string): string {
  if (code === 'und') return 'Unknown';
  try {
    return languageNames.of(code) ?? code;
  } catch {
    return code; // not a well-formed language tag
  }
}
