// SPDX-License-Identifier: LGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ViewState } from './view-state';

const RENDEZVOUS = 'https://codes.example';
const NAS = 'https://nas.example/bluray/api/';
let out = '';
let source = '';
beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), 'seikou-tvos-'));
  execFileSync('sh', [fileURLToPath(new URL('../build-js.sh', import.meta.url)), out], { env: { ...process.env, VITE_RENDEZVOUS_URL: RENDEZVOUS } });
  source = readFileSync(join(out, 'main.js'), 'utf8');
});
afterAll(() => rmSync(out, { recursive: true, force: true }));

interface Script {
  frame(): void;
  idle(): boolean;
  act(action: string): void;
  groupCode(typed: string): string;
}

/** The built script in a context with the language alone and the app's functions, over a network that answers `routes` by address. */
function launch(routes: Record<string, unknown> = {}, globals: Record<string, unknown> = {}) {
  const shown: ViewState[] = [];
  const said: string[] = [];
  const asked: string[] = [];
  const forgotten: string[] = [];
  const answers: unknown[] = [];
  const kept = new Map<string, string>();
  let clock = 0;
  const nothing = (): void => {};
  const context = createContext({
    now: () => clock,
    say: (line: string) => void said.push(line),
    readBin: () => null,
    netStart(id: number, url: string) {
      asked.push(url);
      const answer = routes[url];
      const bytes = runInContext(`new Uint8Array(${JSON.stringify([...new TextEncoder().encode(JSON.stringify(answer ?? {}))])})`, context);
      answers.push([id, answer === undefined ? 404 : 200, bytes, '']);
    },
    netCancel: nothing,
    netTake: () => answers.splice(0),
    vtClear: nothing, vtResume: nothing, vtFlush: nothing, vtDrain: nothing, vtDecode: nothing, vtClock: nothing,
    overlayRect: nothing, overlayArgb: nothing, overlayHide: nothing, overlayColours: nothing, overlayPlain: nothing,
    audioPushRing: () => 0, audioPlayed: () => 0, audioLatency: () => 0, audioOutputConfigure: nothing, audioOutputRelease: nothing,
    audioRoute: () => ({
      channels: 2, maximum: 2, given: 2, tag: 0, labels: [], port: 'Speaker', note: '',
      engineChannels: 2, engineTag: null, described: [], bitmap: 0, waited: 0,
    }),
    // an app built without the sound decoders
    audioArena: () => null,
    kernelMix: () => false, kernelFilter: () => -1, kernelInterleave: () => false, kernelDeinterleave: () => false, kernelAdd: () => false,
    displayHdr: () => false,
    hostShow: (json: string) => void shown.push(JSON.parse(json) as ViewState),
    hostKeepGet: (key: string) => kept.get(key) ?? null,
    hostKeepSet: (key: string, value: string | null) => void (value === null ? kept.delete(key) : kept.set(key, value)),
    hostKeysMake: () => JSON.stringify({ handle: 'k1', jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } }),
    hostKeysSign: () => runInContext('new Uint8Array(64)', context),
    hostKeysForget: (handle: string) => void forgotten.push(handle),
    hostKeysAll: () => ['left-over'],
    hostArt: nothing,
    hostHevc: () => true,
    HOST_LANGUAGE: 'en',
    HOST_DEVICE_NAME: 'Apple TV',
    __bdjNativeStatus: 'none here',
    ...globals,
  });
  // what Node puts in every context and the app's engine has not
  runInContext('delete globalThis.console; delete globalThis.SharedArrayBuffer; delete globalThis.WebAssembly;', context);
  runInContext(source, context);
  const script = context as unknown as Script;
  /** Frames until `done`, for a second of the app's time. */
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 60 && !done(); i++) {
      clock += 16;
      script.frame();
      while (script.idle());
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(done()).toBe(true);
  };
  return { script, shown, said, asked, forgotten, kept, until, last: () => shown.at(-1) };
}

describe('the built script', () => {
  it('starts in a bare context with the pairing screen, and clears the keychain of keys no pairing names', async () => {
    const app = launch();
    await app.until(() => app.last()?.screen === 'pair');
    expect(app.said).toContain('screen pair');
    expect(app.said).toContain('sound decoders: audio.wasm (cores)');
    expect(app.forgotten).toEqual(['left-over']);
  });

  it('groups what is typed into the code field as the site does', async () => {
    const app = launch();
    expect(app.script.groupCode('k7qm4xp2')).toBe('K7QM-4XP2');
    expect(app.script.groupCode(' k7qm-4xp2 r9td!!extra')).toBe('K7QM-4XP2-R9TD');
    expect(app.script.groupCode('K7QM-')).toBe('K7QM');
    expect(app.script.groupCode('?.')).toBe('');
  });

  it('looks a code up at the address the build was given, and logs nothing of it', async () => {
    const app = launch();
    await app.until(() => app.last()?.screen === 'pair');
    app.script.act(JSON.stringify({ do: 'pair', code: 'K7QM-4XP2-R9TD' }));
    await app.until(() => (app.last() as { error?: string | null }).error != null);
    expect(app.asked).toEqual([`${RENDEZVOUS}/codes/lookup`]);
    expect(app.said.join('\n')).not.toMatch(/K7QM|example/);
  });

  it('pairs with the NAS it was launched with, then shows the library', async () => {
    const app = launch(
      { [`${NAS}health`]: { ok: true }, [`${NAS}pair/redeem`]: { deviceId: 'dev1', owner: true, personName: 'Robin' } },
      { HOST_INVITE: { nas: NAS, code: 'K7QM-4XP2-R9TD' } },
    );
    await app.until(() => app.last()?.screen === 'library');
    expect(JSON.parse(app.kept.get('pairing')!)).toMatchObject({ deviceId: 'dev1', key: { handle: 'k1' } });
    expect(app.said.join('\n')).not.toMatch(/K7QM|example/);
  });

  it.each([
    ['stays paired when the keychain cannot be read', -25308, 'library'],
    ['asks for a pairing when its key is gone', null, 'pair'],
  ])('%s', async (_, answer, screen) => {
    const app = launch(
      { [`${NAS}health`]: { ok: true }, [`${NAS}pair/redeem`]: { deviceId: 'dev1', owner: true, personName: 'Robin' }, [`${NAS}session/challenge`]: { challenge: 'c' } },
      { HOST_INVITE: { nas: NAS, code: 'K7QM-4XP2-R9TD' }, hostKeysSign: () => answer },
    );
    // the pairing screen may already be up, so what is waited for is what the refusal led to
    await app.until(() => (screen === 'pair' ? app.shown.some((s) => s.screen === 'library') && app.last()?.screen === 'pair' : (app.last() as { message?: string | null } | undefined)?.message != null));
    expect(app.last()?.screen).toBe(screen);
    expect(app.kept.has('pairing')).toBe(screen === 'library');
    expect(app.asked).not.toContain(`${NAS}session`);
  });
});
