import { describe, expect, it } from 'vitest';
import { EBAY_USER_SCOPES } from './adapter.ts';

describe('eBay OAuth scopes (EBAY-4)', () => {
  it('[EBAY-4] consent and refresh ask for exactly the PRD’s scopes, the Message API’s included', () => {
    const base = 'https://api.ebay.com/oauth/api_scope/';
    expect([...EBAY_USER_SCOPES].sort()).toEqual(
      [
        'sell.inventory',
        'sell.fulfillment',
        'sell.finances',
        'sell.analytics.readonly',
        'sell.account.readonly',
        'commerce.identity.readonly',
        'commerce.notification.subscription',
        // The Message API's own scope, from its official OpenAPI file (commerce_message_v1).
        'commerce.message',
      ]
        .map((s) => `${base}${s}`)
        .sort(),
    );
  });
});
