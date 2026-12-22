import { describe, expect, it } from 'vitest';
import { imagePaths, TARGETS } from '../lib/image-key.mjs';

/** CI tests a saved image when its key is unchanged, so the key must cover everything in it. */
describe('image-key', () => {
  it('[SEC-16] the web image is built from the SPA it serves, so a change to the SPA rebuilds it', () => {
    expect(imagePaths('web')).toEqual(
      expect.arrayContaining(['apps/web', 'apps/ui', 'packages/contract', 'infra/docker']),
    );
  });

  it('[SEC-16] every image covers its own package, and only web carries the SPA', () => {
    for (const [target, { pkg }] of Object.entries(TARGETS)) {
      const paths = imagePaths(target);
      expect(paths.some((p) => p.endsWith(`/${pkg.replace('@omnibridge/', '')}`))).toBe(true);
      expect(paths.includes('apps/ui')).toBe(target === 'web');
    }
  });
});
