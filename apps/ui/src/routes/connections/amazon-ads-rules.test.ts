import { describe, expect, it } from 'vitest';
import type { AmazonAdsConnection } from '../advertising/api.ts';
import {
  adsAuthoriseLabel,
  adsConnectError,
  adsDeletionText,
  removedProfiles,
} from './amazon-ads-rules.ts';

const profile = (id: string, picked: boolean) =>
  ({ amazon_profile_id: id, picked }) as AmazonAdsConnection['profiles'][number];

describe('Amazon Ads on Connections', () => {
  it('[ADS-2] leaving out a profile in use is what deletes its data, and nothing else does', () => {
    const before = [profile('a', true), profile('b', true), profile('c', false)];
    const ids = (on: string[]) =>
      removedProfiles(
        before,
        ['a', 'b', 'c'].map((id) => ({ id, on: on.includes(id), account: null })),
      ).map((p) => p.amazon_profile_id);
    expect(ids(['a', 'b'])).toEqual([]);
    expect(ids(['a', 'c'])).toEqual(['b']);
    expect(ids([])).toEqual(['a', 'b']);
  });

  it('[ADS-2] Re-authorise shows from the warning day, and never after a Disconnect', () => {
    const now = new Date('2026-12-25T10:00:00Z');
    const a = { warn_at: '2026-12-20T00:00:00.000Z', deletion: null };
    expect(adsAuthoriseLabel({ status: 'active' }, a, now)).toBe('Re-authorise');
    expect(
      adsAuthoriseLabel({ status: 'active' }, { ...a, warn_at: '2027-01-20T00:00:00.000Z' }, now),
    ).toBeNull();
    expect(adsAuthoriseLabel({ status: 'needs_reauth' }, undefined, now)).toBe('Re-authorise');
    expect(adsAuthoriseLabel({ status: 'disconnected' }, a, now)).toBeNull();
  });

  it('[ADS-2] the 10-day clock says what stops it', () => {
    const d = { cause: 'revoked' } as Parameters<typeof adsDeletionText>[0];
    expect(adsDeletionText(d, 3)).toMatch(/deleted in 3 days\. Re-authorise before then/);
    expect(adsDeletionText({ ...d, cause: 'disconnected' }, 1)).toMatch(/in 1 day\. .*new account/);
    expect(adsConnectError(409, 'not_set_up')).toMatch(/not set up/);
    expect(adsConnectError(500, undefined)).not.toMatch(/Status/);
  });
});
