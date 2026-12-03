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

/** The characters that may follow an element's name: whitespace, `>` or `/`. */
const AFTER_NAME = new Set([' ', '\t', '\r', '\n', '>', '/']);

/** True when an element named `tag` opens or closes at `i` (just after `<` or `</`). */
function nameAt(xml: string, i: number, tag: string): boolean {
  return xml.startsWith(tag, i) && AFTER_NAME.has(xml.charAt(i + tag.length));
}

/** Refuses a document with a DOCTYPE or that is not one element of the expected name. */
export function checkDocument(xml: string, root: string): string {
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) throw new XmlRefused('doctype');
  const body = xml.replace(/^\uFEFF?\s*(<\?xml[^?]*\?>)?\s*/, '');
  if (!body.startsWith('<') || !nameAt(body, 1, root)) throw new XmlRefused('root');
  return body;
}

/**
 * The inner XML of each element named `tag`, outermost matches only, read by plain string search
 * (no expression built from a name, so nothing to backtrack on).
 */
export function elements(xml: string, tag: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    let open = xml.indexOf(`<${tag}`, from);
    while (open >= 0 && !nameAt(xml, open + 1, tag)) open = xml.indexOf(`<${tag}`, open + 1);
    if (open < 0) return out;
    const close = xml.indexOf('>', open);
    if (close < 0) throw new XmlRefused(`unclosed ${tag}`);
    if (xml.charAt(close - 1) === '/') {
      out.push('');
      from = close + 1;
      continue;
    }
    // Same-name elements may nest (Variations/Variation do not, but stay correct anyway).
    let depth = 1;
    let at = close + 1;
    let end = -1;
    while (depth > 0) {
      const next = xml.indexOf('<', at);
      if (next < 0) throw new XmlRefused(`unclosed ${tag}`);
      const closing = xml.charAt(next + 1) === '/';
      const nameStart = next + (closing ? 2 : 1);
      if (nameAt(xml, nameStart, tag)) {
        const gt = xml.indexOf('>', next);
        if (gt < 0) throw new XmlRefused(`unclosed ${tag}`);
        if (closing) depth -= 1;
        else if (xml.charAt(gt - 1) !== '/') depth += 1;
        if (depth === 0) end = next;
        at = gt + 1;
      } else {
        at = next + 1;
      }
    }
    out.push(xml.slice(close + 1, end));
    from = at;
  }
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
