import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('the privacy policy says what the product does (WWW-5)', () => {
  it('[WWW-5] notifications are kept for 90 days after they are resolved (ADR-071)', () => {
    const page = readFileSync(new URL('./pages/privacy.astro', import.meta.url), 'utf8');
    const kept = /<td>Notifications<\/td><td>([^<]*)<\/td>/.exec(page)?.[1];
    expect(kept).toBe('90 days after they are resolved');
  });
});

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
