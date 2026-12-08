// SPDX-License-Identifier: LGPL-3.0-or-later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { findTools, ToolsError } from '../src/tools';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-tools-'));
for (const name of ['vspipe', 'flac', 'SvtAv1EncApp', 'opusenc']) {
  fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n', { mode: 0o755 });
}
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('findTools', () => {
  it('finds vspipe and flac for a remux, without SvtAv1EncApp or opusenc', () => {
    const env = { PATH: dir, ENCODING_TOOLS_SVT: '/nonexistent/SvtAv1EncApp', ENCODING_TOOLS_OPUSENC: '/nonexistent/opusenc' };
    expect(findTools(env, { remux: true })).toEqual({ vspipe: path.join(dir, 'vspipe'), flac: path.join(dir, 'flac') });
  });

  it('takes flac from ENCODING_TOOLS_FLAC', () => {
    const env = { PATH: dir, ENCODING_TOOLS_FLAC: path.join(dir, 'vspipe') };
    expect(findTools(env, { remux: true }).flac).toBe(path.join(dir, 'vspipe'));
  });

  it('names brew install flac when flac is the one missing', () => {
    const env = { PATH: dir, ENCODING_TOOLS_FLAC: '/nonexistent/flac' };
    let err: unknown;
    try {
      findTools(env, { remux: true });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ToolsError);
    expect((err as ToolsError).missing).toEqual(['flac']);
    expect((err as ToolsError).message).toContain('brew install flac');
  });

  it('does not look for flac for an encode', () => {
    const env = { PATH: dir, ENCODING_TOOLS_FLAC: '/nonexistent/flac' };
    expect(findTools(env)).toEqual({ vspipe: path.join(dir, 'vspipe'), svt: path.join(dir, 'SvtAv1EncApp'), opusenc: path.join(dir, 'opusenc') });
  });
});
