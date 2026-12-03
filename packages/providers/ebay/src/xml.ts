/*
 * The few XML pieces the Trading API needs (EBAY-6, EBAY-7): no general parser and no new
 * dependency. Requests are built from escaped values only; answers are read element by element
 * by name. A DOCTYPE (and so any entity declaration) is refused before anything is read.
 */

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Text for an element's content. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** An XML answer that cannot be read safely. */
export class XmlRefused extends Error {
  constructor(reason: string) {
    super(`XML refused: ${reason}`);
    this.name = 'XmlRefused';
  }
}

/** Refuses a document with a DOCTYPE or that is not one element of the expected name. */
export function checkDocument(xml: string, root: string): string {
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) throw new XmlRefused('doctype');
  const body = xml.replace(/^\uFEFF?\s*(<\?xml[^?]*\?>)?\s*/, '');
  if (!new RegExp(`^<${root}[ \\t\\r\\n>/]`).test(body)) throw new XmlRefused('root');
  return body;
}

/** The inner XML of each child element named `tag` at any depth, outermost matches only. */
export function elements(xml: string, tag: string): string[] {
  const out: string[] = [];
  const open = new RegExp(`<${tag}([ \\t\\r\\n][^>]*)?(/)?>`, 'g');
  let m: RegExpExecArray | null;
  while ((m = open.exec(xml)) !== null) {
    if (m[2] === '/') {
      out.push('');
      continue;
    }
    const start = open.lastIndex;
    // Same-name elements may nest (Variations/Variation do not, but stay correct anyway).
    let depth = 1;
    const scan = new RegExp(`<(/?)${tag}([ \\t\\r\\n][^>]*)?(/?)>`, 'g');
    scan.lastIndex = start;
    let end = -1;
    let n: RegExpExecArray | null;
    while ((n = scan.exec(xml)) !== null) {
      if (n[3] === '/') continue;
      depth += n[1] === '/' ? -1 : 1;
      if (depth === 0) {
        end = n.index;
        open.lastIndex = scan.lastIndex;
        break;
      }
    }
    if (end < 0) throw new XmlRefused(`unclosed ${tag}`);
    out.push(xml.slice(start, end));
  }
  return out;
}

/** The decoded text of the first `tag` element, or undefined; markup inside is refused. */
export function text(xml: string, tag: string): string | undefined {
  const first = elements(xml, tag)[0];
  if (first === undefined) return undefined;
  if (first.includes('<')) {
    const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(first.trim());
    if (cdata !== null) return cdata[1];
    throw new XmlRefused(`${tag} is not text`);
  }
  return first.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(Number.parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(Number.parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? whole;
  });
}
