// SPDX-License-Identifier: LGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./shims.js', import.meta.url), 'utf8');

/** The names a context of Node's has from nowhere but the shims. */
type Shimmed = Pick<
  typeof globalThis,
  'AbortController' | 'DOMException' | 'Headers' | 'TextDecoder' | 'TextEncoder' | 'URL' | 'URLSearchParams' | 'atob' | 'btoa' | 'performance' | 'console' | 'queueMicrotask'
> & { SharedArrayBuffer: typeof SharedArrayBuffer };

/** A new context holding the language alone, as the app's does, after the shims have run in it. */
function shimmed(app: Record<string, unknown> = {}): Shimmed & { readonly said: string[] } {
  const said: string[] = [];
  const context = createContext({ say: (text: string) => void said.push(text), now: () => 1234, said, ...app });
  runInContext('delete globalThis.console; delete globalThis.SharedArrayBuffer;', context);
  runInContext(source, context);
  return context as unknown as Shimmed & { readonly said: string[] };
}
const js = shimmed();

describe('URL', () => {
  it.each([
    'https://nas.example/bluray/api/',
    'HTTPS://NAS.Example:443/bluray/api',
    'http://127.0.0.1:4192/api/art/a%3A1?size=small&t=a%2Bb#top',
    'http://localhost:8080',
    'https://nas.example/a/./b/../c d/星?q=星 降',
    'http://[::1]:4192/api/',
    'https://robin:secret@nas.example/x',
    'https://nas.example?',
    ' https://nas.example/x ',
  ])('reads %s as a browser does', (text) => {
    const [mine, real] = [new js.URL(text), new URL(text)];
    for (const part of ['href', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'origin', 'pathname', 'search', 'hash'] as const) {
      expect(mine[part], part).toBe(real[part]);
    }
    expect([...mine.searchParams]).toEqual([...real.searchParams]);
    expect(String(mine)).toBe(String(real));
  });

  it.each(['files/x.m2ts?a=1', '/top', '../up', '?t=2', '#end', '//other.example/x', ''])('joins %j to a base', (text) => {
    const base = 'https://nas.example/bluray/api/discs?old=1';
    expect(new js.URL(text, base).href).toBe(new URL(text, base).href);
  });

  it.each(['', 'nas.example', '/api', 'https://', 'https://a b/', 'http://nas.example:99999/', 'http://nas.example:x/'])('refuses %j', (text) => {
    expect(() => new URL(text)).toThrow();
    expect(() => new js.URL(text)).toThrow('Invalid URL');
  });
});

describe('URLSearchParams', () => {
  const inputs: readonly (string | Record<string, string> | [string, string][])[] = [
    '', '?a=1&b=2&a=3', 'q=a+b%20c&x=%E6%98%9F&bad=%zz&%', { q: "Starfall's (Wanderer)! *~", disc: 'f.1/2&3=4' }, [['a', 'é'], ['a', '😀']],
  ];
  it.each(inputs.map((input) => [input]))('reads and writes %j as a browser does', (input) => {
    const [mine, real] = [new js.URLSearchParams(input), new URLSearchParams(input)];
    expect([...mine]).toEqual([...real]);
    expect(mine.toString()).toBe(real.toString());
    expect(mine.getAll('a')).toEqual(real.getAll('a'));
    expect(mine.get('nothing')).toBeNull();
  });

  it('is changed in place', () => {
    const params = new js.URLSearchParams('a=1&b=2&a=3');
    params.set('a', '9');
    params.append('c', '4');
    params.delete('b');
    params.set('d', '5');
    expect(params.toString()).toBe('a=9&c=4&d=5');
    expect([params.has('a'), params.has('b')]).toEqual([true, false]);
  });
});

describe('Headers', () => {
  it('holds names in any case, from an object, pairs, other headers or nothing', () => {
    const headers = new js.Headers({ 'Content-Type': ' application/json ', Range: 'bytes=0-9' });
    headers.set('Authorization', 'Bearer x');
    expect(headers.get('content-type')).toBe('application/json');
    expect(new js.Headers(headers).get('AUTHORIZATION')).toBe('Bearer x');
    expect([...new js.Headers([['b', '1'], ['A', '2'], ['b', '3']])]).toEqual([['a', '2'], ['b', '1, 3']]);
    expect([...new js.Headers()]).toEqual([]);
    headers.delete('range');
    expect([headers.has('Range'), headers.get('Range')]).toEqual([false, null]);
  });

  it('refuses a value that would start another header', () => {
    expect(() => new js.Headers({ a: 'x\r\nb: y' })).toThrow();
  });
});

describe('text', () => {
  const texts = ['', 'plain', 'Lantern Road 灯籠 😀', '\ufeffx', 'x'.repeat(10_000)];
  it.each(texts)('goes through UTF-8 (%#)', (text) => {
    const bytes = new TextEncoder().encode(text);
    expect(Array.from(new js.TextEncoder().encode(text))).toEqual(Array.from(bytes));
    expect(new js.TextDecoder().decode(bytes)).toBe(new TextDecoder().decode(bytes));
    expect(new js.TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)).toBe(text);
  });

  it.each([[[0xff, 0x41]], [[0xe6, 0x98]], [[0xe6, 0x98, 0x41]], [[0xc0, 0x80]], [[0xed, 0xa0, 0x80]], [[0xf0, 0x9f, 0x98]], [[0xf5, 0x80]]])('replaces the damage in %j, or refuses it', (list) => {
    const bytes = new Uint8Array(list);
    expect(new js.TextDecoder().decode(bytes)).toBe(new TextDecoder().decode(bytes));
    expect(() => new js.TextDecoder('utf-8', { fatal: true }).decode(bytes)).toThrow();
  });

  it('reads UTF-16, Latin text and part of a buffer, and refuses an encoding it has not', () => {
    expect(new js.TextDecoder('utf-16le').decode(new Uint8Array([0xff, 0xfe, 0x3d, 0xd8, 0, 0xde]))).toBe('😀');
    expect(new js.TextDecoder('UTF-16BE').decode(new Uint8Array([0x66, 0x1f]))).toBe('星');
    expect(new js.TextDecoder('latin1').decode(new Uint8Array([0xe9, 0x93]))).toBe('é“');
    expect(new js.TextDecoder().decode(new Uint8Array([0x61, 0x62, 0x63]).subarray(1, 2))).toBe('b');
    expect(() => new js.TextDecoder('shift_jis')).toThrow('no encoding');
  });

  it('goes through base64', () => {
    for (const text of ['', 'a', 'ab', 'abc', '\xff\x00\xfe?']) {
      expect(js.btoa(text)).toBe(btoa(text));
      expect(js.atob(btoa(text))).toBe(text);
    }
    expect(js.atob(js.btoa('x'.repeat(5000)))).toBe('x'.repeat(5000));
    expect(() => js.btoa('星')).toThrow();
    expect(() => js.atob('a-_b')).toThrow();
  });
});

describe('the rest', () => {
  it('stops with a reason, once, and tells its listeners', () => {
    const stop = new js.AbortController();
    const heard: string[] = [];
    const dropped = (): void => void heard.push('dropped');
    stop.signal.addEventListener('abort', () => heard.push('first'));
    stop.signal.addEventListener('abort', dropped);
    stop.signal.removeEventListener('abort', dropped);
    stop.abort();
    stop.abort('again');
    expect(heard).toEqual(['first']);
    expect(stop.signal.aborted).toBe(true);
    expect((stop.signal.reason as Error).name).toBe('AbortError');
    expect(() => stop.signal.throwIfAborted()).toThrow('aborted');
  });

  it('logs through the app, and tells its time', () => {
    js.console.warn('lost', 3);
    expect(js.said).toEqual(['lost 3']);
    expect(js.performance.now()).toBe(1234);
    expect(js.performance.timeOrigin + 1234).toBeCloseTo(Date.now(), -4);
  });

  it('makes shared memory of the app where there is some, else a plain buffer', () => {
    const memory = new ArrayBuffer(16);
    expect(new js.SharedArrayBuffer(8).byteLength).toBe(8);
    expect(new (shimmed({ sharedBuffer: () => memory }).SharedArrayBuffer)(16)).toBe(memory);
  });

  it('leaves what a context has alone', () => {
    const mine = class {};
    expect(shimmed({ URL: mine }).URL).toBe(mine);
  });
});
