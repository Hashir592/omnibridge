import { describe, expect, it } from 'vitest';
import {
  AmazonAppSchema,
  AmazonConnectionSchema,
  amazonConnectCallback,
  amazonConnectLogin,
  connectAmazon,
  getAmazonConnection,
  isRootPath,
} from './index.ts';

describe('the Amazon contract (T-1801)', () => {
  it('[AMZ-5] the login and redirect URIs are the two registered paths, outside /api', () => {
    expect(amazonConnectLogin.path).toBe('/connect/amazon/login');
    expect(amazonConnectCallback.path).toBe('/connect/amazon/callback');
    expect([amazonConnectLogin, amazonConnectCallback].every((r) => isRootPath(r.path))).toBe(true);
  });

  it('[AMZ-6] only an admin starts a connection, for one company in scope, with nothing else', () => {
    expect(connectAmazon).toMatchObject({ auth: 'session', adminOnly: true, companyScoped: true });
    expect(getAmazonConnection).toMatchObject({ adminOnly: true, companyScoped: true });
    const company_id = '0c8e8f0e-2f5e-4a47-9a55-0d2f4c1d9b10';
    expect(connectAmazon.body.safeParse({ company_id, display_name: 'Shop' }).success).toBe(true);
    const extra = { company_id, display_name: 'Shop', selling_partner_id: 'A1EXAMPLE' };
    expect(connectAmazon.body.safeParse(extra).success).toBe(false);
  });

  it('[AMZ-6] a return without a state is read, so it can be refused on our own page', () => {
    const query = { selling_partner_id: 'A1EXAMPLE', spapi_oauth_code: 'code' };
    expect(amazonConnectCallback.query.safeParse(query).success).toBe(true);
  });

  it('[INT-3][AMZ-10] no token or secret value has a field in any answer', () => {
    const names = (shape: object) => Object.keys(shape).sort();
    expect(names(AmazonConnectionSchema.shape)).toEqual([
      'authorised_at',
      'deletion',
      'previous_token_until',
      'reauthorise_by',
      'selling_partner_id',
      'uk_confirmed_at',
    ]);
    expect(names(AmazonAppSchema.shape.lwa_secret.shape.current.unwrap().shape)).toEqual([
      'expires_at',
      'reminders_at',
      'set_at',
    ]);
  });
});
