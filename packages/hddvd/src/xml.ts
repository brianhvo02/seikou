// SPDX-License-Identifier: LGPL-3.0-or-later
// A parser for the well-formed XML an HD DVD playlist is: elements, attributes, text, CDATA, comments, processing
// instructions and a doctype without an internal subset. It runs anywhere (a worker has no DOMParser). Original code.

/**
 * One XML element: its name as written (a prefix is kept, namespaces are not resolved), its attributes, its child
 * elements in order, and its own text (character data and CDATA directly inside it, joined).
 * @internal
 */
export interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  readonly text: string;
}

/**
 * Text that is not well-formed XML of the subset `parseXml` reads. The message says what was expected and where.
 * @internal
 */
export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x')) return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    if (body.startsWith('#')) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    return ENTITIES[body] ?? whole;
  });
}

interface Open {
  name: string;
  attributes: Record<string, string>;
  children: XmlElement[];
  text: string;
}

const NAME = /[^\s<>/=!?"'&]+/y;
const SPACE = /\s*/y;

/**
 * Parses a document into its root element. Nesting is kept on the parser's own stack, so a deep document cannot
 * overflow the call stack. Throws `XmlError` for anything malformed, including an unclosed or mismatched element.
 * @internal
 */
export function parseXml(text: string): XmlElement {
  let at = 0;
  const stack: Open[] = [];
  let root: XmlElement | null = null;

  const fail = (what: string): never => {
    throw new XmlError(`${what} at character ${at}`);
  };
  const skipPast = (end: string, what: string): string => {
    const stop = text.indexOf(end, at);
    if (stop < 0) fail(`unterminated ${what}`);
    const inside = text.slice(at, stop);
    at = stop + end.length;
    return inside;
  };
  const match = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (!found) return '';
    at = pattern.lastIndex;
    return found[0];
  };

  while (at < text.length) {
    if (text[at] !== '<') {
      const stop = text.indexOf('<', at);
      const run = text.slice(at, stop < 0 ? text.length : stop);
      const top = stack[stack.length - 1];
      if (top) top.text += decode(run);
      else if (run.trim()) fail('text outside the root element');
      at += run.length;
      continue;
    }
    if (text.startsWith('<!--', at)) {
      at += 4;
      skipPast('-->', 'comment');
    } else if (text.startsWith('<![CDATA[', at)) {
      at += 9;
      const data = skipPast(']]>', 'CDATA section');
      const top = stack[stack.length - 1];
      if (!top) fail('CDATA outside the root element');
      else top.text += data;
    } else if (text.startsWith('<?', at)) {
      at += 2;
      skipPast('?>', 'processing instruction');
    } else if (text.startsWith('<!', at)) {
      at += 2;
      skipPast('>', 'declaration');
    } else if (text.startsWith('</', at)) {
      at += 2;
      const name = match(NAME);
      match(SPACE);
      if (text[at] !== '>') fail('malformed end tag');
      at++;
      const top = stack.pop();
      if (!top || top.name !== name) fail(`end tag </${name}> does not match <${top?.name ?? ''}>`);
      else {
        const parent = stack[stack.length - 1];
        if (parent) parent.children.push(top);
        else root = top;
      }
    } else {
      at++;
      if (root) fail('a second root element');
      const name = match(NAME);
      if (!name) fail('malformed start tag');
      const element: Open = { name, attributes: {}, children: [], text: '' };
      for (;;) {
        match(SPACE);
        if (at >= text.length) fail('unterminated start tag');
        if (text[at] === '>') {
          at++;
          stack.push(element);
          break;
        }
        if (text.startsWith('/>', at)) {
          at += 2;
          const parent = stack[stack.length - 1];
          if (parent) parent.children.push(element);
          else root = element;
          break;
        }
        const key = match(NAME);
        match(SPACE);
        if (!key || text[at] !== '=') fail('malformed attribute');
        at++;
        match(SPACE);
        const quote = text[at];
        if (quote !== '"' && quote !== "'") fail('unquoted attribute value');
        at++;
        const stop = text.indexOf(quote!, at);
        if (stop < 0 || text.slice(at, stop).includes('<')) fail('unterminated attribute value');
        element.attributes[key] = decode(text.slice(at, stop));
        at = stop + 1;
      }
    }
  }
  if (stack.length > 0) fail(`unclosed element <${stack[stack.length - 1]!.name}>`);
  if (!root) fail('no root element');
  return root!;
}
