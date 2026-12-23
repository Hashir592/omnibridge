import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('the site under its own security policy (WWW-3)', () => {
  it('[WWW-3] no page has an inline style: the policy allows the stylesheet only', () => {
    const src = new URL('.', import.meta.url);
    const pages = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
      f.endsWith('.astro'),
    );
    expect(pages.length).toBeGreaterThan(3);
    const inline = pages.filter((f) => {
      const text = readFileSync(new URL(f.replaceAll('\\', '/'), src), 'utf8');
      return /\sstyle=|is:inline/.test(text);
    });
    expect(inline).toEqual([]);
  });
});
