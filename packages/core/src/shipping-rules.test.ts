import { describe, expect, it } from 'vitest';
import {
  matchShippingRule,
  partialDispatchAllowed,
  type ShippingRuleFacts,
  type ShippingRuleInput,
} from './shipping.ts';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const COMPANY = '00000000-0000-4000-8000-0000000000c1';
const EVRI = '00000000-0000-4000-8000-0000000000e1';

const facts = (over: Partial<ShippingRuleFacts> = {}): ShippingRuleFacts => ({
  provider: 'ebay',
  channelAccountId: ACCOUNT,
  companyId: COMPANY,
  weightG: 800,
  itemCount: 2,
  postcode: 'BT7',
  ...over,
});

const rule = (
  id: string,
  conditions: ShippingRuleInput['conditions'],
  over: Partial<ShippingRuleInput> = {},
): ShippingRuleInput => ({
  id,
  name: id,
  enabled: true,
  conditions,
  carrierAccountId: EVRI,
  serviceCode: 'standard',
  ...over,
});

describe('shipping rules (SHP-3)', () => {
  it('[SHP-3] the first enabled rule whose every condition holds wins; an empty rule matches all', () => {
    const rules = [
      rule('off', {}, { enabled: false, serviceCode: 'next_day' }),
      rule('heavy', { weight_min_g: 2000 }, { serviceCode: 'signature' }),
      rule('ni', { postcode_prefixes: ['BT'] }, { serviceCode: 'next_day' }),
      rule('any', {}),
    ];
    expect(matchShippingRule(rules, facts())?.id).toBe('ni');
    expect(matchShippingRule(rules, facts({ weightG: 2500 }))?.id).toBe('heavy');
    expect(matchShippingRule(rules, facts({ postcode: 'SW1A' }))?.id).toBe('any');
    expect(matchShippingRule([rules[0] as ShippingRuleInput], facts())).toBeNull();
    expect(matchShippingRule([], facts())).toBeNull();
  });

  it('[SHP-3] each condition: channel, account, company, weight range, item count, postcode prefix', () => {
    const one = (c: ShippingRuleInput['conditions'], f: Partial<ShippingRuleFacts> = {}) =>
      matchShippingRule([rule('r', c)], facts(f)) !== null;
    expect(one({ provider: 'ebay' })).toBe(true);
    expect(one({ provider: 'website' })).toBe(false);
    expect(one({ channel_account_id: ACCOUNT })).toBe(true);
    expect(one({ channel_account_id: OTHER })).toBe(false);
    expect(one({ company_id: COMPANY })).toBe(true);
    expect(one({ company_id: OTHER })).toBe(false);
    // Ranges are inclusive at both ends.
    expect(one({ weight_min_g: 800, weight_max_g: 800 })).toBe(true);
    expect(one({ weight_max_g: 799 })).toBe(false);
    expect(one({ item_count_min: 2, item_count_max: 2 })).toBe(true);
    expect(one({ item_count_min: 3 })).toBe(false);
    // A letters-only prefix is the postcode area; one with digits is the whole district.
    expect(one({ postcode_prefixes: ['BT'] }, { postcode: 'BT7' })).toBe(true);
    expect(one({ postcode_prefixes: ['B'] }, { postcode: 'BT7' })).toBe(false);
    expect(one({ postcode_prefixes: ['B'] }, { postcode: 'B15' })).toBe(true);
    expect(one({ postcode_prefixes: ['IV1'] }, { postcode: 'IV1' })).toBe(true);
    expect(one({ postcode_prefixes: ['IV1'] }, { postcode: 'IV12' })).toBe(false);
    expect(one({ postcode_prefixes: ['ZE', 'HS'] }, { postcode: 'HS2' })).toBe(true);
    // No postcode (the buyer's record is gone): a postcode rule cannot match.
    expect(one({ postcode_prefixes: ['BT'] }, { postcode: null })).toBe(false);
  });

  it('[SHP-8] only a channel that takes a dispatch of some lines allows a partial label', () => {
    expect(partialDispatchAllowed('ebay')).toBe(true);
    expect(partialDispatchAllowed('website')).toBe(false);
    // Amazon's shipment confirmation arrives with M18.
    expect(partialDispatchAllowed('amazon')).toBe(false);
  });
});
