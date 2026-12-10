// SPDX-License-Identifier: LGPL-3.0-or-later
import type { ReactElement } from 'react';
import type { DiscLanguages } from '@seikou/nas/nas-api';
import { discLanguageMarks } from './language-model';

/** The speaker mark: the language has audio. */
function AudioMark(): ReactElement {
  return (
    <svg className="language-mark" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M11 5 6 9H3v6h3l5 4z" />
      <path d="M15.5 8.5a5 5 0 0 1 0 7" />
    </svg>
  );
}

/** The caption-box mark: the language has subtitles. */
function SubtitlesMark(): ReactElement {
  return (
    <svg className="language-mark" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M7 15h4M13 15h4M7 11h10" />
    </svg>
  );
}

/**
 * A disc's or a title's languages in one wrapping row: each language's name with a speaker for audio and a caption box
 * for subtitles (said in words to a screen reader), at most `max` of them and then how many more. Nothing when none is
 * known.
 */
export function LanguageMarks({ languages, max = 4 }: { readonly languages: DiscLanguages | null | undefined; readonly max?: number }): ReactElement | null {
  const { shown, more } = discLanguageMarks(languages, max);
  if (shown.length === 0) return null;
  return (
    <span className="disc-languages" data-testid="disc-languages">
      {shown.map((l) => (
        <span key={l.code} className="disc-language">
          {l.name}
          {l.audio && <AudioMark />}
          {l.subtitles && <SubtitlesMark />}
          <span className="visually-hidden">{l.audio && l.subtitles ? ' (audio and subtitles)' : l.audio ? ' (audio)' : ' (subtitles)'}</span>
        </span>
      ))}
      {more > 0 && <span className="title-muted">+{more} more</span>}
    </span>
  );
}
