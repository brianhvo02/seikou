// SPDX-License-Identifier: LGPL-3.0-or-later
import { encoderBuild } from '../build';
import { json, type RouteTable } from './http';

/** `GET /api/build`: the encoder's build, for the app's Settings page. */
export const buildRoutes: RouteTable = [['GET', /^\/api\/build$/, async (_req, res) => json(res, 200, encoderBuild())]];
