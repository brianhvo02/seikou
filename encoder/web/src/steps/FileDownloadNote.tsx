// SPDX-License-Identifier: LGPL-3.0-or-later
import { fileDownload, type PooledRelease } from '../helper-model';

/** What `FileDownloadNote` needs: the file's release and id, and a name for its bar. */
export interface FileDownloadNoteProps {
  /** The pooled release the file belongs to. */
  readonly pooled: PooledRelease;
  /** The file's id within that release. */
  readonly fileId: string;
  /** The bar's accessible name, such as `Subtitles of Episode 2`. */
  readonly label: string;
}

/**
 * In place of a file's tracks while they are still to come: `Downloading subtitles…` with a bar of the file's own
 * tracks done (empty while it waits its turn), or, when its download failed, a line saying so and where to try again.
 */
export function FileDownloadNote({ pooled, fileId, label }: FileDownloadNoteProps) {
  const progress = fileDownload(pooled, fileId);
  if (pooled.download?.state === 'failed' || progress?.state === 'failed') {
    return <p className="error">These subtitles did not download. Try again on the Releases step.</p>;
  }
  const total = progress?.tracks ?? 0;
  return (
    <div className="file-download">
      <span className="muted">Downloading subtitles…</span>
      <progress className="download-bar" aria-label={label} max={Math.max(total, 1)} value={progress?.tracksDone ?? 0} />
    </div>
  );
}
