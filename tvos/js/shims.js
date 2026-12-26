// SPDX-License-Identifier: LGPL-3.0-or-later
// The browser APIs a bare JavaScriptCore context lacks, as far as the site's client, the engine and BD-J use them. The
// build puts this file before each bundle, as some modules reach for them while they load; what the context has is left
// alone. The timers and `fetch` are not here: each bundle makes its own first thing. `say(line)` and `now()` come from
// the app, and `sharedBuffer(bytes)` where the context shares memory with another.
(() => {
  /** Puts `make()` on the global object as `name`, unless it is there. */
  const lacking = (name, make) => {
    if (typeof globalThis[name] === 'undefined') globalThis[name] = make();
  };

  lacking('DOMException', () => class DOMException extends Error {
    constructor(message = '', name = 'Error') {
      super(message);
      Object.defineProperty(this, 'name', { value: name, configurable: true });
    }
  });
  lacking('performance', () => ({ now: () => now() }));
  // the wall clock Java reads (System.currentTimeMillis)
  if (performance.timeOrigin === undefined) performance.timeOrigin = Date.now() - performance.now();
  const line = (...parts) => say(parts.map(String).join(' '));
  lacking('console', () => ({ log: line, info: line, debug: line, warn: line, error: line }));
  lacking('queueMicrotask', () => (fn) => void Promise.resolve().then(fn));
  // memory of the app's, which Java's context sees too; where nothing is shared a plain buffer does
  if (typeof sharedBuffer === 'function') {
    globalThis.SharedArrayBuffer = class {
      constructor(bytes) {
        return sharedBuffer(bytes);
      }
      static [Symbol.hasInstance](value) {
        return value instanceof ArrayBuffer;
      }
    };
  }
  lacking('SharedArrayBuffer', () => ArrayBuffer);

  // ---- text ----

  lacking('TextEncoder', () => class TextEncoder {
    encode(text = '') {
      const out = [];
      for (const ch of String(text)) {
        let c = ch.codePointAt(0);
        if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
        if (c < 0x80) out.push(c);
        else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
        else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
        else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
      return new Uint8Array(out);
    }
  });

  /** Joins code units given one at a time; a call with every unit of a long text would overflow the stack. */
  const joiner = () => {
    let text = '';
    let part = [];
    return {
      unit(c) {
        part.push(c);
        if (part.length === 4096) {
          text += String.fromCharCode.apply(null, part);
          part = [];
        }
      },
      end: () => text + String.fromCharCode.apply(null, part),
    };
  };
  const ENCODINGS = {
    'utf-8': 'utf-8', utf8: 'utf-8', 'utf-16le': 'utf-16le', 'utf-16': 'utf-16le', 'utf-16be': 'utf-16be',
    'iso-8859-1': 'windows-1252', latin1: 'windows-1252', ascii: 'windows-1252', 'us-ascii': 'windows-1252', 'windows-1252': 'windows-1252',
  };
  /** Bytes 0x80 to 0x9f in windows-1252. */
  const WINDOWS = '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178';

  // UTF-8, UTF-16 and windows-1252, each text whole (no `stream`); another encoding is refused, as an unknown one is
  lacking('TextDecoder', () => class TextDecoder {
    constructor(label = 'utf-8', { fatal = false, ignoreBOM = false } = {}) {
      this.encoding = ENCODINGS[String(label).trim().toLowerCase()];
      if (this.encoding === undefined) throw new RangeError(`TextDecoder: no encoding ${label}`);
      this.fatal = fatal;
      this.ignoreBOM = ignoreBOM;
    }
    decode(input) {
      if (input === undefined) return '';
      const b = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
      const out = joiner();
      const bad = () => {
        if (this.fatal) throw new TypeError(`TextDecoder: not ${this.encoding}`);
        out.unit(0xfffd);
      };
      if (this.encoding === 'windows-1252') {
        for (let i = 0; i < b.length; i++) out.unit(b[i] >= 0x80 && b[i] < 0xa0 ? WINDOWS.charCodeAt(b[i] - 0x80) : b[i]);
        return out.end();
      }
      if (this.encoding !== 'utf-8') {
        const [low, high] = this.encoding === 'utf-16le' ? [0, 1] : [1, 0];
        const unit = (i) => b[i + low] | (b[i + high] << 8);
        for (let i = !this.ignoreBOM && b.length > 1 && unit(0) === 0xfeff ? 2 : 0; i < b.length; i += 2) {
          if (i + 1 === b.length) {
            bad();
            break;
          }
          const c = unit(i);
          if (c < 0xd800 || c > 0xdfff) out.unit(c);
          else if (c < 0xdc00 && i + 3 < b.length && (unit(i + 2) & 0xfc00) === 0xdc00) {
            out.unit(c);
            out.unit(unit(i + 2));
            i += 2;
          } else bad();
        }
        return out.end();
      }
      let i = !this.ignoreBOM && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
      while (i < b.length) {
        const c = b[i++];
        if (c < 0x80) {
          out.unit(c);
          continue;
        }
        const more = c >= 0xc2 && c <= 0xdf ? 1 : (c & 0xf0) === 0xe0 ? 2 : c >= 0xf0 && c <= 0xf4 ? 3 : 0;
        let point = c & (0x3f >> more);
        let left = more;
        // the first byte after it also rules out overlong forms, surrogates and what lies past U+10FFFF
        let min = c === 0xe0 ? 0xa0 : c === 0xf0 ? 0x90 : 0x80;
        let max = c === 0xed ? 0x9f : c === 0xf4 ? 0x8f : 0xbf;
        while (left > 0 && i < b.length && b[i] >= min && b[i] <= max) {
          point = (point << 6) | (b[i++] & 63);
          left--;
          min = 0x80;
          max = 0xbf;
        }
        if (more === 0 || left > 0) bad();
        else if (point < 0x10000) out.unit(point);
        else {
          out.unit(0xd800 + ((point - 0x10000) >> 10));
          out.unit(0xdc00 + ((point - 0x10000) & 0x3ff));
        }
      }
      return out.end();
    }
  });

  const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  lacking('atob', () => (text) => {
    const s = String(text).replace(/[\t\n\f\r ]/g, '').replace(/={1,2}$/, '');
    if (s.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(s)) throw new DOMException('atob: not base64', 'InvalidCharacterError');
    let out = '';
    let bits = 0;
    let have = 0;
    for (const ch of s) {
      bits = ((bits << 6) | BASE64.indexOf(ch)) & 0xffff;
      have += 6;
      if (have >= 8) {
        have -= 8;
        out += String.fromCharCode((bits >> have) & 0xff);
      }
    }
    return out;
  });
  lacking('btoa', () => (text) => {
    const s = String(text);
    let out = '';
    for (let i = 0; i < s.length; i += 3) {
      const [a, b, c] = [s.charCodeAt(i), s.charCodeAt(i + 1), s.charCodeAt(i + 2)];
      if (a > 255 || b > 255 || c > 255) throw new DOMException('btoa: a character past U+00FF', 'InvalidCharacterError');
      out += BASE64[a >> 2] + BASE64[((a & 3) << 4) | (b >> 4)];
      out += i + 1 < s.length ? BASE64[((b & 15) << 2) | (c >> 6)] : '=';
      out += i + 2 < s.length ? BASE64[c & 63] : '=';
    }
    return out;
  });

  // ---- stopping ----

  if (typeof AbortController === 'undefined') {
    globalThis.AbortSignal = class AbortSignal {
      constructor() {
        this.aborted = false;
        this.reason = undefined;
        this.listeners = [];
      }
      addEventListener(_type, fn) {
        if (!this.listeners.includes(fn)) this.listeners.push(fn);
      }
      removeEventListener(_type, fn) {
        this.listeners = this.listeners.filter((other) => other !== fn);
      }
      throwIfAborted() {
        if (this.aborted) throw this.reason;
      }
    };
    globalThis.AbortController = class AbortController {
      constructor() {
        this.signal = new AbortSignal();
      }
      abort(reason = new DOMException('The operation was aborted.', 'AbortError')) {
        const { signal } = this;
        if (signal.aborted) return;
        signal.aborted = true;
        signal.reason = reason;
        // an abort comes once, so no listener is needed again
        for (const fn of signal.listeners.splice(0)) fn({ type: 'abort', target: signal });
      }
    };
  }

  // ---- addresses ----

  /** `text` with what a form's encoding leaves out escaped, and its spaces as '+'. */
  const formEncode = (text) =>
    encodeURIComponent(text).replace(/%20/g, '+').replace(/[!'()~]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  const formDecode = (text) => {
    const bytes = [];
    const raw = new TextEncoder().encode(text.replace(/\+/g, ' '));
    for (let i = 0; i < raw.length; i++) {
      const hex = raw[i] === 0x25 ? String.fromCharCode(raw[i + 1], raw[i + 2]) : '';
      if (/^[0-9a-f]{2}$/i.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
      } else bytes.push(raw[i]);
    }
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(new Uint8Array(bytes));
  };

  lacking('URLSearchParams', () => class URLSearchParams {
    #pairs = [];
    constructor(init = '') {
      if (init !== null && typeof init === 'object') {
        const pairs = typeof init[Symbol.iterator] === 'function' ? init : Object.entries(init);
        for (const [name, value] of pairs) this.append(name, value);
        return;
      }
      for (const part of String(init).replace(/^\?/, '').split('&')) {
        if (part === '') continue;
        const at = part.indexOf('=');
        this.append(formDecode(at < 0 ? part : part.slice(0, at)), at < 0 ? '' : formDecode(part.slice(at + 1)));
      }
    }
    get size() {
      return this.#pairs.length;
    }
    append(name, value) {
      this.#pairs.push([String(name), String(value)]);
    }
    delete(name) {
      this.#pairs = this.#pairs.filter(([key]) => key !== String(name));
    }
    get(name) {
      return this.#pairs.find(([key]) => key === String(name))?.[1] ?? null;
    }
    getAll(name) {
      return this.#pairs.filter(([key]) => key === String(name)).map(([, value]) => value);
    }
    has(name) {
      return this.#pairs.some(([key]) => key === String(name));
    }
    set(name, value) {
      const first = this.#pairs.find(([key]) => key === String(name));
      if (!first) return this.append(name, value);
      first[1] = String(value);
      this.#pairs = this.#pairs.filter((pair) => pair === first || pair[0] !== String(name));
    }
    forEach(fn) {
      for (const [name, value] of this) fn(value, name, this);
    }
    *entries() {
      for (const [name, value] of this.#pairs) yield [name, value];
    }
    *keys() {
      for (const [name] of this.#pairs) yield name;
    }
    *values() {
      for (const [, value] of this.#pairs) yield value;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return this.#pairs.map(([name, value]) => `${formEncode(name)}=${formEncode(value)}`).join('&');
    }
  });

  const PORTS = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' };
  /** `text` with what may not stand in an address escaped; escapes already there stay. */
  const escaped = (text, also) =>
    text.replace(/[^\x21-\x7e]+/gu, (part) => encodeURIComponent(part)).replace(also, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  const pathOf = (text) => {
    const out = [];
    const parts = text.replace(/\\/g, '/').split('/').slice(1);
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      if (/^(\.|%2e){2}$/i.test(part)) {
        out.pop();
        if (last) out.push('');
      } else if (/^(\.|%2e)$/i.test(part)) {
        if (last) out.push('');
      } else out.push(escaped(part, /["<>^`{}]/g));
    });
    return `/${out.join('/')}`;
  };

  // http, https, ws and wss addresses with an ASCII or IPv4 or bracketed host, absolute or against a base; anything
  // else is refused, as a browser refuses what is no address. The parts are read-only: nothing here changes one.
  lacking('URL', () => class URL {
    constructor(input, base) {
      const text = String(input).trim().replace(/[\t\n\r]/g, '');
      const whole = /^([a-z][a-z0-9+.-]*:)[\\/]{2}([^\\/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(text);
      const refuse = () => new TypeError('Invalid URL');
      if (!whole) {
        if (base === undefined || /^[a-z][a-z0-9+.-]*:/i.test(text)) throw refuse();
        const on = new URL(base);
        const [, path, query, hash] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(text);
        const joined = /^[\\/]{2}/.test(path)
          ? on.protocol + text
          : on.origin + (path === '' ? on.pathname : /^[\\/]/.test(path) ? path : on.pathname.replace(/[^/]*$/, '') + path) + (query ?? (path === '' ? on.search : '')) + (hash ?? '');
        return new URL(joined);
      }
      const [, scheme, authority, path, query = '', hash = ''] = whole;
      this.protocol = scheme.toLowerCase();
      const user = authority.lastIndexOf('@');
      const [username, ...password] = user < 0 ? [''] : authority.slice(0, user).split(':');
      const host = /^(\[[0-9a-f:.]+\]|[^:[\]\s%<>^|]+)(?::(\d*))?$/i.exec(authority.slice(user + 1));
      if (!(this.protocol in PORTS) || !host || /[^\x21-\x7e]/.test(host[1]) || Number(host[2] ?? 0) > 65535) throw refuse();
      this.username = username;
      this.password = password.join(':');
      this.hostname = host[1].toLowerCase();
      this.port = host[2] && String(Number(host[2])) !== PORTS[this.protocol] ? String(Number(host[2])) : '';
      this.host = this.hostname + (this.port === '' ? '' : `:${this.port}`);
      this.origin = `${this.protocol}//${this.host}`;
      this.pathname = pathOf(path === '' ? '/' : path);
      this.search = query === '?' ? '' : escaped(query, /["'<>]/g);
      this.hash = hash === '#' ? '' : escaped(hash, /["<>`]/g);
      const signedIn = this.username === '' && this.password === '' ? '' : `${this.username}${this.password === '' ? '' : `:${this.password}`}@`;
      this.href = `${this.protocol}//${signedIn}${this.host}${this.pathname}${query === '?' ? '?' : this.search}${hash === '#' ? '#' : this.hash}`;
      this.searchParams = new URLSearchParams(this.search);
      Object.freeze(this);
    }
    toString() {
      return this.href;
    }
    toJSON() {
      return this.href;
    }
  });

  lacking('Headers', () => class Headers {
    #values = new Map();
    constructor(init = []) {
      const pairs = typeof init[Symbol.iterator] === 'function' ? init : Object.entries(init);
      for (const [name, value] of pairs) this.append(name, value);
    }
    append(name, value) {
      const had = this.get(name);
      this.set(name, had === null ? value : `${had}, ${String(value).trim()}`);
    }
    delete(name) {
      this.#values.delete(String(name).toLowerCase());
    }
    get(name) {
      return this.#values.get(String(name).toLowerCase()) ?? null;
    }
    has(name) {
      return this.#values.has(String(name).toLowerCase());
    }
    set(name, value) {
      const text = String(value).trim();
      if (!/^[!#$%&'*+.^`|~\w-]+$/.test(String(name)) || /[\0\r\n]/.test(text)) throw new TypeError('Headers: not a header');
      this.#values.set(String(name).toLowerCase(), text);
    }
    forEach(fn) {
      for (const [name, value] of this) fn(value, name, this);
    }
    *entries() {
      yield* [...this.#values].sort(([a], [b]) => (a < b ? -1 : 1));
    }
    *keys() {
      for (const [name] of this.entries()) yield name;
    }
    *values() {
      for (const [, value] of this.entries()) yield value;
    }
    [Symbol.iterator]() {
      return this.entries();
    }
  });
})();
