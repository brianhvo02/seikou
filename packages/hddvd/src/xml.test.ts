// SPDX-License-Identifier: LGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { XmlError, parseXml } from './xml';

describe('parseXml', () => {
  it('reads elements, attributes, text and nesting', () => {
    const root = parseXml(`<?xml version="1.0"?>\n<!-- a comment -->\n<a x="1" y='two'><b/>text<c k="v">in</c></a>`);
    expect(root.name).toBe('a');
    expect(root.attributes).toEqual({ x: '1', y: 'two' });
    expect(root.children.map((c) => c.name)).toEqual(['b', 'c']);
    expect(root.children[1]?.text).toBe('in');
    expect(root.text).toBe('text');
  });

  it('keeps prefixes as written and decodes entities', () => {
    const root = parseXml(`<p:a xmlns:p="urn:x" t="a &amp; b &lt;&#65;&#x42;&quot;">x &gt; y</p:a>`);
    expect(root.name).toBe('p:a');
    expect(root.attributes['t']).toBe('a & b <AB"');
    expect(root.text).toBe('x > y');
  });

  it('reads CDATA as text and skips a doctype, comments and processing instructions', () => {
    const root = parseXml(`<!DOCTYPE a><a><?pi x?><![CDATA[<raw> & ]]><!-- c --><b/></a>`);
    expect(root.text).toBe('<raw> & ');
    expect(root.children).toHaveLength(1);
  });

  it.each([
    ['an unclosed element', '<a><b></a>'],
    ['no root', '  <!-- only a comment -->'],
    ['text after the root', '<a/>x'],
    ['an unterminated attribute', '<a x="1></a>'],
    ['an unterminated comment', '<a><!-- </a>'],
    ['a truncated document', '<a><b>'],
  ])('throws XmlError for %s', (_, text) => {
    expect(() => parseXml(text)).toThrow(XmlError);
  });

  it('does not overflow the stack on deep nesting', () => {
    const depth = 20000;
    expect(() => parseXml('<a>'.repeat(depth) + '</a>'.repeat(depth))).not.toThrow(RangeError);
  });
});
