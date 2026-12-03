import { describe, expect, it } from 'vitest';
import { websiteFormError } from './rules.ts';

const ok = { name: 'shop.example.test', baseUrl: 'https://shop.example.test', key: 'x'.repeat(16) };

describe('website form', () => {
  it('[WEB-1] a name, an https address and a 16 to 512 character key are needed', () => {
    expect(websiteFormError(ok)).toBeNull();
    expect(websiteFormError({ ...ok, name: ' ' })).toBe('Give the website a name.');
    expect(websiteFormError({ ...ok, baseUrl: 'http://shop.example.test' })).toBe(
      'The website address must start https://.',
    );
    expect(websiteFormError({ ...ok, baseUrl: 'not a url' })).toBe(
      'The website address must start https://.',
    );
    expect(websiteFormError({ ...ok, key: 'short' })).toBe(
      'The website’s API key is 16 to 512 characters.',
    );
    expect(websiteFormError({ ...ok, key: 'x'.repeat(513) })).not.toBeNull();
  });

  it('[WEB-1] in settings the key may stay empty, keeping the one already set', () => {
    expect(websiteFormError({ ...ok, key: '', keyOptional: true })).toBeNull();
    expect(websiteFormError({ ...ok, key: 'short', keyOptional: true })).not.toBeNull();
  });
});
