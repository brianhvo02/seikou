// SPDX-License-Identifier: LGPL-3.0-or-later
import { useEffect, useState, type ReactElement } from 'react';
import { formatBuild, type BuildInfo } from '@seikou/nas/build-info';
import type { NasClient } from './nas-client';
import { versionLines } from './version-model';

/**
 * NAS settings' version line: this site's build and the NAS's (asked through `me`), and a note when they differ in
 * channel or the NAS is a major version behind. While `me` hasn't answered, or when it fails, only the site's.
 */
export function NasVersions({ nas, site }: { readonly nas: NasClient; readonly site: BuildInfo }): ReactElement {
  const [server, setServer] = useState<BuildInfo | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    nas.me().then(
      (me) => live && setServer(me.server ?? null),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [nas]);
  const lines = server === undefined ? null : versionLines(site, server);
  return (
    <div className="nas-versions">
      <p className="title-muted" data-testid="nas-versions">
        {lines ? `This site: ${lines.site} · This NAS: ${lines.server}` : `This site: ${formatBuild(site)}`}
      </p>
      {lines?.note && (
        <p className="status" data-testid="nas-version-note">
          {lines.note}
        </p>
      )}
    </div>
  );
}
