import type { ReactElement } from 'react';
import type { PlaybackPlace } from '@seikou/nas/nas-api';
import { promptLines } from '../place-model';
import { DISC_CHANGED_COPY, START_OVER_LABEL } from './resume-model';

interface ResumePromptProps {
  readonly place: PlaybackPlace;
  /** The place no longer fits the disc: only Start from beginning, with the reason. */
  readonly changed: boolean;
  readonly disabled: boolean;
  readonly nowMs: number;
  readonly onResume: () => void;
  readonly onStartOver: () => void;
}

/** The Resume prompt: where the place stopped, on which device and when, with what, then Resume or Start from beginning. */
export function ResumePrompt({ place, changed, disabled, nowMs, onResume, onStartOver }: ResumePromptProps): ReactElement {
  const lines = promptLines(place, nowMs);
  return (
    <div className="resume-prompt" data-testid="resume-prompt" role="group" aria-label={lines.heading}>
      {changed ? (
        <p className="resume-changed" data-testid="resume-changed">
          {DISC_CHANGED_COPY}
        </p>
      ) : (
        <>
          <h4 className="resume-heading">{lines.heading}</h4>
          <p className="resume-line">{lines.line}</p>
          {lines.details && <p className="resume-details title-muted">{lines.details}</p>}
        </>
      )}
      <div className="resume-actions">
        {!changed && (
          <button type="button" className="resume-primary" data-testid="resume-at" disabled={disabled} onClick={onResume}>
            {lines.resumeLabel}
          </button>
        )}
        <button type="button" data-testid="resume-start-over" disabled={disabled} onClick={onStartOver}>
          {START_OVER_LABEL}
        </button>
      </div>
    </div>
  );
}
