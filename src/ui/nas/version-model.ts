// SPDX-License-Identifier: LGPL-3.0-or-later
import { formatBuild, type BuildInfo } from '@seikou/nas/build-info';

const major = (version: string): number => Number(version.split('.')[0]);

/**
 * NAS settings' version lines, pure: this site's build and the NAS's (`server` null for a NAS too old to say), and a
 * note when they are on different channels (a dev build on either side never counts) or the NAS is on an older major
 * version than the site.
 */
export function versionLines(site: BuildInfo, server: BuildInfo | null): { readonly site: string; readonly server: string; readonly note: string | null } {
  if (server === null) return { site: formatBuild(site), server: 'unknown (an older version)', note: null };
  let note: string | null = null;
  if (site.channel !== 'dev' && server.channel !== 'dev' && site.channel !== server.channel) {
    note = `This NAS runs the ${server.channel} channel and this site the ${site.channel} one.`;
  } else if (major(server.version) < major(site.version)) {
    note = `This NAS runs an older major version (${server.version}) than this site (${site.version}); some features may not work until it is updated.`;
  }
  return { site: formatBuild(site), server: formatBuild(server), note };
}
