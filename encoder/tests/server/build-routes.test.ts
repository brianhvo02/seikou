// SPDX-License-Identifier: LGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isBuildInfo } from '@seikou/nas/build-info';
import { encoderBuild } from '../../src/build';
import { jsonOf, startRouteFixture, type RouteFixture } from './route-fixture';

let fx: RouteFixture;
beforeEach(async () => {
  fx = await startRouteFixture();
});
afterEach(() => fx.stop());

describe('GET /api/build', () => {
  it("answers the encoder's build", async () => {
    const reply = await fx.send('/api/build');
    expect(reply.status).toBe(200);
    const body = jsonOf<unknown>(reply);
    expect(isBuildInfo(body)).toBe(true);
    expect(body).toEqual(encoderBuild());
  });
});
