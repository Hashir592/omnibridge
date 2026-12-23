import { describe, expect, it } from 'vitest';
import {
  amazonInboundAddress,
  amazonTokensIn,
  isAmazonMessagesToken,
  isAmazonRelayAddress,
} from './amazon-mail.ts';

const token = '0a1b'.repeat(8);

describe('the addresses of Amazon buyer messages (CS-6)', () => {
  it('[CS-6] an account address carries its token, and only a whole one is read back', () => {
    const address = amazonInboundAddress(token);
    expect(address).toBe(`amazon-msg+${token}@omnibridge.co.uk`);
    expect(isAmazonMessagesToken(token)).toBe(true);
    expect(amazonTokensIn(`To: "Seller" <${address.toUpperCase()}>, ${address}`)).toEqual([token]);
    for (const other of [
      'amazon-msg@omnibridge.co.uk',
      `amazon-msg+${token.slice(1)}@omnibridge.co.uk`,
      `amazon-msg+${token}@omnibridge.co.uk.example`,
      `amazon-msg+${token}@omnibridge-co.uk`,
      `not-amazon-msg+${token}@omnibridge.co.uk`,
    ])
      expect(amazonTokensIn(other)).toEqual([]);
  });

  it('[CS-6][AT-28] only a plain address at the relay domain itself is a buyer', () => {
    expect(isAmazonRelayAddress('k3jx94+a@marketplace.amazon.co.uk')).toBe(true);
    for (const other of [
      '',
      'k3jx94',
      '@marketplace.amazon.co.uk',
      'k3jx94@amazon.co.uk',
      'k3jx94@marketplace.amazon.co.uk.example',
      'k3jx94@sub.marketplace.amazon.co.uk',
      'k3jx94@marketplace.amazon.co.uk@example.com',
      '"k3 jx94"@marketplace.amazon.co.uk',
      'k3jx94@marketplace.amazon.co.uk\r\nBcc: a@example.com',
    ])
      expect(isAmazonRelayAddress(other)).toBe(false);
  });
});
