import { describe, expect, it } from 'vitest';
import { checkDocument, elements, escapeXml, text, XmlRefused } from './xml.ts';

describe('Trading XML helpers (EBAY-6)', () => {
  it('[EBAY-6] escapes values, reads elements and text, and refuses a DOCTYPE', () => {
    expect(escapeXml(`a<b>&"c'`)).toBe('a&lt;b&gt;&amp;&quot;c&apos;');
    const doc = checkDocument(
      '<?xml version="1.0"?><R xmlns="urn:x"><Item><ID>1</ID><T>a &amp; b</T></Item><Item><ID>2</ID><T><![CDATA[<x>]]></T></Item><Empty/></R>',
      'R',
    );
    const items = elements(doc, 'Item');
    expect(items.map((i) => text(i, 'ID'))).toEqual(['1', '2']);
    expect(items.map((i) => text(i, 'T'))).toEqual(['a & b', '<x>']);
    expect(elements(doc, 'Empty')).toEqual(['']);
    expect(text(doc, 'Missing')).toBeUndefined();
    expect(() => checkDocument('<!DOCTYPE x [<!ENTITY a "b">]><R/>', 'R')).toThrow(XmlRefused);
    expect(() => checkDocument('<Other/>', 'R')).toThrow(XmlRefused);
    expect(() => elements('<R><Item>open</R>', 'Item')).toThrow(XmlRefused);
  });
});
