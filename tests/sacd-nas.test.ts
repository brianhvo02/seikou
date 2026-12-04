// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { envLocalValue, nasRouteFrom } from '../scripts/sacd-nas';

const settings =
  (values: Record<string, string>) =>
  (key: string): string | undefined =>
    values[key];

describe('the route to the NAS for the real-image reads', () => {
  it('has no route without BLURAY_NAS_HOST: there is no default host', () => {
    expect(nasRouteFrom(settings({}))).toBeNull();
    expect(nasRouteFrom(settings({ BLURAY_NAS_SSH_OPTS: '-o HostName=10.0.0.9' }))).toBeNull();
  });

  it('builds ssh arguments from the host and the optional extra options, the host last', () => {
    expect(nasRouteFrom(settings({ BLURAY_NAS_HOST: 'your-nas' }))).toEqual({
      ssh: ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', 'your-nas'],
      container: 'bluray-server',
    });
    const route = nasRouteFrom(settings({ BLURAY_NAS_HOST: 'your-nas', BLURAY_NAS_SSH_OPTS: ' -o HostName=10.0.0.9  -o HostKeyAlias=your-nas ', BLURAY_SERVER_CONTAINER: 'other-container' }));
    expect(route).toEqual({
      ssh: ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', '-o', 'HostName=10.0.0.9', '-o', 'HostKeyAlias=your-nas', 'your-nas'],
      container: 'other-container',
    });
  });

  it('refuses a host that would read as an ssh option, and a container name that is not a plain name', () => {
    expect(nasRouteFrom(settings({ BLURAY_NAS_HOST: '-oProxyCommand=x' }))).toBeNull();
    expect(nasRouteFrom(settings({ BLURAY_NAS_HOST: 'your-nas', BLURAY_SERVER_CONTAINER: 'x; rm' }))).toBeNull();
  });

  it('reads .env.local lines as the deploy script does: the last one, export allowed, quotes removed', () => {
    const text = 'BLURAY_NAS_HOST=first\n# comment\nexport BLURAY_NAS_HOST="your-nas"\nBLURAY_CADDY_SITE=https://nas.example.com\n';
    expect(envLocalValue(text, 'BLURAY_NAS_HOST')).toBe('your-nas');
    expect(envLocalValue(text, 'BLURAY_NAS_SSH_OPTS')).toBeUndefined();
    expect(envLocalValue("BLURAY_NAS_SSH_OPTS='-o HostName=10.0.0.9'", 'BLURAY_NAS_SSH_OPTS')).toBe('-o HostName=10.0.0.9');
  });

  it('carries no address or host name in its source', () => {
    const source = readFileSync(new URL('../scripts/sacd-nas.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    expect(source).not.toMatch(/HostName=(?!<)/);
  });
});
